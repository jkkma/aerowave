use aerowave_core::schedule::{self, Recurrence};
use chrono::{DateTime, TimeZone};

/// Validate the occurrence seen by the tick against the clock at claim time.
pub(super) fn scheduled_claim_key<Tz: TimeZone>(
    recurrence: Recurrence<'_>,
    skip_date: Option<&str>,
    observed_at: &DateTime<Tz>,
    now: &DateTime<Tz>,
    fired: Option<&str>,
) -> Option<String> {
    let latest = |clock| {
        schedule::last_occurrence_before_except(
            recurrence.hour,
            recurrence.minute,
            recurrence.days,
            skip_date,
            clock,
        )
    };
    let at = latest(observed_at)?;
    let age = now.timestamp().saturating_sub(at);
    if !(0..=schedule::CATCHUP_GRACE_SECS).contains(&age) || latest(now) != Some(at) {
        return None;
    }
    let key = now
        .timezone()
        .timestamp_opt(at, 0)
        .single()?
        .naive_local()
        .format("%Y-%m-%d %H:%M")
        .to_string();
    (fired != Some(key.as_str())).then_some(key)
}
