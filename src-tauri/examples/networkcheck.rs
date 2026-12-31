//! Local regression fixtures for the production stream, relay and HLS paths.
//! Run with `cargo run -p aerowave-fixtures --example networkcheck`; no app or
//! user settings open.

#![allow(dead_code)]

#[path = "../src/hls.rs"]
mod hls;
#[path = "../src/relay.rs"]
mod relay;
#[path = "../src/stream.rs"]
mod stream;

use std::fmt::Write as _;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

async fn request(socket: &mut TcpStream) -> String {
    let mut head = Vec::new();
    while aerowave_core::icy::head_end(&head).is_none() {
        let mut buf = [0; 2048];
        let read = socket.read(&mut buf).await.unwrap();
        assert!(read > 0 && head.len() < 8192);
        head.extend_from_slice(&buf[..read]);
    }
    String::from_utf8(head).unwrap()
}

async fn icy_fixture(
    body: Vec<u8>,
    interval: Option<usize>,
    stall_head: bool,
    stall_body: bool,
) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let body = body.clone();
            tokio::spawn(async move {
                let head = request(&mut socket).await.to_ascii_lowercase();
                assert!(head.contains(&format!("user-agent: {}", stream::UA.to_ascii_lowercase())));
                assert!(head.contains("icy-metadata: 1"));
                let mut reply = "ICY 200 OK\r\nContent-Type: audio/mpeg\r\n".to_string();
                if let Some(interval) = interval {
                    write!(reply, "icy-metaint: {interval}\r\n")
                        .expect("write into relay fixture response");
                }
                if !stall_head {
                    reply.push_str("\r\n");
                }
                if socket.write_all(reply.as_bytes()).await.is_err() {
                    return;
                }
                if !stall_head && socket.write_all(&body).await.is_err() {
                    return;
                }
                if stall_head {
                    loop {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        if socket.write_all(b"x").await.is_err() {
                            break;
                        }
                    }
                } else if stall_body {
                    let mut buf = [0; 16];
                    while matches!(socket.read(&mut buf).await, Ok(n) if n > 0) {}
                }
            });
        }
    });
    format!("http://127.0.0.1:{port}/stream")
}

fn vorbis_comments(fields: &[&str]) -> Vec<u8> {
    let vendor = b"Aerowave network fixture";
    let mut out = Vec::new();
    out.extend_from_slice(
        &u32::try_from(vendor.len())
            .expect("comment fixture length fits u32")
            .to_le_bytes(),
    );
    out.extend_from_slice(vendor);
    out.extend_from_slice(
        &u32::try_from(fields.len())
            .expect("comment fixture length fits u32")
            .to_le_bytes(),
    );
    for field in fields {
        out.extend_from_slice(
            &u32::try_from(field.len())
                .expect("comment fixture length fits u32")
                .to_le_bytes(),
        );
        out.extend_from_slice(field.as_bytes());
    }
    out
}

fn opus_tags_page(serial: u32, fields: &[&str]) -> Vec<u8> {
    let mut packet = b"OpusTags".to_vec();
    packet.extend(vorbis_comments(fields));
    let mut laces = vec![255; packet.len() / 255];
    laces.push(u8::try_from(packet.len() % 255).expect("Ogg lace remainder fits u8"));
    let mut page = vec![0; 27];
    page[..4].copy_from_slice(b"OggS");
    page[5] = 2;
    page[14..18].copy_from_slice(&serial.to_le_bytes());
    page[26] = u8::try_from(laces.len()).expect("fixture has at most 255 laces");
    page.extend(laces);
    page.extend(packet);
    page
}

async fn http_stream_fixture(content_type: &'static str, body: Vec<u8>) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let body = body.clone();
            tokio::spawn(async move {
                let head = request(&mut socket).await.to_ascii_lowercase();
                assert!(head.contains("icy-metadata: 1"));
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
            });
        }
    });
    format!("http://127.0.0.1:{port}/stream")
}

async fn raw_icy_stream_fixture(host: &str, content_type: &'static str, body: Vec<u8>) -> String {
    let listener = TcpListener::bind((host, 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let body = body.clone();
            tokio::spawn(async move {
                let head = request(&mut socket).await.to_ascii_lowercase();
                assert!(head.contains(&format!("user-agent: {}", stream::UA.to_ascii_lowercase())));
                assert!(head.contains("icy-metadata: 1"));
                assert!(head.lines().any(|line| line == format!("host: {address}")));
                let response = format!("ICY 200 OK\r\nContent-Type: {content_type}\r\n\r\n");
                socket.write_all(response.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
            });
        }
    });
    format!("http://{address}/stream")
}

async fn raw_icy_refuses_non_audio() {
    let source = raw_icy_stream_fixture(
        "127.0.0.1",
        "text/html; charset=utf-8",
        b"<html>The station is unavailable</html>".to_vec(),
    )
    .await;
    let probe = stream::probe(&source, false, false).await;
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let response = reqwest::get(relay.route(&source)).await.unwrap();
    assert!(
        probe.is_err() && response.status() == 502,
        "raw ICY HTML must fail the probe and relay: probe={probe:?}, relay={}",
        response.status()
    );
    let reason = probe.unwrap_err();
    assert!(
        reason.contains("text/html") && reason.contains("not audio"),
        "{reason}"
    );
    assert!(response.bytes().await.unwrap().is_empty());
    println!("PASS: raw ICY HTML is rejected by probes and the relay with the non-audio reason");
}

async fn raw_icy_ip_literals() {
    for host in ["127.0.0.1", "::1"] {
        let source = raw_icy_stream_fixture(host, "audio/mpeg", b"fixture audio".to_vec()).await;
        let info = stream::probe(&source, false, false)
            .await
            .unwrap_or_else(|error| panic!("raw ICY probe of {source} failed: {error}"));
        assert_eq!(info.url, source);
        assert_eq!(info.content_type.as_deref(), Some("audio/mpeg"));
        let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
        let response = reqwest::get(relay.route(&source)).await.unwrap();
        assert!(
            response.status().is_success(),
            "{source}: {}",
            response.status()
        );
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"fixture audio");
    }
    println!("PASS: raw ICY IPv4 and IPv6 literals reach probes and relay playback with valid Host headers");
}

