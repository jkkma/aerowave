//! Searching the radio-browser.info directory.
//!
//! radio-browser is a community-run catalogue of internet radio stations,
//! served by a handful of volunteer mirrors. The polite way to use it is to
//! ask which mirrors exist, pick one at random and stay on it for the run,
//! and to say who you are in the User-Agent. The directory client uses the
//! same application identity as the stream client.
//!
//! Nothing here writes to the station list. A search hands the webview a list
//! of candidates; saving one is a deliberate press of ADD, and what gets
//! saved is an ordinary station like any other.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use aerowave_core::directory::{
    art_query_urls, bitrate_band_by_key, clean_name, directory_failure_forgets_mirror,
    directory_host_candidates, directory_page_window, directory_station_uuid,
    directory_station_uuids, directory_stream_identity, directory_stream_keys,
    directory_tag_buckets, exact_tag_filter, first_tag, is_directory_host, listen_url,
    normalized_country_code, playable_url, resolved_directory_url, select_directory_host, sort_key,
    station_artwork_urls, tally_directory_facets_with_uuids, DirectoryFacetEntry, DirectoryFailure,
    DirectoryNameSearch, DirectoryStreamGroups, BITRATE_BANDS, DIRECTORY_CODECS,
};
#[cfg(windows)]
use aerowave_core::directory::{
    directory_endpoint_key, windows_station_image_kind as station_image_kind,
};
#[cfg(not(windows))]
use aerowave_core::directory::{
    image_kind as station_image_kind, stream_matches as artwork_stream_matches,
};
use aerowave_core::network::{public_addresses, public_http_destination_allowed};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use futures_util::StreamExt;
use num_traits::ToPrimitive;
use rand::seq::SliceRandom;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::stream::{describe, UA};

/// Round-robin DNS across every mirror: the one address that is always right.
const SERVERS_URL: &str = "https://all.api.radio-browser.info/json/servers";
/// Stood in for when the mirror list cannot be had. Always asking the same
/// mirror is a worse citizen than asking a chosen one, and a directory that
/// cannot be searched at all is worse still.
const FALLBACK_HOST: &str = "de1.api.radio-browser.info";
/// Every mirror, and the round-robin name itself, lives under this domain. A
/// mirror list or a redirect naming anywhere else is not the directory.
const DIRECTORY_DOMAIN: &str = "api.radio-browser.info";
/// Redirects a directory request may follow before it gives up.
const MAX_REDIRECTS: usize = 4;
/// A page of results is tens of kilobytes. Anything running to megabytes is a
/// broken or hostile mirror, and buffering it whole would let it decide how
/// much memory this process uses.
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
/// A facet tally is the exception: it reads a country's whole shelf, which for
/// a big one really is several megabytes.
const MAX_FACET_BYTES: usize = 32 * 1024 * 1024;
/// How many stations a tally may look at. The directory publishes no
/// per-country genre counts, so the only way to know what a country has is to
/// look at what is in it; beyond this the counts are a floor, not a total.
const FACET_LIMIT: u32 = 5000;
const NAME_SCAN_BATCH: u32 = 500;
/// Popular genres to keep from a tally, plus the selected genre when present.
/// A large country turns up two thousand distinct tags, nearly all of them
/// one station's own label - the same reason the global list is trimmed.
const FACET_TAGS: usize = 200;
/// Results come back in name order, A to Z, and page that way too: a list
/// you are reading down is easier to find something in than one ranked by a
/// popularity you cannot see.
const ORDER: &str = "name";
/// A station logo is an icon: a few kilobytes as a rule, and the biggest ones
/// worth having are a couple of hundred. Past this it is not artwork, and it
/// has to be carried into the webview as text besides.
const MAX_LOGO_BYTES: usize = 512 * 1024;
/// Artwork addresses to try for one station. The directory offers several
/// where a station has been submitted more than once, and the first one is
/// often a link that has rotted - but a station with four dead ones has none.
const MAX_ART_TRIES: usize = 4;
/// Genres to offer. The directory holds tens of thousands of tags, almost all
/// of them one station's private label; the busiest couple of hundred are the
/// ones worth putting in a list, and they reach down to around 150 stations.
const TAG_LIMIT: u32 = 200;
/// Mirror discovery is only a preface to the useful request. Leave the rest
/// of the operation budget available for the documented fallback host when
/// the round-robin endpoint itself is slow.
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(10);
/// A failed mirror gets one more attempt after a short pause. Long enough not
/// to hammer a volunteer server, short enough that Browse still feels like a
/// single request.
const RETRY_BACKOFF: Duration = Duration::from_millis(250);

static DIRECTORY_CLIENT: OnceLock<DirectoryClient> = OnceLock::new();
static LOGO_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static ARTWORK_DNS_SLOTS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

type OriginResolver = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// One directory session, including the mirror it has settled on.
///
/// The configurable endpoints are an internal seam for `directorycheck`: the
/// app constructs only the HTTPS production form below, while the example can
/// route validated pretend hostnames to loopback fixtures and exercise this
/// exact retry loop.
pub(crate) struct DirectoryClient {
    http: reqwest::Client,
    discovery_url: String,
    fallback_host: String,
    /// The domain every mirror must sit under.
    domain: String,
    origin_for_host: OriginResolver,
    /// Staying with one host spreads load as requested and keeps paging
    /// coherent when mirrors are at slightly different points in their sync.
    host: Mutex<Option<String>>,
    #[cfg(windows)]
    mirrors: Mutex<Vec<String>>,
}

impl DirectoryClient {
    pub(crate) fn with_endpoints(
        discovery_url: impl Into<String>,
        fallback_host: impl Into<String>,
        domain: impl Into<String>,
        origin_for_host: OriginResolver,
    ) -> Result<Self, String> {
        let fallback_host = fallback_host.into();
        let domain = domain.into().to_ascii_lowercase();
        if !is_directory_host(&fallback_host, &domain) {
            return Err("the directory fallback is not one of its own hosts".into());
        }
        // A redirect is followed only to another of the directory's own hosts
        // over HTTPS. A mirror answering with a redirect to this machine, its
        // network or plain HTTP gets an error rather than a request.
        let redirect_domain = domain.clone();
        let redirects = reqwest::redirect::Policy::custom(move |attempt| {
            let allowed = attempt.url().scheme() == "https"
                && attempt
                    .url()
                    .host_str()
                    .is_some_and(|host| is_directory_host(host, &redirect_domain));
            if attempt.previous().len() > MAX_REDIRECTS {
                attempt.error("radio-browser redirected too many times")
            } else if allowed {
                attempt.follow()
            } else {
                attempt.error("radio-browser redirected away from its own mirrors")
            }
        });
        let http = reqwest::Client::builder()
            .user_agent(UA)
            .connect_timeout(Duration::from_secs(8))
            .redirect(redirects)
            .build()
            .map_err(|error| error.to_string())?;
        Ok(Self {
            http,
            discovery_url: discovery_url.into(),
            fallback_host: fallback_host.to_ascii_lowercase(),
            domain,
            origin_for_host,
            host: Mutex::new(None),
            #[cfg(windows)]
            mirrors: Mutex::new(Vec::new()),
        })
    }

