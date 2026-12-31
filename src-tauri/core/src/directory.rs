//! Tidying up what the radio-browser.info directory hands back.
//!
//! Its entries are submitted by the public, so names arrive padded with
//! newlines and stray control characters, tags arrive as one comma-separated
//! run, and the address that actually plays is sometimes only in
//! `url_resolved`. None of that needs the network, so it lives here where it
//! can be tested.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use sha2::{Digest, Sha256};
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

use crate::network::StationNetwork;

/// Formats the Browse tab can hand to the player.
pub const DIRECTORY_CODECS: [&str; 5] = ["MP3", "AAC", "AAC+", "OGG", "FLAC"];

/// The last directory offset Browse deliberately exposes. The catalogue is
/// for narrowing and searching rather than walking indefinitely.
pub const DIRECTORY_MAX_OFFSET: u32 = 1000;

/// The directory request derived from a caller's paging values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirectoryPageWindow {
    pub limit: u32,
    pub offset: u32,
}

impl DirectoryPageWindow {
    /// A next request can advance only while this page was full and the offset
    /// cap has not been reached. In particular, a full page at the cap must not
    /// invite the caller to request the same clamped page forever.
    #[must_use]
    pub fn has_more(self, offered: u32) -> bool {
        offered >= self.limit && self.offset.saturating_add(offered) <= DIRECTORY_MAX_OFFSET
    }
}

#[must_use]
pub fn directory_page_window(limit: u32, offset: u32) -> DirectoryPageWindow {
    DirectoryPageWindow {
        limit: limit.clamp(1, 100),
        offset: offset.min(DIRECTORY_MAX_OFFSET),
    }
}

/// A selected tag is one concrete dropdown value. Radio Browser's ordinary
/// `tag` search is a substring search, so it must travel with `tagExact=true`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectoryTagFilter {
    pub value: String,
    pub exact: bool,
}

#[must_use]
pub fn exact_tag_filter(raw: &str) -> Option<DirectoryTagFilter> {
    let value = raw.trim();
    (!value.is_empty()).then(|| DirectoryTagFilter {
        value: value.to_string(),
        exact: true,
    })
}

/// Which directory failures mean the session should choose another mirror.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectoryFailure {
    Request,
    HttpStatus(u16),
    Body,
    Json,
}

#[must_use]
pub fn directory_failure_forgets_mirror(failure: DirectoryFailure) -> bool {
    match failure {
        DirectoryFailure::Request | DirectoryFailure::Body | DirectoryFailure::Json => true,
        DirectoryFailure::HttpStatus(status) => (500..600).contains(&status),
    }
}

/// Is this one of the directory's own hosts: the domain itself or a name
/// beneath it?
///
/// Being a plain hostname is not enough. `127.0.0.1` and `localhost` are both
/// plain hostnames, so a mirror list or a redirect naming them would otherwise
/// turn a directory request into one aimed at this machine.
#[must_use]
pub fn is_directory_host(name: &str, domain: &str) -> bool {
    if !is_hostname(name) || domain.is_empty() {
        return false;
    }
    let name = name.to_ascii_lowercase();
    let domain = domain.to_ascii_lowercase();
    name == domain
        || name
            .strip_suffix(&domain)
            .is_some_and(|rest| rest.ends_with('.'))
}

/// Valid mirror names under `domain`, once each and in the order the
/// directory supplied.
///
/// The servers endpoint currently repeats a hostname when both its IPv4 and
/// IPv6 addresses are healthy. Those are two routes to one mirror, not two
/// useful retry choices. Hostnames compare without regard to ASCII case, so
/// normalising here also prevents a differently-cased duplicate from slipping
/// through.
pub fn directory_host_candidates<I, S>(names: I, domain: &str) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut seen = HashSet::new();
    names
        .into_iter()
        .filter_map(|name| {
            let name = name.as_ref();
            if !is_directory_host(name, domain) {
                return None;
            }
            let normalised = name.to_ascii_lowercase();
            seen.insert(normalised.clone()).then_some(normalised)
        })
        .collect()
}

/// Choose from an already ordered mirror list, avoiding the failed host when
/// another one is available. An empty discovery on a retry keeps the previous
/// host: a temporary failure to list mirrors must not invent a second server.
#[must_use]
pub fn select_directory_host(
    candidates: &[String],
    failed_host: Option<&str>,
    fallback_host: &str,
) -> String {
    if let Some(candidate) = candidates
        .iter()
        .find(|candidate| failed_host.is_none_or(|failed| !candidate.eq_ignore_ascii_case(failed)))
    {
        return candidate.clone();
    }
    candidates
        .first()
        .cloned()
        .or_else(|| failed_host.map(str::to_string))
        .unwrap_or_else(|| fallback_host.to_string())
}

/// Collapse a directory name onto one line and cap it at `max` characters.
///
/// Control characters are turned into spaces rather than dropped: a name sent
/// as "Jazz\nFM" is two words, not "`JazzFM`".
#[must_use]
pub fn clean_name(raw: &str, max: usize) -> String {
    let flattened: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let mut out = String::new();
    for word in flattened.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    // By characters, not bytes: half of a multi-byte character is not a name.
    if out.chars().count() > max {
        out = out
            .chars()
            .take(max)
            .collect::<String>()
            .trim_end()
            .to_string();
    }
    out
}

/// Radio Browser searches the submitted name with SQL LIKE. Escape literal
/// pattern characters and let each displayed space cover raw whitespace runs.
/// The local comparison rejects candidates with other characters in that gap.
pub struct DirectoryNameSearch {
    pub pattern: String,
    phrase: Option<String>,
}

impl DirectoryNameSearch {
    #[must_use]
    pub fn new(raw: &str) -> Self {
        let name = clean_name(raw, usize::MAX);
        let phrase = name.contains(' ').then(|| fold_directory_name(&name));
        let mut pattern = String::new();
        for ch in name.chars() {
            match ch {
                ' ' => pattern.push('%'),
                '%' | '_' | '\\' => {
                    pattern.push('\\');
                    pattern.push(ch);
                }
                _ => pattern.push(ch),
            }
        }
        Self { pattern, phrase }
    }

    #[must_use]
    pub fn checks_phrase(&self) -> bool {
        self.phrase.is_some()
    }

    #[must_use]
    pub fn matches(&self, name: &str) -> bool {
        self.phrase.as_ref().is_none_or(|phrase| {
            fold_directory_name(&clean_name(name, usize::MAX)).contains(phrase)
        })
    }
}

fn fold_directory_name(name: &str) -> String {
    name.nfd()
        .filter(|&ch| !is_combining_mark(ch))
        .flat_map(char::to_lowercase)
        .collect()
}

/// The most useful tag out of the directory's comma-separated list, cleaned
/// and capped the same way a hand-typed one would be.
///
/// Bare years are skipped where there is anything else - the directory is
/// full of stations tagged "1930,1940,1950,...,jazz", and the genre eleven
/// entries along says far more than the decade at the front.
#[must_use]
pub fn first_tag(raw: &str, max: usize) -> String {
    let mut fallback = String::new();
    for tag in raw.split(',').map(|tag| clean_name(tag, max)) {
        if tag.is_empty() {
            continue;
        }
        if !tag.chars().all(|c| c.is_ascii_digit()) {
            return tag;
        }
        if fallback.is_empty() {
            fallback = tag;
        }
    }
    fallback
}

/// The stream a directory entry stands for, preferring the address the
/// directory has already followed: two submissions that reach the same stream
/// through different playlists are one station. Only HTTP(S) addresses qualify.
#[must_use]
pub fn playable_url(url: &str, resolved: &str) -> Option<String> {
    first_http_url([resolved, url])
}

pub const MAX_STATION_ARTWORK_URLS: usize = 8;

#[must_use]
pub fn is_station_artwork_url(address: &str) -> bool {
    address.len() <= 4096 && parse_http_url(address).is_some()
}

/// Keep a small, ordered set of distinct artwork addresses for one stream.
pub fn station_artwork_urls<'a>(addresses: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut urls = Vec::new();
    for address in addresses {
        let address = address.trim();
        if is_station_artwork_url(address) && !urls.iter().any(|url| url == address) {
            urls.push(address.to_owned());
            if urls.len() == MAX_STATION_ARTWORK_URLS {
                break;
            }
        }
    }
    urls
}

