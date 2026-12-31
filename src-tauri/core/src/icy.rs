//! Reading what Icecast and Shoutcast servers hand back: playlist files and
//! the ICY metadata blocks interleaved with the audio.

use std::borrow::Cow;

use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use url::Url;

const MAX_ICY_BLOCK_BYTES: usize = 255 * 16;

/// Is this URL (or content type) a playlist file rather than a stream?
#[must_use]
pub fn looks_like_playlist(url: &str, content_type: &str) -> bool {
    let lower = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    matches!(path_extension(&lower), Some("pls" | "m3u" | "m3u8" | "asx"))
        || content_type.contains("scpls")
        || content_type.contains("pls+xml")
        || content_type.contains("mpegurl")
        || content_type.contains("ms-asf")
        || content_type.contains("x-ms-asx")
}

fn path_extension(path: &str) -> Option<&str> {
    path.rsplit_once('.').map(|(_, extension)| extension)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlaylistPrefix {
    Recognized,
    Incomplete,
    Other,
}

/// Recognize a playlist in the prefix of a response with no useful MIME hint.
/// The caller stops reading at its prefix budget even if the format is unclear.
pub fn playlist_prefix(bytes: &[u8], eof: bool, content_type: &str) -> PlaylistPrefix {
    use PlaylistPrefix::{Incomplete, Other, Recognized};

    let bom = b"\xef\xbb\xbf";
    let undecided = if eof { Other } else { Incomplete };
    if bytes.len() < bom.len() && bom.starts_with(bytes) {
        return undecided;
    }
    let mut bytes = skip_ascii_space(bytes.strip_prefix(bom).unwrap_or(bytes));
    if bytes.is_empty() {
        return undecided;
    }
    if bytes.starts_with(b"<") {
        let mut reader = Reader::from_reader(bytes);
        loop {
            match reader.read_event() {
                Ok(Event::Start(root) | Event::Empty(root)) => {
                    return if root.name().as_ref().eq_ignore_ascii_case(b"asx") {
                        Recognized
                    } else {
                        Other
                    };
                }
                Ok(Event::Decl(_) | Event::Comment(_) | Event::PI(_)) => {}
                Ok(Event::Text(text)) if text.as_ref().iter().all(u8::is_ascii_whitespace) => {}
                Ok(Event::Eof) | Err(quick_xml::Error::Syntax(_)) => return undecided,
                _ => return Other,
            }
        }
    }

    let markers: &[&[u8]] = &[b"#EXTM3U", b"[playlist]", b"[reference]"];
    let schemes: &[&[u8]] = &[b"http://", b"https://"];
    loop {
        let line_end = bytes.iter().position(|byte| matches!(byte, b'\r' | b'\n'));
        let line = &bytes[..line_end.unwrap_or(bytes.len())];
        let end = line
            .iter()
            .rposition(|byte| !byte.is_ascii_whitespace())
            .map_or(0, |end| end + 1);
        let line = &line[..end];
        let url_line = schemes.iter().any(|scheme| {
            line.get(..scheme.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
        });
        let comment = line.starts_with(b"#")
            && line
                .iter()
                .all(|byte| !byte.is_ascii_control() || *byte == b'\t');
        if line_end.is_none() && !eof {
            let partial_marker = markers.iter().chain(schemes).any(|marker| {
                marker
                    .get(..line.len())
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case(line))
            });
            return if comment || partial_marker || url_line {
                Incomplete
            } else {
                Other
            };
        }
        if markers
            .iter()
            .any(|marker| line.eq_ignore_ascii_case(marker))
            || (comment && line.starts_with(b"#EXTINF:"))
            || (url_line
                && !line
                    .iter()
                    .any(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control())
                && Url::parse(&decode_playlist(line, content_type)).is_ok_and(|url| url.has_host()))
        {
            return Recognized;
        }
        if !comment {
            return Other;
        }
        let Some(end) = line_end else {
            return Other;
        };
        bytes = skip_ascii_space(&bytes[end..]);
    }
}

/// Ordinary radio playlists can name mounts in a legacy Windows encoding.
/// Give an explicit charset precedence over UTF-8 guessing, except for a BOM.
pub fn decode_playlist<'a>(bytes: &'a [u8], content_type: &str) -> Cow<'a, str> {
    if let Some(utf8) = bytes.strip_prefix(b"\xef\xbb\xbf") {
        return String::from_utf8_lossy(utf8);
    }
    let charset = content_type.split(';').skip(1).find_map(|parameter| {
        let (name, value) = parameter.split_once('=')?;
        name.trim()
            .eq_ignore_ascii_case("charset")
            .then(|| value.trim().trim_matches('"'))
    });
    if charset.is_some_and(|label| {
        ["windows-1252", "cp1252", "x-cp1252"]
            .iter()
            .any(|name| label.eq_ignore_ascii_case(name))
    }) {
        return Cow::Owned(bytes.iter().copied().map(windows_1252).collect());
    }
    String::from_utf8_lossy(bytes)
}

fn playlist_assignment<'a>(line: &'a str, prefix: &str, numbered: bool) -> Option<&'a str> {
    let (key, value) = line.split_once('=')?;
    let key = key.trim().to_ascii_lowercase();
    let suffix = key.strip_prefix(prefix)?;
    if (numbered && suffix.is_empty()) || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(value.trim())
}

/// Pull stream candidates out of a .pls, .m3u or .asx body in document order. A playlist can
/// name a stream relative to its final address after HTTP redirects.
pub fn playlist_urls(body: &str, base_url: &str, content_type: &str, limit: usize) -> Vec<String> {
    let Ok(base) = Url::parse(base_url) else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    if limit == 0 {
        return candidates;
    }
    let lower = base.path().to_ascii_lowercase();
    let mime = content_type.to_ascii_lowercase();
    let mut add_candidate = |candidate: &str, reference_base: &Url| {
        let candidate = candidate.trim();
        if candidate.is_empty() {
            return false;
        }
        let Ok(mut url) = reference_base.join(candidate) else {
            return false;
        };
        if !matches!(url.scheme(), "http" | "https") {
            return false;
        }
        crate::network::inherit_userinfo(reference_base, &mut url);
        crate::network::inherit_userinfo(&base, &mut url);
        let url = url.into();
        if !candidates.contains(&url) {
            candidates.push(url);
        }
        candidates.len() == limit
    };

    let first = body.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let first_line = first.lines().next().unwrap_or("").trim();
    if first.starts_with('<') {
        read_asx(first, &base, &mut add_candidate);
        return candidates;
    }

    let lines = first.lines().map(str::trim);
    let asx_body = first_line.eq_ignore_ascii_case("[reference]")
        || lines
            .clone()
            .any(|line| playlist_assignment(line, "ref", false).is_some());
    let pls_body = first_line.eq_ignore_ascii_case("[playlist]")
        || lines
            .clone()
            .any(|line| playlist_assignment(line, "file", true).is_some());
    if first_line.starts_with('[') && !asx_body && !pls_body {
        return candidates;
    }
    let m3u_body = lines
        .clone()
        .take_while(|line| line.is_empty() || line.starts_with('#'))
        .any(|line| line.eq_ignore_ascii_case("#EXTM3U") || line.starts_with("#EXTINF:"));
    let extension = path_extension(&lower);
    let asx_hint = extension == Some("asx") || mime.contains("ms-asf") || mime.contains("x-ms-asx");
    let pls_hint = extension == Some("pls") || mime.contains("scpls") || mime.contains("pls+xml");
    let asx = !m3u_body && (asx_body || (!pls_body && asx_hint));
    let pls = !m3u_body && !asx && (pls_body || pls_hint);

    for line in lines {
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        let candidate = if pls {
            match playlist_assignment(line, "file", true) {
                Some(value) => value,
                None => continue,
            }
        } else if asx {
            match playlist_assignment(line, "ref", false) {
                Some(value) => value,
                None => continue,
            }
        } else {
            if line.starts_with('<') || line.starts_with('[') {
                continue;
            }
            line
        };
        if add_candidate(candidate, &base) {
            break;
        }
    }
    candidates
}

