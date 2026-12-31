#[path = "../../src/scheduler/occurrence.rs"]
mod occurrence;

use aerowave_core::schedule::{self, Recurrence};
use chrono::{DateTime, TimeZone, Utc};
use occurrence::scheduled_claim_key;

const THURSDAY_MORNING: Recurrence<'_> = Recurrence {
    hour: 7,
    minute: 0,
    days: &[3],
};

fn clock(hour: u32, minute: u32, second: u32) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 31, hour, minute, second)
        .unwrap()
}

#[test]
fn a_tick_before_a_rollback_cannot_claim_until_the_scheduled_minute() {
    let tick = clock(7, 0, 2);
    let after_save = clock(6, 59, 59);
    assert!(schedule::due_now(7, 0, &[3], &tick));
    assert_eq!(
        scheduled_claim_key(THURSDAY_MORNING, None, &tick, &after_save, None),
        None
    );

    let next_tick = clock(7, 0, 4);
    let key = scheduled_claim_key(THURSDAY_MORNING, None, &next_tick, &next_tick, None).unwrap();
    assert_eq!(key, "2026-12-31 07:00");
    assert_eq!(
        scheduled_claim_key(THURSDAY_MORNING, None, &next_tick, &next_tick, Some(&key)),
        None
    );
}

#[test]
fn a_forward_delay_keeps_the_original_occurrence_receipt() {
    let tick = clock(7, 0, 59);
    let after_save = clock(7, 1, 1);
    let key = scheduled_claim_key(THURSDAY_MORNING, None, &tick, &after_save, None).unwrap();
    assert_eq!(key, "2026-12-31 07:00");
    let rollback = clock(7, 0, 5);
    assert_eq!(
        scheduled_claim_key(THURSDAY_MORNING, None, &rollback, &rollback, Some(&key)),
        None
    );
}

#[test]
fn catch_up_remains_eligible_until_its_grace_expires() {
    let tick = clock(7, 10, 0);
    let last_tick = clock(6, 59, 59).timestamp();
    let missed = schedule::missed_while_asleep_except(7, 0, &[3], None, &tick, last_tick);
    assert!(missed);
    assert_eq!(
        scheduled_claim_key(THURSDAY_MORNING, None, &tick, &clock(7, 15, 0), None).as_deref(),
        Some("2026-12-31 07:00")
    );
    assert_eq!(
        scheduled_claim_key(THURSDAY_MORNING, None, &tick, &clock(7, 15, 1), None),
        None
    );
    assert_eq!(
        scheduled_claim_key(THURSDAY_MORNING, Some("2026-12-31"), &tick, &tick, None),
        None
    );
}

#[test]
fn one_shots_use_the_same_wall_check_and_keep_their_arm_receipt() {
    let once = Recurrence {
        days: &[],
        ..THURSDAY_MORNING
    };
    let due = clock(7, 0, 2);
    let early = clock(6, 59, 59);
    assert_eq!(scheduled_claim_key(once, None, &due, &early, None), None);
    let key = scheduled_claim_key(once, None, &due, &due, None).unwrap();
    assert_eq!(
        scheduled_claim_key(once, None, &due, &due, Some(&key)),
        None
    );
    // A newly armed one-shot has no receipt for its revision.
    assert_eq!(
        scheduled_claim_key(once, None, &due, &due, None).as_deref(),
        Some(key.as_str())
    );
}
