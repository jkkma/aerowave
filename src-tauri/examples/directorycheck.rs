//! Directory retry fixtures without opening the app or its settings.
//! Add `--live` to also check the public directory with the production client.

#![allow(dead_code)]

#[path = "../src/artwork_requests.rs"]
mod artwork_requests;
#[path = "../src/browse.rs"]
mod browse;
#[path = "../src/hls.rs"]
mod hls;
#[path = "../src/stream.rs"]
mod stream;

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone, Copy)]
enum Failure {
    Closed,
    Truncated,
    Json,
    Shape,
    Oversized,
    Status(u16),
    Slow,
    StalledBody,
    SlowRetry,
    DiscoveryUnavailable,
}

#[derive(Default)]
struct Observed {
    discoveries: AtomicUsize,
    requests: Mutex<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct Station {
    name: String,
}

async fn read_request(socket: &mut TcpStream) -> Option<String> {
    let mut bytes = Vec::new();
    while !bytes.windows(4).any(|part| part == b"\r\n\r\n") {
        let mut buffer = [0; 2048];
        let read = socket.read(&mut buffer).await.ok()?;
        if read == 0 {
            return None;
        }
        assert!(bytes.len() < 8192);
        bytes.extend_from_slice(&buffer[..read]);
    }
    Some(String::from_utf8(bytes).unwrap())
}

async fn reply(socket: &mut TcpStream, status: u16, body: &str) {
    let response = format!(
        "HTTP/1.1 {status} Fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(response.as_bytes()).await;
}

async fn check_collapsed_artwork() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let Some(request) = read_request(&mut socket).await else {
                continue;
            };
            let body = if request.starts_with("GET /json/servers ") {
                r#"[{"name":"good.example"}]"#
            } else {
                r#"[
                    {"name":"Alias A","url":"https://radio.example/first","url_resolved":"https://cdn.example/live","favicon":"https://images.example/First.png","votes":1},
                    {"name":"Unrelated","url":"https://radio.example/other","favicon":"https://images.example/other.png","votes":5},
                    {"name":"Winner","url":"https://radio.example/winner","url_resolved":"https://cdn.example/live","favicon":"https://images.example/dead.png","votes":4},
                    {"name":"Alias B","url":"https://radio.example/second","url_resolved":"https://cdn.example/live","favicon":"https://images.example/second.png","votes":2},
                    {"name":"Bad","url":"https://radio.example/bad","url_resolved":"https://cdn.example/live","favicon":"file:///tmp/secret.png","votes":0}
                ]"#
            };
            reply(&mut socket, 200, body).await;
        }
    });
    let client_origin = origin.clone();
    let client = browse::DirectoryClient::with_endpoints(
        format!("{origin}/json/servers"),
        "good.example",
        "example",
        Arc::new(move |_| client_origin.clone()),
    )
    .unwrap();
    let page = browse::search_with(
        &client,
        browse::Query {
            limit: 40,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(page.stations.len(), 2);
    let winner = page
        .stations
        .iter()
        .find(|station| station.name == "Winner")
        .unwrap();
    assert_eq!(winner.favicon, "https://images.example/dead.png");
    assert_eq!(
        winner.artwork_urls,
        [
            "https://images.example/First.png",
            "https://images.example/second.png"
        ]
    );
    let unrelated = page
        .stations
        .iter()
        .find(|station| station.name == "Unrelated")
        .unwrap();
    assert_eq!(unrelated.artwork_urls, Vec::<String>::new());
    task.abort();
    println!("PASS: collapsed submissions keep alternate favicons for their stream only");
}

async fn check_thumbnail_cancellation() {
    let requests = Arc::new(artwork_requests::ThumbnailRequests::default());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut old = Vec::new();
    let mut sockets = Vec::new();
    for index in 0..4 {
        let id = format!("old{index}");
        let request = client.get(format!("{origin}/{id}")).send();
        let router = requests.clone();
        old.push((
            id.clone(),
            tokio::spawn(async move { router.run(id, request).await }),
        ));
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
            .await
            .unwrap()
            .unwrap();
        assert!(read_request(&mut socket)
            .await
            .unwrap()
            .contains(&format!("/old{index}")));
        sockets.push(socket);
    }
    let new_get = client.get(format!("{origin}/replacement")).send();
    let router = requests.clone();
    let new = tokio::spawn(async move { router.run("new".into(), new_get).await });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err()
    );
    for (id, _) in &old {
        requests.cancel(id);
    }
    let (mut replacement, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
        .await
        .unwrap()
        .unwrap();
    assert!(read_request(&mut replacement)
        .await
        .unwrap()
        .contains("/replacement"));
    reply(&mut replacement, 200, "{}").await;
    assert!(new.await.unwrap().unwrap().unwrap().status().is_success());
    for (_, task) in old {
        assert!(matches!(task.await.unwrap(), Err("Thumbnail canceled")));
    }
    for mut socket in sockets {
        let mut byte = [0; 1];
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), socket.read(&mut byte)).await,
            Ok(Ok(0) | Err(_))
        ));
    }
    requests.cancel("early");
    let unwanted =
        async { panic!("cancellation arriving before work must prevent it from running") };
    assert!(matches!(
        requests.run("early".into(), unwanted).await,
        Err("Thumbnail canceled")
    ));
    println!("PASS: canceled thumbnail HTTP work releases all four admissions for a replacement");
}