async fn native_container_metadata() {
    let mut body = opus_tags_page(1, &["ARTIST=Fixture Artist", "TITLE=Native One"]);
    body.extend(opus_tags_page(2, &["TITLE="]));
    let source = http_stream_fixture("application/ogg", body.clone()).await;

    let info = stream::probe(&source, true, false).await.unwrap();
    assert_eq!(info.title.as_deref(), Some("Fixture Artist — Native One"));

    let heard = Arc::new(Mutex::new(Vec::new()));
    let sink = heard.clone();
    let relay = relay::Relay::start(Arc::new(move |event| {
        if let relay::RelayEvent::Title { title, .. } = event {
            sink.lock().unwrap().push(title.to_string());
        }
    }))
    .await
    .unwrap();
    let response = reqwest::get(relay.route(&source)).await.unwrap();
    assert!(response.status().is_success());
    assert_eq!(response.bytes().await.unwrap().as_ref(), body);
    assert_eq!(*heard.lock().unwrap(), ["Fixture Artist — Native One", ""]);
    println!("PASS: native Ogg tags reach probes and the relay, chained clears included, without changing container bytes");
}

async fn xml_icy_titles() {
    let xml = concat!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><RadioInfo><Table>",
        "<DB_DALET_ARTIST_NAME>UB40 &amp; Chrissie Hynde</DB_DALET_ARTIST_NAME>",
        "<DB_DALET_TITLE_NAME>Breakfast In Bed PRETENDERS</DB_DALET_TITLE_NAME>",
        "<DB_LEAD_ARTIST_NAME>UB40</DB_LEAD_ARTIST_NAME>",
        "<DB_SONG_NAME>Breakfast in Bed</DB_SONG_NAME></Table>",
        "<Table1><NAME>Chrissie Hynde</NAME></Table1></RadioInfo>"
    );
    let mut body = Vec::new();
    for title in [xml, ""] {
        body.extend([b'a'; 16]);
        let mut metadata = format!("StreamTitle='{title}';").into_bytes();
        metadata.resize(metadata.len().div_ceil(16) * 16, 0);
        body.push(u8::try_from(metadata.len() / 16).expect("ICY metadata block length fits u8"));
        body.extend(metadata);
    }
    let source = icy_fixture(body, Some(16), false, false).await;
    let expected = "UB40 & Chrissie Hynde — Breakfast in Bed";
    let info = stream::probe(&source, true, false).await.unwrap();
    assert_eq!(info.title.as_deref(), Some(expected));

    let heard = Arc::new(Mutex::new(Vec::new()));
    let sink = heard.clone();
    let relay = relay::Relay::start(Arc::new(move |event| {
        if let relay::RelayEvent::Title { title, .. } = event {
            sink.lock().unwrap().push(title.to_string());
        }
    }))
    .await
    .unwrap();
    let response = reqwest::get(relay.route(&source)).await.unwrap();
    assert!(response.status().is_success());
    assert_eq!(response.bytes().await.unwrap().as_ref(), &[b'a'; 32]);
    assert_eq!(*heard.lock().unwrap(), [expected, ""]);
    println!("PASS: ICY RadioInfo XML becomes artist and song in both probes and relay events, with clears and audio bytes preserved");
}

async fn wrapped_icy_fixture() -> (String, String) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let head = request(&mut socket).await;
                let path = head.split_whitespace().nth(1).unwrap_or("/");
                match path {
                    "/list.m3u" => {
                        let body = format!("http://127.0.0.1:{port}/redirect\n");
                        socket
                            .write_all(
                                format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: audio/x-mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                    body.len()
                                )
                                .as_bytes(),
                            )
                            .await
                            .unwrap();
                    }
                    "/redirect" => {
                        socket
                            .write_all(
                                format!(
                                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/live\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                )
                                .as_bytes(),
                            )
                            .await
                            .unwrap();
                    }
                    "/live" => {
                        assert!(head.to_ascii_lowercase().contains("icy-metadata: 1"));
                        let mut block = b"StreamTitle='Wrapped v1';".to_vec();
                        block.resize(32, 0);
                        let mut body = vec![b'a'; 16];
                        body.push(2);
                        body.extend(block);
                        for _ in 0..4 {
                            body.extend(vec![b'b'; 16]);
                            body.push(0);
                        }
                        socket
                            .write_all(
                                b"ICY 200 OK\r\nContent-Type: audio/mpeg\r\nicy-metaint: 16\r\nicy-name: Wrapped fixture\r\n\r\n",
                            )
                            .await
                            .unwrap();
                        socket.write_all(&body).await.unwrap();
                    }
                    _ => panic!("unexpected fixture path: {path}"),
                }
            });
        }
    });
    (
        format!("http://127.0.0.1:{port}/list.m3u"),
        format!("http://127.0.0.1:{port}/redirect"),
    )
}

async fn wrapped_icy_fallback() {
    let (playlist, redirect) = wrapped_icy_fixture().await;
    let endpoint = redirect.replace("/redirect", "/live");
    for source in [playlist, redirect] {
        let info = stream::probe(&source, true, false).await.unwrap();
        assert_eq!(info.url, endpoint);
        assert_eq!(info.title.as_deref(), Some("Wrapped v1"));
        assert_eq!(info.name.as_deref(), Some("Wrapped fixture"));

        let heard = Arc::new(Mutex::new(Vec::new()));
        let sink = heard.clone();
        let relay = relay::Relay::start(Arc::new(move |event| {
            if let relay::RelayEvent::Title { title, .. } = event {
                sink.lock().unwrap().push(title.to_string());
            }
        }))
        .await
        .unwrap();
        let response = reqwest::get(relay.route(&source)).await.unwrap();
        assert!(response.status().is_success());
        let audio = response.bytes().await.unwrap();
        assert_eq!(audio.len(), 80);
        assert!(audio[..16].iter().all(|byte| *byte == b'a'));
        assert!(audio[16..].iter().all(|byte| *byte == b'b'));
        assert_eq!(*heard.lock().unwrap(), ["Wrapped v1"]);
    }
    println!("PASS: playlist and HTTP redirect wrappers fall through to their Shoutcast-v1 endpoint for probes and relay playback");
}