/// BASE can appear after a reference and an ENTRY can override the document
/// default. Collect references in document order before applying either base.
fn read_asx(body: &str, document: &Url, add_candidate: &mut impl FnMut(&str, &Url) -> bool) {
    let mut reader = Reader::from_str(body);
    let mut depth = 0;
    let mut scopes = vec![(1, 0)];
    let mut bases = vec![None];
    let mut references = Vec::new();
    while let Ok(event) = reader.read_event() {
        let opens = matches!(event, Event::Start(_));
        match event {
            Event::Start(element) | Event::Empty(element) => {
                let name = element.name();
                let name = name.as_ref();
                if depth == 0 && !name.eq_ignore_ascii_case(b"asx") {
                    return;
                }
                let &(scope_depth, scope) = scopes.last().unwrap();
                if opens && name.eq_ignore_ascii_case(b"entry") {
                    scopes.push((depth + 1, bases.len()));
                    bases.push(None);
                } else if name.eq_ignore_ascii_case(b"base") && depth == scope_depth {
                    bases[scope] = asx_href(&element, reader.decoder());
                } else if name.eq_ignore_ascii_case(b"ref")
                    || name.eq_ignore_ascii_case(b"entryref")
                {
                    if let Some(href) = asx_href(&element, reader.decoder()) {
                        references.push((scope, href));
                    }
                }
                depth += usize::from(opens);
            }
            Event::End(_) if depth <= 1 => break,
            Event::End(_) => {
                if scopes
                    .last()
                    .is_some_and(|(scope_depth, _)| *scope_depth == depth)
                {
                    scopes.pop();
                }
                depth -= 1;
            }
            Event::Eof => break,
            _ => {}
        }
    }
    let document_base =
        asx_base(document, bases[0].take().as_deref()).unwrap_or_else(|| document.clone());
    let entry_bases = bases
        .into_iter()
        .map(|href| asx_base(&document_base, href.as_deref()))
        .collect::<Vec<_>>();
    for (scope, href) in references {
        let base = entry_bases[scope].as_ref().unwrap_or(&document_base);
        if add_candidate(&href, base) {
            break;
        }
    }
}

fn asx_href(element: &BytesStart<'_>, decoder: quick_xml::encoding::Decoder) -> Option<String> {
    element
        .attributes()
        .flatten()
        .find(|attribute| attribute.key.as_ref().eq_ignore_ascii_case(b"href"))?
        .decode_and_unescape_value(decoder)
        .ok()
        .map(Cow::into_owned)
}

fn asx_base(document: &Url, href: Option<&str>) -> Option<Url> {
    let href = href?.trim();
    if href.is_empty() {
        return None;
    }
    let mut base = document.join(href).ok()?;
    if !matches!(base.scheme(), "http" | "https") {
        return None;
    }
    if !base.path().ends_with('/') {
        base.set_path(&format!("{}/", base.path()));
    }
    crate::network::inherit_userinfo(document, &mut base);
    Some(base)
}

/// Is this an HLS playlist? `WebView2` will not play one by itself, so these
/// take the other path - hls.js, fed through `hls.rs` - rather than being
/// handed to the media element as if they were a stream.
#[must_use]
pub fn is_hls(body: &str) -> bool {
    body.lines()
        .any(|line| line.trim_start().starts_with("#EXT-X-"))
}

/// Error pages must not reach the audio decoder, whether the server answers
/// with an HTTP status line or the older ICY dialect. A missing content type
/// remains acceptable because many Shoutcast streams provide none.
#[must_use]
pub fn is_playable_type(content_type: &str) -> bool {
    let t = content_type.trim().to_ascii_lowercase();
    !(t.starts_with("text/")
        || t.starts_with("application/json")
        || t.starts_with("application/xml")
        || t.starts_with("application/xhtml"))
}

/// Recognize an error document at the start of a body labeled as audio.
/// Unrecognized binary formats still belong to the media decoder.
#[must_use]
pub fn error_document_prefix(bytes: &[u8], eof: bool) -> PlaylistPrefix {
    use PlaylistPrefix::{Incomplete, Other, Recognized};

    let undecided = if eof { Other } else { Incomplete };
    let bom = b"\xef\xbb\xbf";
    if bytes.len() < bom.len() && bom.starts_with(bytes) {
        return undecided;
    }
    let bytes = skip_ascii_space(bytes.strip_prefix(bom).unwrap_or(bytes));
    if let Some(object) = bytes.strip_prefix(b"{") {
        return match skip_ascii_space(object).first() {
            Some(b'"' | b'}') => Recognized,
            None => undecided,
            _ => Other,
        };
    }
    let markers: &[&[u8]] = &[
        b"<!doctype",
        b"<!--",
        b"<?xml",
        b"<html",
        b"<head",
        b"<body",
        b"<title",
    ];
    for marker in markers {
        if bytes.len() < marker.len() {
            if marker[..bytes.len()].eq_ignore_ascii_case(bytes) {
                return undecided;
            }
        } else if bytes[..marker.len()].eq_ignore_ascii_case(marker) {
            return Recognized;
        }
    }
    Other
}

fn skip_ascii_space(bytes: &[u8]) -> &[u8] {
    &bytes[bytes
        .iter()
        .take_while(|byte| byte.is_ascii_whitespace())
        .count()..]
}

/// IPv6 brackets belong in the HTTP Host header, but socket resolution needs
/// the address itself. Keep those two representations separate.
#[must_use]
pub fn socket_host(url: &url::Url) -> Option<String> {
    Some(match url.host()? {
        url::Host::Domain(host) => host.to_string(),
        url::Host::Ipv4(address) => address.to_string(),
        url::Host::Ipv6(address) => address.to_string(),
    })
}

/// The relay must honor every valid interval after asking for metadata. Its
/// streaming stripper keeps only the metadata block, so the probe's buffer
/// budget is not a limit on the distance between blocks.
///
/// # Errors
///
/// Returns an error when a supplied metadata interval is empty, invalid, or
/// too large to represent as a `usize`.
pub fn metadata_interval(raw: Option<&str>) -> Result<usize, &'static str> {
    match raw {
        None => Ok(0),
        Some(value) => value
            .trim()
            .parse()
            .map_err(|_| "invalid icy-metaint header"),
    }
}

/// A response head from a radio server.
///
/// Shoutcast v1 answers `ICY 200 OK`, which is not an HTTP status line and
/// which no HTTP client will parse - hyper rejects the response before a
/// single header is seen. Those servers are still perfectly playable, so the
/// head is parsed here instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    /// Set when the status line said `ICY` rather than `HTTP/1.x`.
    pub icy: bool,
    pub code: u16,
    fields: Vec<(String, String)>,
}

impl Head {
    /// A header by name, case-insensitively, empty values treated as absent.
    #[must_use]
    pub fn get(&self, name: &str) -> Option<&str> {
        self.value(name).filter(|value| !value.is_empty())
    }

    fn value(&self, name: &str) -> Option<&str> {
        self.fields
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// Read the number of audio bytes between metadata blocks.
    ///
    /// # Errors
    ///
    /// Returns the same error as [`metadata_interval`] for an invalid header.
    pub fn metadata_interval(&self) -> Result<usize, &'static str> {
        metadata_interval(self.value("icy-metaint"))
    }
}

