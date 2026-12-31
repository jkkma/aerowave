//! Exercises the real relay against real broadcasters, without the app.
//!
//!     cargo run -p aerowave-fixtures --example relaycheck [url ...]
//!
//! `relay.rs` and `stream.rs` touch no Tauri, so they can be pulled into a
//! plain binary that links neither `WebView2` nor the Win32 GUI stack - which is
//! the only reason this can run outside a real app process at all.
//!
//! Checks that a routed station actually delivers audio bytes through the
//! loopback listener, and that the listener refuses everything it should.

// Only the relay half of stream.rs is reached from here; the probe half is
// the app's business.
#[allow(dead_code)]
#[path = "../src/stream.rs"]
mod stream;

#[allow(dead_code)]
#[path = "../src/relay.rs"]
mod relay;

#[allow(dead_code)]
#[path = "../src/hls.rs"]
mod hls;

#[allow(dead_code)]
#[path = "../src/browse.rs"]
mod browse;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Read the head and a little body straight off the socket, so the check does
/// not depend on the same HTTP client the relay itself uses.
async fn fetch(url: &str, want: usize) -> Result<(String, Vec<u8>), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| e.to_string())?;
    let addr = format!(
        "{}:{}",
        parsed.host_str().unwrap_or("127.0.0.1"),
        parsed.port().unwrap_or(80)
    );
    let mut socket = tokio::net::TcpStream::connect(&addr)
        .await
        .map_err(|e| e.to_string())?;
    let request = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
        parsed.path(),
        addr
    );
    socket
        .write_all(request.as_bytes())
        .await
        .map_err(|e| e.to_string())?;

    let mut buf = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while buf.len() < want {
        let mut chunk = [0u8; 8192];
        let Ok(Ok(read)) = tokio::time::timeout_at(deadline, socket.read(&mut chunk)).await else {
            break;
        };
        if read == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..read]);
    }
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map_or(buf.len(), |i| i + 4);
    let head = String::from_utf8_lossy(&buf[..split]).to_string();
    Ok((head, buf[split..].to_vec()))
}

/// Does this look like a stream of whole MPEG audio frames?
///
/// Byte count alone cannot answer the question the relay's stripping raises.
/// A metadata block left in the audio does not shorten it - it lengthens it,
/// with `StreamTitle='...'` sitting where a frame header should be - and the
/// player reports that as `MEDIA_ERR_DECODE` a long way from the cause. So
/// walk the frames: read a header, work out that frame's length, and expect a
/// header at the end of it. A block spliced in breaks the chain within one
/// `icy-metaint` of the start.
///
/// Returns how many frames chained and where it lost sync, if it did. AAC and
/// anything else that is not MPEG audio is not walked - `None` means "not
/// something this check understands", not "bad".
fn mpeg_frames(audio: &[u8]) -> Option<(usize, Option<usize>)> {
    use aerowave_core::radio_clock::mp3_frame_length as frame_len;

    // Frames need not start at byte zero: a stream is joined mid-song. Require
    // two consecutive valid headers so random bytes in Ogg or FLAC do not turn
    // those formats into a failed MPEG-frame verdict.
    let start = (0..audio.len().saturating_sub(4)).find(|&at| {
        let Some(length) = frame_len(&audio[at..]) else {
            return false;
        };
        at + length + 4 <= audio.len() && frame_len(&audio[at + length..]).is_some()
    })?;

    let mut at = start;
    let mut frames = 0;
    while at + 4 <= audio.len() {
        let Some(length) = frame_len(&audio[at..]) else {
            return Some((frames, Some(at)));
        };
        at += length;
        frames += 1;
    }
    Some((frames, None))
}