    /// Clear only the host that actually failed. A slow request to an old
    /// mirror must not erase a healthier mirror another request selected in
    /// the meantime.
    fn forget(&self, host: &str) {
        let mut slot = self.host.lock().unwrap();
        if slot
            .as_deref()
            .is_some_and(|current| current.eq_ignore_ascii_case(host))
        {
            *slot = None;
        }
    }

    async fn discover(&self, deadline: tokio::time::Instant) -> Vec<String> {
        let discovery_cap = tokio::time::Instant::now() + DISCOVERY_TIMEOUT;
        let discovery_deadline = discovery_cap.min(deadline);
        let response = match tokio::time::timeout_at(
            discovery_deadline,
            self.http.get(&self.discovery_url).send(),
        )
        .await
        {
            Ok(Ok(response)) if response.status().is_success() => response,
            _ => return Vec::new(),
        };
        let Ok(Ok(body)) =
            tokio::time::timeout_at(discovery_deadline, read_capped(response, MAX_BODY_BYTES))
                .await
        else {
            return Vec::new();
        };
        let mirrors: Vec<Mirror> = match serde_json::from_str(&body) {
            Ok(mirrors) => mirrors,
            Err(_) => return Vec::new(),
        };
        let mut names = directory_host_candidates(
            mirrors.into_iter().filter_map(|mirror| mirror.name),
            &self.domain,
        );
        names.shuffle(&mut rand::thread_rng());
        names
    }

    async fn host(&self, failed_host: Option<&str>, deadline: tokio::time::Instant) -> String {
        // Drop the std guard before discovery. Holding it across an await
        // would make the future unsendable, and Tauri requires Send futures.
        let known = self.host.lock().unwrap().clone();
        if let Some(known) = known {
            if failed_host.is_none_or(|failed| !known.eq_ignore_ascii_case(failed)) {
                return known;
            }
        }

        #[cfg(windows)]
        let discovered = {
            let cached_alternate = failed_host.and_then(|failed| {
                self.mirrors
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|mirror| !mirror.eq_ignore_ascii_case(failed))
                    .cloned()
            });
            if let Some(alternate) = cached_alternate {
                vec![alternate]
            } else {
                let discovery_deadline = if failed_host.is_some() {
                    let now = tokio::time::Instant::now();
                    now + deadline.saturating_duration_since(now) / 2
                } else {
                    deadline
                };
                let discovered = self.discover(discovery_deadline).await;
                if !discovered.is_empty() {
                    self.mirrors.lock().unwrap().clone_from(&discovered);
                }
                discovered
            }
        };
        #[cfg(not(windows))]
        let discovered = self.discover(deadline).await;
        let picked = select_directory_host(&discovered, failed_host, &self.fallback_host);

        // Searches racing through discovery must converge on the host already
        // chosen after their await. The sole exception is the exact failed
        // host when this discovery found a different mirror for the retry.
        let mut slot = self.host.lock().unwrap();
        match slot.as_ref() {
            Some(current)
                if failed_host.is_some_and(|failed| current.eq_ignore_ascii_case(failed))
                    && !current.eq_ignore_ascii_case(&picked) =>
            {
                *slot = Some(picked.clone());
                picked
            }
            Some(current) => current.clone(),
            None => {
                *slot = Some(picked.clone());
                picked
            }
        }
    }

    async fn request_json_once<T: DeserializeOwned>(
        &self,
        host: &str,
        path: &str,
        params: &[(&str, String)],
        deadline: tokio::time::Instant,
        cap: usize,
        description: &str,
    ) -> Result<T, DirectoryAttemptFailure> {
        // Hostnames remain validated even for the internal fixture seam. Only
        // the origin mapping changes; production always resolves to HTTPS.
        if !is_directory_host(host, &self.domain) {
            return Err(DirectoryAttemptFailure::new(
                DirectoryFailure::Request,
                "radio-browser selected an invalid mirror hostname",
            ));
        }
        let origin = (self.origin_for_host)(host);
        let url = format!("{}/json/{path}", origin.trim_end_matches('/'));
        let response = tokio::time::timeout_at(deadline, self.http.get(url).query(params).send())
            .await
            .map_err(|_| {
                DirectoryAttemptFailure::new(
                    DirectoryFailure::Request,
                    "radio-browser request exceeded its total time limit",
                )
            })?
            .map_err(|error| {
                DirectoryAttemptFailure::new(
                    DirectoryFailure::Request,
                    format!("radio-browser: {}", describe(&error)),
                )
            })?;

        let status = response.status();
        if !status.is_success() {
            return Err(DirectoryAttemptFailure::new(
                DirectoryFailure::HttpStatus(status.as_u16()),
                format!("radio-browser answered {status} from {host}"),
            ));
        }

        let body = tokio::time::timeout_at(deadline, read_capped(response, cap))
            .await
            .map_err(|_| {
                DirectoryAttemptFailure::new(
                    DirectoryFailure::Body,
                    "radio-browser response exceeded its total time limit",
                )
            })?
            .map_err(|message| DirectoryAttemptFailure::new(DirectoryFailure::Body, message))?;
        serde_json::from_str(&body).map_err(|error| {
            DirectoryAttemptFailure::new(DirectoryFailure::Json, format!("{description}: {error}"))
        })
    }

    /// Fetch and decode one endpoint, retrying once when a mirror is
    /// transiently unavailable or returns an unreadable response. Discovery,
    /// both attempts, response bodies and the pause all share one deadline.
    pub(crate) async fn get_json<T: DeserializeOwned>(
        &self,
        path: &str,
        params: &[(&str, String)],
        budget: Duration,
        cap: usize,
        description: &str,
    ) -> Result<T, String> {
        let deadline = tokio::time::Instant::now() + budget;
        let mut failed_host: Option<String> = None;

        for attempt in 0..2 {
            let host = self.host(failed_host.as_deref(), deadline).await;
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Err("radio-browser request exceeded its total time limit".into());
            }
            // A connected mirror can stall before the headers or partway
            // through the body. Reserve time to retry both kinds of failure.
            let attempt_deadline = if cfg!(windows) && attempt == 0 {
                now + (deadline - now) / 2
            } else {
                deadline
            };
            match self
                .request_json_once(&host, path, params, attempt_deadline, cap, description)
                .await
            {
                Ok(value) => return Ok(value),
                Err(failure) => {
                    let retryable = directory_failure_forgets_mirror(failure.kind);
                    if retryable {
                        self.forget(&host);
                    }
                    if !retryable || attempt == 1 {
                        return Err(failure.message);
                    }
                    failed_host = Some(host);
                    if deadline.saturating_duration_since(tokio::time::Instant::now())
                        <= RETRY_BACKOFF
                    {
                        return Err(failure.message);
                    }
                    tokio::time::sleep(RETRY_BACKOFF).await;
                }
            }
        }
        unreachable!("the directory request loop has exactly two attempts")
    }
}