#[cfg(windows)]
async fn check_windows_logo_payloads() {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    // A 32x32 AV1 still image, decoded by ffmpeg before recording the fixture.
    const AVIF: &str = concat!(
        "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAA",
        "AAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEA",
        "AAAiAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNw",
        "ZQAAAAAAAAAgAAAAIAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lw",
        "bWEAAAAAAAAAAQABBAECgwQAAAAqbWRhdAoKAAAAAif+fXzAIDIUEADAAAACgAAAAuXXO98WvcwYXMg="
    );
    const SVG: &[u8] = b"\xef\xbb\xbf<!-- logo -->\n<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"32\" height=\"32\"><rect width=\"32\" height=\"32\"/></svg>";

    let exact = "https://radio.example/mount";
    for distinct in [
        "http://radio.example/mount",
        "https://radio.example/mount/",
        "https://radio.example/mount?source=other",
    ] {
        assert!(!browse::artwork_stream_matches(distinct, "", exact, ""));
    }
    assert!(browse::artwork_stream_matches(
        "https://radio.example/playlist",
        exact,
        exact,
        ""
    ));
    assert!(!std::ptr::eq(
        artwork_requests::for_id("playbackfixture"),
        artwork_requests::for_id("rowfixture")
    ));

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        for (mime, bytes) in [
            ("text/html", STANDARD.decode(AVIF).unwrap()),
            ("application/octet-stream", SVG.to_vec()),
            ("image/png", b"<html>not a logo</html>".to_vec()),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await.unwrap();
            let headers = format!("HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len());
            socket.write_all(headers.as_bytes()).await.unwrap();
            socket.write_all(&bytes).await.unwrap();
        }
    });
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let avif = browse::logo_response(client.get(&origin).send().await.unwrap())
        .await
        .unwrap();
    assert_eq!(avif, format!("data:image/avif;base64,{AVIF}"));
    let svg = browse::logo_response(client.get(&origin).send().await.unwrap())
        .await
        .unwrap();
    assert_eq!(
        svg,
        format!("data:image/svg+xml;base64,{}", STANDARD.encode(SVG))
    );
    let failure = browse::logo_response(client.get(&origin).send().await.unwrap())
        .await
        .unwrap_err();
    assert!(!failure.retryable);
    server.await.unwrap();
    println!("PASS: Windows artwork uses exact stream endpoints, separate playback slots and byte-detected AVIF/SVG");
}

