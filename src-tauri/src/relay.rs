//! A loopback relay: `<audio>` plays from here, and Rust does the talking.
//!
//! Why this exists: a media element cannot choose its own request headers, and
//! a number of broadcasters decide whether to answer on the strength of them.
//! `SomaFM` returns `403 text/html` to the webview's User-Agent and
//! `200 audio/mpeg` to an ordinary browser's - measured by sending both down
//! the same proxy and changing nothing else, which is also how the guess that
//! this was a codec problem was ruled out. `MEDIA_ERR_SRC_NOT_SUPPORTED` is
//! what the element reports for a 403 error page, for a refused connection and
//! for a codec it cannot decode alike, so "cannot decode" was never what it
//! actually meant.
//!
//! Relaying also puts playlist resolution, redirects and Shoutcast v1 on the
//! side that already knows how to do all three.
//!
//! Loopback only, registered tokens only, GET only. The webview and Linux
//! system media controls can read their respective media from this listener.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::io;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aerowave_core::icy::MetaStrip;
use aerowave_core::local_media;
use aerowave_core::radio_clock::RadioClock;
use aerowave_core::stream_tags::StreamTags;
use futures_util::future::{select, Either};
use futures_util::StreamExt;
use rand::Rng;
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::stream::{open_for_relay, RelayBody, RelaySource, StreamInfo, RELAY_READ_TIMEOUT};

/// A request head is a few hundred bytes and the webview sends nothing like
/// this much. Anything still writing one after this is not a browser.
const MAX_HEAD_BYTES: usize = 8 * 1024;
/// Stations addressable at once. Browsing can register a great many in one
/// session, and the table must not grow for as long as the app is open.
const MAX_ROUTES: usize = 128;
const PREPARED_LEASE: Duration = Duration::from_secs(10);
const ACCEPT_RETRY_MIN: Duration = Duration::from_millis(25);
const ACCEPT_RETRY_MAX: Duration = Duration::from_secs(1);

pub struct Relay {
    pub port: u16,
    routes: Mutex<Routes>,
    on_event: EventSink,
    #[cfg(target_os = "linux")]
    files: Mutex<FileRoutes>,
    #[cfg(target_os = "linux")]
    artwork: Mutex<Option<(String, Arc<[u8]>)>>,
}

#[cfg(target_os = "linux")]
#[derive(Clone)]
struct FileRoute {
    file: Arc<std::fs::File>,
    length: u64,
    content_type: &'static str,
}

#[cfg(target_os = "linux")]
#[derive(Default)]
struct FileRoutes {
    by_token: HashMap<String, FileRoute>,
    order: VecDeque<String>,
}

/// The event callback keeps Tauri out of the transport and its test examples.
pub enum RelayEvent<'a> {
    Source {
        relay_url: &'a str,
        station_url: &'a str,
        connection_id: u64,
        info: &'a StreamInfo,
    },
    Title {
        relay_url: &'a str,
        station_url: &'a str,
        connection_id: u64,
        title: &'a str,
        position: Option<TitlePosition>,
    },
}