struct DirectoryAttemptFailure {
    kind: DirectoryFailure,
    message: String,
}

impl DirectoryAttemptFailure {
    fn new(kind: DirectoryFailure, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

fn directory_client() -> Result<&'static DirectoryClient, String> {
    if let Some(existing) = DIRECTORY_CLIENT.get() {
        return Ok(existing);
    }
    let built = DirectoryClient::with_endpoints(
        SERVERS_URL,
        FALLBACK_HOST,
        DIRECTORY_DOMAIN,
        Arc::new(|host| format!("https://{host}")),
    )?;
    Ok(DIRECTORY_CLIENT.get_or_init(|| built))
}

/// Artwork addresses come from a public directory and are therefore no more
/// trusted than HLS subresources. Reuse that path's checked DNS connector,
/// redirect policy and no-proxy rule so neither an address nor a redirect can
/// turn a logo load into a request to this machine or its private network.
fn logo_client() -> Result<reqwest::Client, String> {
    if let Some(existing) = LOGO_CLIENT.get() {
        return Ok(existing.clone());
    }
    let built = crate::hls::client_builder()
        .dns_resolver(Arc::new(ArtworkDns))
        .build()
        .map_err(|e| e.to_string())?;
    Ok(LOGO_CLIENT.get_or_init(|| built).clone())
}

async fn artwork_dns(host: String) -> std::io::Result<Vec<SocketAddr>> {
    // The OS resolver can remain blocked after a thumbnail is canceled.
    // Keep its slot until that blocking call returns to cap real DNS work.
    let slot = ARTWORK_DNS_SLOTS
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(8)))
        .clone()
        .acquire_owned()
        .await
        .map_err(std::io::Error::other)?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        Ok((host.as_str(), 0).to_socket_addrs()?.collect())
    })
    .await
    .map_err(std::io::Error::other)?
}

struct ArtworkDns;

impl reqwest::dns::Resolve for ArtworkDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addresses = artwork_dns(name.as_str().to_owned()).await?;
            if !public_addresses(&addresses) {
                return Err("that hostname resolves to a non-public address".into());
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub tag: String,
    /// Keep this genre's counted bucket beyond the display limit. It does not
    /// narrow the directory request: a genre cannot count under itself.
    #[serde(default)]
    pub retain_tag: String,
    /// ISO 3166-1 alpha-2, or empty for anywhere.
    #[serde(default)]
    pub country_code: String,
    /// Exactly what the directory calls a format - "MP3", "AAC+" - or empty
    /// for any of them. It matches the whole string, so AAC and AAC+ are two
    /// different answers rather than one being a sort of the other.
    #[serde(default)]
    pub codec: String,
    /// Which band of the bitrate dropdown a station has to fall in - a round
    /// number like "192", or "low" and "high" for the tails either side of
    /// them. Empty for any, which is also the only setting that keeps the many
    /// stations the directory has no bitrate on file for.
    #[serde(default)]
    pub bitrate: String,
    #[serde(default)]
    pub limit: u32,
    #[serde(default)]
    pub offset: u32,
}

/// A page of results, and how many entries the directory offered before the
/// tidying below dropped any. The next page starts at `offered` further in:
/// counting the survivors instead would walk the offset back over ground
/// already covered, and a page that lost one entry would look like the end.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub offered: u32,
    pub stations: Vec<BrowseStation>,
    /// Whether advancing by `offered` reaches a distinct page inside the
    /// catalogue window Browse deliberately exposes.
    pub has_more: bool,
    /// The directory may still have candidates beyond the window we read.
    pub limited: bool,
}

/// What is actually available underneath the filter that is already set: the
/// genres in a chosen country, or the countries that have a chosen genre.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Facets {
    pub tags: Vec<Tag>,
    pub countries: Vec<Country>,
    /// The formats present, counted. Only the ones the format dropdown offers:
    /// the directory carries WMA and a long tail of others, and a filter whose
    /// every result is a station the player cannot open is not worth offering.
    pub codecs: Vec<Bucket>,
    /// One per band the dropdown offers, counted as the filter reads it -
    /// "192" is how many stations report exactly 192k, and "low" how many
    /// report anything under the lowest round number. The counts do not nest
    /// the way a floor's would, and they do not add up to the whole either:
    /// the directory is full of bitrates that are nobody's round number, and
    /// fuller still of stations it has no bitrate for at all.
    pub bitrates: Vec<Bucket>,
    /// Set when the directory had more stations than the tally was allowed to
    /// read, so every count below is a floor rather than the whole truth.
    pub sampled: bool,
}

/// A count against one fixed dropdown entry - a format, or a bitrate.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    /// Exactly the `value` of the option this belongs to.
    pub key: String,
    pub stations: u32,
}

/// One genre the directory has a useful number of stations under.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    /// Exactly what the directory calls it, and what a filter must send back.
    pub value: String,
    /// The same thing, tidied for the list. Not interchangeable with `value`:
    /// a tag long enough to be capped would no longer match anything.
    pub name: String,
    pub stations: u32,
}

/// One country the directory has stations in.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Country {
    pub code: String,
    pub name: String,
    pub stations: u32,
}

