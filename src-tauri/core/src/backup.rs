//! Versioned, bounded backup documents. The app crate owns the persisted
//! models; this module checks untrusted JSON before those models are loaded.

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Write};
use std::path::Path;

use num_traits::ToPrimitive;
use serde_json::{Map, Value};
use url::Url;

use crate::directory::{
    directory_station_uuid, is_directory_stream_id, is_station_artwork_url, MAX_DIRECTORY_UUIDS,
    MAX_STATION_ARTWORK_URLS,
};

pub const MAX_BYTES: usize = 2 * 1024 * 1024;
pub const FORMAT: &str = "aerowave-backup";
pub const VERSION: u64 = 1;

/// Recognize only names emitted by Store's create-new recovery writer.
#[must_use]
pub fn recovery_name(name: &str) -> Option<(&str, u8)> {
    recovery_name_with_prefix(name, "aerowave.before-restore-")
}

#[must_use]
pub fn raw_recovery_name(name: &str) -> Option<(&str, u8)> {
    recovery_name_with_prefix(name, "aerowave.before-restore-raw-")
}

fn recovery_name_with_prefix<'a>(name: &'a str, prefix: &str) -> Option<(&'a str, u8)> {
    let tail = name.strip_prefix(prefix)?.strip_suffix(".json")?;
    let (stamp, number) = tail.rsplit_once('-')?;
    let bytes = stamp.as_bytes();
    if !stamp.is_ascii()
        || bytes.len() != 15
        || bytes[8] != b'-'
        || !bytes[..8].iter().chain(&bytes[9..]).all(u8::is_ascii_digit)
        || number.is_empty()
        || number.len() > 2
        || (number.starts_with('0') && number.len() > 1)
        || !number.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    chrono::NaiveDateTime::parse_from_str(stamp, "%Y%m%d-%H%M%S").ok()?;
    let number: u8 = number.parse().ok()?;
    (number < 100).then_some((stamp, number))
}

/// A pointer contains one canonical basename, never a path or extra text.
#[must_use]
pub fn recovery_pointer_target(content: &str) -> Option<&str> {
    (recovery_name(content).is_some() || raw_recovery_name(content).is_some()).then_some(content)
}

fn object<'a>(value: &'a Value, name: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("{name} must be an object"))
}

fn array<'a>(value: &'a Value, name: &str) -> Result<&'a [Value], String> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| format!("{name} must be an array"))
}

fn field<'a>(object: &'a Map<String, Value>, key: &str, parent: &str) -> Result<&'a Value, String> {
    object
        .get(key)
        .ok_or_else(|| format!("{parent}.{key} is missing"))
}

fn string<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    value.as_str().ok_or_else(|| format!("{name} must be text"))
}

fn id<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    let id = string(value, name)?;
    if id.is_empty() || id.len() > 256 || id.chars().any(char::is_control) {
        return Err(format!("{name} is invalid"));
    }
    Ok(id)
}

fn unsigned(value: &Value, name: &str, min: u64, max: u64) -> Result<u64, String> {
    let number = value
        .as_u64()
        .ok_or_else(|| format!("{name} must be a whole number"))?;
    if !(min..=max).contains(&number) {
        return Err(format!("{name} is outside {min}..{max}"));
    }
    Ok(number)
}

fn volume(value: &Value, name: &str) -> Result<(), String> {
    let number = value
        .as_f64()
        .ok_or_else(|| format!("{name} must be a number"))?;
    if !number.is_finite() || !(0.0..=1.0).contains(&number) {
        return Err(format!("{name} is outside 0..1"));
    }
    Ok(())
}

fn source(
    value: &Value,
    name: &str,
    stations: &HashSet<&str>,
    warnings: &mut Vec<String>,
) -> Result<bool, String> {
    let object = object(value, name)?;
    match string(field(object, "kind", name)?, &format!("{name}.kind"))? {
        "station" => {
            let station_id = id(
                field(object, "stationId", name)?,
                &format!("{name}.stationId"),
            )?;
            if !stations.contains(station_id) {
                warnings.push(format!(
                    "{name} refers to a station missing from this backup"
                ));
            }
            Ok(false)
        }
        "folder" => {
            string(field(object, "path", name)?, &format!("{name}.path"))?;
            Ok(true)
        }
        _ => Err(format!("{name}.kind is unsupported")),
    }
}