async fn authenticated_station() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let other = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let other_addr = other.local_addr().unwrap();
    let target = tokio::spawn(async move {
        let (mut socket, _) = other.accept().await.unwrap();
        let head = request(&mut socket).await;
        assert!(!head.to_ascii_lowercase().contains("authorization:"));
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: 4\r\nConnection: close\r\n\r\nsong").await.unwrap();
    });
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let head = request(&mut socket).await;
            let authorized = head.lines().any(|line| {
                line.split_once(':').is_some_and(|(name, value)| {
                    name.eq_ignore_ascii_case("authorization") && value.trim() == "Basic dTpwQHNz"
                })
            });
            let path = head.split_whitespace().nth(1).unwrap();
            let answer = if authorized {
                match path {
                    "/redirect" => format!("HTTP/1.1 302 Found\r\nLocation: http://{addr}/list.m3u\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    "/list.m3u" => "HTTP/1.1 200 OK\r\nContent-Type: audio/x-mpegurl\r\nContent-Length: 5\r\nConnection: close\r\n\r\n/song".to_string(),
                    "/song" => "HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: 4\r\nConnection: close\r\n\r\nsong".to_string(),
                    "/icy" => "ICY 200 OK\r\nContent-Type: audio/mpeg\r\n\r\nsong".to_string(),
                    "/other" => format!("HTTP/1.1 302 Found\r\nLocation: http://{other_addr}/song\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    "/error" => "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
                    path => panic!("unexpected path {path}"),
                }
            } else {
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_string()
            };
            socket.write_all(answer.as_bytes()).await.unwrap();
        }
    });
    let base = format!("http://u:p%40ss@{addr}");
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    for path in ["/redirect", "/icy"] {
        let info = stream::probe(&format!("{base}{path}"), false, false)
            .await
            .unwrap();
        let final_path = if path == "/redirect" { "/song" } else { path };
        assert_eq!(info.url, format!("{base}{final_path}"));
        let response = reqwest::get(relay.route(&info.url)).await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"song");
    }
    let other = stream::probe(&format!("{base}/other"), false, false)
        .await
        .unwrap();
    assert_eq!(other.url, format!("http://{other_addr}/song"));
    target.await.unwrap();
    let error = stream::probe(&format!("{base}/error"), false, false)
        .await
        .unwrap_err();
    assert!(error.contains("403 Forbidden"));
    assert!(!error.contains("u:p%40ss"));
    println!("PASS: station authorization survives same-origin redirects, playlists and ICY, and stays off cross-origin requests");
}

async fn large_interval() {
    let interval = 512 * 1024 + 1;
    let mut body = vec![b'a'; interval];
    let mut metadata = b"StreamTitle='Large interval';".to_vec();
    metadata.resize(32, 0);
    body.push(2);
    body.extend(metadata);
    body.extend(vec![b'b'; 4096]);
    let source = icy_fixture(body, Some(interval), false, false).await;
    let heard = Arc::new(Mutex::new(Vec::new()));
    let sink = heard.clone();
    let relay = relay::Relay::start(Arc::new(move |event| {
        if let relay::RelayEvent::Title { title, .. } = event {
            sink.lock().unwrap().push(title.to_string());
        }
    }))
    .await
    .unwrap();
    let response = reqwest::get(relay.route(&source)).await.unwrap();
    assert!(response.status().is_success());
    let audio = response.bytes().await.unwrap();
    assert_eq!(audio.len(), interval + 4096);
    assert!(audio[..interval].iter().all(|b| *b == b'a'));
    assert!(audio[interval..].iter().all(|b| *b == b'b'));
    assert_eq!(*heard.lock().unwrap(), ["Large interval"]);
    println!("PASS: raw ICY relay strips a metadata interval above 512 KiB");
}

async fn raw_idle_deadline() {
    let source = icy_fixture(b"audio".to_vec(), None, false, true).await;
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let started = Instant::now();
    let audio = tokio::time::timeout(Duration::from_secs(35), async {
        reqwest::get(relay.route(&source))
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
    })
    .await
    .expect("the raw relay never closed its stalled response");
    assert_eq!(audio.as_ref(), b"audio");
    assert!(started.elapsed() >= Duration::from_secs(29));
    println!("PASS: raw ICY inactivity closes the downstream response after 30 seconds");
}

async fn raw_head_deadline() {
    let source = icy_fixture(Vec::new(), None, true, false).await;
    let started = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(11),
        stream::open_for_relay(&source, &[]),
    )
    .await
    .expect("a partial raw ICY head never timed out");
    assert!(result.is_err());
    assert!(started.elapsed() >= Duration::from_secs(7));
    println!("PASS: a trickling raw ICY response head expires after 8 seconds");
}