/// A station's artwork: where it was found, and the picture itself.
///
/// Both, because the address is worth remembering on the station - so this
/// costs one lookup ever - while the picture is what actually goes on screen.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Art {
    pub url: String,
    pub picture: String,
}

/// One search result, cleaned up enough to show and to save.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrowseStation {
    pub uuid: String,
    /// Valid directory UUIDs from submissions corroborated by this group.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub alias_uuids: Vec<String>,
    pub name: String,
    /// The submitted address: what Listen plays and Save keeps.
    pub url: String,
    /// Where the directory's checker last ended up, or empty. It identifies
    /// the stream when duplicates are compared, and it is what older versions
    /// saved, but it may carry a token or a timestamp that does not last.
    pub resolved_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directory_stream_id: Option<String>,
    /// Earlier hashes that unambiguously identify this checked address.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub legacy_directory_stream_ids: Vec<String>,
    /// Other submitted or checked addresses in this group of duplicates.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    /// The first tag, ready to go into a saved station.
    pub tag: String,
    /// The whole list as the directory has it, for the line underneath.
    pub tags: String,
    pub country: String,
    pub codec: String,
    pub bitrate: u32,
    /// The station's own artwork, if it has any that could be played back.
    pub favicon: String,
    /// Artwork published by other submissions for the same stream.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub artwork_urls: Vec<String>,
    pub votes: i64,
    /// An HLS station. Flagged, not hidden, and no longer a warning: these
    /// play, through hls.js rather than by the webview itself.
    pub hls: bool,
}

/// The directory's own shape. Every field is optional and every number is
/// read loosely: mirrors run different versions of the API, and one field
/// arriving as a string is no reason to throw a whole page of stations away.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Raw {
    stationuuid: Option<String>,
    name: Option<String>,
    url: Option<String>,
    url_resolved: Option<String>,
    tags: Option<String>,
    country: Option<String>,
    countrycode: Option<String>,
    favicon: Option<String>,
    codec: Option<String>,
    bitrate: Option<Value>,
    votes: Option<Value>,
    hls: Option<Value>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawTag {
    name: Option<String>,
    stationcount: Option<Value>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawCountry {
    name: Option<String>,
    iso_3166_1: Option<String>,
    stationcount: Option<Value>,
}

#[derive(Deserialize)]
struct Mirror {
    name: Option<String>,
}

fn number(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(n)) => n.as_i64().or_else(|| {
            n.as_f64().map(|f| {
                f.to_i64().unwrap_or_else(|| {
                    if f.is_sign_negative() {
                        i64::MIN
                    } else {
                        i64::MAX
                    }
                })
            })
        }),
        Some(Value::String(s)) => s.trim().parse().ok(),
        _ => None,
    }
    .unwrap_or(0)
}

fn capped_u32(value: Option<&Value>, cap: u32) -> u32 {
    u32::try_from(number(value).max(0))
        .unwrap_or(u32::MAX)
        .min(cap)
}

/// Read a response body, refusing to buffer more than the cap.
async fn read_capped(response: reqwest::Response, cap: usize) -> Result<String, String> {
    let mut body: Vec<u8> = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| describe(&e))?;
        if body.len() + chunk.len() > cap {
            return Err("that mirror sent far more than a page of stations".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&body).into_owned())
}

/// The countries the directory has anything in, in the order a person would
/// look through them.
pub async fn countries() -> Result<Vec<Country>, String> {
    countries_with(directory_client()?).await
}

async fn countries_with(directory: &DirectoryClient) -> Result<Vec<Country>, String> {
    let raw: Vec<RawCountry> = directory
        .get_json(
            "countries",
            &[("hidebroken", "true".into())],
            Duration::from_secs(20),
            MAX_BODY_BYTES,
            "radio-browser sent an unreadable country list",
        )
        .await?;
    let mut out: Vec<Country> = raw
        .into_iter()
        .filter_map(|entry| {
            let code = normalized_country_code(entry.iso_3166_1.as_deref()?)?;
            let name = clean_name(entry.name.as_deref().unwrap_or_default(), 60);
            let stations = capped_u32(entry.stationcount.as_ref(), 10_000_000);
            // A country with nothing in it is a line to scroll past, not a
            // filter anybody wants.
            if name.is_empty() || stations == 0 {
                return None;
            }
            Some(Country {
                code,
                name,
                stations,
            })
        })
        .collect();
    out.sort_by_key(|entry| sort_key(&entry.name));
    Ok(out)
}

/// The genres worth offering as a filter, in the order a person would look
/// through them.
pub async fn tags() -> Result<Vec<Tag>, String> {
    let raw: Vec<RawTag> = directory_client()?
        .get_json(
            "tags",
            &[
                ("hidebroken", "true".into()),
                ("order", "stationcount".into()),
                ("reverse", "true".into()),
                ("limit", TAG_LIMIT.to_string()),
            ],
            Duration::from_secs(20),
            MAX_BODY_BYTES,
            "radio-browser sent an unreadable genre list",
        )
        .await?;
    let mut out: Vec<Tag> = raw
        .into_iter()
        .filter_map(|entry| {
            let value = entry.name.as_deref().unwrap_or_default().trim().to_string();
            let name = clean_name(&value, 40);
            let stations = capped_u32(entry.stationcount.as_ref(), 10_000_000);
            if value.is_empty() || name.is_empty() || stations == 0 {
                return None;
            }
            Some(Tag {
                value,
                name,
                stations,
            })
        })
        .collect();
    out.sort_by_key(|entry| sort_key(&entry.name));
    Ok(out)
}