fn visible_name_fixture(listener: TcpListener) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let candidates = [
            serde_json::json!({"name":"Radio Lounge Café", "url":"https://noise.example/live", "codec":"FLAC"}),
            serde_json::json!({"name":"RadioCafé", "url":"https://noise.example/second", "codec":"FLAC"}),
            serde_json::json!({"name":"Radio   Café", "url":"http://tune.example/live", "url_resolved":"https://cdn.example/live?t=one", "votes":1, "codec":"MP3"}),
            serde_json::json!({"name":"Radio\tCafe Europe", "url":"https://tune.example/live", "url_resolved":"https://cdn.example/live?t=two", "votes":2, "codec":"MP3"}),
            serde_json::json!({"name":"Radio Café Extra", "url":"https://another.example/live", "codec":"MP3"}),
        ];
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let Some(request) = read_request(&mut socket).await else {
                continue;
            };
            let target = request.split_whitespace().nth(1).unwrap();
            let parsed = reqwest::Url::parse(&format!("http://example.test{target}")).unwrap();
            if parsed.path() == "/json/servers" {
                reply(&mut socket, 200, r#"[{"name":"good.example"}]"#).await;
                continue;
            }
            let query: std::collections::HashMap<_, _> =
                parsed.query_pairs().into_owned().collect();
            match query["name"].as_str() {
                "Radio%Café" => {
                    let offset = query.get("offset").map_or(0, |offset| offset.parse::<usize>().unwrap());
                    let limit = query["limit"].parse::<usize>().unwrap();
                    let page = &candidates[offset..candidates.len().min(offset + limit)];
                    reply(&mut socket, 200, &serde_json::to_string(page).unwrap()).await;
                }
                "Distant%Station" => match query["offset"].as_str() {
                    "1000" => reply(&mut socket, 200, r#"[{"name":"Distant Summer Station"},{"name":"Distant Winter Station"}]"#).await,
                    "1002" => reply(&mut socket, 200, r#"[{"name":"Distant   Station","url":"https://distant.example/live"}]"#).await,
                    _ => reply(&mut socket, 400, "[]").await,
                },
                "Mounted%Station" => reply(&mut socket, 200, r#"[
                    {"name":"Mounted Station Upper","url":"https://upper.example/listen","url_resolved":"https://cdn.example/Mount","codec":"MP3","votes":1},
                    {"name":"Mounted Station Lower","url":"https://lower.example/listen","url_resolved":"https://cdn.example/mount","codec":"MP3","votes":2},
                    {"name":"Mounted Station Alias","url":"https://alias.example/listen","url_resolved":"HTTP://CDN.example/Mount/","codec":"MP3","votes":9}
                ]"#).await,
                "Continuation" => match query["offset"].as_str() {
                    "0" => reply(&mut socket, 200, r#"[
                        {"name":"Continuation Invalid","url":"file:///not-radio"},
                        {"name":"","url":"https://unnamed.example/live"}
                    ]"#).await,
                    "2" => reply(&mut socket, 200, r#"[{"name":"Continuation Radio","url":"https://valid.example/live"}]"#).await,
                    _ => reply(&mut socket, 400, "[]").await,
                },
                "Directory%UUID" => reply(&mut socket, 200, r#"[
                    {"name":"Directory UUID First","url":"https://one.example/live","url_resolved":"https://final.example/stream","codec":"MP3","stationuuid":"00000000-0000-4000-8000-000000000001"},
                    {"name":"Directory UUID Second","url":"https://two.example/live","url_resolved":"https://final.example/stream","codec":"MP3","stationuuid":"00000000-0000-4000-8000-000000000002","votes":2},
                    {"name":"Directory UUID Retuned","url":"https://new.example/live","codec":"MP3","stationuuid":"00000000-0000-4000-8000-000000000002","votes":3}
                ]"#).await,
                r"100\%" => reply(&mut socket, 200, r#"[{"name":"100% Radio","url":"https://real.example/live"}]"#).await,
                _ => reply(&mut socket, 400, "[]").await,
            }
        }
    })
}

async fn check_visible_names() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let task = visible_name_fixture(listener);
    let client_origin = origin.clone();
    let client = browse::DirectoryClient::with_endpoints(
        format!("{origin}/json/servers"),
        "good.example",
        "example",
        Arc::new(move |_| client_origin.clone()),
    )
    .unwrap();
    check_displayed_name_pages(&client).await;
    check_distinct_station_mounts(&client).await;
    check_invalid_station_continuation(&client).await;
    check_station_uuid_deduplication(&client).await;
    check_literal_percent_and_search_cap(&client).await;
    task.abort();
    println!("PASS: displayed names, literal percent, raw offsets, deduplication, facets and the cap agree");
}

