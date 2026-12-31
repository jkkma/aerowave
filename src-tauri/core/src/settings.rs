//! Decide whether a settings save should change the operating-system startup
//! entry, and whether the settings belong to a portable copy.

use std::io;
use std::path::Path;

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

/// Does a Windows startup command run `exe`? Its arguments do not matter.
///
/// Older versions wrote the path unquoted, even with spaces in it. That form
/// still counts, but only where the whole path ends at a space, a tab or the
/// end of the command.
#[must_use]
pub fn autostart_command_runs(command: &str, exe: &str) -> bool {
    let command = command.trim_start().to_lowercase();
    let exe = exe.to_lowercase();
    if exe.is_empty() {
        return false;
    }
    if let Some(quoted) = command.strip_prefix('"') {
        return quoted.split('"').next() == Some(exe.as_str());
    }
    command
        .strip_prefix(&exe)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with([' ', '\t']))
}

/// Are these settings in the `data` folder beside `exe`?
///
/// This compares paths and never looks at the disk. The settings file is
/// chosen once at startup, so a `data` folder that appears or disappears later
/// must not change the answer.
#[must_use]
pub fn settings_are_portable(settings_file: &Path, exe: &Path) -> bool {
    exe.parent()
        .is_some_and(|dir| settings_file.parent() == Some(dir.join("data").as_path()))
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

    const EXE: &str = r"C:\Portable\aerowave.exe";

    #[test]
    fn a_startup_entry_for_another_program_is_repaired() {
        for command in [
            r#""C:\Portable\aerowave.exe.old\aerowave.exe" --minimized"#,
            r"C:\Portable\aerowave.exe.old\aerowave.exe --minimized",
            r#""C:\Portable\aerowave.exe2" --minimized"#,
            r"C:\Portable\aerowave.exe2",
            r#""C:\Old\aerowave.exe" --copy "C:\Portable\aerowave.exe""#,
            r"C:\Old\aerowave.exe C:\Portable\aerowave.exe",
            r#""C:\Portable\aerowave.exe --minimized""#,
            r#""""#,
            "",
        ] {
            let matches = autostart_command_runs(command, EXE);
            assert!(!matches, "accepted {command:?}");
            assert_eq!(
                autostart_action(true, None, matches, false),
                AutostartAction::Enable
            );
            // A Task Manager disable still wins over the repair.
            assert_eq!(
                autostart_action(true, None, matches, true),
                AutostartAction::ReflectDisabled
            );
        }
        assert!(!autostart_command_runs("", ""));
        assert!(!autostart_command_runs(r#""""#, ""));
    }

    #[test]
    fn a_startup_entry_for_this_program_is_left_alone() {
        for command in [
            r#""C:\Portable\aerowave.exe" --minimized"#,
            r#""C:\Portable\aerowave.exe""#,
            r#""C:\Portable\aerowave.exe" --minimized --custom "a b""#,
            r#""c:\PORTABLE\Aerowave.EXE" --minimized"#,
            r"C:\Portable\aerowave.exe --minimized",
            "C:\\Portable\\aerowave.exe\t--minimized",
            r"C:\Portable\aerowave.exe",
        ] {
            let matches = autostart_command_runs(command, EXE);
            assert!(matches, "rejected {command:?}");
            assert_eq!(
                autostart_action(true, None, matches, false),
                AutostartAction::Keep
            );
        }
        assert!(autostart_command_runs(
            r"C:\Aero Space Test\aerowave.exe --minimized",
            r"C:\Aero Space Test\aerowave.exe"
        ));
    }

    #[test]
    fn portable_status_follows_the_settings_file_that_was_opened() {
        let root = std::env::temp_dir().join(format!("aerowave-portable-{}", std::process::id()));
        let data = root.join("data");
        let exe = root.join("aerowave.exe");
        let portable = data.join("aerowave.json");
        let per_user = root.join("profile").join("aerowave.json");

        // Both answers hold while the folder is there and after it is gone.
        std::fs::create_dir_all(&data).unwrap();
        assert!(settings_are_portable(&portable, &exe));
        assert!(!settings_are_portable(&per_user, &exe));
        std::fs::remove_dir_all(&root).unwrap();
        assert!(settings_are_portable(&portable, &exe));
        assert!(!settings_are_portable(&per_user, &exe));

        // The last-resort location is relative to the working directory.
        assert!(!settings_are_portable(Path::new("aerowave.json"), &exe));
        assert!(!settings_are_portable(&portable, Path::new("")));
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