pub type EventSink = Arc<dyn Fn(RelayEvent<'_>) + Send + Sync>;

#[derive(Clone, Copy, serde::Serialize)]
pub struct TitlePosition {
    pub seconds: Option<f64>,
    pub bytes: u64,
}

#[derive(Default)]
struct Routes {
    by_token: HashMap<String, Arc<Route>>,
    by_station: HashMap<StationRoute, String>,
    order: VecDeque<String>,
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct StationRoute {
    url: String,
    quiet: bool,
}

struct Route {
    station: StationRoute,
    prepared: Option<Arc<Mutex<Option<RelaySource>>>>,
    skip_urls: Vec<String>,
    connection_id: AtomicU64,
}

fn token() -> String {
    let id: u128 = rand::thread_rng().gen();
    format!("{id:032x}")
}

async fn accept_with_retry<T, F>(mut accept: impl FnMut() -> F) -> T
where
    F: Future<Output = io::Result<T>>,
{
    let mut delay = ACCEPT_RETRY_MIN;
    loop {
        match accept().await {
            Ok(connection) => return connection,
            Err(error) => {
                // Keep the bound port through aborted connections and resource
                // shortages. Log once per streak and cap the retry delay.
                if delay == ACCEPT_RETRY_MIN {
                    eprintln!("aerowave relay: could not accept a connection, retrying: {error}");
                }
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(ACCEPT_RETRY_MAX);
            }
        }
    }
}

impl Relay {
    /// Bind the loopback listener and start accepting. Port 0: the OS picks
    /// one, so nothing is assumed about what happens to be free.
    #[allow(dead_code)] // Standalone transport examples also start their own relay.
    pub async fn start(on_event: EventSink) -> Result<Arc<Self>, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| format!("could not open the local relay: {e}"))?;
        Self::accept(listener, on_event)
    }

    /// Linux chooses its origin before Tauri creates the main webview and CSP.
    #[cfg(target_os = "linux")]
    pub fn reserve_listener() -> std::io::Result<std::net::TcpListener> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        Ok(listener)
    }

    #[cfg(target_os = "linux")]
    pub fn start_reserved(
        listener: std::net::TcpListener,
        on_event: EventSink,
    ) -> Result<Arc<Self>, String> {
        let listener = TcpListener::from_std(listener)
            .map_err(|e| format!("could not open the local relay: {e}"))?;
        Self::accept(listener, on_event)
    }

    fn accept(listener: TcpListener, on_event: EventSink) -> Result<Arc<Self>, String> {
        let port = listener
            .local_addr()
            .map_err(|e| format!("the local relay has no address: {e}"))?
            .port();
        let relay = Arc::new(Relay {
            port,
            routes: Mutex::new(Routes::default()),
            on_event,
            #[cfg(target_os = "linux")]
            files: Mutex::new(FileRoutes::default()),
            #[cfg(target_os = "linux")]
            artwork: Mutex::new(None),
        });
        let accepting = relay.clone();
        tokio::spawn(async move {
            loop {
                let (socket, peer) = accept_with_retry(|| listener.accept()).await;
                // Bound to 127.0.0.1 already; this is the belt to those braces.
                if !peer.ip().is_loopback() {
                    continue;
                }
                let relay = accepting.clone();
                tokio::spawn(async move {
                    let _ = relay.serve(socket).await;
                });
            }
        });
        Ok(relay)
    }

    /// Keep the one thumbnail named by the active media session. The panel
    /// may fetch it again while playback is paused.
    #[cfg(target_os = "linux")]
    pub fn media_artwork_url(&self, picture: Option<&str>) -> Option<String> {
        let art = picture
            .and_then(local_media::artwork_png)
            .and_then(|bytes| {
                tauri::image::Image::from_bytes(&bytes).ok()?;
                Some((token(), Arc::<[u8]>::from(bytes)))
            });
        let url = art
            .as_ref()
            .map(|(token, _)| format!("http://127.0.0.1:{}/art/{token}", self.port));
        *self.artwork.lock().unwrap() = art;
        url
    }

    #[cfg(target_os = "linux")]
    async fn serve_artwork(&self, socket: &mut TcpStream, token: &str) -> std::io::Result<()> {
        let bytes = self
            .artwork
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(current, _)| current == token)
            .map(|(_, bytes)| bytes.clone());
        let Some(bytes) = bytes else {
            return reply(socket, "404 Not Found").await;
        };
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
            bytes.len()
        );
        socket.write_all(head.as_bytes()).await?;
        tokio::time::timeout(RELAY_READ_TIMEOUT, socket.write_all(&bytes)).await?
    }

    /// Give a station URL a local address. The same URL keeps the same token,
    /// so replaying a station does not fill the table.
    pub fn route(&self, url: &str) -> String {
        self.register(url, false)
    }

    /// The editor's muted decoder needs its own route so its metadata cannot
    /// replace a title from the same station playing on the main element.
    pub fn quiet_route(&self, url: &str) -> String {
        self.register(url, true)
    }

    fn register(&self, url: &str, quiet: bool) -> String {
        let station = StationRoute {
            url: url.trim().to_string(),
            quiet,
        };
        let token = {
            let mut routes = self.routes.lock().unwrap();
            if let Some(existing) = routes.by_station.get(&station) {
                existing.clone()
            } else {
                let fresh = routes.insert(Route {
                    station: station.clone(),
                    prepared: None,
                    skip_urls: Vec::new(),
                    connection_id: AtomicU64::new(0),
                });
                routes.by_station.insert(station, fresh.clone());
                fresh
            }
        };
        self.station_url(&token)
    }

    pub fn route_prepared(
        &self,
        url: &str,
        quiet: bool,
        source: RelaySource,
        mut skip_urls: Vec<String>,
    ) -> String {
        // Send the response that selected the decoder on the first GET. The
        // browser can reopen the route, in which case the station is resolved
        // from its submitted address under the same policy as a new attempt.
        skip_urls.truncate(crate::stream::MAX_STATION_CANDIDATES);
        let prepared = Arc::new(Mutex::new(Some(source)));
        let lease = Arc::downgrade(&prepared);
        tokio::spawn(async move {
            tokio::time::sleep(PREPARED_LEASE).await;
            if let Some(lease) = lease.upgrade() {
                lease.lock().unwrap().take();
            }
        });
        let token = self.routes.lock().unwrap().insert(Route {
            station: StationRoute {
                url: url.trim().into(),
                quiet,
            },
            prepared: Some(prepared),
            skip_urls,
            connection_id: AtomicU64::new(0),
        });
        self.station_url(&token)
    }

    pub fn close_prepared(&self, url: &str) {
        let Some(token) = url.strip_prefix(&self.station_url("")) else {
            return;
        };
        let mut routes = self.routes.lock().unwrap();
        if routes
            .by_token
            .get(token)
            .is_some_and(|route| route.prepared.is_some())
        {
            routes.by_token.remove(token);
            routes.order.retain(|entry| entry != token);
        }
    }

    fn station_url(&self, token: &str) -> String {
        format!("http://127.0.0.1:{}/s/{token}", self.port)
    }

    fn upstream_for(&self, token: &str) -> Option<Arc<Route>> {
        self.routes.lock().unwrap().by_token.get(token).cloned()
    }

    /// The caller must check the asset scope before registering a file. Keep
    /// the opened handle so replacing its pathname cannot redirect a token.
    #[cfg(target_os = "linux")]
    pub fn route_file(&self, path: &std::path::Path) -> Result<String, String> {
        let content_type = path
            .extension()
            .and_then(|ext| ext.to_str())
            .and_then(local_media::content_type)
            .ok_or_else(|| "that file is not a supported audio format".to_string())?;
        let file =
            std::fs::File::open(path).map_err(|e| format!("could not open audio file: {e}"))?;
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() {
            return Err("the audio source is not a regular file".to_string());
        }
        let token = token();
        let mut files = self.files.lock().unwrap();
        files.by_token.insert(
            token.clone(),
            FileRoute {
                file: Arc::new(file),
                length: metadata.len(),
                content_type,
            },
        );
        files.order.push_back(token.clone());
        // Each entry owns a descriptor. Recent retries and snoozes fit here,
        // while old folder picks do not keep files open for the whole run.
        while files.order.len() > 32 {
            if let Some(stale) = files.order.pop_front() {
                files.by_token.remove(&stale);
            }
        }
        Ok(format!("http://127.0.0.1:{}/f/{token}", self.port))
    }

    #[cfg(target_os = "linux")]
    async fn serve_file(
        &self,
        socket: &mut TcpStream,
        request: &local_media::Request,
    ) -> std::io::Result<()> {
        use std::os::unix::fs::FileExt;
        let source = self
            .files
            .lock()
            .unwrap()
            .by_token
            .get(&request.token)
            .cloned();
        let Some(source) = source else {
            return reply(socket, "404 Not Found").await;
        };
        let (status, mut offset, length, content_range) = match local_media::byte_range(
            request.range.as_deref(),
            source.length,
        ) {
            local_media::ByteRange::Full => ("200 OK", 0, source.length, String::new()),
            local_media::ByteRange::Partial { start, end } => (
                "206 Partial Content",
                start,
                end - start + 1,
                format!("Content-Range: bytes {start}-{end}/{}\r\n", source.length),
            ),
            local_media::ByteRange::Unsatisfiable => {
                let head = format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", source.length);
                return socket.write_all(head.as_bytes()).await;
            }
        };
        let head = format!("HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {length}\r\nAccept-Ranges: bytes\r\n{content_range}Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n", source.content_type);
        socket.write_all(head.as_bytes()).await?;
        let mut remaining = length;
        while remaining > 0 {
            let file = source.file.clone();
            let count = usize::try_from(remaining)
                .unwrap_or(usize::MAX)
                .min(64 * 1024);
            // Positioned reads let simultaneous range requests share an open
            // descriptor without sharing a cursor. Disk I/O stays off Tokio's
            // worker threads and at most one small chunk is retained here.
            let chunk = tokio::task::spawn_blocking(move || {
                let mut chunk = vec![0; count];
                let read = file.read_at(&mut chunk, offset)?;
                chunk.truncate(read);
                Ok::<_, std::io::Error>(chunk)
            })
            .await
            .map_err(std::io::Error::other)??;
            if chunk.is_empty() {
                break;
            }
            tokio::time::timeout(RELAY_READ_TIMEOUT, socket.write_all(&chunk)).await??;
            offset += chunk.len() as u64;
            remaining -= chunk.len() as u64;
        }
        Ok(())
    }

    async fn serve(&self, mut socket: TcpStream) -> std::io::Result<()> {
        let Some(request) = read_request(&mut socket).await? else {
            return reply(&mut socket, "400 Bad Request").await;
        };
        match request.kind {
            #[cfg(target_os = "linux")]
            local_media::RequestKind::File => return self.serve_file(&mut socket, &request).await,
            #[cfg(target_os = "linux")]
            local_media::RequestKind::Artwork => {
                return self.serve_artwork(&mut socket, &request.token).await;
            }
            local_media::RequestKind::Station => {}
            #[cfg(not(target_os = "linux"))]
            _ => return reply(&mut socket, "404 Not Found").await,
        }
        let Some(route) = self.upstream_for(&request.token) else {
            return reply(&mut socket, "404 Not Found").await;
        };
        let (mut reader, mut writer) = socket.split();
        let mut extra = [0u8; 1];
        // A media load can be cancelled while the broadcaster is silent. A
        // write failure alone only notices it once upstream starts talking.
        let transfer = self.serve_station(&mut writer, &request.token, &route);
        let disconnect = reader.read(&mut extra);
        futures_util::pin_mut!(transfer, disconnect);
        match select(disconnect, transfer).await {
            Either::Left(_) => Ok(()),
            Either::Right((result, _)) => result,
        }
    }

    async fn serve_station(
        &self,
        socket: &mut (impl AsyncWrite + Unpin),
        token: &str,
        route: &Route,
    ) -> std::io::Result<()> {
        let connection_id = route.connection_id.fetch_add(1, Ordering::Relaxed) + 1;
        let prepared = route
            .prepared
            .as_ref()
            .and_then(|source| source.lock().unwrap().take());
        let source = match prepared {
            Some(source) => Ok(source),
            None => open_for_relay(&route.station.url, &route.skip_urls).await,
        };
        let source = match source {
            Ok(source) => source,
            // The player only ever sees a status code, so the reason goes to
            // the log. `probe_stream` is what puts words on the screen.
            Err(e) => {
                eprintln!("aerowave relay: {e}");
                return reply(socket, "502 Bad Gateway").await;
            }
        };
        let relay_url = self.station_url(token);
        let emit = |title: Option<&str>, position: Option<TitlePosition>| {
            if route.station.quiet || route.connection_id.load(Ordering::Relaxed) != connection_id {
                return;
            }
            let station_url = route.station.url.as_str();
            let relay_url = relay_url.as_str();
            (self.on_event)(match title {
                Some(title) => RelayEvent::Title {
                    relay_url,
                    station_url,
                    connection_id,
                    title,
                    position,
                },
                None => RelayEvent::Source {
                    relay_url,
                    station_url,
                    connection_id,
                    info: &source.info,
                },
            });
        };
        emit(None, None);
        let content_type = source.info.content_type.as_deref().unwrap_or("audio/mpeg");
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nCache-Control: no-store\r\n\
             Connection: close\r\n\r\n"
        );
        socket.write_all(head.as_bytes()).await?;
        let mut pipe = Pipe::new(
            (!route.station.quiet).then_some(|title: &str, position| emit(Some(title), position)),
            source.metaint,
            source
                .info
                .bitrate
                .as_deref()
                .and_then(|s| s.trim().parse().ok()),
            content_type,
            &source.info.url,
        );
        match source.body {
            RelayBody::Http { response, primed } => {
                // reqwest has already undone the chunked framing. Forwarding
                // the upstream socket raw instead would splice the chunk
                // sizes into the audio, which is silence with extra steps.
                if !primed.is_empty() {
                    pipe.write(socket, &primed).await?;
                }
                let mut body = response.bytes_stream();
                while let Some(chunk) = body.next().await {
                    let Ok(chunk) = chunk else { break };
                    pipe.write(socket, &chunk).await?;
                }
            }
            RelayBody::Icy {
                socket: mut upstream,
                primed,
            } => {
                // `primed` is stream, not preamble: the metadata blocks are
                // counted from the first body byte, so it goes through the
                // same strip as everything after it.
                if !primed.is_empty() {
                    pipe.write(socket, &primed).await?;
                }
                let mut chunk = vec![0u8; 16 * 1024];
                loop {
                    let Ok(Ok(read)) =
                        tokio::time::timeout(RELAY_READ_TIMEOUT, upstream.read(&mut chunk)).await
                    else {
                        break;
                    };
                    if read == 0 {
                        break;
                    }
                    pipe.write(socket, &chunk[..read]).await?;
                }
            }
        }
        Ok(())
    }
}