async fn guarded_redirects() {
    use reqwest::dns::Resolve;

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let paths = Arc::new(Mutex::new(Vec::new()));
    let seen = paths.clone();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let seen = seen.clone();
            tokio::spawn(async move {
                let head = request(&mut socket).await;
                let path = head.split_whitespace().nth(1).unwrap();
                seen.lock().unwrap().push(path.to_string());
                let target = match path {
                    "/private" => format!("http://127.0.0.1:{}/forbidden", addr.port()),
                    "/ipv6" => "http://[::1]/forbidden".to_string(),
                    "/localname" => format!("http://localhost:{}/forbidden", addr.port()),
                    "/chain" => format!("http://cdn.test:{}/private", addr.port()),
                    "/public" => format!("http://cdn.test:{}/audio", addr.port()),
                    "/loop" => format!("http://station.test:{}/loop", addr.port()),
                    "/audio" => {
                        assert!(head.to_ascii_lowercase().contains("range: bytes=2-4"));
                        socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Type: audio/aac\r\nContent-Length: 3\r\nConnection: close\r\n\r\ncde").await.unwrap();
                        return;
                    }
                    other => panic!("a forbidden destination received a request: {other}"),
                };
                socket.write_all(format!("HTTP/1.1 302 Found\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
            });
        }
    });
    // Only this fixture replaces DNS for two public-looking names, allowing
    // the real redirect policy to run entirely on a local server. Production
    // uses PublicDns without any address overrides.
    let client = hls::client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .resolve("station.test", addr)
        .resolve("cdn.test", addr)
        .build()
        .unwrap();
    for path in ["private", "ipv6", "localname", "chain", "loop"] {
        let result = stream::fetch_once(
            &client,
            &format!("http://station.test:{}/{path}", addr.port()),
            None,
            1024,
        )
        .await;
        assert!(result.is_err(), "redirect {path} was allowed");
    }
    let got = stream::fetch_once(
        &client,
        &format!("http://station.test:{}/public", addr.port()),
        Some((2, 4)),
        3,
    )
    .await
    .unwrap();
    assert_eq!(got.status, 206);
    assert_eq!(got.content_type, "audio/aac");
    assert_eq!(got.body, b"cde");
    assert!(got.final_url.contains("cdn.test"));
    assert!(!paths
        .lock()
        .unwrap()
        .iter()
        .any(|path| path == "/forbidden"));
    let result = hls::PublicDns.resolve("localhost".parse().unwrap()).await;
    assert!(result.is_err(), "private DNS answers were admitted");
    for url in [
        "http://127.0.0.1/audio",
        "http://[::1]/audio",
        "http://localhost/audio",
    ] {
        let sessions = hls::Hls::default();
        let id = sessions.open(url).unwrap();
        assert!(sessions.fetch(&id, url, None).await.is_err());
        sessions.close(&id);
    }
    println!("PASS: initial private targets, private redirects, chained redirects and private DNS are blocked; public cross-host redirects preserve byte ranges");
}

#[cfg(target_os = "linux")]
async fn local_files() {
    let fixture_dir =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/network-fixtures");
    std::fs::create_dir_all(&fixture_dir).unwrap();
    let path = fixture_dir.join("relay-bytes.wav");
    let bytes: Vec<u8> = (0u8..251).cycle().take(256 * 1024).collect();
    std::fs::write(&path, &bytes).unwrap();
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let url = relay.route_file(&path).unwrap();
    assert!(!url.contains("wav") && !url.contains("relay-bytes"));
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client.get(&url).send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["content-type"], "audio/wav");
    assert_eq!(response.headers()["accept-ranges"], "bytes");
    assert_eq!(
        response.headers()["content-length"],
        bytes.len().to_string()
    );
    assert_eq!(response.bytes().await.unwrap().as_ref(), &bytes);
    let first = client.get(&url).header("Range", "bytes=2-70000").send();
    let second = client.get(&url).header("Range", "bytes=-3").send();
    let (first, second) = tokio::join!(first, second);
    let first = first.unwrap();
    let second = second.unwrap();
    assert_eq!(first.status(), 206);
    assert_eq!(
        first.headers()["content-range"],
        format!("bytes 2-70000/{}", bytes.len())
    );
    let (first, second) = tokio::join!(first.bytes(), second.bytes());
    assert_eq!(first.unwrap().as_ref(), &bytes[2..=70000]);
    assert_eq!(second.unwrap().as_ref(), &bytes[bytes.len() - 3..]);
    let response = client
        .get(&url)
        .header("Range", "bytes=262144-")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 416);
    assert_eq!(response.headers()["content-range"], "bytes */262144");
    assert!(response.bytes().await.unwrap().is_empty());
    assert_eq!(
        client
            .get(&url)
            .header("Host", "attacker.test")
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(client.post(&url).send().await.unwrap().status(), 400);
    let base = format!("http://127.0.0.1:{}", relay.port);
    assert_eq!(
        client
            .get(format!("{base}/f/%2Fhome%2Fsecret.wav"))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        client
            .get(format!("{base}/f/00000000000000000000000000000000"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    for _ in 0..32 {
        relay.route_file(&path).unwrap();
    }
    assert_eq!(client.get(&url).send().await.unwrap().status(), 404);
    println!("PASS: local file relay streams full files and concurrent ranges, returns 416, conceals paths, rejects foreign hosts/methods/tokens, and bounds retained handles");
}

#[tokio::test]
async fn playlists_reach_a_working_alternate_and_keep_redirected_audio_bytes() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let request = request(&mut socket).await;
                let path = request.split_whitespace().nth(1).unwrap();
                let (mime, body) = match path {
                    "/list.pls" => ("audio/x-scpls", "[playlist]\nFile1=/gone\nFile2=/error-page\nFile3=song\n"),
                    "/list.m3u" => ("audio/x-mpegurl", "#EXTM3U\n/gone\n/error-page\nsong\n"),
                    "/list.asx" => ("video/x-ms-asx", "<ASX><ENTRY><REF HREF='/gone'/><REF HREF='/error-page'/><REF HREF='song'/></ENTRY></ASX>"),
                    "/gone" => {
                        socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                        return;
                    }
                    "/live.m3u8" | "/audio.m3u8" | "/redirect.pls" => {
                        let location = match path {
                            "/live.m3u8" => "/manifest",
                            "/redirect.pls" => "/pls",
                            _ => "/untyped",
                        };
                        let response = format!("HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        socket.write_all(response.as_bytes()).await.unwrap();
                        return;
                    }
                    "/manifest" => ("application/octet-stream", "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nsegment.ts\n"),
                    "/m3u" => ("application/octet-stream", "\u{feff}#EXTM3U\r\nsong\r\n"),
                    "/pls" => ("text/plain; charset=utf-8", "[Playlist]\nFile1=song\n"),
                    "/asx" => ("text/plain", "<?xml version=\"1.0\"?>\n<ASX><ENTRY><REF HREF='song'/></ENTRY></ASX>"),
                    "/bare-m3u" => {
                        let body = format!("http://{addr}/song");
                        let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        socket.write_all(response.as_bytes()).await.unwrap();
                        return;
                    }
                    "/long-prefix" => {
                        let body = format!("{:1024}#EXTM3U\nsong\n", "");
                        let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        socket.write_all(response.as_bytes()).await.unwrap();
                        return;
                    }
                    "/untyped" => ("application/octet-stream", "#EXTbinary payload"),
                    "/error-page" => ("text/html", "<html>Station offline</html>"),
                    "/song" => ("audio/mpeg", "song"),
                    _ => panic!("Unexpected fixture path {path}"),
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            });
        }
    });
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let base = format!("http://{addr}");
    for playlist in [
        "list.pls",
        "list.m3u",
        "list.asx",
        "m3u",
        "pls",
        "asx",
        "bare-m3u",
        "redirect.pls",
    ] {
        let url = format!("{base}/{playlist}");
        let info = stream::probe(&url, false, false).await.unwrap();
        assert_eq!(info.url, format!("{base}/song"));
        let response = reqwest::get(relay.route(&url)).await.unwrap();
        assert!(response.status().is_success());
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"song");
    }
    for playlist in ["live.m3u8", "manifest"] {
        let url = format!("{base}/{playlist}");
        let hls = stream::probe(&url, false, false).await.unwrap();
        assert!(hls.hls);
        assert_eq!(hls.url, format!("{base}/manifest"));
        assert_eq!(reqwest::get(relay.route(&url)).await.unwrap().status(), 502);
    }

    for source in ["audio.m3u8", "untyped"] {
        let audio = format!("{base}/{source}");
        assert!(!stream::probe(&audio, false, false).await.unwrap().hls);
        let response = reqwest::get(relay.route(&audio)).await.unwrap();
        assert!(response.status().is_success());
        assert_eq!(
            response.bytes().await.unwrap().as_ref(),
            b"#EXTbinary payload"
        );
    }
    let audio = format!("{base}/long-prefix");
    let response = reqwest::get(relay.route(&audio)).await.unwrap();
    assert!(response.status().is_success());
    assert_eq!(
        response.text().await.unwrap(),
        format!("{:1024}#EXTM3U\nsong\n", ""),
    );
    server.abort();
}