/// Parse a response head - everything before the blank line.
#[must_use]
pub fn parse_head(head: &str) -> Option<Head> {
    let mut lines = head.lines();
    let status = lines.next()?;
    let mut parts = status.split_whitespace();
    let version = parts.next()?;
    let icy = version.eq_ignore_ascii_case("ICY");
    if !icy && !version.to_ascii_uppercase().starts_with("HTTP/") {
        return None;
    }
    let code: u16 = parts.next()?.parse().ok()?;

    let fields = lines
        .filter_map(|line| {
            let (key, value) = line.split_once(':')?;
            Some((key.trim().to_string(), value.trim().to_string()))
        })
        .collect();
    Some(Head { icy, code, fields })
}

/// Where the response head ends and the audio begins: the offsets of the
/// blank line that separates them, as (head length, body start).
#[must_use]
pub fn head_end(buf: &[u8]) -> Option<(usize, usize)> {
    let crlf = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|at| (at, at + 4));
    // Not every server that speaks this dialect bothers with the \r. The
    // first delimiter wins even if the same read already contains audio.
    let lf = buf
        .windows(2)
        .position(|w| w == b"\n\n")
        .map(|at| (at, at + 2));
    crlf.into_iter().chain(lf).min()
}

/// Where a walk through the interleaved metadata blocks got to.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct MetaScan {
    /// The first title found, if any block held one.
    pub title: Option<String>,
    /// How far in whole blocks have been stepped over, so the next read can
    /// carry on from there rather than re-reading what it has already seen.
    pub cursor: usize,
    /// How many blocks that was.
    pub blocks: usize,
}

/// Walk the metadata blocks in what has arrived so far, starting at `from`.
///
/// An ICY stream is `metaint` bytes of audio, then one length byte counting
/// sixteen-byte units, then that many bytes of metadata, over and over. A
/// block that has not fully arrived is left alone: the cursor does not move
/// past it, so the next pass picks it up whole.
#[must_use]
pub fn scan_metadata(buf: &[u8], metaint: usize, from: usize) -> MetaScan {
    let mut scan = MetaScan {
        cursor: from,
        ..Default::default()
    };
    if metaint == 0 {
        return scan;
    }
    while buf.len() > scan.cursor + metaint {
        let len_at = scan.cursor + metaint;
        let block_len = buf[len_at] as usize * 16;
        let block_start = len_at + 1;
        if buf.len() < block_start + block_len {
            break;
        }
        if block_len > 0 && scan.title.is_none() {
            scan.title = metadata_title(&buf[block_start..block_start + block_len]);
        }
        scan.cursor = block_start + block_len;
        scan.blocks += 1;
        if scan.title.is_some() {
            break;
        }
    }
    scan
}

/// Where in the `metaint` audio / length byte / block cycle a stream is.
enum Frame {
    /// This many bytes of audio still to pass through before the length byte.
    Audio(usize),
    /// The next byte says how long the block is, in sixteens.
    Length,
    /// This many bytes of metadata still to collect.
    Block(usize),
}

/// Pulls the metadata blocks back out of an ICY stream as it flows past.
///
/// `scan_metadata` walks a buffer kept whole: the probe reads until it finds a
/// title and throws the lot away. The relay cannot work that way. It copies an
/// endless stream and must keep nothing, so this consumes chunk by chunk and
/// remembers only which part of the frame it stopped in - a block split across
/// two reads is finished by the next call.
///
/// Getting this exactly right is the whole job. What comes out has to be
/// byte-for-byte the audio a request without `Icy-MetaData: 1` would have
/// produced. One `StreamTitle='...'` left in it is `MEDIA_ERR_DECODE`
/// mid-song, on a full buffer, which is what asking for metadata and copying
/// it verbatim used to do: Radio Paradise, metaint 16000, died about sixteen
/// seconds in, every time.
pub struct MetaStrip {
    metaint: usize,
    frame: Frame,
    block: Vec<u8>,
    blocks: usize,
}

impl MetaStrip {
    /// `metaint` is what the server's `icy-metaint` header said. Zero means it
    /// is interleaving nothing, and no stripper should be built at all.
    #[must_use]
    pub fn new(metaint: usize) -> Self {
        Self {
            metaint,
            frame: Frame::Audio(metaint),
            block: Vec::new(),
            blocks: 0,
        }
    }

    /// Number of complete metadata boundaries seen, including zero-length
    /// blocks. Probes use this to keep their short informational read bounded.
    #[must_use]
    pub fn blocks(&self) -> usize {
        self.blocks
    }

    /// Feed one chunk. The audio in it is appended to `audio`; any titles that
    /// finished arriving inside it come back, in the order they were sent.
    pub fn push(&mut self, chunk: &[u8], audio: &mut Vec<u8>) -> Vec<String> {
        let mut titles = Vec::new();
        self.push_with_offsets(chunk, audio, |_, title| titles.push(title));
        titles
    }

    /// The offset counts stripped audio bytes in the output buffer. Multiple
    /// metadata boundaries in a single network read can belong to different songs.
    pub fn push_with_offsets(
        &mut self,
        chunk: &[u8],
        audio: &mut Vec<u8>,
        mut title_at: impl FnMut(usize, String),
    ) {
        if self.metaint == 0 {
            audio.extend_from_slice(chunk);
            return;
        }
        let mut at = 0;
        while at < chunk.len() {
            match self.frame {
                Frame::Audio(left) => {
                    let take = left.min(chunk.len() - at);
                    audio.extend_from_slice(&chunk[at..at + take]);
                    at += take;
                    self.frame = if take == left {
                        Frame::Length
                    } else {
                        Frame::Audio(left - take)
                    };
                }
                Frame::Length => {
                    // The length is counted in sixteen-byte units, so a whole
                    // block is at most 255 * 16 - the buffer cannot run away.
                    let len = chunk[at] as usize * 16;
                    at += 1;
                    self.block.clear();
                    self.frame = if len == 0 {
                        self.blocks += 1;
                        Frame::Audio(self.metaint)
                    } else {
                        Frame::Block(len)
                    };
                }
                Frame::Block(left) => {
                    let take = left.min(chunk.len() - at);
                    self.block.extend_from_slice(&chunk[at..at + take]);
                    at += take;
                    if take == left {
                        self.blocks += 1;
                        if let Some(title) = metadata_title(&self.block) {
                            title_at(audio.len(), title);
                        }
                        self.frame = Frame::Audio(self.metaint);
                    } else {
                        self.frame = Frame::Block(left - take);
                    }
                }
            }
        }
    }
}

/// Turn a run of ICY bytes into text.
///
/// An ICY metadata block carries no charset. The server sends bytes and never
/// says what it meant by them, so the reader has to guess, and that guess is
/// the difference between a title and a row of replacement marks.
///
/// UTF-8 first: Icecast has required it since 2.4, and it is what most of the
/// estate now sends. Bytes that are not UTF-8 are almost always Windows-1252,
/// the codepage of the machines the older servers run on, so that is the
/// fallback. `from_utf8_lossy` used to stand in for both, and it turned every
/// byte it could not read into U+FFFD: a station sending the curly apostrophe
/// at 0x92 showed `It?s not you` with a replacement mark where the apostrophe
/// belonged.
///
/// Windows-1252 also decodes every possible byte, so there is no second
/// failure to handle. It remains a guess: a station broadcasting CP1251
/// Cyrillic comes out as the wrong letters rather than as no letters. That is
/// what other players show for it too, and wrong letters can at least be
/// recognised - a run of U+FFFD cannot.
#[must_use]
pub fn decode_text(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_string(),
        Err(_) => bytes.iter().map(|&b| windows_1252(b)).collect(),
    }
}