impl Routes {
    fn insert(&mut self, route: Route) -> String {
        let fresh = token();
        self.by_token.insert(fresh.clone(), Arc::new(route));
        self.order.push_back(fresh.clone());
        while self.order.len() > MAX_ROUTES {
            let Some(old) = self.order.pop_front() else {
                break;
            };
            if let Some(stale) = self.by_token.remove(&old) {
                if stale.prepared.is_none() {
                    self.by_station.remove(&stale.station);
                }
            }
        }
        fresh
    }
}

/// Copies audio down to the player and titles out to the front end.
///
/// A station that interleaves nothing gets no stripper and its bytes go
/// straight through, which is what every relayed station did before titles
/// were read here.
struct Pipe<F> {
    on_title: Option<F>,
    strip: Option<MetaStrip>,
    clock: Option<RadioClock>,
    kbps: Option<u32>,
    tags: Option<StreamTags>,
    audio: Vec<u8>,
    last: Option<String>,
}

impl<F: Fn(&str, Option<TitlePosition>)> Pipe<F> {
    fn new(
        on_title: Option<F>,
        metaint: usize,
        kbps: Option<u32>,
        content_type: &str,
        metadata_url: &str,
    ) -> Self {
        let tags = on_title
            .as_ref()
            .and_then(|_| StreamTags::for_stream(content_type, metadata_url));
        Self {
            clock: (!cfg!(target_os = "android") && on_title.is_some() && metaint > 0)
                .then(RadioClock::default),
            kbps,
            on_title,
            strip: (metaint > 0).then(|| MetaStrip::new(metaint)),
            tags,
            audio: Vec::new(),
            last: None,
        }
    }