/// Send a raw request the relay is meant to turn away.
async fn raw(port: u16, request: &str) -> String {
    let Ok(mut socket) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await else {
        return "connect failed".into();
    };
    if socket.write_all(request.as_bytes()).await.is_err() {
        return "write failed".into();
    }
    let mut buf = vec![0u8; 128];
    match tokio::time::timeout(Duration::from_secs(5), socket.read(&mut buf)).await {
        Ok(Ok(n)) if n > 0 => String::from_utf8_lossy(&buf[..n])
            .lines()
            .next()
            .unwrap_or("")
            .to_string(),
        Ok(Ok(_)) => "closed with no reply".into(),
        _ => "no reply".into(),
    }
}

#[tokio::main]
async fn main() {
    // Titles the relay pulled out of the streams, in the order they arrived.
    // In the app these become `icy-title` events; here they are the evidence
    // that stripping found the blocks rather than leaving them in the audio.
    let heard: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let recorder = heard.clone();
    let on_event: relay::EventSink = Arc::new(move |event| {
        if let relay::RelayEvent::Title {
            station_url, title, ..
        } = event
        {
            recorder
                .lock()
                .unwrap()
                .push((station_url.to_string(), title.to_string()));
        }
    });

    let relay = match relay::Relay::start(on_event).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("relay would not start: {e}");
            std::process::exit(1);
        }
    };
    println!("relay listening on 127.0.0.1:{}\n", relay.port);

    let mut args: Vec<String> = std::env::args().skip(1).collect();

    // --serve: route the given stations, print the table, and stay up, so a
    // real browser can pull from the real relay. Verification wants a media
    // element on the other end, not another Rust client.
    if args.first().is_some_and(|a| a == "--serve") {
        args.remove(0);
        let hls_port = serve_hls_for_testing().await;
        write_route_table(std::io::stdout().lock(), &relay, hls_port, &args)
            .expect("could not print the relay route table");
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        }
    }
    let defaults = vec![
        // The station the whole exercise is about.
        "https://ice1.somafm.com/groovesalad-128-mp3".to_string(),
        // Chunked transfer-encoding: forwarding the socket raw would splice
        // the chunk framing into the audio, so this proves it is decoded.
        "https://icecast.radiofrance.fr/fip-midfi.mp3".to_string(),
        // A seeded control.
        "https://stream.radioparadise.com/mp3-192".to_string(),
        // A .pls the relay has to follow before it can stream anything.
        "https://somafm.com/groovesalad.pls".to_string(),
        // Must be refused rather than relayed.
        "https://stream.radiofrance.fr/franceinter/franceinter_hifi.m3u8".to_string(),
    ];
    let urls = if args.is_empty() { defaults } else { args };

    let played = check_audio_routes(&relay, &urls).await;

    // A title needs a metadata block to have gone past, which is one
    // `icy-metaint` in - 16 KB on most stations, so the 64 KB read above is
    // usually enough. A station between tracks may not have said anything
    // yet, so this reports what it heard rather than judging it.
    println!("\ntitles read out of the audio:");
    {
        let titles = heard.lock().unwrap();
        if titles.is_empty() {
            println!("  (none - no station announced one in the bytes read)");
        }
        for (url, title) in titles.iter() {
            let label = url.split('/').next_back().unwrap_or(url);
            println!("  {label}: {title}");
        }
    }

    println!("\nrefusals:");
    for (what, request) in [
        (
            "unknown token",
            "GET /s/deadbeef HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        ),
        (
            "non-hex token",
            "GET /s/../../etc HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        ),
        (
            "wrong path",
            "GET /admin HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        ),
        (
            "POST",
            "POST /s/deadbeef HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        ),
        (
            "foreign Host",
            "GET /s/deadbeef HTTP/1.1\r\nHost: evil.example\r\n\r\n",
        ),
    ] {
        println!("  {:14} -> {}", what, raw(relay.port, request).await);
    }

    println!("\n{played}/{} streamed audio", urls.len());

    hls_checks().await;
    probe_checks().await;
    facet_checks().await;
    agreement_checks().await;
}

fn write_route_table(
    mut out: impl std::io::Write,
    relay: &relay::Relay,
    hls_port: u16,
    urls: &[String],
) -> std::io::Result<()> {
    writeln!(out, "{{")?;
    writeln!(out, "  \"port\": {},", relay.port)?;
    writeln!(out, "  \"hlsPort\": {hls_port},")?;
    writeln!(out, "  \"routes\": {{")?;
    for (i, url) in urls.iter().enumerate() {
        let comma = if i + 1 == urls.len() { "" } else { "," };
        let key = serde_json::to_string(url)?;
        let route = serde_json::to_string(&relay.route(url))?;
        writeln!(out, "    {key}: {route}{comma}")?;
    }
    writeln!(out, "  }}")?;
    writeln!(out, "}}")
}

async fn check_audio_routes(relay: &relay::Relay, urls: &[String]) -> usize {
    let mut played = 0;
    for url in urls {
        let local = relay.route(url);
        let label = url.split('/').next_back().unwrap_or(url);
        match fetch(&local, 64 * 1024).await {
            Ok((head, audio)) => {
                let bytes = audio.len();
                let status = head.lines().next().unwrap_or("(no status)").trim();
                let content_type = head
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("content-type:"))
                    .unwrap_or("(no content-type)")
                    .trim();
                let verdict = if bytes > 16 * 1024 {
                    "AUDIO"
                } else {
                    "no audio"
                };
                if bytes > 16 * 1024 {
                    played += 1;
                }
                // What the strip has to guarantee: no metadata left in the
                // audio, and frames that still chain end to end.
                let intact = match mpeg_frames(&audio) {
                    _ if audio.windows(12).any(|w| w == b"StreamTitle=") => {
                        "METADATA IN THE AUDIO".to_string()
                    }
                    Some((frames, None)) => format!("{frames} frames chain"),
                    Some((frames, Some(at))) => {
                        format!("LOST SYNC after {frames} frames, at byte {at}")
                    }
                    None => "not MPEG - frames not walked".to_string(),
                };
                println!("{verdict:9} {bytes:>7} B  {status}  {content_type}  <- {label}");
                println!("{:9} {intact}", "");
            }
            Err(e) => println!("{:9} {label}: {e}", "FAILED"),
        }
    }
    played
}

/// The number on a dropdown is a promise about the list underneath it. This
/// checks the two agree - the count against the rows the search actually
/// returns - which is where Albania's "AAC+ (2)" over one station came from.
async fn agreement_checks() {
    println!("\ncounts vs. what the search returns:");
    for (label, country, codec, bitrate) in [
        ("AL / AAC+ / 128k", "AL", "AAC+", "128"),
        ("AL / any / any", "AL", "", ""),
        ("IS / MP3 / any", "IS", "MP3", ""),
        ("IS / any / 128k", "IS", "", "128"),
    ] {
        // The country facet counts all countries for the chosen format and bitrate.
        let facets = match browse::facets(browse::Query {
            country_code: country.into(),
            bitrate: bitrate.into(),
            codec: codec.into(),
            ..Default::default()
        })
        .await
        {
            Ok(facets) => facets,
            Err(e) => {
                println!("  {label:<22} facet FAILED: {e}");
                continue;
            }
        };

        let mut sq = browse::Query {
            country_code: country.into(),
            bitrate: bitrate.into(),
            codec: codec.into(),
            ..Default::default()
        };
        sq.limit = 100;
        let page = match browse::search(sq).await {
            Ok(page) => page,
            Err(e) => {
                println!("  {label:<22} search FAILED: {e}");
                continue;
            }
        };

        println!(
            "  {label:<22} {}",
            facet_comparison(&facets, &page, country)
        );
    }
}

fn facet_comparison(facets: &browse::Facets, page: &browse::Page, country: &str) -> String {
    let counted = facets
        .countries
        .iter()
        .find(|c| c.code == country)
        .map_or(0, |c| c.stations);
    let listed = u32::try_from(page.stations.len()).expect("directory page size fits u32");
    let verdict = if facets.sampled || page.has_more || page.limited {
        "SKIP (partial tally or page)"
    } else if counted == listed {
        "agree"
    } else {
        "MISMATCH"
    };
    format!("count={counted:<4} search returns={listed:<4} {verdict}")
}

/// The format and bitrate dropdowns are annotated from these counts, so they
/// have to answer for whatever else is filtering - and never for themselves.
async fn facet_checks() {
    println!("\nbrowse facets (what the format/bitrate dropdowns are built from):");

    let show = |label: &str, f: &browse::Facets| {
        let codecs: Vec<String> = f
            .codecs
            .iter()
            .map(|b| format!("{}={}", b.key, b.stations))
            .collect();
        let bitrates: Vec<String> = f
            .bitrates
            .iter()
            .map(|b| format!("{}={}", b.key, b.stations))
            .collect();
        println!("  {label}");
        println!("    formats  {}", codecs.join("  "));
        println!("    bitrates {}", bitrates.join("  "));
        println!(
            "    (tags {}, countries {}, sampled {})",
            f.tags.len(),
            f.countries.len(),
            f.sampled
        );
    };

    // Iceland: small enough that the whole country fits inside the tally limit,
    // so the counts are exact and the arithmetic below is checkable by eye.
    let build = |bitrate: &str, codec: &str| browse::Query {
        country_code: "IS".into(),
        bitrate: bitrate.into(),
        codec: codec.into(),
        ..Default::default()
    };
    for (label, query) in [
        ("country=IS, nothing else", build("", "")),
        (
            "country=IS, bitrate=128 (formats must shrink)",
            build("128", ""),
        ),
        (
            "country=IS, format=MP3 (bitrates must shrink)",
            build("", "MP3"),
        ),
    ] {
        match browse::facets(query).await {
            Ok(f) => show(label, &f),
            Err(e) => println!("  {label} FAILED: {e}"),
        }
    }
}

/// What the now-playing poll actually gets back. The third line of the display
/// is built from name / bitrate / genre, and the second from the title.
async fn probe_checks() {
    println!("\nprobe_stream (what fills the now-playing lines):");
    for url in [
        "https://ice1.somafm.com/groovesalad-128-mp3",
        "https://stream.radioparadise.com/mp3-192",
        "https://icecast.radiofrance.fr/fip-midfi.mp3",
        "https://stream0.wfmu.org/freeform-128k",
        "https://strm112.1.fm/chilloutlounge_mobile_mp3",
    ] {
        let label = url.split('/').next_back().unwrap_or(url);
        match stream::probe(url, true, false).await {
            Ok(info) => println!(
                "  {:<28} name={:<22} br={:<5} genre={:<14} title={}",
                label,
                info.name
                    .unwrap_or_else(|| "-".into())
                    .chars()
                    .take(20)
                    .collect::<String>(),
                info.bitrate.unwrap_or_else(|| "-".into()),
                info.genre
                    .unwrap_or_else(|| "-".into())
                    .chars()
                    .take(12)
                    .collect::<String>(),
                info.title.unwrap_or_else(|| "(none)".into())
            ),
            Err(e) => println!("  {label:<28} FAILED: {e}"),
        }
    }
}

/// A stand-in for the app's `awhls` custom protocol, so a browser can drive
/// the REAL hls.rs. Testing only: the app serves these over a Tauri protocol,
/// which no other process can reach, whereas this is an open loopback port
/// with permissive CORS. Never wire this into the app.
///
///   GET /open?u=<base64url station url>  -> session id
///   GET /h/<session>?u=<base64url url>[&r=<start>-<inclusive end>] -> resource
async fn serve_hls_for_testing() -> u16 {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("could not bind the HLS test listener");
    let port = listener.local_addr().unwrap().port();
    let sessions = Arc::new(hls::Hls::default());

    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let sessions = Arc::clone(&sessions);
            tokio::spawn(async move {
                serve_hls_request(&mut socket, &sessions, async |session, url, range| {
                    sessions.fetch(session, url, range).await
                })
                .await;
            });
        }
    });
    port
}