/// The address to play and to save: the one that was submitted.
///
/// `url_resolved` is wherever the directory's checker last ended up, and that
/// is not always somewhere to come back to. It can carry a short-lived token,
/// or the time of the check itself, so it changes every time the station is
/// checked. The submitted address is what the broadcaster published, and the
/// player follows its playlist or redirect afresh each time. The resolved form
/// stands in only when the submitted one is not a valid HTTP(S) URL.
#[must_use]
pub fn listen_url(url: &str, resolved: &str) -> Option<String> {
    let address = url.trim();
    if let Some(parsed) = parse_http_url(address) {
        // A directory entry cannot grant the LAN access reserved for a URL
        // the listener entered. Playback still checks DNS and every hop.
        return StationNetwork::Public
            .admit(&parsed)
            .ok()
            .map(|()| address.to_string());
    }
    resolved_directory_url(resolved)
}

#[must_use]
pub fn resolved_directory_url(resolved: &str) -> Option<String> {
    let address = resolved.trim();
    let parsed = parse_http_url(address)?;
    StationNetwork::Public
        .admit(&parsed)
        .ok()
        .map(|()| address.to_string())
}

fn parse_http_url(address: &str) -> Option<url::Url> {
    let (scheme, _) = address.split_once("://")?;
    let parsed = url::Url::parse(address).ok()?;
    (matches!(parsed.scheme(), "http" | "https")
        && scheme.eq_ignore_ascii_case(parsed.scheme())
        && parsed.host_str().is_some()
        && !address.chars().any(char::is_control))
    .then_some(parsed)
}

fn first_http_url(candidates: [&str; 2]) -> Option<String> {
    candidates
        .into_iter()
        .map(str::trim)
        .find(|candidate| {
            let lower = candidate.to_ascii_lowercase();
            lower.starts_with("http://") || lower.starts_with("https://")
        })
        .map(str::to_string)
}

/// Is this an ISO 3166-1 alpha-2 country code? Anything else is refused
/// rather than passed to the directory as a filter it would have to guess at.
#[must_use]
pub fn is_country_code(code: &str) -> bool {
    code.len() == 2 && code.chars().all(|c| c.is_ascii_alphabetic())
}

/// Normalize a complete alpha-2 country code for a directory filter.
#[must_use]
pub fn normalized_country_code(raw: &str) -> Option<String> {
    let code = raw.trim();
    is_country_code(code).then(|| code.to_ascii_uppercase())
}

/// How a country name sorts. The directory calls a good few of them "The
/// ..." - a list where a fifth of the world files under T is no use to
/// anybody looking for one.
#[must_use]
pub fn sort_key(name: &str) -> String {
    let lower = name.to_lowercase();
    lower.strip_prefix("the ").unwrap_or(&lower).to_string()
}

/// What kind of image these bytes are, by what they start with, or `None` if
/// they are not an image at all.
///
/// The Content-Type a logo arrives under is not worth trusting: station art
/// is hosted on whatever the broadcaster had lying around, and comes back
/// labelled `text/html`, `application/octet-stream` and worse. The bytes
/// themselves are not so easily wrong - and something that is not an image
/// must not be handed to the webview as one.
#[must_use]
pub fn image_kind(bytes: &[u8]) -> Option<&'static str> {
    const PNG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    const JPEG: [u8; 3] = [0xff, 0xd8, 0xff];
    // An icon directory: two zero bytes, then type 1 (icon) or 2 (cursor).
    const ICO: [u8; 4] = [0, 0, 1, 0];
    const CUR: [u8; 4] = [0, 0, 2, 0];

    if bytes.starts_with(&PNG) {
        return Some("image/png");
    }
    if bytes.starts_with(&JPEG) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    // RIFF carries a good deal besides; the tag four bytes further in is the
    // part that says which - and a WAV file opens exactly the same way.
    if bytes.starts_with(b"RIFF") && bytes.len() >= 12 && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    if bytes.starts_with(&ICO) || bytes.starts_with(&CUR) {
        return Some("image/x-icon");
    }

    // SVG has no magic number, so this is the best that can be done: what the
    // document opens with, and whether the root element is in there at all.
    // Both halves are needed - an RSS feed also starts with the XML
    // declaration. Shown in an <img>, an SVG runs no script and fetches
    // nothing, so it is no more dangerous than a PNG.
    let head = String::from_utf8_lossy(bytes.get(..512).unwrap_or(bytes));
    let head = head.trim_start();
    let opens_a_document =
        head.starts_with("<svg") || head.starts_with("<?xml") || head.starts_with("<!DOCTYPE svg");
    if opens_a_document && head.contains("<svg") {
        return Some("image/svg+xml");
    }
    None
}

/// Formats sent to `WebView2`. Inspect the payload because favicon hosts
/// frequently serve generic, missing or inaccurate Content-Type headers.
pub fn windows_station_image_kind(bytes: &[u8]) -> Option<&'static str> {
    if let Some(kind) = image_kind(bytes).filter(|kind| *kind != "image/svg+xml") {
        return Some(kind);
    }
    if is_avif(bytes) {
        return Some("image/avif");
    }

    // The first element must be SVG, even when a BOM, declaration, or
    // comments precede it. No external resources are loaded when the webview
    // opens the image in an HTML Image element.
    let xml = if let Some(payload) = bytes.strip_prefix(&[0xff, 0xfe]) {
        Cow::Owned(decode_svg_utf16(payload, u16::from_le_bytes)?)
    } else if let Some(payload) = bytes.strip_prefix(&[0xfe, 0xff]) {
        Cow::Owned(decode_svg_utf16(payload, u16::from_be_bytes)?)
    } else {
        let payload = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
        Cow::Borrowed(std::str::from_utf8(payload).ok()?)
    };
    let mut reader = quick_xml::Reader::from_str(&xml);
    reader.config_mut().trim_text(true);
    loop {
        use quick_xml::events::Event;
        match reader.read_event().ok()? {
            Event::Start(root) | Event::Empty(root) => {
                return (root.local_name().as_ref() == b"svg").then_some("image/svg+xml");
            }
            Event::Decl(_) | Event::PI(_) | Event::Comment(_) | Event::DocType(_) => {}
            _ => return None,
        }
    }
}

fn decode_svg_utf16(payload: &[u8], to_u16: fn([u8; 2]) -> u16) -> Option<String> {
    let (words, remainder) = payload.as_chunks::<2>();
    if !remainder.is_empty() {
        return None;
    }
    let words: Vec<_> = words.iter().copied().map(to_u16).collect();
    String::from_utf16(&words).ok()
}

fn is_avif(bytes: &[u8]) -> bool {
    // ISO BMFF stores brands in the first ftyp box. A generic HEIF or MP4
    // brand is insufficient: require one of AVIF's still/sequence brands.
    if bytes.get(4..8) != Some(b"ftyp") {
        return false;
    }
    let size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let (offset, size) = if size == 1 {
        let Some(extended) = bytes.get(8..16) else {
            return false;
        };
        let Ok(size) = usize::try_from(u64::from_be_bytes(extended.try_into().unwrap())) else {
            return false;
        };
        (16, size)
    } else {
        (8, size)
    };
    let Some(brands) = bytes.get(offset..size) else {
        return false;
    };
    if brands.len() < 8 {
        return false;
    }
    let (brands, remainder) = brands.as_chunks::<4>();
    let is_brand = |value: &[u8; 4]| matches!(value, b"avif" | b"avis");
    remainder.is_empty() && (is_brand(&brands[0]) || brands[2..].iter().any(is_brand))
}