fn alarm_options(
    object: &Map<String, Value>,
    name: &str,
    stations: &HashSet<&str>,
    warnings: &mut Vec<String>,
) -> Result<bool, String> {
    if let Some(days) = object.get("days") {
        let mut seen = HashSet::new();
        for day in array(days, &format!("{name}.days"))? {
            let day = unsigned(day, &format!("{name}.days"), 0, 6)?;
            if !seen.insert(day) {
                return Err(format!("{name}.days has a duplicate"));
            }
        }
    }
    if let Some(v) = object.get("volume") {
        volume(v, &format!("{name}.volume"))?;
    }
    for (key, min, max) in [
        ("fadeSecs", 0, 3600),
        ("snoozeMins", 1, 1440),
        ("autoStopMins", 0, 1440),
        ("autoSnoozes", 0, 100),
    ] {
        if let Some(v) = object.get(key) {
            unsigned(v, &format!("{name}.{key}"), min, max)?;
        }
    }
    if let Some(v) = object.get("enabled") {
        if !v.is_boolean() {
            return Err(format!("{name}.enabled must be true or false"));
        }
    }
    if let Some(v) = object.get("skipDate") {
        if !v.is_null() {
            let date = string(v, &format!("{name}.skipDate"))?;
            if chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
                return Err(format!("{name}.skipDate must be a valid YYYY-MM-DD date"));
            }
        }
    }
    object
        .get("source")
        .map(|v| source(v, &format!("{name}.source"), stations, warnings))
        .transpose()
        .map(|v| v.unwrap_or(false))
}

fn validate_station(station: &Value, name: &str) -> Result<(), String> {
    let station = object(station, name)?;
    id(field(station, "id", name)?, &format!("{name}.id"))?;
    if let Some(recent_id) = station.get("recentId").filter(|value| !value.is_null()) {
        id(recent_id, &format!("{name}.recentId"))?;
    }
    if let Some(value) = station
        .get("directoryStreamId")
        .filter(|value| !value.is_null())
    {
        let field = format!("{name}.directoryStreamId");
        if !is_directory_stream_id(string(value, &field)?) {
            return Err(format!("{field} must be a directory stream identifier"));
        }
    }
    if let Some(value) = station.get("directoryUuids") {
        let field = format!("{name}.directoryUuids");
        let uuids = array(value, &field)?;
        if uuids.len() > MAX_DIRECTORY_UUIDS {
            return Err(format!("{field} exceeds {MAX_DIRECTORY_UUIDS}"));
        }
        for uuid in uuids {
            if directory_station_uuid(string(uuid, &field)?).is_none() {
                return Err(format!("{field} must contain Radio Browser station UUIDs"));
            }
        }
    }
    if let Some(value) = station.get("artworkUrls") {
        let field = format!("{name}.artworkUrls");
        let urls = array(value, &field)?;
        if urls.len() > MAX_STATION_ARTWORK_URLS {
            return Err(format!("{field} exceeds {MAX_STATION_ARTWORK_URLS}"));
        }
        for url in urls {
            if !is_station_artwork_url(string(url, &field)?) {
                return Err(format!(
                    "{field} must contain valid HTTP(S) addresses up to 4096 bytes"
                ));
            }
        }
    }
    string(field(station, "name", name)?, &format!("{name}.name"))?;
    let address = string(field(station, "url", name)?, &format!("{name}.url"))?;
    validate_station_url(address, &format!("{name}.url"))
}