const HLS_HEAD_LIMIT: usize = 8192;
const HLS_HEAD_TIMEOUT: Duration = Duration::from_secs(5);

async fn read_request_head(
    socket: &mut (impl AsyncRead + Unpin),
    deadline: Duration,
) -> Option<String> {
    tokio::time::timeout(deadline, async {
        let mut head = Vec::with_capacity(1024);
        let mut chunk = [0; 1024];
        while head.len() < HLS_HEAD_LIMIT {
            let room = chunk.len().min(HLS_HEAD_LIMIT - head.len());
            let read = socket.read(&mut chunk[..room]).await.ok()?;
            if read == 0 {
                return None;
            }
            let scan_from = head.len().saturating_sub(3);
            head.extend_from_slice(&chunk[..read]);
            if let Some(end) = head[scan_from..].windows(4).position(|b| b == b"\r\n\r\n") {
                return Some(String::from_utf8_lossy(&head[..scan_from + end + 4]).into_owned());
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

async fn serve_hls_request(
    socket: &mut (impl AsyncRead + AsyncWrite + Unpin),
    sessions: &hls::Hls,
    fetch: impl AsyncFnOnce(&str, &str, Option<(u64, u64)>) -> Result<hls::Fetched, String>,
) {
    let Some(head) = read_request_head(socket, HLS_HEAD_TIMEOUT).await else {
        return;
    };
    let mut parts = head.lines().next().unwrap_or("").split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    let cors = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: *\r\nAccess-Control-Expose-Headers: X-Aerowave-Final\r\n";

    if method == "OPTIONS" {
        let _ = socket
            .write_all(
                format!(
                    "HTTP/1.1 204 No Content\r\n{cors}Content-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .await;
        return;
    }

    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let param = |key| {
        query
            .rsplit('&')
            .filter_map(|p| p.split_once('='))
            .find_map(|(k, v)| (k == key).then_some(v))
    };
    let url = param("u")
        .and_then(|encoded| {
            use base64::Engine;
            base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(encoded)
                .ok()
        })
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .unwrap_or_default();

    if path == "/open" {
        let body = sessions.open(&url).unwrap_or_default();
        let _ = socket
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\n{cors}Content-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
                .as_bytes(),
            )
            .await;
        return;
    }

    let session = path.trim_start_matches("/h/");
    let range = param("r").and_then(|r| {
        let (start, end) = r.split_once('-')?;
        Some((start.parse().ok()?, end.parse().ok()?))
    });
    match fetch(session, &url, range).await {
        Ok(got) => {
            let head = format!(
                "HTTP/1.1 {} OK\r\n{cors}Content-Type: {}\r\nX-Aerowave-Final: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                got.status,
                got.content_type,
                got.final_url,
                got.body.len()
            );
            let _ = socket.write_all(head.as_bytes()).await;
            let _ = socket.write_all(&got.body).await;
        }
        Err(e) => {
            eprintln!("hls test listener: {url}: {e}");
            let _ = socket
                .write_all(
                    format!("HTTP/1.1 502 Bad Gateway\r\n{cors}Content-Length: 0\r\nConnection: close\r\n\r\n")
                        .as_bytes(),
                )
                .await;
        }
    }
}

/// Exercise hls.rs directly - no transport in the way. In the app these calls
/// sit behind the `awhls` custom protocol; here they are just functions.
async fn hls_checks() {
    println!("\nHLS sub-resource fetching:");
    // Two shapes on purpose: a media playlist that lists segments directly,
    // and a master whose variants live on another host - which is the case
    // that proves origin harvesting, since the session starts trusting only
    // the station's own origin.
    for station in [
        "https://stream.radiofrance.fr/franceinter/franceinter_hifi.m3u8",
        "https://live.m6radio.quortex.io/webM89Hc99XApzgfhXNX8ASN5/grouprtl/national/short/audio-64000/index.m3u8",
    ] {
        walk(station).await;
    }

    println!("\n  refusals:");
    let sessions = hls::Hls::default();
    let station = "https://stream.radiofrance.fr/franceinter/franceinter_hifi.m3u8";
    let session = sessions.open(station).unwrap_or_default();
    let cases: Vec<(&str, String, String)> = vec![
        (
            "unknown session",
            "0000000000000000".to_string(),
            station.to_string(),
        ),
        (
            "untrusted origin",
            session.clone(),
            "https://example.com/evil.m3u8".to_string(),
        ),
        (
            "loopback target",
            session.clone(),
            "http://127.0.0.1:9/x.ts".to_string(),
        ),
        (
            "private LAN target",
            session.clone(),
            "http://192.168.1.1/x.ts".to_string(),
        ),
        (
            "file scheme",
            session.clone(),
            "file:///etc/passwd".to_string(),
        ),
        ("closed session", session.clone(), station.to_string()),
    ];
    for (what, sess, url) in cases {
        if what == "closed session" {
            sessions.close(&session);
        }
        match sessions.fetch(&sess, &url, None).await {
            Ok(got) => println!(
                "  {:20} -> ALLOWED ({} B) <-- SHOULD NOT HAPPEN",
                what,
                got.body.len()
            ),
            Err(e) => println!("  {what:20} -> refused: {e}"),
        }
    }
}

fn host_of(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default()
}

/// Follow a station the way hls.js would: playlist, then variant if it is a
/// master, then one real segment.
async fn walk(station: &str) {
    let sessions = hls::Hls::default();
    let label = host_of(station);
    println!("\n  {label}");
    let Some(session) = sessions.open(station) else {
        println!("    could not open a session");
        return;
    };

    let mut url = station.to_string();
    for hop in 0..3 {
        let got = match sessions.fetch(&session, &url, None).await {
            Ok(got) => got,
            Err(e) => {
                println!("    FAILED at hop {hop}: {e}");
                return;
            }
        };
        let cross = if host_of(&url) == label {
            ""
        } else {
            "  CROSS-HOST"
        };
        let text = String::from_utf8_lossy(&got.body).to_string();

        if !text.starts_with("#EXTM3U") {
            let kind = if got.body.first() == Some(&0x47) {
                "MPEG-TS"
            } else if got.body.starts_with(b"ID3") {
                "ID3 + elementary AAC"
            } else {
                "unrecognised"
            };
            println!(
                "    segment   {} {:>7} B  {:<28} {}{}",
                got.status,
                got.body.len(),
                got.content_type,
                kind,
                cross
            );
            return;
        }

        let master = text.contains("#EXT-X-STREAM-INF");
        println!(
            "    {:<9} {} {:>7} B  {:<28} {}{}",
            if master { "master" } else { "media" },
            got.status,
            got.body.len(),
            got.content_type,
            if master { "variants" } else { "segments" },
            cross
        );

        let Ok(base) = reqwest::Url::parse(&got.final_url) else {
            return;
        };
        let next = text
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with('#'))
            .and_then(|l| base.join(l).ok());
        if let Some(next) = next {
            url = next.to_string();
        } else {
            println!("    (nothing to follow)");
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn route_table_round_trips_station_arguments_and_keeps_ordinary_keys() {
        let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
        let urls = [
            String::from("https://station.test/live"),
            String::from(r#"https://station.test/live?title=a"b\c"#),
        ];
        for stations in [&urls[..], &[]] {
            let mut output = Vec::new();
            write_route_table(&mut output, &relay, 4321, stations).unwrap();

            let table: serde_json::Value = serde_json::from_slice(&output).unwrap();
            assert_eq!(table["port"], relay.port);
            assert_eq!(table["hlsPort"], 4321);
            assert_eq!(table["routes"].as_object().unwrap().len(), stations.len());
            for station in stations {
                assert_eq!(table["routes"][station], relay.route(station));
            }
        }
    }

    async fn hls_exchange(
        request: &str,
        sessions: &hls::Hls,
        fetch: impl AsyncFnOnce(&str, &str, Option<(u64, u64)>) -> Result<hls::Fetched, String>,
    ) -> String {
        let (mut client, mut server) = tokio::io::duplex(8192);
        let ((), response) = tokio::join!(
            async move { serve_hls_request(&mut server, sessions, fetch).await },
            async {
                client.write_all(request.as_bytes()).await.unwrap();
                let mut response = String::new();
                client.read_to_string(&mut response).await.unwrap();
                response
            },
        );
        response
    }

    #[tokio::test]
    async fn hls_bridge_forwards_inclusive_ranges_and_preserves_full_fetches() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let source = format!("http://station.test:{}/piece.aac", addr.port());
        let upstream = tokio::spawn(async move {
            let mut observed = Vec::new();
            for _ in 0..4 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let head = read_request_head(&mut socket, Duration::from_secs(2))
                    .await
                    .unwrap();
                assert!(head.starts_with("GET /piece.aac HTTP/1.1\r\n"));
                let range = head.lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("range").then(|| value.trim())
                });
                let (status, body) = match range {
                    Some("bytes=1-2") => ("206 Partial Content", "12"),
                    Some("bytes=4-5") => ("206 Partial Content", "45"),
                    None => ("200 OK", "0123456789"),
                    _ => panic!("unexpected upstream Range header: {range:?}"),
                };
                observed.push(range.map(str::to_owned));
                socket.write_all(format!(
                    "HTTP/1.1 {status}\r\nContent-Type: audio/aac\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ).as_bytes()).await.unwrap();
            }
            observed
        });
        let client = hls::client_builder()
            .resolve("station.test", addr)
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let sessions = hls::Hls::default();
        let session = sessions.open(&source).unwrap();
        let encoded = URL_SAFE_NO_PAD.encode(&source);
        for (query, status, body) in [
            ("&r=1-2", "206", "12"),
            ("&r=4-5", "206", "45"),
            ("", "200", "0123456789"),
            ("&r=invalid", "200", "0123456789"),
        ] {
            let request = format!("GET /h/{session}?u={encoded}{query} HTTP/1.1\r\n\r\n");
            let response = hls_exchange(&request, &sessions, async |session, url, range| {
                sessions
                    .fetch_with_client(&client, session, url, range)
                    .await
            })
            .await;
            let (head, response_body) = response.split_once("\r\n\r\n").unwrap();
            assert!(head.starts_with(&format!("HTTP/1.1 {status} ")), "{head}");
            assert!(head.contains("\r\nContent-Type: audio/aac\r\n"));
            assert!(head.contains(&format!("\r\nX-Aerowave-Final: {source}\r\n")));
            assert!(head.contains(&format!("\r\nContent-Length: {}\r\n", body.len())));
            assert_eq!(response_body, body);
        }
        assert_eq!(
            upstream.await.unwrap(),
            [
                Some("bytes=1-2".into()),
                Some("bytes=4-5".into()),
                None,
                None
            ]
        );
    }

    #[tokio::test]
    async fn hls_bridge_opens_a_session_after_the_complete_request_in_any_split() {
        let sessions = hls::Hls::default();
        let url = URL_SAFE_NO_PAD.encode("https://station.test/playlist.m3u8");
        let prefix = "GET /open?u=";
        let request = format!("{prefix}{url} HTTP/1.1\r\nHost: localhost\r\n\r\n");
        for split in [prefix.len(), request.len() - 2, request.len()] {
            let (mut client, mut server) = tokio::io::duplex(8192);
            client
                .write_all(&request.as_bytes()[..split])
                .await
                .unwrap();
            {
                let mut serve = std::pin::pin!(serve_hls_request(
                    &mut server,
                    &sessions,
                    async |_, _, _| panic!("opening a session must not fetch"),
                ));
                if split < request.len() {
                    assert!(futures_util::poll!(serve.as_mut()).is_pending());
                    client
                        .write_all(&request.as_bytes()[split..])
                        .await
                        .unwrap();
                }
                serve.await;
            }
            drop(server);
            let mut response = String::new();
            client.read_to_string(&mut response).await.unwrap();
            let (head, session) = response.split_once("\r\n\r\n").unwrap();
            assert!(head.starts_with("HTTP/1.1 200 OK"));
            assert!(!session.is_empty());
        }
    }

    #[tokio::test]
    async fn hls_request_head_rejects_incomplete_oversized_and_stalled_reads() {
        let deadline = Duration::from_secs(1);
        let (mut writer, mut reader) = tokio::io::duplex(HLS_HEAD_LIMIT + 4);
        writer.write_all(b"GET /open?u=").await.unwrap();
        writer.shutdown().await.unwrap();
        assert!(read_request_head(&mut reader, deadline).await.is_none());

        for (size, accepted) in [(HLS_HEAD_LIMIT, true), (HLS_HEAD_LIMIT + 1, false)] {
            let (mut writer, mut reader) = tokio::io::duplex(HLS_HEAD_LIMIT + 4);
            let mut head = vec![b'x'; size - 4];
            head.extend_from_slice(b"\r\n\r\n");
            writer.write_all(&head).await.unwrap();
            assert_eq!(
                read_request_head(&mut reader, deadline).await.is_some(),
                accepted
            );
        }

        let (mut writer, mut reader) = tokio::io::duplex(32);
        writer.write_all(b"GET /open?u=").await.unwrap();
        assert!(read_request_head(&mut reader, Duration::from_millis(20))
            .await
            .is_none());
    }

    #[tokio::test]
    async fn facet_comparison_requires_complete_inputs_and_still_reports_real_mismatches() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let discovery = format!("{origin}/json/servers");
        let directory = browse::DirectoryClient::with_endpoints(
            discovery,
            "good.example",
            "example",
            Arc::new(move |_| origin.clone()),
        )
        .unwrap();
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let head = read_request_head(&mut socket, Duration::from_secs(2))
                    .await
                    .unwrap();
                let target = head.split_whitespace().nth(1).unwrap();
                let url = reqwest::Url::parse(&format!("http://fixture.test{target}")).unwrap();
                let body = if url.path() == "/json/servers" {
                    String::from(r#"[{"name":"good.example"}]"#)
                } else {
                    assert!(url.path().ends_with("/stations/search"), "{url}");
                    let query: std::collections::HashMap<_, _> = url.query_pairs().collect();
                    let country = query["countrycode"].as_ref();
                    let limit = query["limit"].parse::<usize>().unwrap();
                    let count = if country == "IS" { 101 } else { 3 };
                    let rows: Vec<_> = (0..limit.min(count))
                        .map(|i| {
                            serde_json::json!({
                                "name": format!("Station {i}"),
                                "url": format!("https://stations.test/{i}"),
                                "countrycode": country,
                                "country": country,
                                "codec": "MP3",
                            })
                        })
                        .collect();
                    serde_json::to_string(&rows).unwrap()
                };
                socket.write_all(format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ).as_bytes()).await.unwrap();
            }
        });

        for (country, count, listed, verdict) in [
            ("IS", 101, 100, "SKIP (partial tally or page)"),
            ("AL", 3, 3, "agree"),
        ] {
            let query = || browse::Query {
                country_code: country.into(),
                limit: 100,
                ..Default::default()
            };
            let (mut facets, mut page) = tokio::time::timeout(Duration::from_secs(5), async {
                tokio::try_join!(
                    browse::facets_with(&directory, query()),
                    browse::search_with(&directory, query())
                )
            })
            .await
            .expect("local directory fixture timed out")
            .unwrap();
            assert_eq!(
                facet_comparison(&facets, &page, country),
                format!("count={count:<4} search returns={listed:<4} {verdict}")
            );
            if country == "AL" {
                facets.countries[0].stations += 1;
                assert!(facet_comparison(&facets, &page, country).ends_with("MISMATCH"));
                page.limited = true;
                assert!(facet_comparison(&facets, &page, country).contains("SKIP"));
                page.limited = false;
                facets.sampled = true;
                assert!(facet_comparison(&facets, &page, country).contains("SKIP"));
            }
        }
        server.abort();
    }
}