/// Is this a plain hostname, and so safe to build an API URL out of?
///
/// The mirror list is fetched over the network, and a name carrying a slash
/// or a scheme would let whatever served it decide which URL this app calls.
#[must_use]
pub fn is_hostname(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 253
        && !name.starts_with('.')
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

/// The key two directory entries share when they are the same stream.
///
/// Submissions are public and the same stream arrives more than once: under
/// two different names, and more often under one name with two schemes. Of
/// 5000 entries sampled in September 2026, ignoring the scheme merged 61
/// pairs that the whole URL kept apart and ignoring a trailing slash merged
/// one more. Stripping a default port or a leading `www.` merged nothing at
/// all, so neither is done - a normalisation that never fires is only a way
/// to collapse two stations that were never the same.
///
/// The host folds ASCII case. The path, userinfo and query can distinguish
/// streams on the same server, so retain their case.
#[must_use]
pub fn stream_key(url: &str) -> String {
    let url = url.trim();
    let (address, suffix) = url.split_at(url.find(['?', '#']).unwrap_or(url.len()));
    let bare = address
        .split_once("://")
        .filter(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        })
        .map_or(address, |(_, rest)| rest);
    let (authority, path) = bare.split_at(bare.find(['/', '\\']).unwrap_or(bare.len()));
    let (userinfo, host) = authority.split_at(authority.rfind('@').map_or(0, |at| at + 1));
    let path = if suffix.is_empty() {
        path.trim_end_matches('/')
    } else if suffix.starts_with('?') && path == "/" {
        // HTTP sends "/" for an omitted root slash.
        ""
    } else {
        path
    };
    let userinfo = fold_percent_escapes(userinfo);
    let path = fold_percent_escapes(path);
    format!("{userinfo}{}{path}{suffix}", host.to_ascii_lowercase())
}

fn fold_percent_escapes(component: &str) -> Cow<'_, str> {
    if !component.contains('%') {
        return Cow::Borrowed(component);
    }
    let mut bytes = component.as_bytes().to_vec();
    for start in 0..bytes.len().saturating_sub(2) {
        let escape = &mut bytes[start..start + 3];
        if escape[0] == b'%' && escape[1..].iter().all(u8::is_ascii_hexdigit) {
            escape[1..].make_ascii_lowercase();
        }
    }
    Cow::Owned(String::from_utf8(bytes).expect("folding ASCII hex digits preserves UTF-8"))
}

/// Both URLs can establish identity. Directory checks can add a rotating
/// selector to the resolved address of two otherwise identical submissions.
#[must_use]
pub fn directory_stream_keys(url: &str, resolved_url: &str, exact: bool) -> (String, String) {
    let key = if exact {
        directory_endpoint_key
    } else {
        stream_key
    };
    (key(url), key(resolved_url))
}

/// The same endpoint can be written with an uppercase host or an omitted root
/// slash. The scheme and the complete request target distinguish endpoints.
#[must_use]
pub fn directory_endpoint_key(url: &str) -> String {
    let url = url.trim();
    let (scheme, rest) = match url.split_once("://") {
        Some((scheme, rest))
            if scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https") =>
        {
            (scheme, rest)
        }
        _ => return url.to_string(),
    };
    let (address, suffix) = rest.split_at(rest.find(['?', '#']).unwrap_or(rest.len()));
    let (authority, path) = address.split_at(address.find(['/', '\\']).unwrap_or(address.len()));
    let (userinfo, host) = authority.split_at(authority.rfind('@').map_or(0, |at| at + 1));
    let path = if path.is_empty() { "/" } else { path };
    format!(
        "{}://{userinfo}{}{path}{suffix}",
        scheme.to_ascii_lowercase(),
        host.to_ascii_lowercase()
    )
}

pub const MAX_DIRECTORY_UUIDS: usize = 256;

#[must_use]
pub fn directory_station_uuid(value: &str) -> Option<String> {
    let value = value.trim();
    (value.len() == 36
        && value.bytes().enumerate().all(|(i, byte)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        }))
    .then(|| value.to_ascii_lowercase())
}

pub fn directory_station_uuids<'a>(values: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter_map(directory_station_uuid)
        .filter(|uuid| seen.insert(uuid.clone()))
        .take(MAX_DIRECTORY_UUIDS)
        .collect()
}

/// Submissions form connected groups: a later alias can join two rows already
/// seen. Use a separate grouping per facet bucket so a bridge classified
/// only under another bucket cannot erase a row from this one's count.
#[derive(Default)]
pub struct DirectoryStreamGroups<'a> {
    by_key: HashMap<&'a str, usize>,
    by_uuid: HashMap<&'a str, usize>,
    parents: Vec<usize>,
    count: u32,
}

impl<'a> DirectoryStreamGroups<'a> {
    pub fn add(&mut self, submitted: &'a str, resolved: &'a str) -> usize {
        self.add_with_uuid(submitted, resolved, None)
    }

    pub fn add_with_uuid(
        &mut self,
        submitted: &'a str,
        resolved: &'a str,
        uuid: Option<&'a str>,
    ) -> usize {
        let submitted = self.index(submitted);
        if !resolved.is_empty() {
            let resolved = self.index(resolved);
            self.join(submitted, resolved);
        }
        if let Some(uuid) = uuid {
            let previous = *self.by_uuid.entry(uuid).or_insert(submitted);
            self.join(submitted, previous);
        }
        submitted
    }

    fn join(&mut self, first: usize, second: usize) {
        let one = self.root(first);
        let two = self.root(second);
        if one != two {
            self.parents[one.max(two)] = one.min(two);
            self.count -= 1;
        }
    }

    fn index(&mut self, key: &'a str) -> usize {
        *self.by_key.entry(key).or_insert_with(|| {
            let index = self.parents.len();
            self.parents.push(index);
            self.count += 1;
            index
        })
    }

    pub fn root(&mut self, mut index: usize) -> usize {
        while index != self.parents[index] {
            self.parents[index] = self.parents[self.parents[index]];
            index = self.parents[index];
        }
        index
    }

    #[must_use]
    pub fn count(&self) -> u32 {
        self.count
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct DirectoryStreamIdentity {
    pub id: String,
    pub legacy_ids: Vec<String>,
}

/// The current identifier used for a new save.
#[must_use]
pub fn directory_stream_id(url: &str, resolved_url: &str) -> Option<String> {
    directory_stream_identity(url, resolved_url).map(|identity| identity.id)
}

/// Remember a directory match without retaining its checked URL. A permanent
/// query selector can identify a stream, while a changed signature produces
/// a different identity and leaves the submitted tuning URL usable.
#[must_use]
pub fn directory_stream_identity(url: &str, resolved_url: &str) -> Option<DirectoryStreamIdentity> {
    let submitted = parse_http_url(url)?;
    let address = if resolved_url.is_empty() {
        url
    } else {
        resolved_url
    };
    let resolved = parse_http_url(address)?;
    // A selector on the submitted wrapper can lead to a stable stream URL.
    // Keep that identity while avoiding anything that requires credentials.
    if !submitted.username().is_empty()
        || submitted.password().is_some()
        || !resolved.username().is_empty()
        || resolved.password().is_some()
        || resolved.fragment().is_some()
        || StationNetwork::Public.admit(&resolved).is_err()
    {
        return None;
    }
    let key = stream_key(address);
    // The old hash folded path case and cannot tell /Mount from /mount.
    // It can still identify another submission when the path had no ASCII
    // letters to fold. A root query can also have the older explicit slash.
    let root_query = key.split_once('?');
    let address = root_query.map_or(key.as_str(), |(address, _)| address);
    let path = address.split_once(['/', '\\']).map_or("", |(_, path)| path);
    let mut legacy_ids = Vec::new();
    if !path.bytes().any(|byte| byte.is_ascii_alphabetic()) {
        legacy_ids.push(format!("{:x}", Sha256::digest(&key)));
        if let Some((authority, query)) = root_query.filter(|_| !address.contains(['/', '\\'])) {
            legacy_ids.push(format!(
                "{:x}",
                Sha256::digest(format!("{authority}/?{query}"))
            ));
        }
    }
    Some(DirectoryStreamIdentity {
        id: format!("v2:{:x}", Sha256::digest(key)),
        legacy_ids,
    })
}

#[must_use]
pub fn is_directory_stream_id(value: &str) -> bool {
    let value = value.strip_prefix("v2:").unwrap_or(value);
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Debug, PartialEq, Eq)]
pub struct ArtQueryUrls {
    pub exact: Vec<String>,
    pub fallback: Vec<String>,
}

/// Query the submitted and resolved URLs as saved before trying their other
/// HTTP scheme. The directory's by-URL search is literal even though these
/// two schemes identify the same stream for artwork matching.
#[must_use]
pub fn art_query_urls(url: &str, resolved_url: &str) -> ArtQueryUrls {
    let mut exact = Vec::new();
    for candidate in [url.trim(), resolved_url.trim()] {
        let Some(parsed) = parse_http_url(candidate) else {
            continue;
        };
        // The volunteer directory receives the literal URL as a query value.
        // Credentials and tokens belong only at the broadcaster.
        if StationNetwork::Public.admit(&parsed).is_err()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            continue;
        }
        if !exact.iter().any(|seen| seen == candidate) {
            exact.push(candidate.to_string());
        }
    }