fn validate_station_url(address: &str, name: &str) -> Result<(), String> {
    let url = Url::parse(address).map_err(|_| format!("{name} is invalid"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(format!("{name} must be an HTTP(S) address"));
    }
    Ok(())
}

fn validate_data(data: &Value) -> Result<Vec<String>, String> {
    let data = object(data, "data")?;
    let stations = array(field(data, "stations", "data")?, "data.stations")?;
    let alarms = array(field(data, "alarms", "data")?, "data.alarms")?;
    let settings = object(field(data, "settings", "data")?, "data.settings")?;

    let mut station_ids = HashSet::new();
    for (index, station) in stations.iter().enumerate() {
        let name = format!("data.stations[{index}]");
        validate_station(station, &name)?;
        let station_id = id(
            field(object(station, &name)?, "id", &name)?,
            &format!("{name}.id"),
        )?;
        if !station_ids.insert(station_id) {
            return Err(format!("duplicate station id: {station_id}"));
        }
    }

    let mut warnings = Vec::new();
    let mut alarm_ids = HashSet::new();
    for (index, alarm) in alarms.iter().enumerate() {
        let name = format!("data.alarms[{index}]");
        let alarm = object(alarm, &name)?;
        let alarm_id = id(field(alarm, "id", &name)?, &format!("{name}.id"))?;
        if !alarm_ids.insert(alarm_id) {
            return Err(format!("duplicate alarm id: {alarm_id}"));
        }
        unsigned(field(alarm, "hour", &name)?, &format!("{name}.hour"), 0, 23)?;
        unsigned(
            field(alarm, "minute", &name)?,
            &format!("{name}.minute"),
            0,
            59,
        )?;
        alarm_options(alarm, &name, &station_ids, &mut warnings)?;
    }

    if let Some(v) = settings.get("volume") {
        volume(v, "data.settings.volume")?;
    }
    if let Some(v) = settings.get("alarmDefaults") {
        if !v.is_null() {
            alarm_options(
                object(v, "data.settings.alarmDefaults")?,
                "data.settings.alarmDefaults",
                &station_ids,
                &mut warnings,
            )?;
        }
    }
    if let Some(v) = settings.get("recentStations") {
        let recent = array(v, "data.settings.recentStations")?;
        if recent.len() > 20 {
            return Err("data.settings.recentStations exceeds 20".into());
        }
        for (index, station) in recent.iter().enumerate() {
            let name = format!("data.settings.recentStations[{index}]");
            // Keep the actual history snapshots. The Recent view resolves
            // them against saved stations and handles duplicate identities.
            validate_station(station, &name)?;
        }
    }
    Ok(warnings)
}

/// Decode the backup data and collect non-fatal warnings about its contents.
///
/// # Errors
///
/// Returns an error if the document exceeds the size limit, cannot be decoded
/// as JSON, uses an unsupported format or version, or has invalid data.
pub fn inspect(content: &str) -> Result<(Value, Vec<String>), String> {
    if content.len() > MAX_BYTES {
        return Err("Backup exceeds the 2 MiB limit".into());
    }
    let document: Value =
        serde_json::from_str(content).map_err(|e| format!("Backup is not valid JSON: {e}"))?;
    let document = object(&document, "backup")?;
    if document.len() != 3 {
        return Err("Backup has unexpected top-level fields".into());
    }
    if field(document, "format", "backup")?.as_str() != Some(FORMAT) {
        return Err("This is not an Aerowave backup".into());
    }
    if field(document, "version", "backup")?.as_u64() != Some(VERSION) {
        return Err("This backup version is unsupported".into());
    }
    let data = field(document, "data", "backup")?;
    let warnings = validate_data(data)?;
    Ok((data.clone(), warnings))
}

/// Decode and validate a backup without collecting warnings for the caller.
///
/// # Errors
///
/// Returns the same validation errors as [`inspect`].
pub fn validate(content: &str) -> Result<Value, String> {
    inspect(content).map(|(data, _)| data)
}

/// Decode a backup and clear restored alarms' enabled and skipped states.
///
/// # Errors
///
/// Returns an error if the backup fails validation.
pub fn prepare_restore(content: &str) -> Result<Value, String> {
    let mut data = validate(content)?;
    let alarms = data
        .get_mut("alarms")
        .and_then(Value::as_array_mut)
        .ok_or("data.alarms must be an array")?;
    for alarm in alarms {
        let alarm = alarm
            .as_object_mut()
            .ok_or("each alarm must be an object")?;
        alarm.insert("enabled".into(), Value::Bool(false));
        alarm.insert("skipDate".into(), Value::Null);
    }
    Ok(data)
}

fn encode_document(data: &Value) -> Result<String, String> {
    serde_json::to_string_pretty(&serde_json::json!({
        "format": FORMAT,
        "version": VERSION,
        "data": data,
    }))
    .map_err(|e| e.to_string())
}

/// Validate the size again after restore fills in model defaults and retains
/// device preferences. A valid import must still be exportable after restore.
///
/// # Errors
///
/// Returns an error if encoding fails or the encoded backup exceeds the limit.
pub fn validate_restore_size(data: &Value) -> Result<(), String> {
    if encode_document(data)?.len() > MAX_BYTES {
        return Err("The restored setup would exceed the 2 MiB backup limit.".into());
    }
    Ok(())
}

/// Represent an Android alarm's native `Float` exactly in a backup. The
/// temporary widening in Android's JSON bridge can round differently when
/// parsed back as a double, but still identifies the same `Float`.
#[must_use]
pub fn android_backup_volume(volume: f64) -> Option<f64> {
    volume.to_f32().map(f64::from)
}

/// Measure the Android export after native alarm storage normalizes the
/// imported definitions. The Rust store retains desktop receipt revisions,
/// which the Android alarm snapshot does not include.
///
/// # Errors
///
/// Returns an error if the typed alarm data is invalid or the resulting backup
/// exceeds the limit.
pub fn validate_android_restore_size(mut data: Value) -> Result<(), String> {
    let alarms = data["alarms"]
        .as_array_mut()
        .ok_or("Restored alarms are invalid")?;
    let mut ids = HashSet::new();
    for alarm in alarms {
        let id = alarm["id"].as_str().ok_or("Restored alarm ID is invalid")?;
        let id = id.trim_matches(|ch: char| {
            // Kotlin Char.isWhitespace also recognizes the four ASCII
            // separators, but excludes the Unicode next-line code point.
            ch != '\u{85}' && (ch.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&ch))
        });
        if id.is_empty() {
            return Err("An Android alarm ID is blank after trimming.".into());
        }
        if !ids.insert(id.to_owned()) {
            return Err("Android alarm IDs must be unique after trimming.".into());
        }
        alarm["id"] = Value::from(id);
        let volume = alarm["volume"]
            .as_f64()
            .and_then(android_backup_volume)
            .ok_or("Restored alarm volume is invalid")?;
        alarm["volume"] = Value::from(volume);
        alarm["armingRevision"] = Value::from("");
        let days = alarm["days"]
            .as_array_mut()
            .ok_or("Restored alarm weekdays are invalid")?;
        days.sort_unstable_by_key(Value::as_u64);
    }
    validate_restore_size(&data)
}