async fn check_displayed_name_pages(client: &browse::DirectoryClient) {
    let query = |offset| browse::Query {
        name: "Radio Café".into(),
        limit: 2,
        offset,
        ..Default::default()
    };
    let first = browse::search_with(client, query(0)).await.unwrap();
    assert_eq!(first.offered, 4);
    assert!(first.has_more);
    if cfg!(windows) {
        assert_eq!(first.stations.len(), 2);
        assert_eq!(first.stations[0].name, "Radio Café");
        assert_eq!(first.stations[1].name, "Radio Cafe Europe");
    } else {
        assert_eq!(first.stations.len(), 1);
        assert_eq!(first.stations[0].name, "Radio Cafe Europe");
        assert!(first.stations[0]
            .aliases
            .iter()
            .any(|url| url.ends_with("?t=one")));
    }
    let second = browse::search_with(client, query(first.offered))
        .await
        .unwrap();
    assert_eq!(second.offered, 1);
    assert!(!second.has_more);
    assert_eq!(second.stations[0].name, "Radio Café Extra");
    let facets = browse::facets_with(client, query(0)).await.unwrap();
    assert_eq!(
        facets
            .codecs
            .iter()
            .find(|entry| entry.key == "MP3")
            .unwrap()
            .stations,
        if cfg!(windows) { 3 } else { 2 }
    );
    assert_eq!(
        facets
            .codecs
            .iter()
            .find(|entry| entry.key == "FLAC")
            .unwrap()
            .stations,
        0
    );
}

async fn check_distinct_station_mounts(client: &browse::DirectoryClient) {
    let mounted = || browse::Query {
        name: "Mounted Station".into(),
        limit: 40,
        ..Default::default()
    };
    let page = browse::search_with(client, mounted()).await.unwrap();
    let mounts = if cfg!(windows) { 3 } else { 2 };
    assert_eq!(page.stations.len(), mounts);
    let upper = &page.stations[0];
    let lower = &page.stations[1];
    assert_eq!(
        upper.url,
        if cfg!(windows) {
            "https://upper.example/listen"
        } else {
            "https://alias.example/listen"
        }
    );
    if cfg!(windows) {
        assert_eq!(upper.aliases, Vec::<String>::new());
        assert_eq!(page.stations[2].url, "https://alias.example/listen");
    } else {
        assert!(upper
            .aliases
            .contains(&"https://upper.example/listen".to_string()));
    }
    assert_eq!(lower.url, "https://lower.example/listen");
    assert_ne!(upper.directory_stream_id, lower.directory_stream_id);
    assert!(
        upper.legacy_directory_stream_ids.is_empty()
            && lower.legacy_directory_stream_ids.is_empty()
    );
    let facets = browse::facets_with(client, mounted()).await.unwrap();
    assert_eq!(
        facets
            .codecs
            .iter()
            .find(|entry| entry.key == "MP3")
            .unwrap()
            .stations,
        u32::try_from(mounts).expect("fixture station count fits u32")
    );
}

async fn check_invalid_station_continuation(client: &browse::DirectoryClient) {
    let continuation = |offset| browse::Query {
        name: "Continuation".into(),
        limit: 2,
        offset,
        ..Default::default()
    };
    let empty = browse::search_with(client, continuation(0)).await.unwrap();
    assert!(empty.stations.is_empty() && empty.has_more && !empty.limited);
    assert_eq!(empty.offered, 2);
    let populated = browse::search_with(client, continuation(empty.offered))
        .await
        .unwrap();
    assert_eq!(populated.stations[0].name, "Continuation Radio");
    assert!(!populated.has_more);
}