    let mut fallback = Vec::new();
    for candidate in &exact {
        let Some((scheme, rest)) = candidate.split_once("://") else {
            continue;
        };
        let other_scheme = if scheme.eq_ignore_ascii_case("https") {
            "http"
        } else {
            "https"
        };
        let alternative = format!("{other_scheme}://{rest}");
        if !exact.iter().any(|seen| seen == &alternative)
            && !fallback.iter().any(|seen| seen == &alternative)
        {
            fallback.push(alternative);
        }
    }

    ArtQueryUrls { exact, fallback }
}

/// The directory fields one facet tally needs from a submitted station.
pub struct DirectoryFacetEntry<'a> {
    pub url: &'a str,
    pub resolved_url: &'a str,
    pub name: &'a str,
    pub tags: &'a str,
    pub country_code: &'a str,
    pub country_name: &'a str,
    pub codec: &'a str,
    pub bitrate: u32,
}

/// Counts aligned with the Browse dropdowns after duplicate streams have been
/// collapsed independently inside each target bucket.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct DirectoryFacetTally {
    pub tags: HashMap<String, u32>,
    pub countries: HashMap<String, (String, u32)>,
    pub codecs: Vec<u32>,
    pub bitrates: Vec<u32>,
}

/// A counted genre with its original filter value and cleaned display name.
#[derive(Debug, PartialEq, Eq)]
pub struct DirectoryTagBucket {
    pub value: String,
    pub name: String,
    pub stations: u32,
}

/// Keep the busiest genres and an existing selected genre, then alphabetize.
/// Omission means zero to the dropdown, so a positive selected bucket must
/// survive the display limit even when it is less popular than the others.
#[must_use]
pub fn directory_tag_buckets<S: std::hash::BuildHasher>(
    counts: HashMap<String, u32, S>,
    limit: usize,
    retained_tag: &str,
) -> Vec<DirectoryTagBucket> {
    let mut tags: Vec<_> = counts
        .into_iter()
        .map(|(value, stations)| DirectoryTagBucket {
            name: clean_name(&value, 40),
            value,
            stations,
        })
        .filter(|tag| !tag.name.is_empty())
        .collect();
    tags.sort_by(|a, b| {
        b.stations
            .cmp(&a.stations)
            .then_with(|| a.value.cmp(&b.value))
    });
    let retained = tags
        .iter()
        .position(|tag| tag.value == retained_tag.trim())
        .filter(|index| *index >= limit)
        .map(|index| tags.remove(index));
    tags.truncate(limit);
    if let Some(retained) = retained {
        tags.push(retained);
    }
    tags.sort_by_cached_key(|tag| (sort_key(&tag.name), tag.value.clone()));
    tags
}

/// Count every stream once in each classification a corresponding filtered
/// search can find. A public stream may have several submissions with different
/// countries or tags. Discarding the later submission globally would erase a
/// real target bucket even though filtering by that bucket still returns it.
pub fn tally_directory_facets<'a>(
    entries: impl IntoIterator<Item = DirectoryFacetEntry<'a>>,
) -> DirectoryFacetTally {
    tally_directory_facets_with_uuids(entries.into_iter().map(|entry| (entry, None)), false)
}

pub fn tally_directory_facets_with_uuids<'a>(
    entries: impl IntoIterator<Item = (DirectoryFacetEntry<'a>, Option<&'a str>)>,
    exact: bool,
) -> DirectoryFacetTally {
    let entries: Vec<_> = entries
        .into_iter()
        .filter_map(|(entry, uuid)| {
            let url = listen_url(entry.url, entry.resolved_url)?;
            if clean_name(entry.name, 60).is_empty() {
                return None;
            }
            let resolved_url = resolved_directory_url(entry.resolved_url).unwrap_or_default();
            let keys = directory_stream_keys(&url, &resolved_url, exact);
            let uuid = if exact {
                uuid.and_then(directory_station_uuid)
            } else {
                None
            };
            Some((entry, keys, uuid))
        })
        .collect();
    let mut tags = HashMap::<&str, DirectoryStreamGroups<'_>>::new();
    let mut countries = HashMap::<String, (String, DirectoryStreamGroups<'_>)>::new();
    let mut codecs: [_; DIRECTORY_CODECS.len()] =
        std::array::from_fn(|_| DirectoryStreamGroups::default());
    let mut bitrates: [_; BITRATE_BANDS.len()] =
        std::array::from_fn(|_| DirectoryStreamGroups::default());

    for (entry, (submitted, resolved), uuid) in &entries {
        let uuid = uuid.as_deref();

        let codec = clean_name(entry.codec, 16).to_ascii_uppercase();
        if let Some(slot) = DIRECTORY_CODECS.iter().position(|known| *known == codec) {
            codecs[slot].add_with_uuid(submitted, resolved, uuid);
        }

        if let Some(slot) = bitrate_band_index(entry.bitrate) {
            bitrates[slot].add_with_uuid(submitted, resolved, uuid);
        }

        for tag in entry.tags.split(',') {
            let value = tag.trim();
            if !value.is_empty() {
                tags.entry(value)
                    .or_default()
                    .add_with_uuid(submitted, resolved, uuid);
            }
        }

        let name = clean_name(entry.country_name, 60);
        if let Some(code) = normalized_country_code(entry.country_code).filter(|_| !name.is_empty())
        {
            countries
                .entry(code)
                .or_insert_with(|| (name, DirectoryStreamGroups::default()))
                .1
                .add_with_uuid(submitted, resolved, uuid);
        }
    }

    DirectoryFacetTally {
        tags: tags
            .into_iter()
            .map(|(tag, groups)| (tag.to_string(), groups.count()))
            .collect(),
        countries: countries
            .into_iter()
            .map(|(code, (name, groups))| (code, (name, groups.count())))
            .collect(),
        codecs: codecs.iter().map(DirectoryStreamGroups::count).collect(),
        bitrates: bitrates.iter().map(DirectoryStreamGroups::count).collect(),
    }
}

/// Does a directory entry describe one of the stream addresses the player
/// actually reached?
///
/// Both sides keep their submitted and resolved forms. A playlist wrapper is
/// often what the person saved while the directory only carries its final
/// stream, or vice versa; matching only the preferred form would miss that
/// identity. Names and homepages are deliberately absent from this rule: two
/// unrelated broadcasters routinely share either one.
#[must_use]
pub fn stream_matches(
    entry_url: &str,
    entry_resolved: &str,
    requested_url: &str,
    requested_resolved: &str,
) -> bool {
    let requested: Vec<String> = [requested_url, requested_resolved]
        .into_iter()
        .filter_map(|url| playable_url(url, ""))
        .map(|url| stream_key(&url))
        .collect();
    if requested.is_empty() {
        return false;
    }

    [entry_url, entry_resolved]
        .into_iter()
        .filter_map(|url| playable_url(url, ""))
        .map(|url| stream_key(&url))
        .any(|candidate| requested.iter().any(|wanted| wanted == &candidate))
}

/// One entry in the bitrate dropdown, and the reported rates it stands for.
///
/// Most bands are a single round number, because that is what encoders are set
/// to and what the directory stores. The two on the ends are ranges: the
/// directory carries a long tail below the lowest round number and a handful
/// above the highest, and without a band of their own those stations can only
/// be reached by asking for any bitrate at all.
pub struct BitrateBand {
    /// The `value` of the dropdown option this belongs to, and the key its
    /// count comes back under.
    pub key: &'static str,
    /// The inclusive range a reported rate has to fall in.
    pub min: u32,
    pub max: u32,
}

/// The bands the dropdown offers, in the order it offers them. They do not
/// meet: 56k and 112k are in none of them, because the round numbers are what
/// encoders are actually set to and a band wide enough to catch everything
/// would stop meaning anything. Nor do they cover 0, which is what the
/// directory stores for a station it has no bitrate for at all - unreported is
/// not the same as low, and only "any bitrate" keeps those.
pub const BITRATE_BANDS: [BitrateBand; 9] = [
    BitrateBand {
        key: "low",
        min: 1,
        max: 47,
    },
    BitrateBand {
        key: "48",
        min: 48,
        max: 48,
    },
    BitrateBand {
        key: "64",
        min: 64,
        max: 64,
    },
    BitrateBand {
        key: "96",
        min: 96,
        max: 96,
    },
    BitrateBand {
        key: "128",
        min: 128,
        max: 128,
    },
    BitrateBand {
        key: "192",
        min: 192,
        max: 192,
    },
    BitrateBand {
        key: "256",
        min: 256,
        max: 256,
    },
    BitrateBand {
        key: "320",
        min: 320,
        max: 320,
    },
    // No encoder goes near the top of this, but the directory is public and
    // the number it holds is whatever was typed in.
    BitrateBand {
        key: "high",
        min: 321,
        max: 10_000_000,
    },
];

/// Where in `BITRATE_BANDS` a reported rate falls, or `None` when it falls
/// between them - including the 0 that means the directory has no bitrate for
/// the station. The index is what a tally counting into a fixed row of slots
/// wants; `bitrate_band` is the same answer for anyone who wants the band.
#[must_use]
pub fn bitrate_band_index(kbps: u32) -> Option<usize> {
    BITRATE_BANDS
        .iter()
        .position(|band| kbps >= band.min && kbps <= band.max)
}

/// The band a reported rate falls in, on the same terms.
#[must_use]
pub fn bitrate_band(kbps: u32) -> Option<&'static BitrateBand> {
    bitrate_band_index(kbps).map(|slot| &BITRATE_BANDS[slot])
}