/// Encode the data in the current backup format and validate the result.
///
/// # Errors
///
/// Returns an error if encoding fails or the result fails [`validate`].
pub fn encode(data: &Value) -> Result<String, String> {
    let content = encode_document(data)?;
    validate(&content)?;
    Ok(content)
}

/// Write and sync a temporary backup before publishing it at a new path.
/// A failed write, sync or publication leaves the destination untouched.
///
/// # Errors
///
/// Returns the filesystem error, including `AlreadyExists` if another writer
/// has already chosen this destination.
pub fn write_new_backup(path: &Path, content: &[u8]) -> io::Result<()> {
    write_new_backup_with(path, |file| file.write_all(content), File::sync_all)
}

fn write_new_backup_with(
    path: &Path,
    write: impl FnOnce(&mut File) -> io::Result<()>,
    sync: impl FnOnce(&File) -> io::Result<()>,
) -> io::Result<()> {
    let dir = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut staged = tempfile::Builder::new()
        .prefix(".aerowave-backup-")
        .suffix(".tmp")
        .tempfile_in(dir)?;
    write(staged.as_file_mut())?;
    sync(staged.as_file())?;
    staged
        .into_temp_path()
        .persist_noclobber(path)
        .map_err(|failure| failure.error)
}

/// Keep new station addresses and setup growth within the backup contract.
/// An unchanged legacy URL or a shrinking oversized setup can still be edited
/// so its owner can repair the original before exporting.
///
/// # Errors
///
/// Returns an error if encoding fails, the edit grows an already oversized
/// backup or exceeds the size limit, or a new station URL is invalid.
pub fn validate_live_edit(before: &Value, after: &Value) -> Result<(), String> {
    let size = encode_document(after)?.len();
    if size > MAX_BYTES && size > encode_document(before)?.len() {
        return Err("This change would grow the setup beyond the 2 MiB backup limit.".into());
    }
    validate_live_station_urls(before, after)
}

/// Validate new or changed URLs in the saved and recent stations.
///
/// # Errors
///
/// Returns an error if a new or changed URL lacks a host or uses an
/// unsupported scheme, or cannot be parsed as a URL.
pub fn validate_live_station_urls(before: &Value, after: &Value) -> Result<(), String> {
    for (pointer, label) in [
        ("/stations", "Saved station"),
        ("/settings/recentStations", "Recent station"),
    ] {
        let existing: HashSet<_> = before
            .pointer(pointer)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(station_identity)
            .collect();
        for station in after
            .pointer(pointer)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let identity = station_identity(station);
            if !existing.contains(&identity) {
                let address = identity.1.unwrap_or_default();
                validate_station_url(address, &format!("{label} URL"))?;
            }
        }
    }
    Ok(())
}

fn station_identity(station: &Value) -> (Option<&str>, Option<&str>) {
    (station["id"].as_str(), station["url"].as_str())
}

#[derive(Debug)]
pub enum RecoveryCopy {
    Backup(String),
    Original(Vec<u8>),
}

/// Keep an exportable backup when possible and otherwise preserve the original bytes.
///
/// # Errors
///
/// Returns an error if backup encoding fails and the original cannot be read.
pub fn recovery_copy(
    current: &Value,
    read_original: impl FnOnce() -> Result<Vec<u8>, String>,
) -> Result<RecoveryCopy, String> {
    match encode(current) {
        Ok(backup) => Ok(RecoveryCopy::Backup(backup)),
        Err(error) => read_original()
            .map(RecoveryCopy::Original)
            .map_err(|read_error| {
                format!("Could not preserve the original setup ({error}): {read_error}")
            }),
    }
}