    async fn write(
        &mut self,
        socket: &mut (impl AsyncWrite + Unpin),
        chunk: &[u8],
    ) -> std::io::Result<()> {
        self.audio.clear();
        let mut titles = Vec::new();
        if let Some(strip) = &mut self.strip {
            let mut boundaries = Vec::new();
            strip.push_with_offsets(chunk, &mut self.audio, |offset, title| {
                boundaries.push((offset, title));
            });
            let mut start = 0;
            for (offset, title) in boundaries {
                let position = self.clock.as_mut().map(|clock| {
                    clock.advance(&self.audio[start..offset]);
                    TitlePosition {
                        bytes: clock.byte_position(),
                        seconds: clock.seconds(self.kbps),
                    }
                });
                titles.push((title, position));
                start = offset;
            }
            if let Some(clock) = &mut self.clock {
                clock.advance(&self.audio[start..]);
            }
        } else {
            self.audio.extend_from_slice(chunk);
        }
        if let Some(tags) = self.tags.as_mut() {
            titles.extend(
                tags.push(&self.audio)
                    .into_iter()
                    .map(|title| (title, None)),
            );
        }
        tokio::time::timeout(RELAY_READ_TIMEOUT, socket.write_all(&self.audio)).await??;
        if let Some(on_title) = &self.on_title {
            for (title, position) in titles {
                // Some streams repeat the current title in every block.
                if self.last.as_deref() == Some(title.as_str()) {
                    continue;
                }
                on_title(&title, position);
                self.last = Some(title);
            }
        }
        Ok(())
    }
}