/// The band a dropdown value names, or `None` for "any bitrate" - and for
/// anything else the webview might send, which is the same answer.
#[must_use]
pub fn bitrate_band_by_key(key: &str) -> Option<&'static BitrateBand> {
    BITRATE_BANDS.iter().find(|band| band.key == key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_an_image_by_its_first_bytes() {
        assert_eq!(
            image_kind(&[0x89, b'P', b'N', b'G', 13, 10, 26, 10]),
            Some("image/png")
        );
        assert_eq!(image_kind(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(image_kind(b"GIF89a...."), Some("image/gif"));
        assert_eq!(image_kind(b"RIFF____WEBPVP8 "), Some("image/webp"));
        assert_eq!(image_kind(b"BM__"), Some("image/bmp"));
        assert_eq!(image_kind(&[0, 0, 1, 0, 1, 0]), Some("image/x-icon"));
        assert_eq!(
            image_kind(br#"  <svg xmlns="http://www.w3.org/2000/svg"/>"#),
            Some("image/svg+xml")
        );
    }

    #[test]
    fn refuses_what_is_not_an_image() {
        // The ones that actually turn up: a logo link that has rotted into an
        // error page, a host that answers with nothing, and a RIFF file that
        // is not a picture at all.
        assert_eq!(image_kind(b"<!DOCTYPE html><html>404"), None);
        assert_eq!(image_kind(b""), None);
        assert_eq!(image_kind(b"RIFF____WAVEfmt "), None);
        assert_eq!(image_kind(&[0, 0, 3, 0]), None);
        assert_eq!(
            image_kind(br#"<?xml version="1.0"?><rss><channel/></rss>"#),
            None
        );
    }

    #[test]
    fn webview2_station_images_accept_avif_and_svg_prologues() {
        assert_eq!(
            windows_station_image_kind(b"\x00\x00\x00\x18ftypavif\x00\x00\x00\x00avifmif1"),
            Some("image/avif")
        );
        assert_eq!(
            windows_station_image_kind(b"\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1avis"),
            Some("image/avif")
        );
        assert_eq!(
            windows_station_image_kind(b"\x00\x00\x00\x14ftypheic\x00\x00\x00\x00heic"),
            None
        );
        assert_eq!(
            windows_station_image_kind(b"\xff\xff\xff\xffftypavif"),
            None
        );
        assert_eq!(
            windows_station_image_kind(
                b"\xef\xbb\xbf<!-- logo -->\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>"
            ),
            Some("image/svg+xml")
        );
        let utf16 = [0xff, 0xfe]
            .into_iter()
            .chain("<svg/>".encode_utf16().flat_map(u16::to_le_bytes))
            .collect::<Vec<_>>();
        assert_eq!(windows_station_image_kind(&utf16), Some("image/svg+xml"));
        assert_eq!(
            windows_station_image_kind(b"<!-- fake --><html><svg/></html>"),
            None
        );
    }

    #[test]
    fn flattens_and_trims_a_name() {
        assert_eq!(clean_name("  Jazz\n FM \r\n", 60), "Jazz FM");
        assert_eq!(clean_name("\u{0}\u{1}", 60), "");
    }

    #[test]
    fn caps_a_name_without_splitting_a_character() {
        assert_eq!(clean_name("Rádio Água Viva", 6), "Rádio");
        assert_eq!(clean_name("ααααα", 3), "ααα");
    }

    #[test]
    fn takes_the_first_tag_that_has_anything_in_it() {
        assert_eq!(first_tag(",, ,jazz,blues", 24), "jazz");
        assert_eq!(first_tag("", 24), "");
        assert_eq!(first_tag("a-very-long-tag-that-runs-on", 8), "a-very-l");
    }

    #[test]
    fn steps_over_years_to_reach_a_genre() {
        assert_eq!(first_tag("1930,1940,big band,jazz", 24), "big band");
        assert_eq!(first_tag("80s,90s", 24), "80s");
        // Nothing but years: better than handing back no tag at all.
        assert_eq!(first_tag("1930,1940", 24), "1930");
    }

    #[test]
    fn prefers_the_resolved_url_and_refuses_the_rest() {
        assert_eq!(
            playable_url("http://example/x.pls", "https://example/live.mp3"),
            Some("https://example/live.mp3".to_string())
        );
        assert_eq!(
            playable_url("http://example/live", ""),
            Some("http://example/live".to_string())
        );
        assert_eq!(playable_url("file:///etc/passwd", "rtsp://example/x"), None);
    }

    #[test]
    fn country_codes_are_two_letters() {
        assert!(is_country_code("FR"));
        assert!(is_country_code("gb"));
        assert!(!is_country_code(""));
        assert!(!is_country_code("FRA"));
        assert!(!is_country_code("F1"));
    }

    #[test]
    fn a_country_sorts_under_its_own_name_not_under_the() {
        assert_eq!(
            sort_key("The United States Of America"),
            "united states of america"
        );
        assert_eq!(sort_key("Netherlands"), "netherlands");
        // Not a prefix to strip: this one really is called Theresienstadt.
        assert_eq!(sort_key("Theresienstadt"), "theresienstadt");
    }

    #[test]
    fn only_plain_hostnames_are_hostnames() {
        assert!(is_hostname("de1.api.radio-browser.info"));
        assert!(!is_hostname("de1.api.radio-browser.info/../evil"));
        assert!(!is_hostname("https://elsewhere.example"));
        assert!(!is_hostname(""));
    }

    #[test]
    fn the_same_stream_under_two_schemes_is_one_stream() {
        assert_eq!(
            stream_key("https://radio.plaza.one/ogg"),
            stream_key("http://radio.plaza.one/ogg")
        );
        assert_eq!(
            stream_key("http://stream.live.vc.bbcmedia.co.uk/bbc_world_service"),
            stream_key("https://stream.live.vc.bbcmedia.co.uk/bbc_world_service")
        );
    }

    #[test]
    fn directory_stream_identity_matches_wrappers_without_storing_the_checked_address() {
        let first = directory_stream_id(
            "http://first.example/listen?id=1",
            "http://cdn.example/Live",
        );
        let second = directory_stream_id(
            "https://second.example/live.m3u",
            "https://CDN.example/Live/",
        );
        assert_eq!(first, second);
        assert!(first.as_deref().is_some_and(is_directory_stream_id));
        assert_ne!(first, directory_stream_id("http://cdn.example/other", ""));
    }

    #[test]
    fn directory_stream_identity_matches_exact_queries_and_distinguishes_selectors() {
        let plain = "https://cdn.example/live";
        let first = directory_stream_id(
            "https://first.example/tune?id=1",
            "https://cdn.example/Live?station=A",
        );
        let duplicate = directory_stream_id(
            "https://second.example/tune?id=2",
            "http://cdn.example/Live?station=A",
        );
        assert!(first.as_deref().is_some_and(is_directory_stream_id));
        assert_eq!(first, duplicate);
        for address in [
            "https://cdn.example/Live?station=B",
            "https://cdn.example/Live?station=a",
            "https://cdn.example/Live?Station=A",
            "https://cdn.example/Live?station=A/",
            "https://cdn.example/live?station=A",
            plain,
        ] {
            assert_ne!(first, directory_stream_id(plain, address), "{address}");
        }
    }

    #[test]
    fn directory_stream_identity_merges_root_query_forms_and_preserves_both_old_ids() {
        let submitted = "https://wrapper.example/listen.m3u";
        let omitted = "https://cdn.example?station=A";
        let explicit = "http://CDN.example/?station=A";
        assert_eq!(stream_key(omitted), stream_key(explicit));
        assert_ne!(
            stream_key(explicit),
            stream_key("http://cdn.example//?station=A")
        );
        assert_ne!(
            stream_key(explicit),
            stream_key("http://cdn.example/?station=a")
        );

        let identity = directory_stream_identity(submitted, omitted).unwrap();
        assert_eq!(
            Some(&identity),
            directory_stream_identity(submitted, explicit).as_ref()
        );
        assert_eq!(
            identity.id,
            format!("v2:{:x}", Sha256::digest("cdn.example?station=A"))
        );
        assert_eq!(
            identity.legacy_ids,
            [
                format!("{:x}", Sha256::digest("cdn.example?station=A")),
                format!("{:x}", Sha256::digest("cdn.example/?station=A")),
            ]
        );
    }

    #[test]
    fn directory_stream_ids_do_not_offer_an_ambiguous_case_folded_legacy_match() {
        let wrapper = "https://wrapper.example/radio.m3u";
        let upper = directory_stream_identity(wrapper, "https://cdn.example/Mount").unwrap();
        let lower = directory_stream_identity(wrapper, "https://cdn.example/mount").unwrap();
        assert_ne!(upper.id, lower.id);
        assert_eq!(upper.legacy_ids, Vec::<String>::new());
        assert_eq!(lower.legacy_ids, Vec::<String>::new());
        let numeric = directory_stream_identity(wrapper, "https://cdn.example/8000").unwrap();
        assert_eq!(
            numeric.legacy_ids,
            [format!("{:x}", Sha256::digest("cdn.example/8000"))]
        );
    }

    #[test]
    fn directory_stream_identity_skips_credentials_and_fragments() {
        let stable = "https://cdn.example/live";
        let credentials = "https://user:password@cdn.example/live";
        assert_eq!(directory_stream_id(credentials, stable), None);
        assert_eq!(directory_stream_id(stable, credentials), None);
        assert_eq!(
            directory_stream_id(stable, "https://cdn.example/live#station"),
            None
        );
    }

    #[test]
    fn artwork_queries_try_both_exact_urls_before_their_other_schemes() {
        let queries = art_query_urls(
            " https://radio.example:8443/Path/Live.mp3 ",
            "http://cdn.example:8000/Stream",
        );
        assert_eq!(
            queries.exact,
            [
                "https://radio.example:8443/Path/Live.mp3",
                "http://cdn.example:8000/Stream",
            ]
        );
        assert_eq!(
            queries.fallback,
            [
                "http://radio.example:8443/Path/Live.mp3",
                "https://cdn.example:8000/Stream",
            ]
        );
        for (exact, fallback) in queries.exact.iter().zip(&queries.fallback) {
            assert_eq!(stream_key(exact), stream_key(fallback));
            assert!(stream_matches(fallback, "", exact, ""));
        }
    }

    #[test]
    fn artwork_queries_dedupe_submitted_resolved_and_already_exact_schemes() {
        let duplicate =
            art_query_urls("https://radio.example/live", " https://radio.example/live ");
        assert_eq!(duplicate.exact, ["https://radio.example/live"]);
        assert_eq!(duplicate.fallback, ["http://radio.example/live"]);

        let both_schemes =
            art_query_urls("https://radio.example/live", "http://radio.example/live");
        assert_eq!(
            both_schemes.exact,
            ["https://radio.example/live", "http://radio.example/live"]
        );
        assert_eq!(both_schemes.fallback, Vec::<String>::new());
    }

    #[test]
    fn artwork_queries_reject_invalid_and_non_http_addresses() {
        let queries = art_query_urls("file:///local/live", "https://radio.example/live");
        assert_eq!(queries.exact, ["https://radio.example/live"]);
        assert_eq!(queries.fallback, ["http://radio.example/live"]);
        assert_eq!(
            art_query_urls("https://", "rtsp://radio.example/live").exact,
            Vec::<String>::new()
        );
        assert_eq!(
            art_query_urls("http:/radio.example/live", "").exact,
            Vec::<String>::new()
        );
    }

    #[test]
    fn artwork_queries_never_share_private_or_secret_bearing_urls() {
        for private in [
            "http://user:secret@radio.home.arpa/live?token=demo",
            "http://secret@radio.example/live",
            "http://user:secret@radio.example/live",
            "https://radio.example/live?X-Amz-Signature=demo",
            "https://radio.example/live#token=demo",
            "http://127.1:8000/live",
            "http://[::ffff:192.168.1.2]/live",
            "http://receiver.local./live",
        ] {
            let public = "https://radio.example/live";
            let queries = art_query_urls(private, public);
            assert_eq!(queries.exact, [public], "{private}");
            assert_eq!(queries.fallback, ["http://radio.example/live"], "{private}");
            assert_eq!(art_query_urls(public, private), queries, "{private}");
        }
    }

    #[test]
    fn directory_station_addresses_cannot_enter_the_lan() {
        let public = "https://radio.example/live";
        for local in [
            "http://127.0.0.1:8000/live",
            "http://0x7f000001/live",
            "http://192.168.1.2/live",
            "http://169.254.169.254/live",
            "http://[::1]/live",
            "http://[::ffff:192.168.1.2]/live",
            "http://localhost./live",
            "http://player.local/live",
            "http://radio.home.arpa/live",
            "http://intranet/live",
        ] {
            assert_eq!(listen_url(local, public), None, "{local}");
            assert_eq!(listen_url("", local), None, "{local}");
            assert_eq!(
                listen_url(public, local).as_deref(),
                Some(public),
                "{local}"
            );
        }
        assert_eq!(listen_url("https://[abc]", public).as_deref(), Some(public));
    }

    #[test]
    fn exact_endpoint_identity_preserves_the_scheme_and_request_target() {
        let base = directory_endpoint_key("https://Radio.example/Mount?selector=A");
        assert_eq!(
            base,
            directory_endpoint_key("HTTPS://radio.example/Mount?selector=A")
        );
        for url in [
            "http://radio.example/Mount?selector=A",
            "https://radio.example/Mount/?selector=A",
            "https://radio.example/mount?selector=A",
            "https://radio.example/Mount?selector=a",
        ] {
            assert_ne!(base, directory_endpoint_key(url));
        }
        assert_ne!(
            directory_endpoint_key("https://radio.example/Mount/"),
            directory_endpoint_key("https://radio.example/Mount")
        );
        assert_eq!(
            directory_endpoint_key("https://radio.example?selector=A"),
            directory_endpoint_key("https://radio.example/?selector=A")
        );
    }

    #[test]
    fn a_trailing_slash_and_a_host_capital_do_not_make_a_second_station() {
        assert_eq!(
            stream_key("HTTP://A.example/Live/"),
            stream_key("https://a.example/Live")
        );
        assert_eq!(
            stream_key("  http://a.example/live  "),
            stream_key("http://a.example/live")
        );
    }

    #[test]
    fn path_and_userinfo_case_keep_distinct_stream_keys() {
        let upper = stream_key("HTTP://DJ:Pass@Radio.example/Mount");
        assert_eq!(upper, stream_key("https://DJ:Pass@radio.example/Mount/"));
        assert_eq!(
            stream_key("https://radio.example/%C3%96"),
            stream_key("https://radio.example/%c3%96")
        );
        for url in [
            "https://DJ:Pass@radio.example/mount",
            "https://dj:Pass@radio.example/Mount",
            "https://DJ:pass@radio.example/Mount",
        ] {
            assert_ne!(upper, stream_key(url), "{url}");
        }
    }

    #[test]
    fn two_streams_on_one_host_stay_two_streams() {
        // The case that started this: plaza.one serves /ogg and /opus, and
        // they are different streams at different bitrates.
        assert_ne!(
            stream_key("http://radio.plaza.one/ogg"),
            stream_key("http://radio.plaza.one/opus")
        );
        assert_ne!(
            stream_key("http://a.example/one"),
            stream_key("http://a.example/two")
        );
        // Not normalised, because the sample said neither ever fires.
        assert_ne!(
            stream_key("http://a.example:8000/x"),
            stream_key("http://a.example/x")
        );
        assert_ne!(
            stream_key("http://www.a.example/x"),
            stream_key("http://a.example/x")
        );
    }

    #[test]
    fn artwork_matching_uses_submitted_and_resolved_stream_addresses() {
        assert!(stream_matches(
            "https://radio.example/listen.pls",
            "https://cdn.example/live.mp3",
            "https://radio.example/listen.pls",
            ""
        ));
        assert!(stream_matches(
            "https://radio.example/listen.pls",
            "https://cdn.example/live.mp3",
            "https://elsewhere.example/wrapper.m3u",
            "http://cdn.example/live.mp3"
        ));
    }

    #[test]
    fn artwork_matching_never_uses_a_shared_name_or_host_as_identity() {
        assert!(!stream_matches(
            "https://radio.example/one",
            "",
            "https://radio.example/two",
            ""
        ));
        assert!(!stream_matches("", "file:///station", "", "rtsp://station"));
    }

    fn band_of(kbps: u32) -> Option<&'static str> {
        bitrate_band(kbps).map(|band| band.key)
    }

    #[test]
    fn a_round_bitrate_lands_on_its_own_band() {
        assert_eq!(band_of(48), Some("48"));
        assert_eq!(band_of(128), Some("128"));
        assert_eq!(band_of(320), Some("320"));
    }

    #[test]
    fn the_end_bands_take_what_falls_outside_the_round_numbers() {
        assert_eq!(band_of(1), Some("low"));
        assert_eq!(band_of(32), Some("low"));
        assert_eq!(band_of(47), Some("low"));
        assert_eq!(band_of(321), Some("high"));
        assert_eq!(band_of(1411), Some("high"));
    }

    #[test]
    fn an_unreported_bitrate_is_not_a_low_one() {
        // The directory stores 0 for a station it has no bitrate for. Counting
        // those as low would promise quiet stations that are only unmeasured.
        assert_eq!(band_of(0), None);
    }

    #[test]
    fn a_bitrate_between_the_round_numbers_is_in_no_band() {
        assert_eq!(band_of(56), None);
        assert_eq!(band_of(112), None);
        assert_eq!(band_of(319), None);
    }

    #[test]
    fn the_index_and_the_band_are_the_same_answer() {
        for kbps in [0u32, 1, 47, 48, 56, 192, 320, 321, 9999] {
            let by_index = bitrate_band_index(kbps).map(|slot| BITRATE_BANDS[slot].key);
            assert_eq!(by_index, band_of(kbps), "disagreed about {kbps}");
        }
    }

    #[test]
    fn the_bands_do_not_overlap_and_stay_in_order() {
        for pair in BITRATE_BANDS.windows(2) {
            assert!(
                pair[0].max < pair[1].min,
                "{} runs into {}",
                pair[0].key,
                pair[1].key
            );
        }
    }

    #[test]
    fn a_dropdown_value_finds_its_band_and_anything_else_finds_none() {
        assert_eq!(bitrate_band_by_key("192").map(|b| b.min), Some(192));
        assert_eq!(bitrate_band_by_key("high").map(|b| b.min), Some(321));
        // "Any bitrate" sends an empty value, and means no filter at all.
        assert!(bitrate_band_by_key("").is_none());
        assert!(bitrate_band_by_key("0").is_none());
        assert!(bitrate_band_by_key("nonsense").is_none());
    }

    #[test]
    fn a_selected_directory_tag_is_always_exact() {
        assert_eq!(
            exact_tag_filter("  rock  "),
            Some(DirectoryTagFilter {
                value: "rock".into(),
                exact: true,
            })
        );
        assert_eq!(exact_tag_filter("  "), None);
    }

    #[test]
    fn station_name_patterns_escape_literals_and_match_displayed_whitespace() {
        let search = DirectoryNameSearch::new("  Radio Café 100%_ ");
        assert_eq!(search.pattern, r"Radio%Café%100\%\_");
        assert!(search.matches("RADIO\t  Cafe\n100%_ FM"));
        assert!(!search.matches("Radio Jazz Café 100%_ FM"));
        assert!(!search.matches("Radio Cafe 100.3 FM"));
        assert_eq!(
            DirectoryNameSearch::new(r"100%_\FM").pattern,
            r"100\%\_\\FM"
        );
    }

    #[test]
    fn rotating_checks_and_shared_checked_addresses_join_inside_each_facet() {
        let entries = [
            (
                "http://stream.example/live",
                "https://checked.example/live?t=one",
                "rock,jazz",
            ),
            (
                "https://stream.example/live",
                "https://checked.example/live?t=two",
                "jazz",
            ),
            (
                "https://other.example/live",
                "https://checked.example/live?t=two",
                "rock,jazz",
            ),
        ];
        let tally =
            tally_directory_facets(
                entries.map(|(url, resolved_url, tags)| DirectoryFacetEntry {
                    url,
                    resolved_url,
                    name: "Station",
                    tags,
                    country_code: "DE",
                    country_name: "Germany",
                    codec: "MP3",
                    bitrate: 128,
                }),
            );
        assert_eq!(tally.tags["jazz"], 1);
        assert_eq!(tally.tags["rock"], 2);
        assert_eq!(tally.countries["DE"].1, 1);
        assert_eq!(tally.codecs[0], 1);
        assert_eq!(tally.bitrates[4], 1);
    }

    #[test]
    fn facets_count_case_distinct_mounts_and_collapse_exact_aliases() {
        let entries = [
            (
                "http://first.example/playlist",
                "https://radio.example/Mount",
            ),
            (
                "https://second.example/playlist",
                "https://radio.example/mount",
            ),
            (
                "https://alias.example/playlist",
                "http://RADIO.example/Mount/",
            ),
        ];
        let tally =
            tally_directory_facets(entries.map(|(url, resolved_url)| DirectoryFacetEntry {
                url,
                resolved_url,
                name: "Station",
                tags: "jazz",
                country_code: "DE",
                country_name: "Germany",
                codec: "MP3",
                bitrate: 128,
            }));
        assert_eq!(tally.tags["jazz"], 2);
        assert_eq!(tally.countries["DE"].1, 2);
        assert_eq!(tally.codecs[0], 2);
        assert_eq!(tally.bitrates[4], 2);
    }

    #[test]
    fn equal_genre_counts_have_a_stable_cutoff() {
        let counts = ["alpha", "beta", "gamma"]
            .into_iter()
            .map(|tag| (tag.to_string(), 1));
        let counts_in_order: HashMap<_, _> = counts.clone().collect();
        let counts_in_reverse = counts.rev().collect();
        for freq in [counts_in_order, counts_in_reverse] {
            let selected = directory_tag_buckets(freq, 2, "gamma");
            assert_eq!(
                selected
                    .iter()
                    .map(|tag| tag.value.as_str())
                    .collect::<Vec<_>>(),
                ["alpha", "beta", "gamma"]
            );
        }
    }

    #[test]
    fn duplicate_streams_are_collapsed_inside_each_facet_bucket() {
        let entries = [
            DirectoryFacetEntry {
                url: "http://radio.example/live",
                resolved_url: "",
                name: "Radio One",
                tags: "dance,dance",
                country_code: "MX",
                country_name: "Mexico",
                codec: "AAC",
                bitrate: 0,
            },
            DirectoryFacetEntry {
                url: "https://radio.example/live/",
                resolved_url: "",
                name: "Radio One UK",
                tags: "dance,edm",
                country_code: "GB",
                country_name: "United Kingdom",
                codec: "AAC",
                bitrate: 128,
            },
            DirectoryFacetEntry {
                url: "http://radio.example/live",
                resolved_url: "",
                name: "Radio One alternate",
                tags: "dance",
                country_code: "MX",
                country_name: "Mexico",
                codec: "MP3",
                bitrate: 64,
            },
            DirectoryFacetEntry {
                url: "https://other.example/stream",
                resolved_url: "",
                name: "Other",
                tags: "dance",
                country_code: "MX",
                country_name: "Mexico",
                codec: "AAC",
                bitrate: 128,
            },
        ];

        let tally = tally_directory_facets(entries);
        assert_eq!(tally.tags.get("dance"), Some(&2));
        assert_eq!(tally.tags.get("edm"), Some(&1));
        assert_eq!(tally.countries.get("MX").map(|entry| entry.1), Some(2));
        assert_eq!(tally.countries.get("GB").map(|entry| entry.1), Some(1));
        assert_eq!(tally.codecs[0], 1); // MP3
        assert_eq!(tally.codecs[1], 2); // AAC
        assert_eq!(tally.bitrates[2], 1); // 64k
        assert_eq!(tally.bitrates[4], 2); // 128k
    }

    fn crowded_genre_counts() -> HashMap<String, u32> {
        let mut stations = Vec::new();
        for genre in 0..200 {
            for stream in 0..3 {
                stations.push((
                    format!("http://radio.example/{genre}/{stream}"),
                    format!("popular {genre:03}"),
                ));
            }
        }
        stations.extend([
            ("http://radio.example/quiet/one".into(), "quiet jazz".into()),
            ("http://radio.example/quiet/two".into(), "quiet jazz".into()),
            (
                "https://radio.example/quiet/one/".into(),
                "quiet jazz,quiet jazz".into(),
            ),
        ]);
        tally_directory_facets(stations.iter().map(|(url, tags)| DirectoryFacetEntry {
            url,
            resolved_url: "",
            name: "Radio station",
            tags,
            country_code: "DE",
            country_name: "Germany",
            codec: "MP3",
            bitrate: 128,
        }))
        .tags
    }

    #[test]
    fn retained_genre_outside_busiest_limit_keeps_true_count() {
        let tags = directory_tag_buckets(crowded_genre_counts(), 200, "quiet jazz");

        assert_eq!(tags.len(), 201);
        assert_eq!(tags.first().unwrap().value, "popular 000");
        assert_eq!(tags.last().unwrap().value, "quiet jazz");
        assert_eq!(tags.last().unwrap().stations, 2);
        assert_eq!(
            tags.iter().filter(|tag| tag.value == "quiet jazz").count(),
            1
        );
        assert!(tags.iter().take(200).all(|tag| tag.stations == 3));
    }

    #[test]
    fn retained_genre_inside_busiest_limit_is_not_duplicated() {
        let tags = directory_tag_buckets(crowded_genre_counts(), 200, "popular 000");

        assert_eq!(tags.len(), 200);
        assert_eq!(
            tags.iter().filter(|tag| tag.value == "popular 000").count(),
            1
        );
        assert_eq!(tags.first().unwrap().stations, 3);
        assert!(!tags.iter().any(|tag| tag.value == "quiet jazz"));
    }

    #[test]
    fn absent_retained_genre_does_not_create_bucket() {
        for retained_tag in ["", "missing genre"] {
            let tags = directory_tag_buckets(crowded_genre_counts(), 200, retained_tag);

            assert_eq!(tags.len(), 200);
            assert!(tags.iter().all(|tag| tag.stations == 3));
            assert!(!tags.iter().any(|tag| tag.value == retained_tag));
            assert!(!tags.iter().any(|tag| tag.value == "quiet jazz"));
        }
    }

    #[test]
    fn body_and_json_failures_release_a_directory_mirror() {
        assert!(directory_failure_forgets_mirror(DirectoryFailure::Request));
        assert!(directory_failure_forgets_mirror(
            DirectoryFailure::HttpStatus(503)
        ));
        assert!(directory_failure_forgets_mirror(DirectoryFailure::Body));
        assert!(directory_failure_forgets_mirror(DirectoryFailure::Json));
        assert!(!directory_failure_forgets_mirror(
            DirectoryFailure::HttpStatus(404)
        ));
        assert!(!directory_failure_forgets_mirror(
            DirectoryFailure::HttpStatus(429)
        ));
    }

    #[test]
    fn mirror_candidates_are_valid_unique_hostnames() {
        assert_eq!(
            directory_host_candidates(
                [
                    "de1.api.radio-browser.info",
                    "DE1.API.RADIO-BROWSER.INFO",
                    "https://not-a-host.example",
                    "nl1.api.radio-browser.info",
                    "de1.api.radio-browser.info",
                ],
                "api.radio-browser.info",
            ),
            vec![
                "de1.api.radio-browser.info".to_string(),
                "nl1.api.radio-browser.info".to_string(),
            ]
        );
    }

    #[test]
    fn mirror_candidates_stay_inside_the_directory_domain() {
        // A plain hostname is not enough: `127.0.0.1` and `localhost` are
        // both perfectly good hostnames, and a mirror list naming them would
        // otherwise point the directory client at this machine.
        assert_eq!(
            directory_host_candidates(
                [
                    "127.0.0.1",
                    "localhost",
                    "api.radio-browser.info.elsewhere.example",
                    "evil-api.radio-browser.info",
                    "NL1.API.Radio-Browser.info",
                ],
                "api.radio-browser.info",
            ),
            vec!["nl1.api.radio-browser.info".to_string()]
        );
    }

    #[test]
    fn a_directory_host_is_the_domain_or_beneath_it() {
        let domain = "api.radio-browser.info";
        assert!(is_directory_host("all.api.radio-browser.info", domain));
        assert!(is_directory_host("DE1.API.RADIO-BROWSER.INFO", domain));
        assert!(is_directory_host("api.radio-browser.info", domain));
        assert!(!is_directory_host("radio-browser.info", domain));
        assert!(!is_directory_host("evil-api.radio-browser.info", domain));
        assert!(!is_directory_host(
            "de1.api.radio-browser.info/../x",
            domain
        ));
        assert!(!is_directory_host("", domain));
    }

    #[test]
    fn the_address_to_keep_is_the_submitted_one() {
        // `url_resolved` is wherever the directory's checker last landed. In
        // November 2026 SBS Power FM's carried a 12-hour token that had already
        // expired (403) while its submitted playlist answered 200, and laut.fm
        // stamps the check time into theirs, so it changes with every check.
        assert_eq!(
            listen_url(
                " http://radio.example/listen.pls ",
                "https://cdn.example/live.m3u8?token=expired"
            ),
            Some("http://radio.example/listen.pls".to_string())
        );
        // A submission the player cannot open still has a usable resolved form.
        assert_eq!(
            listen_url("rtsp://radio.example/live", " https://cdn.example/live "),
            Some("https://cdn.example/live".to_string())
        );
        assert_eq!(listen_url("file:///etc/passwd", "rtsp://example/x"), None);
    }

    #[test]
    fn retry_prefers_another_mirror_but_never_invents_one() {
        let discovered = vec![
            "de1.api.radio-browser.info".to_string(),
            "nl1.api.radio-browser.info".to_string(),
        ];
        assert_eq!(
            select_directory_host(
                &discovered,
                Some("de1.api.radio-browser.info"),
                "fallback.example",
            ),
            "nl1.api.radio-browser.info"
        );
        assert_eq!(
            select_directory_host(
                &["de1.api.radio-browser.info".to_string()],
                Some("de1.api.radio-browser.info"),
                "fallback.example",
            ),
            "de1.api.radio-browser.info"
        );
        assert_eq!(
            select_directory_host(&[], Some("de1.api.radio-browser.info"), "fallback.example"),
            "de1.api.radio-browser.info"
        );
        assert_eq!(
            select_directory_host(&[], None, "fallback.example"),
            "fallback.example"
        );
    }

    #[test]
    fn a_full_page_at_the_offset_cap_has_no_next_page() {
        let first = directory_page_window(40, 0);
        assert_eq!(
            first,
            DirectoryPageWindow {
                limit: 40,
                offset: 0
            }
        );
        assert!(first.has_more(40));
        assert!(!first.has_more(39));

        assert!(directory_page_window(40, 960).has_more(40));
        assert!(!directory_page_window(40, 980).has_more(40));
        let last = directory_page_window(40, DIRECTORY_MAX_OFFSET);
        assert!(!last.has_more(40));
        assert_eq!(directory_page_window(0, u32::MAX).limit, 1);
        assert_eq!(
            directory_page_window(500, u32::MAX).offset,
            DIRECTORY_MAX_OFFSET
        );
    }
}