async fn check_station_uuid_deduplication(client: &browse::DirectoryClient) {
    let uuid_query = || browse::Query {
        name: "Directory UUID".into(),
        limit: 40,
        ..Default::default()
    };
    let page = browse::search_with(client, uuid_query()).await.unwrap();
    let facets = browse::facets_with(client, uuid_query()).await.unwrap();
    let count = if cfg!(windows) { 1 } else { 2 };
    assert_eq!(page.stations.len(), count);
    assert_eq!(
        facets
            .codecs
            .iter()
            .find(|entry| entry.key == "MP3")
            .unwrap()
            .stations,
        u32::try_from(count).expect("fixture station count fits u32")
    );
    if cfg!(windows) {
        assert_eq!(page.stations[0].url, "https://new.example/live");
        assert_eq!(
            page.stations[0].uuid,
            "00000000-0000-4000-8000-000000000002"
        );
        assert_eq!(
            page.stations[0].alias_uuids,
            ["00000000-0000-4000-8000-000000000001"]
        );
    }
}

async fn check_literal_percent_and_search_cap(client: &browse::DirectoryClient) {
    let percent = browse::search_with(
        client,
        browse::Query {
            name: "100%".into(),
            limit: 40,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(percent.stations[0].name, "100% Radio");
    let distant = browse::search_with(
        client,
        browse::Query {
            name: "Distant Station".into(),
            limit: 2,
            offset: 1000,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(distant.offered, 3);
    assert_eq!(distant.stations[0].name, "Distant Station");
    assert!(!distant.has_more && !distant.limited);
    let capped = browse::search_with(
        client,
        browse::Query {
            name: "100%".into(),
            limit: 1,
            offset: 1000,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(capped.offered, 1);
    assert!(!capped.has_more && capped.limited);
}

async fn fixture(
    failure: Failure,
    alternate: bool,
    persistent: bool,
    slow_discovery: bool,
) -> (String, Arc<Observed>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let observed = Arc::new(Observed::default());
    let record = observed.clone();
    let task = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let record = record.clone();
            tokio::spawn(async move {
                let Some(request) = read_request(&mut socket).await else {
                    return;
                };
                let target = request.split_whitespace().nth(1).unwrap();
                if target == "/json/servers" {
                    let number = record.discoveries.fetch_add(1, Ordering::SeqCst);
                    if matches!(failure, Failure::DiscoveryUnavailable) {
                        reply(&mut socket, 503, "[]").await;
                        return;
                    }
                    if slow_discovery {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                    }
                    // Loopback and foreign names are plain hostnames too, and
                    // must be dropped: every request below has to land on
                    // one of the fixture's own mirrors.
                    let mut mirrors = vec![
                        serde_json::json!({"name": "127.0.0.1"}),
                        serde_json::json!({"name": "bad.example"}),
                        serde_json::json!({"name": "elsewhere.test"}),
                        serde_json::json!({"name": "bad.example"}),
                    ];
                    if alternate && number > 0 {
                        mirrors.push(serde_json::json!({"name": "good.example"}));
                    }
                    reply(&mut socket, 200, &serde_json::to_string(&mirrors).unwrap()).await;
                    return;
                }

                let number = {
                    let mut requests = record.requests.lock().unwrap();
                    requests.push(request.clone());
                    requests.len()
                };
                if number > 1 && !persistent {
                    if matches!(failure, Failure::SlowRetry) {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                    }
                    reply(&mut socket, 200, r#"[{"name":"Recovered"}]"#).await;
                    return;
                }
                match failure {
                    Failure::Closed => {}
                    Failure::Truncated => {
                        let _ = socket.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n["
                        ).await;
                    }
                    Failure::Json => reply(&mut socket, 200, "not JSON").await,
                    Failure::Shape => reply(&mut socket, 200, "[1]").await,
                    Failure::Oversized => reply(&mut socket, 200, &"x".repeat(2048)).await,
                    Failure::Status(status) => reply(&mut socket, status, "[]").await,
                    Failure::SlowRetry | Failure::DiscoveryUnavailable => {
                        reply(&mut socket, 503, "[]").await;
                    }
                    Failure::Slow => {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                        reply(&mut socket, 200, "[]").await;
                    }
                    Failure::StalledBody => {
                        let _ = socket.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n["
                        ).await;
                        tokio::time::sleep(Duration::from_secs(3)).await;
                    }
                }
            });
        }
    });
    (origin, observed, task)
}

enum Expected {
    Success(usize),
    Failure(usize),
}

async fn check_case(
    label: &str,
    failure: Failure,
    alternate: bool,
    persistent: bool,
    slow_discovery: bool,
    seconds: u64,
    expected: Expected,
) {
    let (expected_requests, success) = match expected {
        Expected::Success(requests) => (requests, true),
        Expected::Failure(requests) => (requests, false),
    };
    let (origin, observed, task) = fixture(failure, alternate, persistent, slow_discovery).await;
    let discovery = format!("{origin}/json/servers");
    let client = browse::DirectoryClient::with_endpoints(
        discovery,
        "bad.example".to_string(),
        "example",
        Arc::new(move |host| format!("{origin}/{host}")),
    )
    .unwrap();
    let params = [
        ("name", "test station".to_string()),
        ("offset", "40".to_string()),
    ];
    let started = Instant::now();
    let result = client
        .get_json::<Vec<Station>>(
            "stations/search",
            &params,
            Duration::from_secs(seconds),
            256,
            "Unreadable fixture stations",
        )
        .await;
    let elapsed = started.elapsed();
    assert_eq!(result.is_ok(), success, "{label}: {result:?}");
    if let Ok(stations) = result {
        assert_eq!(stations.len(), 1, "{label}");
        assert_eq!(stations[0].name, "Recovered", "{label}");
    }
    let requests = observed.requests.lock().unwrap();
    assert_eq!(requests.len(), expected_requests, "{label}: {requests:?}");
    for (index, request) in requests.iter().enumerate() {
        let host = if alternate && index > 0 {
            "good.example"
        } else {
            "bad.example"
        };
        assert!(
            request.starts_with(&format!("GET /{host}/json/stations/search?")),
            "{label}: {request}"
        );
        assert!(
            request.contains("name=test+station&offset=40"),
            "{label}: {request}"
        );
        assert!(request
            .to_ascii_lowercase()
            .contains(&format!("user-agent: {}", stream::UA.to_ascii_lowercase())));
    }
    assert!(
        elapsed < Duration::from_secs(seconds) + Duration::from_millis(750),
        "{label}: {elapsed:?}"
    );
    task.abort();
    println!("PASS: {label}");
}

async fn check_artwork_does_not_share_private_dns_names() {
    let (origin, observed, task) = fixture(Failure::Status(200), false, true, false).await;
    let discovery = format!("{origin}/json/servers");
    let client = browse::DirectoryClient::with_endpoints(
        discovery,
        "bad.example",
        "example",
        Arc::new(move |host| format!("{origin}/{host}")),
    )
    .unwrap();
    let url = "https://station.example/live";
    for answers in [
        vec![],
        vec!["192.168.2.20:0"],
        vec!["8.8.8.8:0", "127.0.0.1:0"],
    ] {
        let mut public_hosts = HashMap::new();
        browse::art_candidates(&client, url, url, "", &mut public_hosts, |_| async move {
            Ok(answers
                .into_iter()
                .map(|answer| answer.parse().unwrap())
                .collect())
        })
        .await
        .unwrap();
        assert_eq!(observed.discoveries.load(Ordering::SeqCst), 0);
        assert!(observed.requests.lock().unwrap().is_empty());
    }
    let mut public_hosts = HashMap::new();
    let failure = browse::art_candidates(&client, url, url, "", &mut public_hosts, |_| async {
        Err(std::io::Error::from(std::io::ErrorKind::TimedOut))
    })
    .await;
    assert!(
        failure.is_err(),
        "temporary DNS failure must leave artwork retryable"
    );
    assert_eq!(observed.discoveries.load(Ordering::SeqCst), 0);
    assert!(observed.requests.lock().unwrap().is_empty());

    // A later artwork retry has fresh DNS results.
    let mut public_hosts = HashMap::new();
    browse::art_candidates(&client, url, url, "", &mut public_hosts, |_| async {
        Ok(vec!["8.8.8.8:0".parse().unwrap()])
    })
    .await
    .unwrap();
    let requests = observed.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert!(requests[0].starts_with(
        "GET /bad.example/json/stations/byurl?url=https%3A%2F%2Fstation.example%2Flive "
    ));
    task.abort();
    println!("PASS: artwork lookup only submits URLs with exclusively public DNS answers");
}

async fn check_retry_cases() {
    check_case(
        "closed connection retries the sole mirror",
        Failure::Closed,
        false,
        false,
        false,
        5,
        Expected::Success(2),
    )
    .await;
    for (label, failure) in [
        ("truncated body switches mirrors", Failure::Truncated),
        ("malformed JSON retries", Failure::Json),
        ("wrong JSON shape retries", Failure::Shape),
        ("oversized body retries within its cap", Failure::Oversized),
        ("server error retries", Failure::Status(503)),
    ] {
        check_case(label, failure, true, false, false, 5, Expected::Success(2)).await;
    }
    check_case(
        "404 does not retry",
        Failure::Status(404),
        true,
        false,
        false,
        5,
        Expected::Failure(1),
    )
    .await;
    check_case(
        "429 does not retry",
        Failure::Status(429),
        true,
        false,
        false,
        5,
        Expected::Failure(1),
    )
    .await;
    check_case(
        "persistent failure stops after two attempts",
        Failure::Status(503),
        true,
        true,
        false,
        5,
        Expected::Failure(2),
    )
    .await;
    check_case(
        "failed discovery still retries the fallback",
        Failure::DiscoveryUnavailable,
        false,
        false,
        false,
        5,
        Expected::Success(2),
    )
    .await;
}

async fn check_deadline_cases() {
    check_case(
        "stalled headers respect the total deadline and leave time for Windows failover",
        Failure::Slow,
        true,
        false,
        false,
        2,
        if cfg!(windows) {
            Expected::Success(2)
        } else {
            Expected::Failure(1)
        },
    )
    .await;
    check_case(
        "stalled body leaves time for Windows failover",
        Failure::StalledBody,
        true,
        false,
        false,
        2,
        if cfg!(windows) {
            Expected::Success(2)
        } else {
            Expected::Failure(1)
        },
    )
    .await;
    check_case(
        "retry shares the first attempt's deadline",
        Failure::SlowRetry,
        true,
        false,
        false,
        1,
        Expected::Failure(2),
    )
    .await;
    check_case(
        "discovery shares the total deadline",
        Failure::Closed,
        false,
        false,
        true,
        1,
        Expected::Failure(0),
    )
    .await;
}

#[tokio::main]
async fn main() {
    check_artwork_does_not_share_private_dns_names().await;
    check_collapsed_artwork().await;
    check_thumbnail_cancellation().await;
    #[cfg(windows)]
    check_windows_logo_payloads().await;
    check_retry_cases().await;
    check_deadline_cases().await;
    finish_directory_regressions(check_visible_names(), |message| println!("{message}")).await;

    if std::env::args().any(|arg| arg == "--live") {
        check_live_directory().await;
        check_live_facet_agreement().await;
    }
}

async fn finish_directory_regressions(
    check_names: impl std::future::Future<Output = ()>,
    report: impl FnOnce(&str),
) {
    check_names.await;
    report("All directory regression fixtures passed.");
}

async fn check_live_directory() {
    let (page, countries, tags) = tokio::try_join!(
        browse::search(browse::Query {
            limit: 40,
            ..Default::default()
        }),
        browse::countries(),
        browse::tags(),
    )
    .expect("live directory check failed");
    assert!(!page.stations.is_empty() && !countries.is_empty() && !tags.is_empty());
    println!(
        "PASS: live directory returned {} stations ({} offered), {} countries and {} genres",
        page.stations.len(),
        page.offered,
        countries.len(),
        tags.len()
    );
    let normalized_name = browse::search(browse::Query {
        name: "[REE] Radio Exterior de España".into(),
        limit: 20,
        ..Default::default()
    })
    .await
    .expect("live displayed-name check failed");
    let percentages = browse::search(browse::Query {
        name: "100%".into(),
        limit: 10,
        ..Default::default()
    })
    .await
    .expect("live literal-percent check failed");
    assert!(normalized_name
        .stations
        .iter()
        .any(|station| station.name == "[REE] Radio Exterior de España"));
    assert!(!percentages.stations.is_empty());
    assert!(percentages
        .stations
        .iter()
        .all(|station| station.name.contains("100%")));
    println!("PASS: live displayed-name and literal-percent searches");
    let germany = browse::search(browse::Query {
        country_code: "DE".into(),
        offset: 300,
        limit: 100,
        ..Default::default()
    })
    .await
    .expect("live duplicate check failed");
    let laut: Vec<_> = germany
        .stations
        .iter()
        .filter(|station| station.url.ends_with("//stream.laut.fm/1-4-1"))
        .collect();
    assert!(laut.len() <= 1);
    if laut.first().is_some_and(|station| {
        station
            .aliases
            .iter()
            .any(|address| address.contains("1-4-1.stream.laut.fm/1-4-1?"))
    }) {
        println!(
            "PASS: live 1-4-1 laut.fm submissions collapse across different checked addresses"
        );
    } else {
        println!("SKIP: the sampled German page did not contain both 1-4-1 submissions");
    }
}

async fn check_live_facet_agreement() {
    for (codec, bitrate) in [("OGG", ""), ("AAC", "192")] {
        let query = || browse::Query {
            name: "techno".into(),
            country_code: "DE".into(),
            codec: codec.into(),
            bitrate: bitrate.into(),
            limit: 100,
            ..Default::default()
        };
        let (formats, countries, rates, page) = tokio::try_join!(
            browse::facets(browse::Query {
                codec: String::new(),
                ..query()
            }),
            browse::facets(browse::Query {
                country_code: String::new(),
                ..query()
            }),
            browse::facets(browse::Query {
                bitrate: String::new(),
                ..query()
            }),
            browse::search(query()),
        )
        .expect("live name-filtered check failed");
        if formats.sampled || countries.sampled || rates.sampled || page.has_more {
            println!("SKIP: exact count comparison for {codec}/{bitrate} needs more than one tally or page");
            continue;
        }
        let expected = u32::try_from(page.stations.len()).expect("directory page size fits u32");
        let format_count = formats
            .codecs
            .iter()
            .find(|bucket| bucket.key == codec)
            .map_or(0, |bucket| bucket.stations);
        let country_count = countries
            .countries
            .iter()
            .find(|country| country.code == "DE")
            .map_or(0, |country| country.stations);
        assert_eq!(
            format_count, expected,
            "selected format must match the search"
        );
        assert_eq!(
            country_count, expected,
            "selected country must match the search"
        );
        if !bitrate.is_empty() {
            let rate_count = rates
                .bitrates
                .iter()
                .find(|bucket| bucket.key == bitrate)
                .map_or(0, |bucket| bucket.stations);
            assert_eq!(
                rate_count, expected,
                "selected bitrate must match the search"
            );
        }
        println!(
            "PASS: live techno/DE/{codec}/{bitrate} counts agree with {expected} search results"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::finish_directory_regressions;

    #[tokio::test]
    async fn directory_success_is_reported_once_after_the_final_check() {
        let checks = std::cell::Cell::new(0);
        let mut banners = Vec::new();
        finish_directory_regressions(async { checks.set(1) }, |message| {
            assert_eq!(checks.get(), 1);
            banners.push(message.to_owned());
        })
        .await;
        assert_eq!(banners, ["All directory regression fixtures passed."]);
    }

    #[tokio::test]
    async fn a_failed_final_check_propagates_without_a_success_banner() {
        const CHILD: &str = "AEROWAVE_DIRECTORYCHECK_FAIL_FINAL_TEST";
        const FAILURE: &str = "unexpected offered count in the visible-name fixture";
        if std::env::var_os(CHILD).is_some() {
            finish_directory_regressions(async { panic!("{FAILURE}") }, |message| {
                println!("{message}");
            })
            .await;
            return;
        }

        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tests::a_failed_final_check_propagates_without_a_success_banner",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains(FAILURE));
        assert!(!String::from_utf8_lossy(&output.stdout)
            .contains("All directory regression fixtures passed."));
    }
}