/// The format and bitrate filters as the directory wants them. Both are left
/// out when unset: `codec=` empty asks for stations whose format is the empty
/// string, which is not what "any format" means.
fn quality_params(query: &Query, params: &mut Vec<(&'static str, String)>) {
    let codec = clean_name(&query.codec, 16);
    if !codec.is_empty() {
        params.push(("codec", codec));
    }
    // Always a floor and a ceiling together: the directory has no "equals"
    // filter, and a floor on its own hands back everything above the number
    // asked for. A round number sets both to itself; "low" and "high" are the
    // same pair of parameters with the two ends further apart.
    if let Some(band) = bitrate_band_by_key(query.bitrate.trim()) {
        params.push(("bitrateMin", band.min.to_string()));
        params.push(("bitrateMax", band.max.to_string()));
    }
}

/// The genres found in a chosen country, and the countries that carry a chosen
/// genre. Radio-browser publishes no crossed counts, so the stations are read
/// and tallied. That is a megabyte or two, so the webview asks only when a
/// filter changes and remembers the answer.
pub async fn facets(query: Query) -> Result<Facets, String> {
    facets_with(directory_client()?, query).await
}

pub(crate) async fn facets_with(
    directory: &DirectoryClient,
    query: Query,
) -> Result<Facets, String> {
    let name = DirectoryNameSearch::new(&query.name);
    let mut params = station_params(&query, &name);
    params.push(("limit", FACET_LIMIT.to_string()));

    let raw: Vec<Raw> = directory
        .get_json(
            "stations/search",
            &params,
            Duration::from_secs(60),
            MAX_FACET_BYTES,
            "radio-browser sent something unreadable",
        )
        .await?;
    let sampled = u32::try_from(raw.len()).unwrap_or(u32::MAX) >= FACET_LIMIT;

    let matching = raw
        .iter()
        .take(usize::try_from(FACET_LIMIT).expect("directory tally size fits in usize"))
        .filter(|entry| name.matches(entry.name.as_deref().unwrap_or_default()));
    let counted = tally_directory_facets_with_uuids(
        matching.map(|entry| {
            (
                DirectoryFacetEntry {
                    url: entry.url.as_deref().unwrap_or_default(),
                    resolved_url: entry.url_resolved.as_deref().unwrap_or_default(),
                    name: entry.name.as_deref().unwrap_or_default(),
                    tags: entry.tags.as_deref().unwrap_or_default(),
                    country_code: entry.countrycode.as_deref().unwrap_or_default(),
                    country_name: entry.country.as_deref().unwrap_or_default(),
                    codec: entry.codec.as_deref().unwrap_or_default(),
                    bitrate: capped_u32(entry.bitrate.as_ref(), u32::MAX),
                },
                entry.stationuuid.as_deref(),
            )
        }),
        cfg!(windows),
    );

    let tags = directory_tag_buckets(counted.tags, FACET_TAGS, &query.retain_tag)
        .into_iter()
        .map(|tag| Tag {
            name: tag.name,
            value: tag.value,
            stations: tag.stations,
        })
        .collect();

    let mut countries: Vec<Country> = counted
        .countries
        .into_iter()
        .map(|(code, (name, stations))| Country {
            code,
            name,
            stations,
        })
        .collect();
    countries.sort_by_key(|country| sort_key(&country.name));

    let codecs = DIRECTORY_CODECS
        .iter()
        .zip(counted.codecs)
        .map(|(key, stations)| Bucket {
            key: key.to_string(),
            stations,
        })
        .collect();
    let bitrates = BITRATE_BANDS
        .iter()
        .zip(counted.bitrates)
        .map(|(band, stations)| Bucket {
            key: band.key.to_string(),
            stations,
        })
        .collect();

    Ok(Facets {
        tags,
        countries,
        codecs,
        bitrates,
        sampled,
    })
}

#[derive(Debug, Serialize)]
pub struct LogoFailure {
    pub message: String,
    pub retryable: bool,
}

impl LogoFailure {
    fn permanent(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
        }
    }

    pub(crate) fn retryable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: true,
        }
    }
}

/// Fetch a station's artwork and hand it back as a data URL.
///
/// It has to come through here rather than being loaded by the webview: the
/// content security policy allows no remote images, and even without it a
/// broadcaster's logo host does not send the CORS headers WebGL wants before
/// it will accept a cross-origin picture as a texture. Reading it here and
/// passing the bytes along inline sidesteps both.
pub async fn logo(url: &str) -> Result<String, LogoFailure> {
    let url = reqwest::Url::parse(url.trim())
        .map_err(|_| LogoFailure::permanent("that is not an http address"))?;
    if !public_http_destination_allowed(url.scheme(), url.host_str().unwrap_or("")) {
        return Err(LogoFailure::permanent(
            "that logo address is not a public HTTP address",
        ));
    }

    let response = logo_client()
        .map_err(LogoFailure::retryable)?
        .get(url)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| {
            let message = describe(&e);
            let detail = message.to_ascii_lowercase();
            if e.is_redirect() || detail.contains("non-public address") {
                LogoFailure::permanent(message)
            } else {
                LogoFailure::retryable(message)
            }
        })?;
    logo_response(response).await
}

pub(crate) async fn logo_response(response: reqwest::Response) -> Result<String, LogoFailure> {
    if !response.status().is_success() {
        let status = response.status();
        let message = format!("the logo host answered {status}");
        return Err(
            if status.is_server_error()
                || status == reqwest::StatusCode::REQUEST_TIMEOUT
                || status == reqwest::StatusCode::TOO_MANY_REQUESTS
            {
                LogoFailure::retryable(message)
            } else {
                LogoFailure::permanent(message)
            },
        );
    }

    let mut bytes: Vec<u8> = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| LogoFailure::retryable(describe(&e)))?;
        if bytes.len() + chunk.len() > MAX_LOGO_BYTES {
            return Err(LogoFailure::permanent(
                "that is far larger than a station logo",
            ));
        }
        bytes.extend_from_slice(&chunk);
    }

    // By what it is, not by what it was labelled: half of these are served as
    // octet-stream, and a fair few links have rotted into an error page.
    let kind = station_image_kind(&bytes)
        .ok_or_else(|| LogoFailure::permanent("that address is not a picture"))?;
    Ok(format!("data:{kind};base64,{}", BASE64.encode(&bytes)))
}

