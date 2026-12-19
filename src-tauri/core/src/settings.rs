//! Decide whether a settings save should change the operating-system startup entry.

use std::io;

#[derive(Debug, PartialEq, Eq)]
pub enum AutostartAction {
    Enable,
    Disable,
    ReflectDisabled,
    Keep,
}

#[must_use]
pub fn autostart_action(
    want: bool,
    explicit: Option<bool>,
    entry_matches: bool,
    disabled_externally: bool,
) -> AutostartAction {
    match explicit {
        Some(true) => AutostartAction::Enable,
        Some(false) => AutostartAction::Disable,
        None if !want => AutostartAction::Disable,
        None if disabled_externally => AutostartAction::ReflectDisabled,
        None if !entry_matches => AutostartAction::Enable,
        None => AutostartAction::Keep,
    }
}

/// Clear an external startup override only if removing the startup entry
/// succeeded or the entry was already absent.
///
/// # Errors
///
/// Returns the removal error unless the entry was missing, or the error from
/// clearing the override if that step fails.
pub fn finish_disabling_autostart(
    remove_entry: io::Result<()>,
    clear_override: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    match remove_entry {
        Ok(()) => clear_override(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => clear_override(),
        Err(error) => Err(format!("cannot remove the Run entry: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_volume_save_respects_the_external_disable() {
        assert_eq!(
            autostart_action(true, None, true, true),
            AutostartAction::ReflectDisabled
        );
        assert_eq!(
            autostart_action(true, None, false, true),
            AutostartAction::ReflectDisabled
        );
    }

    #[test]
    fn an_explicit_enable_can_reverse_the_external_disable() {
        assert_eq!(
            autostart_action(false, Some(true), true, true),
            AutostartAction::Enable
        );
        assert_eq!(
            autostart_action(true, Some(false), true, false),
            AutostartAction::Disable
        );
    }

    #[test]
    fn ordinary_saves_repair_a_moved_entry_without_rewriting_a_good_one() {
        assert_eq!(
            autostart_action(true, None, false, false),
            AutostartAction::Enable
        );
        assert_eq!(
            autostart_action(true, None, true, false),
            AutostartAction::Keep
        );
    }

    #[test]
    fn disabling_autostart_respects_absence_and_rejects_permission_failure() {
        for remove_entry in [Ok(()), Err(io::ErrorKind::NotFound.into())] {
            let mut cleared = false;
            assert_eq!(
                finish_disabling_autostart(remove_entry, || {
                    cleared = true;
                    Ok(())
                }),
                Ok(())
            );
            assert!(cleared, "a missing or removed entry can clear its override");
        }

        let denied = io::Error::new(io::ErrorKind::PermissionDenied, "denied");
        let result = finish_disabling_autostart(Err(denied), || {
            panic!("a failed removal must keep the previous startup override")
        });
        assert_eq!(result, Err("cannot remove the Run entry: denied".into()));
    }
}