/// Encode a recovery copy when current settings and alarms come from different
/// stores. A raw file preserves both parts if the assembled backup exceeds
/// the import limit or needs repair. The normal import path stays bounded.
///
/// # Errors
///
/// Returns an error if the recovery document cannot be serialized.
pub fn combined_recovery_copy(
    current: &Value,
    has_readable_alarms: bool,
) -> Result<RecoveryCopy, String> {
    let content = encode_document(current)?;
    if has_readable_alarms && validate(&content).is_ok() {
        Ok(RecoveryCopy::Backup(content))
    } else {
        Ok(RecoveryCopy::Original(content.into_bytes()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Value {
        serde_json::json!({
            "stations": [{"id":"news", "name":"News", "url":"https://example.com/live"}],
            "alarms": [{"id":"morning", "hour":7, "minute":30,
                "source":{"kind":"station", "stationId":"news"}, "enabled":true}],
            "settings":{"volume":0.8, "recentStations":[{"id":"news", "name":"News", "url":"https://example.com/live"}]}
        })
    }

    #[test]
    fn live_edits_reject_malformed_station_urls_and_allow_legacy_repairs() {
        let before = sample();
        let mut invalid = before.clone();
        invalid["stations"][0]["url"] = Value::from("https://[abc]");
        assert!(validate_live_edit(&before, &invalid).is_err());
        assert!(validate_live_station_urls(&before, &invalid).is_err());
        let mut settings_edit = invalid.clone();
        settings_edit["settings"]["volume"] = Value::from(0.4);
        assert!(validate_live_edit(&invalid, &settings_edit).is_ok());
        assert!(validate_live_edit(&invalid, &before).is_ok());
    }

    #[test]
    fn live_edits_cannot_grow_beyond_the_backup_limit() {
        let before = sample();
        let mut oversized = before.clone();
        oversized["stations"][0]["url"] =
            Value::from(format!("https://example.com/{}", "x".repeat(MAX_BYTES)));
        assert!(validate_live_edit(&before, &oversized).is_err());
        assert!(validate_live_edit(&oversized, &before).is_ok());
    }

    #[test]
    fn restore_cannot_expand_an_at_limit_backup_into_an_unexportable_setup() {
        let mut data = sample();
        data["alarms"][0]["skipDate"] = Value::Null;
        data["alarms"][0]["armingRevision"] = Value::from("0".repeat(32));
        data["settings"]["wakeForAlarms"] = Value::Bool(true);
        data["alarms"][0]["label"] = Value::from("");
        let empty_label = encode(&data).unwrap().len();
        let normalize = |content: &str| {
            let mut restored = prepare_restore(content).unwrap();
            restored["alarms"][0]["armingRevision"] = Value::from("1".repeat(32));
            restored["settings"]["wakeForAlarms"] = Value::Bool(true);
            restored
        };
        data["alarms"][0]["label"] = Value::from("x".repeat(MAX_BYTES - empty_label - 1));
        let restored = normalize(&encode(&data).unwrap());
        assert!(validate_restore_size(&restored).is_ok());
        assert_eq!(encode(&restored).unwrap().len(), MAX_BYTES);
        data["alarms"][0]["label"] = Value::from("x".repeat(MAX_BYTES - empty_label));
        let incoming = encode(&data).unwrap();
        assert_eq!(incoming.len(), MAX_BYTES);
        let restored = normalize(&incoming);
        assert!(validate_restore_size(&restored).is_err());
    }

    #[test]
    fn compact_legacy_backup_can_shrink_below_the_limit_after_normalization() {
        let mut incoming = serde_json::json!({
            "format": FORMAT,
            "version": VERSION,
            "data": sample(),
        });
        incoming["data"]["ignored"] = Value::from("");
        let base_size = serde_json::to_string(&incoming).unwrap().len();
        incoming["data"]["ignored"] = Value::from("x".repeat(MAX_BYTES - base_size));
        let content = serde_json::to_string(&incoming).unwrap();
        assert_eq!(content.len(), MAX_BYTES);
        let mut restored = prepare_restore(&content).unwrap();
        assert!(validate_restore_size(&restored).is_err());
        restored.as_object_mut().unwrap().remove("ignored");
        restored["alarms"][0]["armingRevision"] = Value::from("1".repeat(32));
        restored["settings"]["wakeForAlarms"] = Value::Bool(true);
        assert!(validate_restore_size(&restored).is_ok());
    }

    #[test]
    fn compact_station_import_must_fit_after_adding_station_defaults() {
        for (station_count, oversized) in [(11_000, false), (16_000, true)] {
            let stations: Vec<_> = (0..station_count)
                .map(|index| {
                    serde_json::json!({
                        "id": format!("s{index:05}"),
                        "name": format!("Station {index:05}"),
                        "url": format!("https://radio.test/live/{index:05}"),
                    })
                })
                .collect();
            let content = serde_json::json!({
                "format": FORMAT,
                "version": VERSION,
                "data": { "stations": stations, "alarms": [], "settings": {} },
            })
            .to_string();
            assert!(content.len() < MAX_BYTES);
            let mut restored = prepare_restore(&content).unwrap();
            for station in restored["stations"].as_array_mut().unwrap() {
                station["tag"] = Value::from("");
                station["logo"] = Value::from("");
                station["favorite"] = Value::Bool(false);
            }
            assert_eq!(validate_restore_size(&restored).is_err(), oversized);
            if !oversized {
                let export = encode(&restored).unwrap();
                assert_eq!(validate(&export).unwrap(), restored);
            }
        }
    }

    #[test]
    fn android_restore_uses_the_native_projection_at_the_exact_export_limit() {
        for (volume, android_json, canonical_volume) in [
            (0.12, "0.11999999731779099", 0.119_999_997_317_790_99),
            (9e-9, "8.99999985648492E-9", 8.999_999_856_484_92e-9),
        ] {
            let wire_volume = serde_json::from_str::<f64>(android_json).unwrap();
            assert_eq!(android_backup_volume(wire_volume), Some(canonical_volume));
            let mut input = sample();
            input["alarms"][0]["label"] = Value::from("");
            input["alarms"][0]["id"] = Value::from("\u{1c}wake\u{a0}");
            input["alarms"][0]["volume"] = Value::from(volume);
            input["alarms"][0]["days"] = serde_json::json!([6, 0]);
            input["alarms"][0]["armingRevision"] = Value::from("0".repeat(32));
            let mut canonical = input.clone();
            canonical["alarms"][0]["id"] = Value::from("wake");
            canonical["alarms"][0]["volume"] = Value::from(canonical_volume);
            canonical["alarms"][0]["days"] = serde_json::json!([0, 6]);
            canonical["alarms"][0]["armingRevision"] = Value::from("");
            let extra = MAX_BYTES - encode_document(&canonical).unwrap().len();
            let label = Value::from("x".repeat(extra));
            canonical["alarms"][0]["label"] = label.clone();
            input["alarms"][0]["label"] = label;
            assert_eq!(encode(&canonical).unwrap().len(), MAX_BYTES);
            assert!(validate_restore_size(&input).is_err());
            assert!(validate_android_restore_size(input.clone()).is_ok());
            input["alarms"][0]["label"] = Value::from("x".repeat(extra + 1));
            assert!(validate_android_restore_size(input).is_err());
        }
    }

    #[test]
    fn android_restore_refuses_ids_invalid_after_native_trimming() {
        let mut input = sample();
        input["alarms"][0]["id"] = Value::from(" \u{a0}");
        assert!(validate_android_restore_size(input.clone())
            .unwrap_err()
            .contains("blank"));

        input["alarms"][0]["volume"] = Value::from(0.5);
        input["alarms"][0]["days"] = Value::from(Vec::<Value>::new());
        input["alarms"][0]["id"] = Value::from("wake");
        let mut other = input["alarms"][0].clone();
        other["id"] = Value::from("\u{1c}wake ");
        input["alarms"].as_array_mut().unwrap().push(other);
        assert!(validate_android_restore_size(input.clone())
            .unwrap_err()
            .contains("unique"));

        input["alarms"][1]["id"] = Value::from("\u{1c}other ");
        assert!(validate_android_restore_size(input).is_ok());
    }

    #[test]
    fn restore_recovery_keeps_original_bytes_if_the_old_setup_cannot_be_exported() {
        let mut invalid = sample();
        invalid["stations"][0]["url"] = Value::from("https://");
        let original = b"{\r\n  \"oldField\": \"preserved verbatim\"\r\n}";
        let copy = recovery_copy(&invalid, || Ok(original.to_vec())).unwrap();
        assert!(matches!(copy, RecoveryCopy::Original(bytes) if bytes == original));
        assert!(recovery_copy(&invalid, || Err("cannot read".into())).is_err());
        assert!(matches!(
            recovery_copy(&sample(), || panic!("valid setup does not need raw bytes")),
            Ok(RecoveryCopy::Backup(_))
        ));
    }

    #[test]
    fn combined_recovery_preserves_settings_and_alarms_above_the_import_limit() {
        let mut current = sample();
        assert!(matches!(
            combined_recovery_copy(&current, true).unwrap(),
            RecoveryCopy::Backup(content) if validate(&content).unwrap() == current
        ));
        assert!(matches!(
            combined_recovery_copy(&current, false).unwrap(),
            RecoveryCopy::Original(_)
        ));

        current["stations"][0]["name"] = Value::from("s".repeat(MAX_BYTES));
        current["settings"]["volume"] = Value::from(0.3);
        assert!(encode(&current).is_err());
        let RecoveryCopy::Original(bytes) = combined_recovery_copy(&current, true).unwrap() else {
            panic!("an oversized setup needs a raw recovery copy");
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("aerowave.before-restore-raw-20261231-100000-0.json");
        write_new_backup(&path, &bytes).unwrap();
        let content = std::fs::read_to_string(path).unwrap();
        let recovered: Value = serde_json::from_str(&content).unwrap();
        assert_eq!(recovered["data"], current);
        assert!(validate(&content).is_err());
    }

    #[test]
    fn backup_write_and_sync_failures_leave_destination_available_for_retry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("backup.json");
        let content = encode(&sample()).unwrap();

        let failed_write = write_new_backup_with(
            &path,
            |file| {
                file.write_all(&content.as_bytes()[..10])?;
                assert!(!path.exists());
                Err(io::Error::other("injected write failure"))
            },
            |_| unreachable!("sync must wait for a successful write"),
        );
        assert_eq!(
            failed_write.unwrap_err().to_string(),
            "injected write failure"
        );
        assert!(dir.path().read_dir().unwrap().next().is_none());

        let failed_sync = write_new_backup_with(
            &path,
            |file| file.write_all(content.as_bytes()),
            |_| {
                assert!(!path.exists());
                Err(io::Error::other("injected sync failure"))
            },
        );
        assert_eq!(
            failed_sync.unwrap_err().to_string(),
            "injected sync failure"
        );
        assert!(dir.path().read_dir().unwrap().next().is_none());

        write_new_backup(&path, content.as_bytes()).unwrap();
        let collision = write_new_backup(&path, b"keep existing backup").unwrap_err();
        assert_eq!(collision.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
        assert_eq!(validate(&content).unwrap(), sample());
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
    }

    #[test]
    fn concurrent_backup_writers_publish_only_one_complete_file() {
        use std::sync::Barrier;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("backup.json");
        let ready = Barrier::new(2);
        let submit = |content: &[u8]| {
            ready.wait();
            write_new_backup(&path, content)
        };
        let (a, b) = std::thread::scope(|scope| {
            let a = scope.spawn(|| submit(b"first writer"));
            let b = scope.spawn(|| submit(b"second writer"));
            (a.join().unwrap(), b.join().unwrap())
        });
        let (content, error) = match (a, b) {
            (Ok(()), Err(error)) => ("first writer", error),
            (Err(error), Ok(())) => ("second writer", error),
            result => panic!("expected exactly one publisher, got {result:?}"),
        };
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(path).unwrap(), content);
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
    }

    #[test]
    fn roundtrip_and_bounds() {
        let encoded = encode(&sample()).unwrap();
        assert_eq!(validate(&encoded).unwrap(), sample());
        assert!(validate(&format!("{}{}", encoded, " ".repeat(MAX_BYTES))).is_err());
    }

    #[test]
    fn recent_history_with_default_port_variants_still_exports_and_restores() {
        let mut data = sample();
        data["settings"]["recentStations"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "id": "other", "name": "Other", "url": "https://example.com:443/live"
            }));
        let restored = prepare_restore(&encode(&data).unwrap()).unwrap();
        assert_eq!(
            restored["settings"]["recentStations"],
            data["settings"]["recentStations"]
        );
    }

    #[test]
    fn promoted_station_preserves_its_history_link_in_a_backup() {
        let mut data = sample();
        data["stations"][0]["recentId"] = Value::from("discovery");
        data["settings"]["recentStations"][0]["id"] = Value::from("discovery");
        let restored = prepare_restore(&encode(&data).unwrap()).unwrap();
        assert_eq!(restored["stations"][0]["id"], "news");
        assert_eq!(restored["stations"][0]["recentId"], "discovery");
        assert_eq!(restored["alarms"][0]["source"]["stationId"], "news");
        data["stations"][0]["recentId"] = Value::from(42);
        assert!(encode(&data).unwrap_err().contains("recentId must be text"));
    }

    #[test]
    fn radio_browser_uuids_round_trip_for_stations_and_recent_history() {
        let mut data = sample();
        let uuids = serde_json::json!([
            "00000000-0000-4000-8000-000000000001",
            "00000000-0000-4000-8000-000000000002"
        ]);
        data["stations"][0]["directoryUuids"] = uuids.clone();
        data["settings"]["recentStations"][0]["directoryUuids"] = uuids.clone();
        let restored = prepare_restore(&encode(&data).unwrap()).unwrap();
        assert_eq!(restored["stations"][0]["directoryUuids"], uuids);
        assert_eq!(
            restored["settings"]["recentStations"][0]["directoryUuids"],
            uuids
        );

        data["stations"][0]["directoryUuids"] =
            serde_json::json!(["https://radio.example/stream?token=secret"]);
        assert!(encode(&data)
            .unwrap_err()
            .contains("directoryUuids must contain Radio Browser station UUIDs"));
    }

    #[test]
    fn directory_stream_identity_round_trips_in_saved_and_recent_stations() {
        let mut data = sample();
        for identity in ["a".repeat(64), format!("v2:{}", "a".repeat(64))] {
            data["stations"][0]["directoryStreamId"] = Value::from(identity.clone());
            data["settings"]["recentStations"][0]["directoryStreamId"] =
                Value::from(identity.clone());
            let restored = prepare_restore(&encode(&data).unwrap()).unwrap();
            assert_eq!(restored["stations"][0]["directoryStreamId"], identity);
            assert_eq!(
                restored["settings"]["recentStations"][0]["directoryStreamId"],
                identity
            );
        }

        data["stations"][0]["directoryStreamId"] =
            Value::from("https://cdn.example/live?token=secret");
        assert!(encode(&data)
            .unwrap_err()
            .contains("directoryStreamId must be a directory stream identifier"));
    }

    #[test]
    fn artwork_candidates_round_trip_and_require_bounded_http_urls() {
        let mut data = sample();
        let urls = serde_json::json!([
            "https://images.example/mark.png",
            "http://images.example/alternate.png"
        ]);
        data["stations"][0]["artworkUrls"] = urls.clone();
        data["settings"]["recentStations"][0]["artworkUrls"] = urls.clone();
        let restored = prepare_restore(&encode(&data).unwrap()).unwrap();
        assert_eq!(restored["stations"][0]["artworkUrls"], urls);
        assert_eq!(
            restored["settings"]["recentStations"][0]["artworkUrls"],
            urls
        );
        for invalid in [
            serde_json::json!(["file:///tmp/secret.png"]),
            serde_json::json!([false]),
            serde_json::json!("https://images.example/logo.png"),
            serde_json::json!(vec![
                "https://images.example/logo.png";
                MAX_STATION_ARTWORK_URLS + 1
            ]),
            serde_json::json!([format!("https://images.example/{}.png", "p".repeat(4096))]),
        ] {
            data["stations"][0]["artworkUrls"] = invalid;
            assert!(encode(&data).unwrap_err().contains("artworkUrls"));
        }
    }

    #[test]
    fn rejects_wrong_format_and_version() {
        let encoded = encode(&sample()).unwrap();
        assert!(validate(&encoded.replace(FORMAT, "other-format")).is_err());
        assert!(validate(&encoded.replace("\"version\": 1", "\"version\": 2")).is_err());
    }

    #[test]
    fn restore_disables_alarms_and_clears_skips() {
        let mut data = sample();
        data["alarms"][0]["skipDate"] = Value::from("2026-09-25");
        let restored = prepare_restore(&encode(&data).unwrap()).unwrap();
        assert_eq!(restored["alarms"][0]["enabled"], Value::Bool(false));
        assert!(restored["alarms"][0]["skipDate"].is_null());
        assert_eq!(restored["stations"], data["stations"]);
    }

    #[test]
    fn recovery_reader_accepts_only_our_numbered_names() {
        assert_eq!(
            recovery_name("aerowave.before-restore-20260924-142301-9.json"),
            Some(("20260924-142301", 9))
        );
        for name in [
            "aerowave.before-restore-20260924-142301-100.json",
            "aerowave.before-restore-20260924-142301-00.json",
            "aerowave.before-restore-20260924-142301-0.json.tmp",
            "aerowave.before-restore-20260924-142301-0.json.exe",
            "aerowave.before-restore-20260924-142301-0.txt",
            "aerowave.before-restore-20260924-142301-../0.json",
            "aerowave.before-restore-20260924-142301-x.json",
        ] {
            assert_eq!(recovery_name(name), None, "{name}");
        }
    }

    #[test]
    fn recovery_pointer_cannot_select_another_path() {
        let name = "aerowave.before-restore-20260924-142301-9.json";
        assert_eq!(recovery_pointer_target(name), Some(name));
        let raw = "aerowave.before-restore-raw-20260924-142301-9.json";
        assert_eq!(recovery_pointer_target(raw), Some(raw));
        assert_eq!(raw_recovery_name(raw), Some(("20260924-142301", 9)));
        for content in [
            "../aerowave.before-restore-20260924-142301-9.json",
            "subdir/aerowave.before-restore-20260924-142301-9.json",
            "aerowave.before-restore-20260924-142301-9.json\n",
            "aerowave.before-restore-20260924-142301-9.json\0",
            "aerowave.before-restore-20260924-142301-09.json",
            "../aerowave.before-restore-raw-20260924-142301-9.json",
        ] {
            assert_eq!(recovery_pointer_target(content), None, "{content:?}");
        }
    }

    #[test]
    fn rejects_duplicate_ids_bad_ranges_urls_and_references() {
        let mut data = sample();
        let station = data["stations"][0].clone();
        data["stations"].as_array_mut().unwrap().push(station);
        assert!(encode(&data).unwrap_err().contains("duplicate station id"));
        let mut data = sample();
        data["alarms"][0]["hour"] = Value::from(24);
        assert!(encode(&data).unwrap_err().contains("hour"));
        let mut data = sample();
        data["stations"][0]["url"] = Value::from("file:///tmp/music");
        assert!(encode(&data).unwrap_err().contains("HTTP(S)"));
        let mut data = sample();
        data["alarms"][0]["source"]["stationId"] = Value::from("missing");
        let encoded = encode(&data).unwrap();
        assert!(inspect(&encoded).unwrap().1[0].contains("missing"));
    }
}