#[tokio::test]
async fn ordinary_playlists_keep_comments_bases_and_character_encoding() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let head = request(&mut socket).await;
            let path = head.split_whitespace().nth(1).unwrap();
            let (mime, body) = match path {
                "/commented" => (
                    "text/plain",
                    format!("# Station stream\r\n# Backup below\nhttp://{addr}/song").into_bytes(),
                ),
                "/station.asx" => (
                    "video/x-ms-asx",
                    b"<ASX><BASE HREF='/mounts'/><ENTRY><REF HREF='song'/></ENTRY></ASX>".to_vec(),
                ),
                "/legacy" => (
                    "text/plain; charset=windows-1252",
                    b"#EXTM3U\n/caf\xe9\x92s\n".to_vec(),
                ),
                "/station.m3u8" => (
                    "text/plain; charset=windows-1252",
                    "#EXTM3U\n/café’s\n".as_bytes().to_vec(),
                ),
                "/song" | "/mounts/song" | "/caf%C3%A9%E2%80%99s" => {
                    ("audio/mpeg", b"song".to_vec())
                }
                _ => {
                    socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                    continue;
                }
            };
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
        }
    });
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    for (wrapper, mount) in [
        ("/commented", "/song"),
        ("/station.asx", "/mounts/song"),
        ("/legacy", "/caf%C3%A9%E2%80%99s"),
        ("/station.m3u8", "/caf%C3%A9%E2%80%99s"),
    ] {
        let station = format!("http://{addr}{wrapper}");
        let stream::PreparedStation {
            info,
            relay: source,
            ..
        } = stream::prepare(&station, &[]).await.unwrap();
        assert_eq!(info.url, format!("http://{addr}{mount}"), "{wrapper}");
        let path = relay.route_prepared(&station, false, source.unwrap(), Vec::new());
        assert_eq!(
            reqwest::get(path).await.unwrap().bytes().await.unwrap(),
            "song"
        );
    }
    server.abort();
}