/// One Windows-1252 byte as a character. Only 0x80-0x9F differs from Latin-1:
/// the codepage puts printable punctuation - the curly quotes, the dashes, the
/// euro sign - in the range Latin-1 leaves as control codes, and those are
/// precisely the bytes that turn up in a mangled title.
fn windows_1252(byte: u8) -> char {
    const HIGH: [char; 32] = [
        '\u{20ac}', '\u{81}', '\u{201a}', '\u{192}', '\u{201e}', '\u{2026}', '\u{2020}',
        '\u{2021}', '\u{2c6}', '\u{2030}', '\u{160}', '\u{2039}', '\u{152}', '\u{8d}', '\u{17d}',
        '\u{8f}', '\u{90}', '\u{2018}', '\u{2019}', '\u{201c}', '\u{201d}', '\u{2022}', '\u{2013}',
        '\u{2014}', '\u{2dc}', '\u{2122}', '\u{161}', '\u{203a}', '\u{153}', '\u{9d}', '\u{17e}',
        '\u{178}',
    ];
    match byte {
        0x80..=0x9f => HIGH[byte as usize - 0x80],
        _ => byte as char,
    }
}

/// Parse `StreamTitle='...';` out of an ICY metadata block. An explicit empty
/// title is `Some("")`, so a broadcaster can clear the preceding track; an
/// absent field is `None`. Servers also send zero-length metadata blocks as a
/// heartbeat, which never reach this parser and therefore announce no change.
#[must_use]
pub fn stream_title(block: &str) -> Option<String> {
    parse_stream_title(block, MAX_ICY_BLOCK_BYTES)
}

fn metadata_title(block: &[u8]) -> Option<String> {
    // The length byte already bounds the wire block. A Windows-1252 byte
    // may need up to three UTF-8 bytes after decoding.
    debug_assert!(block.len() <= MAX_ICY_BLOCK_BYTES);
    parse_stream_title(&decode_text(block), block.len() * 3)
}

fn parse_stream_title(block: &str, max_structured_bytes: usize) -> Option<String> {
    let start = block.find("StreamTitle=")? + "StreamTitle=".len();
    let rest = &block[start..];
    // Most servers quote the title, but not all. An unquoted one ends at the
    // first semicolon; looking for `';` in it runs past the end of the field
    // and swallows StreamUrl with it.
    let quoted = rest.starts_with('\'');
    let rest = rest.strip_prefix('\'').unwrap_or(rest);
    let terminator = if quoted {
        rest.find("';")
    } else {
        rest.find(';')
    };
    let end = terminator.unwrap_or_else(|| rest.trim_end_matches('\0').trim_end().len());
    let title = rest.get(..end)?.trim();
    Some(normalize_stream_title(title, max_structured_bytes))
}

/// Some Bauer stations put an XML `RadioInfo` document inside `StreamTitle`.
/// Treat an XML declaration or a `RadioInfo` root as structured: an invalid or
/// unfamiliar document is an explicit clear, never markup or a stale song.
fn normalize_stream_title(title: &str, max_structured_bytes: usize) -> String {
    let declared_xml = title.starts_with("<?xml");
    let radio_info_root = title.strip_prefix("<RadioInfo").is_some_and(|rest| {
        matches!(
            rest.as_bytes().first(),
            Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
        )
    });
    if !declared_xml && !radio_info_root {
        return title.to_string();
    }
    if title.len() > max_structured_bytes {
        return String::new();
    }
    radio_info_title(title).unwrap_or_default()
}

#[derive(Clone, Copy)]
enum RadioInfoField {
    DaletArtist,
    LeadArtist,
    Song,
    DaletTitle,
}

#[derive(Default)]
struct RadioInfo {
    dalet_artist: Option<String>,
    lead_artist: Option<String>,
    song: Option<String>,
    dalet_title: Option<String>,
}

impl RadioInfo {
    fn set(&mut self, field: RadioInfoField, value: String) {
        let slot = match field {
            RadioInfoField::DaletArtist => &mut self.dalet_artist,
            RadioInfoField::LeadArtist => &mut self.lead_artist,
            RadioInfoField::Song => &mut self.song,
            RadioInfoField::DaletTitle => &mut self.dalet_title,
        };
        if slot.is_none() {
            *slot = Some(value);
        }
    }

    fn display(self) -> String {
        let artist = nonempty(self.dalet_artist).or_else(|| nonempty(self.lead_artist));
        let title = nonempty(self.song).or_else(|| nonempty(self.dalet_title));
        match (artist, title) {
            (Some(artist), Some(title)) => format!("{artist} — {title}"),
            (Some(artist), None) => artist,
            (None, Some(title)) => title,
            (None, None) => String::new(),
        }
    }
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.is_empty())
}

fn radio_info_field(name: &[u8]) -> Option<RadioInfoField> {
    match name {
        b"DB_DALET_ARTIST_NAME" => Some(RadioInfoField::DaletArtist),
        b"DB_LEAD_ARTIST_NAME" => Some(RadioInfoField::LeadArtist),
        b"DB_SONG_NAME" => Some(RadioInfoField::Song),
        b"DB_DALET_TITLE_NAME" => Some(RadioInfoField::DaletTitle),
        _ => None,
    }
}