/// Read the request head for an opaque station or local-file token.
///
/// Deliberately strict: one method, one shape of path. A Host header that is
/// not loopback is refused, so a name pointed at 127.0.0.1 cannot be used to
/// reach this from a page the user never opened.
async fn read_request(socket: &mut TcpStream) -> std::io::Result<Option<local_media::Request>> {
    let mut buf: Vec<u8> = Vec::with_capacity(1024);
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        if buf.len() > MAX_HEAD_BYTES {
            return Ok(None);
        }
        let mut chunk = [0u8; 1024];
        let read = socket.read(&mut chunk).await?;
        if read == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..read]);
    }
    if buf.len() > MAX_HEAD_BYTES {
        return Ok(None);
    }
    Ok(std::str::from_utf8(&buf)
        .ok()
        .and_then(local_media::request))
}

async fn reply(socket: &mut (impl AsyncWrite + Unpin), status: &str) -> std::io::Result<()> {
    let head = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    socket.write_all(head.as_bytes()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{timeout, Instant};

    #[tokio::test]
    async fn an_aborted_accept_keeps_the_listener_open_for_the_next_client() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let mut aborted = false;
        let (socket, peer) = timeout(
            Duration::from_secs(3),
            accept_with_retry(|| {
                let listener = &listener;
                let should_abort = !std::mem::replace(&mut aborted, true);
                async move {
                    if should_abort {
                        return Err(io::ErrorKind::ConnectionAborted.into());
                    }
                    listener.accept().await
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(socket.local_addr().unwrap(), listener.local_addr().unwrap());
        assert_eq!(peer, client.local_addr().unwrap());
    }

    #[tokio::test]
    async fn repeated_accept_errors_back_off_before_retrying() {
        use std::future::ready;

        let mut attempts = Vec::new();
        timeout(
            Duration::from_secs(3),
            accept_with_retry(|| {
                attempts.push(Instant::now());
                ready(if attempts.len() <= 3 {
                    Err(io::Error::other("temporary accept failure"))
                } else {
                    Ok(())
                })
            }),
        )
        .await
        .unwrap();
        assert_eq!(attempts.len(), 4);
        for (pair, multiplier) in attempts.windows(2).zip([1, 2, 4]) {
            assert!(pair[1] - pair[0] >= ACCEPT_RETRY_MIN * multiplier);
        }
    }
}