#[tokio::test]
async fn a_late_mount_survives_failover_to_a_missing_entry() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let redirect_calls = Arc::new(AtomicUsize::new(0));
    let observed_redirects = redirect_calls.clone();
    let missing_was_tried = Arc::new(Notify::new());
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let observed_redirects = observed_redirects.clone();
            let missing_was_tried = missing_was_tried.clone();
            tokio::spawn(async move {
                let head = request(&mut socket).await;
                match head.split_whitespace().nth(1).unwrap() {
                    "/list.m3u" => {
                        let body = "#EXTM3U\n/signed\n/missing\n";
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: audio/x-mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        socket.write_all(response.as_bytes()).await.unwrap();
                    }
                    "/signed" => {
                        let token = observed_redirects.fetch_add(1, Ordering::SeqCst) + 1;
                        let redirect = format!("HTTP/1.1 302 Found\r\nLocation: /slow?token={token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        socket.write_all(redirect.as_bytes()).await.unwrap();
                    }
                    "/slow?token=1" => {
                        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: 4\r\nConnection: close\r\n\r\n").await.unwrap();
                        missing_was_tried.notified().await;
                        socket.write_all(b"song").await.unwrap();
                    }
                    _ => {
                        socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                        missing_was_tried.notify_one();
                    }
                }
            });
        }
    });
    let station = format!("http://{addr}/list.m3u");
    let stream::PreparedStation {
        info,
        relay: source,
        ..
    } = tokio::time::timeout(Duration::from_secs(7), stream::prepare(&station, &[]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(info.url, format!("http://{addr}/slow?token=1"));
    assert_eq!(
        info.candidate_url.as_deref(),
        Some(format!("http://{addr}/signed").as_str())
    );
    assert!(!info.has_alternates);
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let path = relay.route_prepared(&station, false, source.unwrap(), Vec::new());
    assert_eq!(
        reqwest::get(path).await.unwrap().bytes().await.unwrap(),
        "song"
    );
    assert_eq!(redirect_calls.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn playlists_check_for_audio_before_skipping_the_remaining_entries() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let request = request(&mut socket).await;
                let path = request.split_whitespace().nth(1).unwrap();
                if let Some(first) = path.strip_prefix("/list.m3u?first=") {
                    let body = format!("#EXTM3U\n/{first}\n/song\n");
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: audio/x-mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    socket.write_all(response.as_bytes()).await.unwrap();
                    return;
                }
                let response: &[u8] = match path {
                    "/empty" => b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n",
                    "/stall" => b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nTransfer-Encoding: chunked\r\n\r\n",
                    "/invalid-interval" => b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nicy-metaint: invalid\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbad",
                    "/raw-empty" | "/raw-stall" => b"ICY 200 OK\r\nContent-Type: audio/mpeg\r\n\r\n",
                    "/raw-invalid-interval" => b"ICY 200 OK\r\nContent-Type: audio/mpeg\r\nicy-metaint: invalid\r\n\r\nbad",
                    "/raw-song" => b"ICY 200 OK\r\nContent-Type: audio/mpeg\r\nicy-metaint: 3\r\n\r\n",
                    "/song" => b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: 4\r\nConnection: close\r\n\r\nsong",
                    "/http-song" => b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: 4\r\nConnection: close\r\n\r\nhttp",
                    _ => panic!("Unexpected fixture path {path}"),
                };
                socket.write_all(response).await.unwrap();
                if matches!(path, "/stall" | "/raw-stall") {
                    let mut byte = [0];
                    let _ = socket.read(&mut byte).await;
                } else if path == "/raw-song" {
                    // The raw reader must retain bytes pulled in after the head.
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let _ = socket.write_all(b"raw\0aud\0io").await;
                }
            });
        }
    });
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let base = format!("http://{addr}");
    let first_entries = [
        "empty",
        "stall",
        "invalid-interval",
        "raw-empty",
        "raw-stall",
        "raw-invalid-interval",
        "raw-song",
        "http-song",
    ];
    futures_util::future::join_all(first_entries.into_iter().map(|first| {
        let base = &base;
        let relay = &relay;
        async move {
            let url = format!("{base}/list.m3u?first={first}");
            let route = relay.route(&url);
            let (info, response) =
                tokio::join!(stream::probe(&url, false, false), reqwest::get(route),);
            let (chosen, expected): (_, &[u8]) = match first {
                "raw-song" => ("raw-song", b"rawaudio"),
                "http-song" => ("http-song", b"http"),
                _ => ("song", b"song"),
            };
            assert_eq!(info.unwrap().url, format!("{base}/{chosen}"), "{first}");
            let response = response.unwrap();
            assert!(response.status().is_success(), "{first}");
            assert_eq!(
                response.bytes().await.unwrap().as_ref(),
                expected,
                "{first}"
            );
        }
    }))
    .await;
    server.abort();
}

#[tokio::test]
async fn quiet_relay_route_strips_metadata_without_announcing_it() {
    let mut body = b"song\x02StreamTitle='Fixture title';".to_vec();
    body.resize(4 + 1 + 32, 0);
    body.extend_from_slice(b"more");
    let station = icy_fixture(body, Some(4), false, false).await;
    let titles = Arc::new(Mutex::new(Vec::new()));
    let heard = titles.clone();
    let relay = relay::Relay::start(Arc::new(move |event| {
        if let relay::RelayEvent::Title { title, .. } = event {
            heard.lock().unwrap().push(title.to_string());
        }
    }))
    .await
    .unwrap();
    let quiet = relay.quiet_route(&station);
    let live = relay.route(&station);
    assert_ne!(quiet, live);
    for (url, expected) in [(quiet, &[][..]), (live, &["Fixture title"][..])] {
        let response = reqwest::get(url).await.unwrap();
        assert!(response.status().is_success());
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"songmore");
        assert_eq!(*titles.lock().unwrap(), expected);
    }
}

#[tokio::test]
async fn prepared_relay_uses_the_selected_connection_and_reopens_from_the_wrapper() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let resolves = Arc::new(AtomicUsize::new(0));
    let upstream_resolves = resolves.clone();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = request(&mut socket).await;
            let path = request.split_whitespace().nth(1).unwrap();
            let mut body = Vec::new();
            let headers = if path == "/list.m3u" {
                let number = upstream_resolves.fetch_add(1, Ordering::Relaxed) + 1;
                body.extend_from_slice(format!("#EXTM3U\n/mount-{number}\n").as_bytes());
                "Content-Type: audio/x-mpegurl\r\n".to_string()
            } else {
                body.extend_from_slice(b"song\x02");
                let title = format!("StreamTitle='{path}';");
                body.extend_from_slice(title.as_bytes());
                body.resize(4 + 1 + 32, 0);
                format!("Content-Type: audio/mpeg\r\nicy-metaint: 4\r\nicy-name: {path}\r\n")
            };
            let head = format!(
                "HTTP/1.1 200 OK\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
        }
    });
    let heard = Arc::new(Mutex::new(Vec::new()));
    let sink = heard.clone();
    let relay = relay::Relay::start(Arc::new(move |event| {
        let event = match event {
            relay::RelayEvent::Source {
                relay_url,
                station_url,
                connection_id,
                info,
            } => (
                relay_url,
                station_url,
                connection_id,
                "source",
                info.url.as_str(),
            ),
            relay::RelayEvent::Title {
                relay_url,
                station_url,
                connection_id,
                title,
                ..
            } => (relay_url, station_url, connection_id, "title", title),
        };
        sink.lock().unwrap().push((
            event.0.to_string(),
            event.1.to_string(),
            event.2,
            event.3,
            event.4.to_string(),
        ));
    }))
    .await
    .unwrap();
    let station = format!("http://{addr}/list.m3u");
    let stream::PreparedStation {
        info,
        relay: source,
        ..
    } = stream::prepare(&station, &[]).await.unwrap();
    assert_eq!(info.name.as_deref(), Some("/mount-1"));
    assert_eq!(info.url, format!("http://{addr}/mount-1"));
    let route = relay.route_prepared(&station, false, source.unwrap(), Vec::new());
    for expected_count in 1..=2 {
        let response = reqwest::get(&route).await.unwrap();
        assert_eq!(response.bytes().await.unwrap().as_ref(), b"song");
        assert_eq!(resolves.load(Ordering::Relaxed), expected_count);
    }
    {
        let heard = heard.lock().unwrap();
        assert_eq!(heard.len(), 4);
        for (idx, pair) in heard.chunks_exact(2).enumerate() {
            let id = (idx + 1) as u64;
            assert_eq!(
                pair[0],
                (
                    route.clone(),
                    station.clone(),
                    id,
                    "source",
                    format!("http://{addr}/mount-{id}"),
                )
            );
            assert_eq!(
                pair[1],
                (
                    route.clone(),
                    station.clone(),
                    id,
                    "title",
                    format!("/mount-{id}"),
                )
            );
        }
    }
    let source = stream::prepare(&station, &[]).await.unwrap().relay;
    let cancelled = relay.route_prepared(&station, false, source.unwrap(), Vec::new());
    assert_ne!(cancelled, route);
    relay.close_prepared(&cancelled);
    relay.close_prepared(&cancelled);
    assert_eq!(reqwest::get(&cancelled).await.unwrap().status(), 404);
    let source = stream::prepare(&station, &[]).await.unwrap().relay;
    let quiet = relay.route_prepared(&station, true, source.unwrap(), Vec::new());
    assert_eq!(
        reqwest::get(&quiet)
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .as_ref(),
        b"song"
    );
    assert_eq!(heard.lock().unwrap().len(), 4);
    server.abort();
}