fn radio_info_title(xml: &str) -> Option<String> {
    let mut reader = Reader::from_str(xml);
    let mut stack: Vec<Vec<u8>> = Vec::new();
    let mut info = RadioInfo::default();
    let mut field = None;
    let mut field_text = String::new();
    let mut closed_root = false;

    loop {
        match reader.read_event().ok()? {
            Event::Start(start) => {
                if closed_root {
                    return None;
                }
                let name = start.name().as_ref().to_vec();
                if stack.is_empty() {
                    if name.as_slice() != b"RadioInfo" {
                        return None;
                    }
                } else if stack.len() == 2
                    && stack[0].as_slice() == b"RadioInfo"
                    && stack[1].as_slice() == b"Table"
                {
                    field = radio_info_field(&name);
                    field_text.clear();
                } else if field.is_some() {
                    // The fields used for display are text-only. Reject nested
                    // markup rather than guessing how it should be flattened.
                    return None;
                }
                stack.push(name);
            }
            Event::Empty(empty) => {
                if closed_root || stack.is_empty() || field.is_some() {
                    return None;
                }
                if stack.len() == 2
                    && stack[0].as_slice() == b"RadioInfo"
                    && stack[1].as_slice() == b"Table"
                {
                    if let Some(field) = radio_info_field(empty.name().as_ref()) {
                        info.set(field, String::new());
                    }
                }
            }
            Event::Text(text) => {
                let text = text.xml10_content().ok()?;
                let decoded = quick_xml::escape::unescape(&text).ok()?;
                if field.is_some() {
                    field_text.push_str(&decoded);
                } else if stack.is_empty() && !decoded.trim().is_empty() {
                    return None;
                }
            }
            Event::CData(text) => {
                if field.is_some() {
                    field_text.push_str(&text.xml10_content().ok()?);
                } else if stack.is_empty() {
                    return None;
                }
            }
            Event::GeneralRef(reference) => {
                let value = if let Some(character) = reference.resolve_char_ref().ok()? {
                    character.to_string()
                } else {
                    let name = reference.decode().ok()?;
                    quick_xml::escape::resolve_xml_entity(&name)?.to_string()
                };
                if field.is_some() {
                    field_text.push_str(&value);
                } else if stack.is_empty() {
                    return None;
                }
            }
            Event::End(end) => {
                let name = end.name();
                if stack.last().map(Vec::as_slice) != Some(name.as_ref()) {
                    return None;
                }
                if stack.len() == 3 {
                    if let Some(field) = field.take() {
                        info.set(field, field_text.trim().to_string());
                        field_text.clear();
                    }
                }
                stack.pop();
                if stack.is_empty() {
                    closed_root = true;
                }
            }
            Event::DocType(_) => return None,
            Event::Eof => break,
            _ => {}
        }
    }

    closed_root.then(|| info.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn first_url_in_playlist(body: &str, base_url: &str, content_type: &str) -> Option<String> {
        playlist_urls(body, base_url, content_type, 1)
            .into_iter()
            .next()
    }

    #[test]
    fn playlist_candidates_keep_order_deduplicate_and_respect_the_limit() {
        let base = "https://radio.example/final/list";
        let expected = [
            "https://radio.example/final/first",
            "https://radio.example/next",
        ];
        for playlist in [
            "[playlist]\nFile1=first\nFile2=first\nFile3=ftp://invalid.example\nFile4=/next\nFile5=/extra",
            "#EXTM3U\nfirst\nfirst\nftp://invalid.example\n/next\n/extra",
            "<ASX><ENTRY><REF HREF='first'/><REF HREF='first'/><REF HREF='ftp://invalid.example'/><REF HREF='/next'/><REF HREF='/extra'/></ENTRY></ASX>",
        ] {
            assert_eq!(playlist_urls(playlist, base, "", 2), expected);
        }
    }

    #[test]
    fn non_audio_content_types_are_refused_in_both_server_dialects() {
        for content_type in [
            "text/html",
            " TEXT/HTML; charset=utf-8 ",
            "text/plain",
            "application/json; charset=utf-8",
            "application/xml",
            "application/xhtml+xml",
        ] {
            assert!(!is_playable_type(content_type), "{content_type}");
        }
        for content_type in [
            "",
            "  ",
            "audio/mpeg",
            "audio/aac",
            "application/ogg",
            "application/octet-stream",
        ] {
            assert!(is_playable_type(content_type), "{content_type}");
        }
    }

    #[test]
    fn socket_hosts_leave_ipv6_brackets_in_the_http_authority_only() {
        for (address, expected) in [
            ("http://radio.example:8000/live", Some("radio.example")),
            ("http://192.0.2.1:8000/live", Some("192.0.2.1")),
            ("http://[2001:db8::1]:8000/live", Some("2001:db8::1")),
            ("http://[::1]/live", Some("::1")),
            ("file:///music.mp3", None),
        ] {
            let parsed = url::Url::parse(address).unwrap();
            assert_eq!(socket_host(&parsed).as_deref(), expected, "{address}");
        }
    }

    #[test]
    fn reads_a_stream_title() {
        assert_eq!(
            stream_title("StreamTitle='Boards of Canada - Roygbiv';StreamUrl='';"),
            Some("Boards of Canada - Roygbiv".to_string())
        );
    }

    #[test]
    fn an_explicit_empty_title_is_a_clear_but_an_absent_one_is_none() {
        assert_eq!(
            stream_title("StreamTitle='';StreamUrl='';"),
            Some(String::new())
        );
        assert_eq!(stream_title("StreamTitle='   ';"), Some(String::new()));
        assert_eq!(stream_title("nothing here"), None);
    }

    #[test]
    fn survives_a_block_with_no_terminator() {
        assert_eq!(
            stream_title("StreamTitle='Half a title\0\0\0"),
            Some("Half a title".to_string())
        );
    }

    #[test]
    fn keeps_quotes_inside_a_title() {
        assert_eq!(
            stream_title("StreamTitle='Don't Stop';StreamUrl='';"),
            Some("Don't Stop".to_string())
        );
    }

    #[test]
    fn reads_an_unquoted_stream_title() {
        assert_eq!(
            stream_title("StreamTitle=Artist - Track;StreamUrl='https://x/art.jpg';"),
            Some("Artist - Track".to_string())
        );
    }

    #[test]
    fn an_unquoted_title_padded_with_nuls_keeps_no_semicolon() {
        assert_eq!(
            stream_title("StreamTitle=Artist - Track\0\0"),
            Some("Artist - Track".to_string())
        );
    }

    #[test]
    fn ordinary_angle_bracket_titles_are_not_mistaken_for_radio_info() {
        assert_eq!(stream_title("StreamTitle='<3';"), Some("<3".to_string()));
        assert_eq!(
            stream_title("StreamTitle='  <Unknown> - Song  ';"),
            Some("<Unknown> - Song".to_string())
        );
        assert_eq!(
            stream_title("StreamTitle='<RadioInformation>Song</RadioInformation>';"),
            Some("<RadioInformation>Song</RadioInformation>".to_string())
        );
    }

    #[test]
    fn reads_bauer_radio_info_and_prefers_clean_song_and_dalet_artist() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?><RadioInfo><Table><DB_ALBUM_NAME>UB40</DB_ALBUM_NAME><DB_DALET_ARTIST_NAME>UB40 &amp; Chrissie Hynde</DB_DALET_ARTIST_NAME><DB_DALET_TITLE_NAME>Breakfast In Bed PRETENDERS</DB_DALET_TITLE_NAME><DB_LEAD_ARTIST_NAME>UB40</DB_LEAD_ARTIST_NAME><DB_RADIO_NAME>M80 Pop</DB_RADIO_NAME><DB_SONG_NAME>Breakfast in Bed</DB_SONG_NAME></Table><Table1><ID>3587</ID><NAME>Chrissie Hynde</NAME></Table1></RadioInfo>"#;
        let block = format!("StreamTitle='{xml}';StreamUrl='https://example.test/event';");
        assert_eq!(
            stream_title(&block).as_deref(),
            Some("UB40 & Chrissie Hynde — Breakfast in Bed")
        );
    }

    #[test]
    fn radio_info_decodes_numeric_entities_and_cdata_and_uses_fallbacks() {
        let xml = r"<RadioInfo><Table><DB_LEAD_ARTIST_NAME><![CDATA[Earth & Fire]]></DB_LEAD_ARTIST_NAME><DB_DALET_TITLE_NAME>One &#38; Two</DB_DALET_TITLE_NAME></Table></RadioInfo>";
        let block = format!("StreamTitle='{xml}';");
        assert_eq!(
            stream_title(&block).as_deref(),
            Some("Earth & Fire — One & Two")
        );
    }

    #[test]
    fn invalid_or_unknown_structured_titles_clear_instead_of_leaking_markup() {
        for xml in [
            "<RadioInfo><Table><DB_SONG_NAME>Broken</Table></RadioInfo>",
            "<RadioInfo><Table><DB_SONG_NAME>Unfinished</DB_SONG_NAME></Table>",
            "<RadioInfo><Table><DB_SONG_NAME>Song</DB_SONG_NAME></Table></RadioInfo><RadioInfo/>",
            "<RadioInfo><Table><DB_SONG_NAME>Song</DB_SONG_NAME></Table></RadioInfo>extra",
            "<?xml version=\"1.0\"?><SomethingElse><TITLE>Wrong</TITLE></SomethingElse>",
            "<RadioInfo><Table><DB_SONG_NAME>&unknown;</DB_SONG_NAME></Table></RadioInfo>",
        ] {
            let block = format!("StreamTitle='{xml}';");
            assert_eq!(stream_title(&block), Some(String::new()), "{xml}");
        }
    }

    #[test]
    fn empty_radio_info_is_an_explicit_clear() {
        let xml = "<RadioInfo><Table><DB_DALET_ARTIST_NAME/><DB_SONG_NAME>  </DB_SONG_NAME></Table></RadioInfo>";
        let block = format!("StreamTitle='{xml}';");
        assert_eq!(stream_title(&block), Some(String::new()));
    }

    #[test]
    fn both_forms_of_nested_xml_clear_a_text_only_icy_field() {
        for (fields, title) in [
            ("<DB_SONG_NAME>A<x/>B</DB_SONG_NAME>", ""),
            ("<DB_SONG_NAME>A<x></x>B</DB_SONG_NAME>", ""),
            ("<DB_SONG_NAME/>", ""),
            (
                "<DB_SONG_NAME/><DB_DALET_TITLE_NAME>Song</DB_DALET_TITLE_NAME>",
                "Song",
            ),
        ] {
            let block = format!("StreamTitle='<RadioInfo><Table>{fields}</Table></RadioInfo>';");
            let (wire, expected_audio) = interleaved(16, &[&block]);
            let mut strip = MetaStrip::new(16);
            let mut audio = Vec::new();
            assert_eq!(strip.push(&wire, &mut audio), [title], "{fields}");
            assert_eq!(audio, expected_audio);
            assert_eq!(scan_metadata(&wire, 16, 0).title.as_deref(), Some(title));
        }
    }

    #[test]
    fn structured_titles_are_bounded_to_the_largest_icy_block() {
        let xml = format!(
            "<RadioInfo><Table><DB_SONG_NAME>{}</DB_SONG_NAME></Table></RadioInfo>",
            "x".repeat(MAX_ICY_BLOCK_BYTES)
        );
        let block = format!("StreamTitle='{xml}';");
        assert_eq!(stream_title(&block), Some(String::new()));
    }

    #[test]
    fn windows_1252_radio_info_can_expand_beyond_the_wire_byte_limit() {
        const INTERVAL: usize = 16;
        let mut block = b"StreamTitle='<RadioInfo><Table><DB_ALBUM_NAME>".to_vec();
        block.extend_from_slice(&[0xe9; 2000]);
        block.extend_from_slice(
            b"</DB_ALBUM_NAME><DB_SONG_NAME>Song</DB_SONG_NAME></Table></RadioInfo>';",
        );
        let units = block.len().div_ceil(16);
        assert_eq!(block.len(), 2117);
        assert_eq!(units, 133);
        let mut wire = vec![0; INTERVAL];
        wire.push(u8::try_from(units).unwrap());
        wire.extend_from_slice(&block);
        wire.resize(INTERVAL + 1 + units * 16, 0);
        assert!(decode_text(&block).len() > MAX_ICY_BLOCK_BYTES);

        let mut strip = MetaStrip::new(INTERVAL);
        let mut audio = Vec::new();
        let mut titles = Vec::new();
        for part in wire.chunks(17) {
            titles.extend(strip.push(part, &mut audio));
        }
        assert_eq!(audio, [0; INTERVAL]);
        assert_eq!(titles, ["Song"]);
        assert_eq!(
            scan_metadata(&wire, INTERVAL, 0).title.as_deref(),
            Some("Song")
        );
    }

    #[test]
    fn radio_info_survives_every_relay_chunk_boundary() {
        let xml = r"<RadioInfo><Table><DB_DALET_ARTIST_NAME>Artist &amp; Guest</DB_DALET_ARTIST_NAME><DB_SONG_NAME><![CDATA[Song <Live>]]></DB_SONG_NAME></Table></RadioInfo>";
        let block = format!("StreamTitle='{xml}';");
        let (wire, want) = interleaved(64, &[&block]);
        for size in 1..=wire.len() {
            let mut strip = MetaStrip::new(64);
            let mut audio = Vec::new();
            let mut titles = Vec::new();
            for piece in wire.chunks(size) {
                titles.extend(strip.push(piece, &mut audio));
            }
            assert_eq!(audio, want, "audio, chunked by {size}");
            assert_eq!(titles, ["Artist & Guest — Song <Live>"], "titles by {size}");
        }
    }

    /// An ICY stream and the audio that is hiding in it: `metaint` bytes, a
    /// length byte in sixteens, the block, and round again. The audio is a
    /// counting pattern so a byte lost or gained anywhere shows up.
    fn interleaved(metaint: usize, blocks: &[&str]) -> (Vec<u8>, Vec<u8>) {
        let mut wire = Vec::new();
        let mut audio = Vec::new();
        for (n, block) in blocks.iter().enumerate() {
            let run: Vec<u8> = (0..=u8::MAX).cycle().skip(n).take(metaint).collect();
            wire.extend_from_slice(&run);
            audio.extend_from_slice(&run);
            let mut padded = block.as_bytes().to_vec();
            while padded.len() % 16 != 0 {
                padded.push(0);
            }
            wire.push(u8::try_from(padded.len() / 16).expect("metadata fits its length byte"));
            wire.extend_from_slice(&padded);
        }
        (wire, audio)
    }

    #[test]
    fn the_audio_comes_out_whole_however_the_chunks_fall() {
        // The third block is the empty one servers send between tracks.
        let (wire, want) = interleaved(
            64,
            &[
                "StreamTitle='One - First';",
                "StreamTitle='Two - Second';",
                "",
            ],
        );
        // A read can stop anywhere: mid-audio, on the length byte, inside a
        // block. Every split has to leave the audio identical.
        for size in [1, 2, 3, 16, 63, 64, 65, 100, 4096] {
            let mut strip = MetaStrip::new(64);
            let mut audio = Vec::new();
            let mut titles = Vec::new();
            for piece in wire.chunks(size) {
                strip.push_with_offsets(piece, &mut audio, |offset, title| {
                    titles.push((offset, title));
                });
            }
            assert_eq!(audio, want, "audio, chunked by {size}");
            assert_eq!(
                titles,
                [(64, "One - First".into()), (128, "Two - Second".into())],
                "title positions by {size}"
            );
        }
    }

    #[test]
    fn a_stream_with_no_metadata_is_copied_untouched() {
        let mut strip = MetaStrip::new(0);
        let mut audio = Vec::new();
        assert_eq!(strip.push(b"just audio", &mut audio), Vec::<String>::new());
        assert_eq!(audio, b"just audio".to_vec());
    }

    #[test]
    fn a_repeated_title_is_reported_every_time_it_is_sent() {
        let (wire, _) = interleaved(16, &["StreamTitle='Same';", "StreamTitle='Same';"]);
        let mut strip = MetaStrip::new(16);
        let mut audio = Vec::new();
        assert_eq!(strip.push(&wire, &mut audio), ["Same", "Same"]);
        assert_eq!(strip.blocks(), 2);
    }

    #[test]
    fn a_nonempty_block_counts_only_after_all_of_it_arrives() {
        let (wire, _) = interleaved(16, &["", "StreamTitle='Second';"]);
        let inside_second_block = 16 + 1 + 16 + 1 + 5;
        let mut strip = MetaStrip::new(16);
        let mut audio = Vec::new();
        assert_eq!(
            strip.push(&wire[..inside_second_block], &mut audio),
            Vec::<String>::new()
        );
        assert_eq!(strip.blocks(), 1);
        assert_eq!(
            strip.push(&wire[inside_second_block..], &mut audio),
            ["Second"]
        );
        assert_eq!(strip.blocks(), 2);
    }

    #[test]
    fn utf8_metadata_is_read_as_utf8() {
        assert_eq!(decode_text("Björk - Jóga".as_bytes()), "Björk - Jóga");
        assert_eq!(decode_text("猫 シ Corp.".as_bytes()), "猫 シ Corp.");
    }

    #[test]
    fn a_byte_that_is_not_utf8_becomes_its_character_not_a_replacement_mark() {
        // 0x92 is the curly apostrophe in Windows-1252 and is not valid UTF-8
        // in any position - the byte behind titles that read `It<fffd>s`.
        assert_eq!(decode_text(b"It\x92s not you"), "It\u{2019}s not you");
        assert_eq!(decode_text(b"caf\xe9 \x96 live"), "café \u{2013} live");
    }

    #[test]
    fn every_byte_decodes_to_something() {
        let all: Vec<u8> = (0..=255).collect();
        let text = decode_text(&all);
        assert_eq!(text.chars().count(), 256);
        assert!(!text.contains('\u{fffd}'));
    }

    #[test]
    fn a_title_in_windows_1252_survives_the_scan() {
        let mut block = b"StreamTitle='Bj\xf6rk - It\x92s in our hands';".to_vec();
        while !block.len().is_multiple_of(16) {
            block.push(0);
        }
        let mut buf = vec![b'a'; 16];
        buf.push(u8::try_from(block.len() / 16).expect("metadata fits its length byte"));
        buf.extend_from_slice(&block);
        let scan = scan_metadata(&buf, 16, 0);
        assert_eq!(
            scan.title.as_deref(),
            Some("Björk - It\u{2019}s in our hands")
        );
    }

    #[test]
    fn finds_the_url_in_a_pls_file() {
        let pls = "[playlist]\nnumberofentries=1\nFile1=http://ice.example/stream\nTitle1=X\n";
        assert_eq!(
            first_url_in_playlist(pls, "https://radio.example/stations.pls", "audio/x-scpls"),
            Some("http://ice.example/stream".to_string())
        );
    }

    #[test]
    fn finds_the_url_in_an_m3u_file() {
        let m3u = "#EXTM3U\n#EXTINF:-1,Radio\nhttps://ice.example/hi.mp3\n";
        assert_eq!(
            first_url_in_playlist(m3u, "https://radio.example/stations.m3u", "audio/x-mpegurl"),
            Some("https://ice.example/hi.mp3".to_string())
        );
    }

    #[test]
    fn playlist_entries_resolve_against_the_final_playlist_address() {
        assert_eq!(
            first_url_in_playlist(
                "#EXTM3U\n/live.mp3\n",
                "https://cdn.example/lists/stations.m3u",
                "audio/x-mpegurl"
            ),
            Some("https://cdn.example/live.mp3".to_string())
        );
        assert_eq!(
            first_url_in_playlist(
                "[playlist]\nFile1=../live.mp3\n",
                "https://cdn.example/lists/stations.pls",
                "audio/x-scpls"
            ),
            Some("https://cdn.example/live.mp3".to_string())
        );
    }

    #[test]
    fn asx_ref_extracts_an_mp3_stream_and_decodes_xml_entities() {
        let asx = r#"<ASX version="3"><ENTRY><REF HREF="https://ice.example/live.mp3?a=1&amp;b=2" /></ENTRY></ASX>"#;
        assert_eq!(
            first_url_in_playlist(asx, "https://radio.example/stations.asx", "video/x-ms-asf"),
            Some("https://ice.example/live.mp3?a=1&b=2".to_string())
        );
        assert_eq!(
            first_url_in_playlist(
                "[Reference]\nRef1=/live.mp3\n",
                "https://radio.example/stations.asx",
                "video/x-ms-asf"
            ),
            Some("https://radio.example/live.mp3".to_string())
        );
    }

    #[test]
    fn asx_base_applies_to_relative_refs_in_its_scope() {
        let body = r#"<ASX>
            <ENTRY>
                <REF HREF="main.mp3?x=1&amp;y=2"/>
            </ENTRY>
            <ENTRY>
                <REF HREF="backup.mp3"/>
                <BASE HREF="https://cdn.example/other"/>
            </ENTRY>
            <ENTRYREF HREF="next.asx"/>
            <BASE HREF="../mounts"/>
        </ASX>"#;
        assert_eq!(
            playlist_urls(body, "https://u:p@radio.example/lists/live.asx", "", 8),
            [
                "https://u:p@radio.example/mounts/main.mp3?x=1&y=2",
                "https://cdn.example/other/backup.mp3",
                "https://u:p@radio.example/mounts/next.asx",
            ]
        );
    }

    #[test]
    fn explicit_playlist_encoding_wins_over_utf8_guessing() {
        let legacy = r#"text/plain; Charset = "WINDOWS-1252""#;
        assert_eq!(decode_playlist(b"\xc3\xa9", legacy), "Ã©");
        assert_eq!(decode_playlist(b"\xc3\xa9", "text/plain"), "é");
        assert_eq!(decode_playlist(b"\xef\xbb\xbf\xc3\xa9", legacy), "é");
        assert_eq!(decode_playlist(b"/caf\xe9\x92s", legacy), "/café’s");
    }

    #[test]
    fn extensionless_asx_mime_and_mislabeled_pls_keep_their_body_format() {
        let asx = "<?xml version=\"1.0\"?><ASX><ENTRY><REF HREF=\"/live.mp3\" /></ENTRY></ASX>";
        assert!(looks_like_playlist(
            "https://radio.example/listen",
            "video/x-ms-asx"
        ));
        assert_eq!(
            first_url_in_playlist(asx, "https://radio.example/listen", "video/x-ms-asx"),
            Some("https://radio.example/live.mp3".to_string())
        );

        let pls = "[playlist]\nFile1=https://ice.example/live.mp3\n";
        assert_eq!(
            first_url_in_playlist(pls, "https://radio.example/list.m3u", "audio/x-mpegurl"),
            Some("https://ice.example/live.mp3".to_string())
        );
    }

    #[test]
    fn playlist_skips_unsupported_schemes_and_unrelated_markup() {
        let m3u = "#EXTM3U\nfile:///private.mp3\nftp://ice.example/live.mp3\nhttps://ice.example/live.mp3\n";
        assert_eq!(
            first_url_in_playlist(m3u, "https://radio.example/list.m3u", "audio/x-mpegurl"),
            Some("https://ice.example/live.mp3".to_string())
        );
        assert_eq!(
            first_url_in_playlist(
                "<other>https://ice.example/live.mp3</other>",
                "https://radio.example/list.m3u",
                "audio/x-mpegurl"
            ),
            None
        );
        assert_eq!(
            first_url_in_playlist(
                "[unrelated]\nfoo=bar\n",
                "https://radio.example/list.m3u",
                "audio/x-mpegurl"
            ),
            None
        );
        assert_eq!(
            first_url_in_playlist(
                "#EXTM3U\n<other>https://ice.example/live.mp3</other>\n[not a stream]\n",
                "https://radio.example/list.m3u",
                "audio/x-mpegurl"
            ),
            None
        );
    }

    #[test]
    fn a_playlist_with_no_urls_yields_nothing() {
        assert_eq!(
            first_url_in_playlist(
                "[playlist]\nnumberofentries=0\n",
                "https://radio.example/empty.pls",
                "audio/x-scpls"
            ),
            None
        );
    }

    #[test]
    fn spots_playlists_by_url_or_type() {
        assert!(looks_like_playlist("http://x/y.pls", ""));
        assert!(looks_like_playlist("http://x/y.M3U?token=1", ""));
        assert!(looks_like_playlist("http://x/y", "audio/x-scpls"));
        assert!(!looks_like_playlist(
            "http://x/stream-128-mp3",
            "audio/mpeg"
        ));
    }

    #[test]
    fn parses_a_shoutcast_status_line() {
        let head = parse_head("ICY 200 OK\r\nicy-br:320\r\nicy-name: Radio Caprice \r\n").unwrap();
        assert!(head.icy);
        assert_eq!(head.code, 200);
        assert_eq!(head.get("icy-br"), Some("320"));
        // Case does not matter, and the value is trimmed.
        assert_eq!(head.get("ICY-NAME"), Some("Radio Caprice"));
        assert_eq!(head.get("icy-genre"), None);
    }

    #[test]
    fn parses_an_ordinary_http_head_too() {
        let head = parse_head("HTTP/1.0 200 OK\r\nContent-Type: audio/mpeg\r\n").unwrap();
        assert!(!head.icy);
        assert_eq!(head.code, 200);
        assert_eq!(head.get("content-type"), Some("audio/mpeg"));
    }

    #[test]
    fn refuses_a_head_that_is_neither() {
        assert_eq!(parse_head(""), None);
        assert_eq!(parse_head("<html><body>nope"), None);
        assert_eq!(parse_head("ICY not-a-number OK"), None);
    }

    #[test]
    fn an_error_status_is_read_rather_than_refused() {
        let head = parse_head("ICY 404 Resource Not Found\r\n").unwrap();
        assert_eq!(head.code, 404);
    }

    /// `metaint` bytes of audio, a length byte in sixteens, then the block.
    fn stream_with(metaint: usize, blocks: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        for block in blocks {
            out.extend(std::iter::repeat_n(b'a', metaint));
            let mut padded = block.as_bytes().to_vec();
            while padded.len() % 16 != 0 {
                padded.push(0);
            }
            out.push(u8::try_from(padded.len() / 16).expect("metadata fits its length byte"));
            out.extend_from_slice(&padded);
        }
        out
    }

    #[test]
    fn finds_a_title_between_the_audio() {
        let buf = stream_with(64, &["StreamTitle='Autechre - Gantz Graf';"]);
        let scan = scan_metadata(&buf, 64, 0);
        assert_eq!(scan.title.as_deref(), Some("Autechre - Gantz Graf"));
        assert_eq!(scan.blocks, 1);
    }

    #[test]
    fn steps_over_an_empty_block_to_the_next_one() {
        // Servers routinely send an empty block before the real thing.
        let mut buf = Vec::new();
        buf.extend(std::iter::repeat_n(b'a', 32));
        buf.push(0);
        buf.extend(stream_with(32, &["StreamTitle='Boards of Canada';"]));
        let scan = scan_metadata(&buf, 32, 0);
        assert_eq!(scan.title.as_deref(), Some("Boards of Canada"));
        assert_eq!(scan.blocks, 2);
    }

    #[test]
    fn a_half_arrived_block_is_left_for_the_next_pass() {
        let whole = stream_with(16, &["StreamTitle='Later';"]);
        let cut = &whole[..whole.len() - 4];
        let scan = scan_metadata(cut, 16, 0);
        assert_eq!(scan.title, None);
        // Nothing consumed, so the next read starts the block again.
        assert_eq!(scan.cursor, 0);
        assert_eq!(scan.blocks, 0);

        let scan = scan_metadata(&whole, 16, 0);
        assert_eq!(scan.title.as_deref(), Some("Later"));
    }

    #[test]
    fn finds_where_the_head_stops() {
        let crlf = b"ICY 200 OK\r\nicy-br:64\r\n\r\nAUDIO";
        assert_eq!(head_end(crlf), Some((21, 25)));
        assert_eq!(&crlf[..21], b"ICY 200 OK\r\nicy-br:64");

        // Not every server that speaks this dialect bothers with the \r.
        let bare = b"ICY 200 OK\nicy-br:64\n\nAUDIO";
        assert_eq!(head_end(bare), Some((20, 22)));
        let delimiter_in_audio = b"ICY 200 OK\nicy-br:64\n\nAUDIO\r\n\r\nREST";
        assert_eq!(head_end(delimiter_in_audio), Some((20, 22)));

        // A head that has not finished arriving yet.
        assert_eq!(head_end(b"ICY 200 OK\r\nicy-br:64\r\n"), None);
    }

    #[test]
    fn identifies_a_split_error_document_without_requiring_known_audio_magic() {
        use PlaylistPrefix::{Incomplete, Other, Recognized};

        for body in [
            &b" \r\n<HTML><body>Offline"[..],
            b"\xef\xbb\xbf<?xml version='1.0'?><error/>",
            b"{ \"error\": \"Station moved\"}",
        ] {
            assert_eq!(error_document_prefix(body, false), Recognized);
        }
        assert_eq!(error_document_prefix(b"<ht", false), Incomplete);
        assert_eq!(error_document_prefix(b"{ ", false), Incomplete);
        assert_eq!(error_document_prefix(b"\xff\xfb", false), Other);
        assert_eq!(error_document_prefix(b"Ogg", false), Other);
    }

    #[test]
    fn a_metaint_of_zero_scans_nothing() {
        assert_eq!(scan_metadata(&[1, 2, 3], 0, 0), MetaScan::default());
    }

    #[test]
    fn spots_hls() {
        assert!(is_hls("#EXTM3U\n#EXT-X-VERSION:3\n"));
        assert!(!is_hls("#EXTM3U\nhttps://x/y.mp3#EXT-X-VERSION:3\n"));
    }

    #[test]
    fn detects_extensionless_playlists_from_incremental_prefixes() {
        use PlaylistPrefix::{Incomplete, Other, Recognized};

        for signature in [
            &b"\xef\xbb\xbf#EXTM3U\r"[..],
            b"  [Playlist]\n",
            b"[Reference]\n",
            b"<?xml version=\"1.0\"?>\n<!-- station --><aSx version=\"3.0\">",
            b"https://example.com/audio.mp3\n",
            b"# station information\r\n\t# another comment\nhttps://example.com/audio.mp3\n",
        ] {
            for end in 0..signature.len() {
                assert_eq!(playlist_prefix(&signature[..end], false, ""), Incomplete);
            }
            assert_eq!(playlist_prefix(signature, false, ""), Recognized);
        }
        assert_eq!(
            playlist_prefix(b"http://example.com/song", true, ""),
            Recognized
        );
        assert_eq!(
            playlist_prefix(b"http://example.com/ is down\n", true, ""),
            Other
        );
        assert_eq!(
            playlist_prefix(b"# station info\nservice offline", true, ""),
            Other
        );
        assert_eq!(playlist_prefix(b"#EXT binary\0", false, ""), Other);
        assert_eq!(playlist_prefix(b"<!-- offline --><html>", false, ""), Other);
        assert_eq!(playlist_prefix(b"<ASX-wrapper>", false, ""), Other);
    }

    #[test]
    fn strips_intervals_larger_than_a_probe_can_buffer() {
        for metaint in [512 * 1024, 512 * 1024 + 1, 1024 * 1024] {
            let raw = metaint.to_string();
            let interval = metadata_interval(Some(&raw)).unwrap();
            let mut strip = MetaStrip::new(interval);
            let stream = stream_with(metaint, &["StreamTitle='Long interval';"]);
            let mut audio = Vec::new();
            let mut titles = Vec::new();
            for chunk in stream.chunks(8191) {
                titles.extend(strip.push(chunk, &mut audio));
            }
            assert_eq!(audio, vec![b'a'; metaint]);
            assert_eq!(titles, ["Long interval"]);
        }
    }

    #[test]
    fn invalid_intervals_cannot_silently_turn_stripping_off() {
        assert_eq!(metadata_interval(None), Ok(0));
        assert_eq!(metadata_interval(Some("0")), Ok(0));
        assert_eq!(
            metadata_interval(Some(&usize::MAX.to_string())),
            Ok(usize::MAX)
        );
        for raw in ["", "abc", "-1", "184467440737095516160"] {
            assert!(metadata_interval(Some(raw)).is_err());
        }
    }
}