/// Artwork submitted for one exact stream URL, still carrying both URL forms
/// long enough to verify the directory did not answer with a namesake.
pub(crate) async fn art_candidates<F>(
    directory: &DirectoryClient,
    query_url: &str,
    requested_url: &str,
    requested_resolved: &str,
    public_hosts: &mut HashMap<String, Result<bool, &'static str>>,
    resolve: impl FnOnce(String) -> F,
) -> Result<Vec<String>, String>
where
    F: Future<Output = std::io::Result<Vec<SocketAddr>>>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let url = reqwest::Url::parse(query_url).map_err(|error| error.to_string())?;
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    if host.parse::<IpAddr>().is_err() {
        let host = host.to_owned();
        let public = if let Some(&public) = public_hosts.get(&host) {
            public
        } else {
            // DNS can make a public-looking name private. Inspect all its
            // answers before sharing the URL, within the lookup budget.
            let public =
                match tokio::time::timeout(Duration::from_secs(8), resolve(host.clone())).await {
                    Ok(Ok(addrs)) => Ok(public_addresses(&addrs)),
                    Ok(Err(_)) => Err("Could not resolve the station host for artwork lookup"),
                    Err(_) => Err("Station host resolution timed out during artwork lookup"),
                };
            public_hosts.insert(host, public);
            public
        };
        if !public? {
            return Ok(Vec::new());
        }
    }
    let params = &[("url", query_url.to_string())];
    let raw: Vec<Raw> = directory
        .get_json(
            "stations/byurl",
            params,
            deadline.saturating_duration_since(tokio::time::Instant::now()),
            MAX_BODY_BYTES,
            "radio-browser sent something unreadable",
        )
        .await?;
    Ok(raw
        .iter()
        .filter(|entry| {
            artwork_stream_matches(
                entry.url.as_deref().unwrap_or_default(),
                entry.url_resolved.as_deref().unwrap_or_default(),
                requested_url,
                requested_resolved,
            )
        })
        .filter_map(|entry| playable_url(entry.favicon.as_deref().unwrap_or_default(), ""))
        .collect())
}

#[cfg(windows)]
pub(crate) fn artwork_stream_matches(
    entry_url: &str,
    entry_resolved: &str,
    requested_url: &str,
    requested_resolved: &str,
) -> bool {
    let wanted = [requested_url, requested_resolved]
        .map(|url| resolved_directory_url(url).map(|url| directory_endpoint_key(&url)));
    [entry_url, entry_resolved]
        .into_iter()
        .filter_map(resolved_directory_url)
        .map(|url| directory_endpoint_key(&url))
        .any(|entry| wanted.iter().flatten().any(|key| key == &entry))
}

/// Find artwork only on directory entries for this exact stream.
///
/// The player's submitted and resolved addresses are both searched and
/// matched. The directory's by-URL lookup reads only the addresses people
/// submitted, never its own `url_resolved`, which is one reason Browse saves
/// the submitted address: a station saved under the resolved one finds artwork
/// only if somebody happened to submit that exact address too.
///
/// A station name is not an identity: the directory contains many unrelated
/// broadcasters called "Radio One", and borrowing the first one's logo is
/// worse than leaving the crystal bare. Previously failed or decode-rejected
/// addresses may be excluded so another submission for the stream can win.
pub async fn art(
    url: &str,
    resolved_url: &str,
    excluded_urls: &[String],
) -> Result<Option<Art>, String> {
    let requested_url = url.trim();
    let requested_resolved = resolved_url.trim();
    let queries = art_query_urls(requested_url, requested_resolved);
    if queries.exact.is_empty() {
        return Ok(None);
    }
    let directory = directory_client()?;

    let excluded: HashSet<&str> = excluded_urls
        .iter()
        .map(|url| url.trim())
        .filter(|url| !url.is_empty())
        .collect();
    let mut lookup_failure: Option<String> = None;
    let mut tried: HashSet<String> = HashSet::new();
    let mut fetch_failure: Option<String> = None;
    let mut public_hosts = HashMap::new();
    let fallback = if cfg!(windows) {
        &[][..]
    } else {
        &queries.fallback
    };
    for phase in [&queries.exact[..], fallback] {
        if tried.len() >= MAX_ART_TRIES {
            break;
        }
        let mut candidates = Vec::new();
        for query in phase {
            let found = art_candidates(
                directory,
                query,
                requested_url,
                requested_resolved,
                &mut public_hosts,
                artwork_dns,
            )
            .await;
            match found {
                Ok(found) => candidates.extend(found),
                Err(error) => {
                    if lookup_failure.is_none() {
                        lookup_failure = Some(error);
                    }
                }
            }
        }

        for favicon in candidates {
            if excluded.contains(favicon.trim()) || tried.contains(&favicon) {
                continue;
            }
            if tried.len() >= MAX_ART_TRIES {
                break;
            }
            tried.insert(favicon.clone());
            match logo(&favicon).await {
                Ok(picture) => {
                    return Ok(Some(Art {
                        url: favicon,
                        picture,
                    }));
                }
                Err(failure) if failure.retryable => {
                    if fetch_failure.is_none() {
                        fetch_failure = Some(failure.message);
                    }
                }
                Err(_) => {}
            }
        }
    }

    if let Some(error) = fetch_failure.or(lookup_failure) {
        Err(error)
    } else {
        Ok(None)
    }
}

fn station_params(query: &Query, name: &DirectoryNameSearch) -> Vec<(&'static str, String)> {
    let mut params: Vec<(&str, String)> = vec![
        // Stations the directory's own checker cannot reach are not worth
        // offering: everything here is meant to be pressed and heard.
        ("hidebroken", "true".into()),
        ("order", ORDER.into()),
        ("reverse", "false".into()),
        ("name", name.pattern.clone()),
    ];
    if let Some(tag) = exact_tag_filter(&query.tag) {
        params.push(("tag", tag.value));
        params.push(("tagExact", tag.exact.to_string()));
    }
    // Sent only when it is really a country code. A filter the directory
    // cannot make sense of would quietly return nothing at all.
    if let Some(code) = normalized_country_code(&query.country_code) {
        params.push(("countrycode", code));
    }
    quality_params(query, &mut params);
    params
}

fn browse_station(entry: Raw) -> Option<BrowseStation> {
    let url = listen_url(
        entry.url.as_deref().unwrap_or_default(),
        entry.url_resolved.as_deref().unwrap_or_default(),
    )?;
    let name = clean_name(entry.name.as_deref().unwrap_or_default(), 60);
    if name.is_empty() {
        return None;
    }
    let resolved_url = resolved_directory_url(entry.url_resolved.as_deref().unwrap_or_default())
        .unwrap_or_default();
    let (directory_stream_id, legacy_directory_stream_ids) =
        directory_stream_identity(&url, &resolved_url)
            .map(|identity| (Some(identity.id), identity.legacy_ids))
            .unwrap_or_default();

    let tags = clean_name(entry.tags.as_deref().unwrap_or_default(), 120);
    let hls = number(entry.hls.as_ref()) != 0
        && (!resolved_url.is_empty()
            || entry
                .url_resolved
                .as_deref()
                .unwrap_or_default()
                .trim()
                .is_empty());
    let uuid = if cfg!(windows) {
        entry
            .stationuuid
            .as_deref()
            .and_then(directory_station_uuid)
            .unwrap_or_default()
    } else {
        entry.stationuuid.unwrap_or_default()
    };
    Some(BrowseStation {
        uuid,
        alias_uuids: Vec::new(),
        name,
        directory_stream_id,
        legacy_directory_stream_ids,
        url,
        resolved_url,
        aliases: Vec::new(),
        tag: first_tag(&tags, 24),
        tags,
        country: clean_name(entry.country.as_deref().unwrap_or_default(), 40),
        // http(s) only, and by the same rule a stream URL is held to: the
        // directory carries `file:` and worse in this field.
        favicon: playable_url(entry.favicon.as_deref().unwrap_or_default(), "").unwrap_or_default(),
        artwork_urls: Vec::new(),
        codec: clean_name(entry.codec.as_deref().unwrap_or_default(), 12),
        bitrate: capped_u32(entry.bitrate.as_ref(), 100_000),
        votes: number(entry.votes.as_ref()),
        hls,
    })
}

