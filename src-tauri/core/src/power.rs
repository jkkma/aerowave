//! Power capability interpretation and the clock conversion shared with the
//! native adapter. Raw operating-system calls stay in the desktop crate.

use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerCapabilities {
    pub sleep_supported: bool,
    pub shutdown_supported: bool,
    pub wake_supported: bool,
    pub wake_allowed: Option<bool>,
    pub on_battery: Option<bool>,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum SleepState {
    Sleep1,
    Sleep2,
    Sleep3,
    Hibernate,
    PowerOff,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SleepMethod {
    Suspend,
    ModernStandby,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WakePolicy {
    #[default]
    Unknown,
    Disabled,
    Enabled,
    ImportantOnly,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Standby {
    #[default]
    Traditional,
    Modern {
        wake_alarm_present: bool,
    },
}

#[derive(Clone, Copy, Debug, Default)]
pub struct PowerFacts {
    pub known: bool,
    pub deepest_sleep: Option<SleepState>,
    pub rtc_wake: Option<SleepState>,
    pub standby: Standby,
    pub on_battery: Option<bool>,
    pub policy: WakePolicy,
}

/// Windows absolute timer deadlines are positive 100 ns ticks since 1601.
/// Zero and negative values would instead describe an immediate/relative timer.
#[must_use]
pub fn unix_ms_to_filetime(at_ms: i64) -> Option<i64> {
    at_ms
        .checked_add(11_644_473_600_000)
        .and_then(|value| value.checked_mul(10_000))
        .filter(|value| *value > 0)
}

/// Chooses the native sleep path only from a successful capability query.
/// Unknown facts and a known machine with no sleep state both return `None`.
#[must_use]
pub fn sleep_method(facts: PowerFacts) -> Option<SleepMethod> {
    if !facts.known {
        return None;
    }
    match (facts.standby, facts.deepest_sleep) {
        (Standby::Modern { .. }, _) => Some(SleepMethod::ModernStandby),
        (
            Standby::Traditional,
            Some(SleepState::Sleep1 | SleepState::Sleep2 | SleepState::Sleep3),
        ) => Some(SleepMethod::Suspend),
        _ => None,
    }
}

#[must_use]
pub fn classify_capabilities(facts: PowerFacts) -> PowerCapabilities {
    let sleep_supported = sleep_method(facts).is_some();
    // A machine capable of S3 normally sleeps there. RTC support for a
    // shallower state alone must not be presented as support for that sleep.
    let rtc_wake = match (facts.deepest_sleep, facts.rtc_wake) {
        (Some(sleep), Some(wake)) => wake >= sleep,
        _ => false,
    };
    let modern_standby = matches!(facts.standby, Standby::Modern { .. });
    let standby_wake = matches!(
        facts.standby,
        Standby::Modern {
            wake_alarm_present: true
        }
    );
    let wake_supported = facts.known && (rtc_wake || standby_wake);
    let supply = match facts.on_battery {
        Some(true) => "on battery",
        Some(false) => "while plugged in",
        None => "for the current power source",
    };
    let (wake_allowed, mut message) = if !facts.known {
        (
            None,
            "Windows could not report this PC's sleep and wake capabilities.".to_string(),
        )
    } else if !wake_supported {
        (
            Some(false),
            "This PC does not report support for waking from sleep with an alarm timer."
                .to_string(),
        )
    } else {
        match facts.policy {
            WakePolicy::Disabled => (Some(false), format!("Windows wake timers are disabled {supply}. Choose Enable under Sleep > Allow wake timers for Aerowave alarms.")),
            WakePolicy::ImportantOnly => (Some(false), format!("Windows allows only important wake timers {supply}. Choose Enable under Sleep > Allow wake timers for Aerowave alarms.")),
            WakePolicy::Enabled if modern_standby => (None, format!("Windows wake timers are enabled {supply}.")),
            WakePolicy::Enabled => (Some(true), format!("Windows wake timers are enabled {supply}. Keep Aerowave running, including in the tray, for alarms to wake this PC.")),
            WakePolicy::Unknown => (None, format!("Windows could not confirm whether alarm wake timers are allowed {supply}. Check Sleep > Allow wake timers in your power plan.")),
        }
    };
    if modern_standby {
        message.push_str(" This PC uses Modern Standby. Windows can pause desktop apps, so automatic alarm wake is unverified and not guaranteed. Keep this PC awake for dependable alarms.");
    }
    message.push_str(" Alarms cannot turn on a shut-down PC.");
    PowerCapabilities {
        sleep_supported,
        shutdown_supported: true,
        wake_supported,
        wake_allowed,
        on_battery: facts.on_battery,
        message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn traditional() -> PowerFacts {
        PowerFacts {
            known: true,
            deepest_sleep: Some(SleepState::Sleep3),
            rtc_wake: Some(SleepState::Hibernate),
            on_battery: Some(false),
            policy: WakePolicy::Enabled,
            ..PowerFacts::default()
        }
    }

    #[test]
    fn filetime_epoch_and_millisecond_precision() {
        assert_eq!(unix_ms_to_filetime(0), Some(116_444_736_000_000_000));
        assert_eq!(unix_ms_to_filetime(1), Some(116_444_736_000_010_000));
        assert_eq!(unix_ms_to_filetime(-1), Some(116_444_735_999_990_000));
        assert_eq!(unix_ms_to_filetime(-11_644_473_599_999), Some(10_000));
    }

    #[test]
    fn rejects_relative_or_overflowing_filetime_deadlines() {
        for deadline in [-11_644_473_600_000, -11_644_473_600_001, i64::MIN, i64::MAX] {
            assert_eq!(unix_ms_to_filetime(deadline), None);
        }
        let largest = i64::MAX / 10_000 - 11_644_473_600_000;
        assert!(unix_ms_to_filetime(largest).is_some());
        assert_eq!(unix_ms_to_filetime(largest + 1), None);
    }

    #[test]
    fn sleep_method_selects_the_supported_windows_path() {
        for sleep in [
            PowerFacts {
                deepest_sleep: Some(SleepState::Sleep1),
                ..PowerFacts::default()
            },
            PowerFacts {
                deepest_sleep: Some(SleepState::Sleep2),
                ..PowerFacts::default()
            },
            PowerFacts {
                deepest_sleep: Some(SleepState::Sleep3),
                ..PowerFacts::default()
            },
        ] {
            assert_eq!(
                sleep_method(PowerFacts {
                    known: true,
                    ..sleep
                }),
                Some(SleepMethod::Suspend)
            );
        }

        assert_eq!(
            sleep_method(PowerFacts {
                known: true,
                standby: Standby::Modern {
                    wake_alarm_present: false
                },
                ..PowerFacts::default()
            }),
            Some(SleepMethod::ModernStandby)
        );
    }

    #[test]
    fn sleep_method_requires_known_sleep_support() {
        for facts in [
            PowerFacts::default(),
            PowerFacts {
                known: true,
                ..PowerFacts::default()
            },
            PowerFacts {
                standby: Standby::Modern {
                    wake_alarm_present: false,
                },
                deepest_sleep: Some(SleepState::Sleep3),
                ..PowerFacts::default()
            },
        ] {
            assert_eq!(sleep_method(facts), None);
            assert!(!classify_capabilities(facts).sleep_supported);
        }
    }

    #[test]
    fn modern_standby_takes_precedence_over_legacy_sleep_states() {
        let facts = PowerFacts {
            known: true,
            deepest_sleep: Some(SleepState::Sleep3),
            standby: Standby::Modern {
                wake_alarm_present: false,
            },
            ..PowerFacts::default()
        };
        assert_eq!(sleep_method(facts), Some(SleepMethod::ModernStandby));
        assert!(classify_capabilities(facts).sleep_supported);
    }

    #[test]
    fn wake_policy_distinguishes_disabled_important_and_unknown() {
        for (policy, allowed, phrase) in [
            (WakePolicy::Disabled, Some(false), "disabled"),
            (WakePolicy::ImportantOnly, Some(false), "only important"),
            (WakePolicy::Unknown, None, "could not confirm"),
            (WakePolicy::Enabled, Some(true), "enabled"),
        ] {
            let result = classify_capabilities(PowerFacts {
                policy,
                ..traditional()
            });
            assert!(result.wake_supported);
            assert_eq!(result.wake_allowed, allowed);
            assert!(result.message.contains(phrase));
        }
    }

    #[test]
    fn modern_standby_warning_survives_every_policy() {
        for policy in [
            WakePolicy::Disabled,
            WakePolicy::ImportantOnly,
            WakePolicy::Unknown,
            WakePolicy::Enabled,
        ] {
            let result = classify_capabilities(PowerFacts {
                known: true,
                standby: Standby::Modern {
                    wake_alarm_present: true,
                },
                policy,
                ..PowerFacts::default()
            });
            assert!(result.sleep_supported && result.wake_supported);
            assert_ne!(result.wake_allowed, Some(true));
            assert!(result.message.contains("Modern Standby"));
            assert!(result.message.contains("not guaranteed"));
        }
    }

    #[test]
    fn unknown_and_unsupported_hardware_do_not_claim_wake() {
        let unknown = classify_capabilities(PowerFacts {
            known: false,
            ..traditional()
        });
        assert!(!unknown.sleep_supported && !unknown.wake_supported);
        assert_eq!(unknown.wake_allowed, None);
        let no_rtc = classify_capabilities(PowerFacts {
            rtc_wake: None,
            ..traditional()
        });
        assert!(no_rtc.sleep_supported);
        assert!(!no_rtc.wake_supported);
        assert_eq!(no_rtc.wake_allowed, Some(false));
        let modern_no_alarm = classify_capabilities(PowerFacts {
            known: true,
            standby: Standby::Modern {
                wake_alarm_present: false,
            },
            policy: WakePolicy::Enabled,
            ..PowerFacts::default()
        });
        assert!(!modern_no_alarm.wake_supported);
        assert!(modern_no_alarm.message.contains("Modern Standby"));
    }

    #[test]
    fn rtc_must_reach_the_sleep_state_the_machine_uses() {
        for wake in [SleepState::Sleep1, SleepState::Sleep2] {
            assert!(
                !classify_capabilities(PowerFacts {
                    rtc_wake: Some(wake),
                    ..traditional()
                })
                .wake_supported
            );
        }
        for wake in [
            SleepState::Sleep3,
            SleepState::Hibernate,
            SleepState::PowerOff,
        ] {
            assert!(
                classify_capabilities(PowerFacts {
                    rtc_wake: Some(wake),
                    ..traditional()
                })
                .wake_supported
            );
        }
        let hibernate_only = PowerFacts {
            deepest_sleep: Some(SleepState::Hibernate),
            ..traditional()
        };
        let result = classify_capabilities(hibernate_only);
        assert!(!result.sleep_supported);
        assert!(result.wake_supported);
        assert!(
            !classify_capabilities(PowerFacts {
                rtc_wake: Some(SleepState::Sleep3),
                ..hibernate_only
            })
            .wake_supported
        );
        let no_sleep = classify_capabilities(PowerFacts {
            deepest_sleep: None,
            ..traditional()
        });
        assert!(!no_sleep.wake_supported);
    }

    #[test]
    fn supply_and_serialized_contract_are_preserved() {
        let result = classify_capabilities(PowerFacts {
            on_battery: Some(true),
            ..traditional()
        });
        assert!(result.message.contains("on battery"));
        assert!(result.message.contains("cannot turn on a shut-down PC"));
        let json = serde_json::to_value(result).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 6);
        assert_eq!(json["sleepSupported"], true);
        assert_eq!(json["shutdownSupported"], true);
        assert_eq!(json["wakeSupported"], true);
        assert_eq!(json["wakeAllowed"], true);
        assert_eq!(json["onBattery"], true);
    }
}