#[tokio::test]
async fn preparation_keeps_working_alternates_across_formats_and_slow_mounts() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let head = request(&mut socket).await;
                let path = head.split_whitespace().nth(1).unwrap();
                let (mime, body) = match path {
                    "/stalls.m3u" => ("audio/x-mpegurl", "#EXTM3U\n/stall-1\n/stall-2\n/song\n"),
                    "/bad-body.m3u" => ("audio/x-mpegurl", "#EXTM3U\n/html\n/song\n"),
                    "/html" => ("application/octet-stream", "<html>Offline</html>"),
                    "/eight.m3u" => ("audio/x-mpegurl", "#EXTM3U\n/missing1\n/missing2\n/missing3\n/missing4\n/missing5\n/missing6\n/missing7\n/song\n"),
                    "/mixed.m3u" => ("audio/x-mpegurl", "#EXTM3U\n/redirect\n/song\n"),
                    "/manifest" => ("application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-VERSION:3\n"),
                    "/wrapper" => ("text/xml", "<ASX><ENTRYREF HREF='/nested.asx'/></ASX>"),
                    "/nested.asx" => ("video/x-ms-asf", "<ASX><ENTRY><REF HREF='/song'/></ENTRY></ASX>"),
                    "/song" => ("audio/mpeg", "song"),
                    "/redirect" => {
                        socket.write_all(b"HTTP/1.1 302 Found\r\nLocation: /manifest\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                        return;
                    }
                    "/stall-1" | "/stall-2" => {
                        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
                        let _ = socket.read(&mut [0]).await;
                        return;
                    }
                    _ => {
                        socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                        return;
                    }
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            });
        }
    });
    let base = format!("http://{addr}");
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let prepared = async {
        for name in ["stalls.m3u", "bad-body.m3u", "eight.m3u", "wrapper"] {
            let station = format!("{base}/{name}");
            let stream::PreparedStation {
                info,
                relay: source,
                ..
            } = stream::prepare(&station, &[]).await.unwrap();
            assert_eq!(info.url, format!("{base}/song"), "{name}");
            let route = relay.route_prepared(&station, true, source.unwrap(), Vec::new());
            let response = reqwest::get(route).await.unwrap();
            assert_eq!(response.bytes().await.unwrap().as_ref(), b"song");
        }
    };
    tokio::time::timeout(Duration::from_secs(9), prepared)
        .await
        .unwrap();

    let station = format!("{base}/mixed.m3u");
    let stream::PreparedStation {
        info: manifest,
        relay: source,
        ..
    } = stream::prepare(&station, &[]).await.unwrap();
    assert!(manifest.hls && manifest.has_alternates);
    assert!(source.is_none());
    assert_eq!(manifest.url, format!("{base}/manifest"));
    let skipped = vec![manifest.url];
    let stream::PreparedStation {
        info: ordinary,
        relay: source,
        ..
    } = stream::prepare(&station, &skipped).await.unwrap();
    assert!(!ordinary.hls && !ordinary.has_alternates);
    assert_eq!(ordinary.url, format!("{base}/song"));
    let route = relay.route_prepared(&station, false, source.unwrap(), skipped);
    assert_eq!(
        reqwest::get(route)
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .as_ref(),
        b"song"
    );
    assert!(
        stream::prepare(&station, &[format!("{base}/manifest"), ordinary.url])
            .await
            .is_err()
    );
    server.abort();
}

#[tokio::test]
async fn a_failed_entry_is_skipped_before_issuing_another_signed_redirect() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let redirects = Arc::new(AtomicUsize::new(0));
    let upstream_redirects = redirects.clone();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let head = request(&mut socket).await;
            let path = head.split_whitespace().nth(1).unwrap();
            let (mime, body) = match path {
                "/outer.m3u" => ("audio/x-mpegurl", "#EXTM3U\n/nested.m3u\n"),
                "/nested.m3u" => ("audio/x-mpegurl", "#EXTM3U\n/redirect-live\n/song\n"),
                "/redirect-live" => {
                    let token = upstream_redirects.fetch_add(1, Ordering::Relaxed) + 1;
                    let redirect = format!(
                        "HTTP/1.1 302 Found\r\nLocation: /live.m3u8?token={token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    socket.write_all(redirect.as_bytes()).await.unwrap();
                    continue;
                }
                "/song" => ("audio/mpeg", "song"),
                path if path.starts_with("/live.m3u8?token=") => (
                    "application/vnd.apple.mpegurl",
                    "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nbroken.aac\n",
                ),
                _ => panic!("Unexpected fixture path {path}"),
            };
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let station = format!("http://{addr}/outer.m3u");
    let stream::PreparedStation {
        info: hls,
        relay: source,
        ..
    } = stream::prepare(&station, &[]).await.unwrap();
    assert!(hls.hls && hls.has_alternates);
    assert!(source.is_none());
    assert_eq!(hls.url, format!("http://{addr}/live.m3u8?token=1"));
    let candidate = hls.candidate_url.unwrap();
    assert_eq!(candidate, format!("http://{addr}/redirect-live"));
    // A stale exclusion of the submitted address must not bypass discovery
    // when that address serves a wrapper.
    let skipped = vec![candidate, station.clone()];
    let stream::PreparedStation {
        info: ordinary,
        relay: source,
        ..
    } = stream::prepare(&station, &skipped).await.unwrap();
    assert!(!ordinary.hls && !ordinary.has_alternates);
    assert_eq!(ordinary.url, format!("http://{addr}/song"));
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let route = relay.route_prepared(&station, true, source.unwrap(), skipped);
    for _ in 0..2 {
        assert_eq!(
            reqwest::get(&route)
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap()
                .as_ref(),
            b"song"
        );
    }
    assert_eq!(redirects.load(Ordering::Relaxed), 1);
    server.abort();
}