fn collapse_stations(stations: Vec<BrowseStation>) -> Vec<BrowseStation> {
    let keys: Vec<_> = stations
        .iter()
        .map(|station| {
            let (url, resolved) =
                directory_stream_keys(&station.url, &station.resolved_url, cfg!(windows));
            (url, resolved, station.uuid.clone())
        })
        .collect();
    let mut groups = DirectoryStreamGroups::default();
    let ids: Vec<_> = keys
        .iter()
        .map(|(url, resolved, uuid)| {
            let uuid = (cfg!(windows) && !uuid.is_empty()).then_some(uuid.as_str());
            groups.add_with_uuid(url, resolved, uuid)
        })
        .collect();
    let mut positions = HashMap::new();
    let mut kept: Vec<BrowseStation> = Vec::new();
    for (id, mut station) in ids.into_iter().zip(stations) {
        let root = groups.root(id);
        let next = kept.len();
        let index = *positions.entry(root).or_insert(next);
        if index == next {
            kept.push(station);
            continue;
        }
        // The highest-voted submission takes the first appearance's position.
        let winner = &mut kept[index];
        let replacing = station.votes > winner.votes;
        if replacing {
            std::mem::swap(winner, &mut station);
            std::mem::swap(&mut winner.aliases, &mut station.aliases);
            winner
                .aliases
                .retain(|url| url != &winner.url && url != &winner.resolved_url);
        }
        if cfg!(windows) {
            winner.alias_uuids = directory_station_uuids(
                std::iter::once(winner.uuid.as_str())
                    .chain(winner.alias_uuids.iter().map(String::as_str))
                    .chain(std::iter::once(station.uuid.as_str()))
                    .chain(station.alias_uuids.iter().map(String::as_str)),
            )
            .into_iter()
            .filter(|uuid| uuid != &winner.uuid)
            .collect();
        }
        let favicon = winner.favicon.as_str();
        let alternate = station.favicon.as_str();
        winner.artwork_urls = station_artwork_urls(
            std::iter::once(favicon)
                .chain(replacing.then_some(alternate))
                .chain(winner.artwork_urls.iter().map(String::as_str))
                .chain(std::iter::once(alternate))
                .chain(station.artwork_urls.iter().map(String::as_str)),
        )
        .into_iter()
        .filter(|url| url != favicon)
        .collect();
        for address in [station.url, station.resolved_url] {
            if !address.is_empty()
                && address != winner.url
                && address != winner.resolved_url
                && !winner.aliases.contains(&address)
            {
                winner.aliases.push(address);
            }
        }
    }
    kept
}

pub async fn search(query: Query) -> Result<Page, String> {
    search_with(directory_client()?, query).await
}