#[cfg(windows)]
#[tokio::test]
async fn http_errors_go_to_the_alternate_and_a_429_stays_in_cooldown() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let heard = requests.clone();
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let head = request(&mut socket).await;
            let line = head.lines().next().unwrap().to_owned();
            heard.lock().unwrap().push(line.clone());
            let path = line.split_ascii_whitespace().nth(1).unwrap();
            let (status, headers, body) = match path {
                "/list.m3u" => (
                    "200 OK",
                    "Content-Type: audio/x-mpegurl\r\n",
                    "#EXTM3U\nlimited.mp3\nmissing.mp3\nlive.mp3\n",
                ),
                "/limited.mp3" => ("429 Too Many Requests", "Retry-After: 120\r\n", ""),
                "/missing.mp3" => ("404 Not Found", "", ""),
                "/live.mp3" => ("200 OK", "Content-Type: audio/mpeg\r\n", "song"),
                _ => panic!("unexpected fixture request: {line}"),
            };
            socket.write_all(format!("HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
    });

    let input = format!("http://{addr}/list.m3u");
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for _ in 0..2 {
        let prepared = stream::prepare(&input, &[]).await.unwrap();
        assert!(prepared.info.url.ends_with("/live.mp3"));
        let route = relay.route_prepared(&input, false, prepared.relay.unwrap(), vec![]);
        let body = client
            .get(route)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(body.as_ref(), b"song");
    }
    assert_eq!(
        *requests.lock().unwrap(),
        [
            "GET /list.m3u HTTP/1.1",
            "GET /limited.mp3 HTTP/1.1",
            "GET /missing.mp3 HTTP/1.1",
            "GET /live.mp3 HTTP/1.1",
            "GET /list.m3u HTTP/1.1",
            "GET /missing.mp3 HTTP/1.1",
            "GET /live.mp3 HTTP/1.1",
        ]
    );
    server.abort();
}

#[tokio::test]
async fn downstream_disconnect_closes_a_silent_upstream() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let relay = relay::Relay::start(Arc::new(|_| {})).await.unwrap();
    for sends_audio in [false, true] {
        let route = relay.route(&format!("http://{addr}/stream"));
        let url = reqwest::Url::parse(&route).unwrap();
        let mut downstream = TcpStream::connect(("127.0.0.1", relay.port)).await.unwrap();
        downstream
            .write_all(
                format!(
                    "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
                    url.path(),
                    relay.port
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let (mut upstream, _) = listener.accept().await.unwrap();
        let _ = request(&mut upstream).await;
        if sends_audio {
            upstream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nsong\r\n").await.unwrap();
            let mut body = Vec::new();
            while !body.ends_with(b"song") {
                assert!(downstream.read_buf(&mut body).await.unwrap() > 0);
            }
        }
        drop(downstream);
        let read = tokio::time::timeout(Duration::from_secs(1), upstream.read(&mut [0])).await;
        assert!(matches!(read, Ok(Ok(0)) | Ok(Err(_))), "{read:?}");
    }
}

#[cfg(target_os = "linux")]
async fn linux_artwork_fixture() -> String {
    use base64::{engine::general_purpose::STANDARD, Engine};

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQa9/2HwAEXQJT+jrTQwAAAABJRU5ErkJggg==";
    let listener = relay::Relay::reserve_listener().unwrap();
    let asset_port = listener.local_addr().unwrap().port();
    let relay = relay::Relay::start_reserved(listener, Arc::new(|_| {})).unwrap();
    assert_eq!(asset_port, relay.port);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let picture = format!("data:image/png;base64,{PNG}");
    let retired = relay.media_artwork_url(Some(&picture)).unwrap();
    let corrupt = format!("data:image/png;base64,{}", &PNG[..32]);
    assert!(relay.media_artwork_url(Some(&corrupt)).is_none());
    assert_eq!(client.get(&retired).send().await.unwrap().status(), 404);

    let url = relay.media_artwork_url(Some(&picture)).unwrap();
    assert_ne!(url, retired);
    let response = client.get(&url).send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["Content-Type"], "image/png");
    assert_eq!(
        response.bytes().await.unwrap().as_ref(),
        STANDARD.decode(PNG).unwrap()
    );
    assert_eq!(
        client
            .get(&url)
            .header("Host", "external.test")
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(client.post(&url).send().await.unwrap().status(), 400);
    relay.media_artwork_url(None);
    assert_eq!(client.get(&url).send().await.unwrap().status(), 404);
    relay.media_artwork_url(Some(&picture)).unwrap()
}

#[tokio::main]
async fn main() {
    #[cfg(target_os = "linux")]
    if std::env::args().nth(1).as_deref() == Some("--serve-media-artwork") {
        println!("{}", linux_artwork_fixture().await);
        tokio::task::spawn_blocking(|| std::io::stdin().read_line(&mut String::new()))
            .await
            .unwrap()
            .unwrap();
        return;
    }
    authenticated_station().await;
    raw_icy_refuses_non_audio().await;
    raw_icy_ip_literals().await;
    #[cfg(target_os = "linux")]
    local_files().await;
    large_interval().await;
    native_container_metadata().await;
    xml_icy_titles().await;
    wrapped_icy_fallback().await;
    guarded_redirects().await;
    tokio::join!(raw_head_deadline(), raw_idle_deadline());
    println!("All network regression fixtures passed.");
}