pub(crate) async fn search_with(directory: &DirectoryClient, query: Query) -> Result<Page, String> {
    let page = directory_page_window(query.limit, query.offset);
    let page_limit = usize::try_from(page.limit).expect("directory page size fits in usize");
    let name = DirectoryNameSearch::new(&query.name);
    let scans_phrase = name.checks_phrase();
    let mut params = station_params(&query, &name);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut stations = Vec::new();
    let start = if scans_phrase {
        query.offset.min(FACET_LIMIT)
    } else {
        page.offset
    };
    let mut offset = start;
    let (has_more, limited) = loop {
        let remaining = FACET_LIMIT.saturating_sub(offset);
        let limit = if scans_phrase {
            // Start small for precise names. If the wider radio-browser pattern
            // finds unrelated words between terms, scan past them in larger
            // batches under one deadline and the same raw window as the tally.
            let batch = if offset == start {
                page.limit
            } else {
                NAME_SCAN_BATCH
            };
            batch.min(remaining)
        } else {
            page.limit
        };
        if limit == 0 {
            break (false, true);
        }
        params.push(("limit", limit.to_string()));
        params.push(("offset", offset.to_string()));
        let mut raw: Vec<Raw> = directory
            .get_json(
                "stations/search",
                &params,
                deadline.saturating_duration_since(tokio::time::Instant::now()),
                MAX_BODY_BYTES,
                "radio-browser sent something unreadable",
            )
            .await?;
        params.truncate(params.len() - 2);
        raw.truncate(usize::try_from(limit).expect("directory request size fits in usize"));
        let offered =
            u32::try_from(raw.len()).map_err(|_| "Too many stations in one directory response")?;
        let end = offset + offered;
        for entry in raw {
            offset += 1;
            if name.matches(entry.name.as_deref().unwrap_or_default()) {
                if let Some(station) = browse_station(entry) {
                    stations.push(station);
                }
            }
            if scans_phrase && stations.len() >= page_limit {
                break;
            }
        }
        if !scans_phrase {
            let more = page.has_more(offered);
            break (more, offered >= limit && !more);
        }
        let more_candidates = offset < end || offered >= limit;
        if !more_candidates || offset >= FACET_LIMIT {
            break (false, more_candidates);
        }
        if stations.len() >= page_limit {
            break (true, false);
        }
    };
    Ok(Page {
        offered: offset - start,
        stations: collapse_stations(stations),
        has_more,
        limited,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn directory_fixture(body: String) -> (DirectoryClient, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let discovery = format!("{origin}/json/servers");
        let directory = DirectoryClient::with_endpoints(
            discovery,
            "good.example",
            "example",
            Arc::new(move |_| origin.clone()),
        )
        .unwrap();
        let fixture = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                    let mut buffer = [0; 1024];
                    let read = socket.read(&mut buffer).await.unwrap();
                    assert!(read > 0, "fixture received an incomplete request");
                    request.extend_from_slice(&buffer[..read]);
                }
                let request = String::from_utf8(request).unwrap();
                let path = request.split_ascii_whitespace().nth(1).unwrap();
                let discovery = path == "/json/servers";
                let response_body = if discovery {
                    r#"[{"name":"good.example"}]"#
                } else {
                    &body
                };
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                    response_body.len()
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
                if !discovery {
                    return path.to_owned();
                }
            }
        });
        (directory, fixture)
    }

    #[tokio::test]
    async fn country_selector_rejects_whole_malformed_codes() {
        let (directory, fixture) = directory_fixture(
            r#"[
                {"name":"Wrong US","iso_3166_1":"USA","stationcount":6},
                {"name":"Wrong PY","iso_3166_1":"PY\u0000","stationcount":6},
                {"name":"United States","iso_3166_1":"us","stationcount":2}
            ]"#
            .into(),
        )
        .await;
        let countries = countries_with(&directory).await.unwrap();
        assert!(fixture.await.unwrap().starts_with("/json/countries?"));
        assert_eq!(countries.len(), 1);
        assert_eq!(countries[0].name, "United States");
        let query = Query {
            country_code: countries[0].code.clone(),
            ..Query::default()
        };
        let params = station_params(&query, &DirectoryNameSearch::new(&query.name));
        assert!(params.contains(&("countrycode", "US".into())));
    }

    #[tokio::test]
    async fn facets_reject_whole_malformed_country_codes() {
        let (directory, fixture) = directory_fixture(
            r#"[
                {"name":"First","url":"https://radio.example/one","country":"Wrong US","countrycode":"USA","codec":"MP3"},
                {"name":"Second","url":"https://radio.example/two","country":"United States","countrycode":"us","codec":"MP3"}
            ]"#
                .into(),
        )
        .await;
        let facets = facets_with(&directory, Query::default()).await.unwrap();
        assert!(fixture.await.unwrap().contains("&limit=5000"));
        assert_eq!(facets.countries.len(), 1);
        assert_eq!(facets.countries[0].code, "US");
        assert_eq!(facets.countries[0].name, "United States");
        assert_eq!(facets.countries[0].stations, 1);
        assert_eq!(facets.codecs[0].stations, 2);
        assert!(!facets.sampled);
    }

    #[tokio::test]
    async fn facets_tally_only_the_first_five_thousand_raw_rows() {
        let mut rows = vec![serde_json::json!({}); 5001];
        rows[4999] =
            serde_json::json!({"name":"Inside", "url":"https://radio.example/in", "codec":"MP3"});
        rows[5000] =
            serde_json::json!({"name":"Outside", "url":"https://radio.example/out", "codec":"AAC"});
        let (directory, fixture) = directory_fixture(serde_json::to_string(&rows).unwrap()).await;
        let facets = facets_with(&directory, Query::default()).await.unwrap();
        assert!(fixture.await.unwrap().contains("&limit=5000"));
        assert_eq!(facets.codecs[0].stations, 1);
        assert_eq!(facets.codecs[1].stations, 0);
        assert!(facets.sampled);
    }

    fn stations_json(names: &[&str]) -> String {
        serde_json::to_string(
            &names
                .iter()
                .enumerate()
                .map(|(index, name)| {
                    serde_json::json!({
                        "name": name,
                        "url": format!("https://radio.example/{index}"),
                    })
                })
                .collect::<Vec<_>>(),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn search_consumes_at_most_the_requested_page() {
        for (input, offered, has_more) in [
            (&["First", "Second", "Outside page"][..], 2, true),
            (&["First", "Second"][..], 2, true),
            (&["First"][..], 1, false),
        ] {
            let (directory, fixture) = directory_fixture(stations_json(input)).await;
            let page = search_with(
                &directory,
                Query {
                    limit: 2,
                    ..Query::default()
                },
            )
            .await
            .unwrap();
            assert!(fixture.await.unwrap().contains("&limit=2&offset=0"));
            let names: Vec<_> = page
                .stations
                .iter()
                .map(|station| station.name.as_str())
                .collect();
            assert_eq!(names, input[..offered]);
            assert_eq!(page.offered, u32::try_from(offered).unwrap());
            assert_eq!(page.has_more, has_more);
            assert!(!page.limited);
        }
    }

    #[tokio::test]
    async fn an_odd_or_missing_homepage_does_not_cost_the_page() {
        let (directory, fixture) = directory_fixture(
            r#"[
                {"name":"Missing","url":"https://radio.example/missing","votes":5},
                {"name":"Text","url":"https://radio.example/text","homepage":"https://radio.example","votes":4},
                {"name":"Null","url":"https://radio.example/null","homepage":null,"votes":3},
                {"name":"Number","url":"https://radio.example/number","homepage":7,"votes":2},
                {"name":"Object","url":"https://radio.example/object","homepage":{"url":[]},"votes":"1"}
            ]"#
            .into(),
        )
        .await;
        let page = search_with(
            &directory,
            Query {
                limit: 5,
                ..Query::default()
            },
        )
        .await
        .unwrap();
        fixture.await.unwrap();
        let stations: Vec<_> = page
            .stations
            .iter()
            .map(|station| (station.name.as_str(), station.url.as_str(), station.votes))
            .collect();
        assert_eq!(
            stations,
            [
                ("Missing", "https://radio.example/missing", 5),
                ("Text", "https://radio.example/text", 4),
                ("Null", "https://radio.example/null", 3),
                ("Number", "https://radio.example/number", 2),
                ("Object", "https://radio.example/object", 1),
            ]
        );
        assert_eq!(page.offered, 5);
        assert!(page.has_more);
    }

    #[tokio::test]
    async fn phrase_search_counts_filtered_rows_and_stops_at_the_raw_window() {
        let (directory, fixture) =
            directory_fixture(stations_json(&["Alpha distractor Beta", "Alpha Beta"])).await;
        let page = search_with(
            &directory,
            Query {
                name: "Alpha Beta".into(),
                limit: 2,
                offset: 4999,
                ..Query::default()
            },
        )
        .await
        .unwrap();
        assert!(fixture.await.unwrap().contains("&limit=1&offset=4999"));
        assert!(page.stations.is_empty());
        assert_eq!(page.offered, 1);
        assert!(!page.has_more);
        assert!(page.limited);
    }
}
