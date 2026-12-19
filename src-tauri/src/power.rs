//! Windows owns the actual power transitions and wake request. The scheduler
//! owns wake timers and execution-state requests on one thread, since those
//! requests belong to their caller. Blocking power transitions run separately.

pub use aerowave_core::power::PowerCapabilities;
use aerowave_core::sleep::SleepAction;
use std::sync::mpsc::{self, Receiver, TryRecvError};

/// Keep the clock running even if Windows has not returned from suspension.
/// The scheduler retains its own wake timer and execution-state requests.
pub struct PendingAction {
    result: Receiver<Result<(), String>>,
}

impl PendingAction {
    pub fn spawn(
        action: SleepAction,
        execute: impl FnOnce(SleepAction) -> Result<(), String> + Send + 'static,
    ) -> Result<Self, String> {
        let (send, result) = mpsc::channel();
        let scheduler = std::thread::current();
        std::thread::Builder::new()
            .name("aerowave-power".into())
            .spawn(move || {
                let _ = send.send(execute(action));
                scheduler.unpark();
            })
            .map_err(|error| format!("Could not start the sleep timer power action: {error}"))?;
        Ok(Self { result })
    }

    pub fn try_result(&self) -> Option<Result<(), String>> {
        match self.result.try_recv() {
            Ok(result) => Some(result),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => Some(Err(
                "The sleep timer power action ended unexpectedly.".into(),
            )),
        }
    }
}

#[cfg(windows)]
pub use platform::{capabilities, execute, modern_standby, PowerManager};

#[cfg(windows)]
mod platform {
    use super::{PowerCapabilities, SleepAction};
    use aerowave_core::power::{
        classify_capabilities, sleep_method, unix_ms_to_filetime, PowerFacts, SleepMethod,
        SleepState, Standby, WakePolicy,
    };
    use std::mem::size_of;
    use std::ptr::{null, null_mut};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, SetLastError, ERROR_NOT_ALL_ASSIGNED,
        ERROR_NOT_SUPPORTED, ERROR_SUCCESS, HANDLE, HWND, LUID,
    };
    use windows_sys::Win32::Security::{
        AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED,
        SE_SHUTDOWN_NAME, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Power::{
        GetPwrCapabilities, GetSystemPowerStatus, PowerGetActiveScheme, PowerReadACValueIndex,
        PowerReadDCValueIndex, PowerSystemHibernate, PowerSystemShutdown, PowerSystemSleeping1,
        PowerSystemSleeping2, PowerSystemSleeping3, SetSuspendState, SetThreadExecutionState,
        ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, SYSTEM_POWER_CAPABILITIES,
        SYSTEM_POWER_STATUS,
    };
    use windows_sys::Win32::System::Shutdown::{
        ExitWindowsEx, EWX_POWEROFF, SHTDN_REASON_FLAG_PLANNED, SHTDN_REASON_MAJOR_APPLICATION,
        SHTDN_REASON_MINOR_OTHER,
    };
    use windows_sys::Win32::System::SystemServices::{GUID_ALLOW_RTC_WAKE, GUID_SLEEP_SUBGROUP};
    use windows_sys::Win32::System::Threading::{
        CancelWaitableTimer, CreateWaitableTimerW, GetCurrentProcess, OpenProcessToken,
        SetWaitableTimer,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, SC_MONITORPOWER, SMTO_ABORTIFHUNG, SMTO_ERRORONEXIT, WM_SYSCOMMAND,
    };

    struct OwnedHandle(HANDLE);

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            // SAFETY: This guard uniquely owns a live waitable timer or process
            // token handle returned by a successful Win32 call.
            unsafe { CloseHandle(self.0) };
        }
    }

    fn last_error_code() -> u32 {
        // SAFETY: This call just reads the calling thread's last-error slot.
        unsafe { GetLastError() }
    }

    fn reset_last_error() {
        // SAFETY: This call only resets the calling thread's last-error slot.
        unsafe { SetLastError(ERROR_SUCCESS) };
    }

    fn win_error(operation: &str, code: u32) -> String {
        format!(
            "{operation}: {}",
            std::io::Error::from_raw_os_error(code.cast_signed())
        )
    }

    pub struct PowerManager {
        timer: Option<OwnedHandle>,
        armed_at_ms: Option<i64>,
        last_failure: Option<(i64, Instant, String)>,
        awake: bool,
        display_awake: bool,
        awake_request_failed: bool,
    }

    impl PowerManager {
        pub fn new() -> Self {
            Self {
                timer: None,
                armed_at_ms: None,
                last_failure: None,
                awake: false,
                display_awake: false,
                awake_request_failed: false,
            }
        }

        pub fn sync_wake(&mut self, at_ms: Option<i64>) -> Result<(), String> {
            let Some(at_ms) = at_ms else {
                self.cancel();
                self.last_failure = None;
                return Ok(());
            };
            if Some(at_ms) == self.armed_at_ms {
                return Ok(());
            }
            // Hardware/policy failures rarely change within a scheduler tick.
            // Keep their diagnostic without asking Windows twice each second.
            if let Some((failed_at, attempted, error)) = &self.last_failure {
                if *failed_at == at_ms && attempted.elapsed() < Duration::from_secs(30) {
                    return Err(error.clone());
                }
            }
            // Dispose of the previous request before trying a new one. A failed
            // replacement must never leave a deleted alarm waking the machine.
            self.cancel();
            self.last_failure = None;
            let result = self.arm(at_ms);
            if let Err(error) = &result {
                self.last_failure = Some((at_ms, Instant::now(), error.clone()));
            }
            result
        }

        fn arm(&mut self, at_ms: i64) -> Result<(), String> {
            // FILETIME uses 100 ns ticks from 1601. A positive UTC deadline
            // continues through suspend; Windows pauses relative timers there.
            let due = unix_ms_to_filetime(at_ms)
                .ok_or_else(|| "Alarm time is outside the Windows wake timer range.".to_string())?;
            // SAFETY: Null selects default security and an unnamed timer.
            let handle = unsafe { CreateWaitableTimerW(null(), 1, null()) };
            if handle.is_null() {
                return Err(win_error(
                    "Could not create the alarm wake timer",
                    last_error_code(),
                ));
            }
            let timer = OwnedHandle(handle);
            // Windows can return success with ERROR_NOT_SUPPORTED when it
            // accepted the timer but cannot resume the computer for it.
            reset_last_error();
            // SAFETY: The timer owns the live handle, due is readable throughout
            // the call, and no completion callback or context is registered.
            let result = unsafe { SetWaitableTimer(timer.0, &raw const due, 0, None, null(), 1) };
            let code = last_error_code();
            if result == 0 || code == ERROR_NOT_SUPPORTED {
                // SAFETY: The handle is still owned by the timer guard.
                unsafe { CancelWaitableTimer(timer.0) };
                return Err(win_error("Could not arm the alarm wake timer", code));
            }
            self.timer = Some(timer);
            self.armed_at_ms = Some(at_ms);
            Ok(())
        }

        fn cancel(&mut self) {
            if let Some(timer) = self.timer.take() {
                // SAFETY: The timer guard keeps its handle alive through the call.
                unsafe { CancelWaitableTimer(timer.0) };
                // Closing our sole, unnamed handle also disposes of the timer
                // if cancellation fails during shutdown or resume.
            }
            self.armed_at_ms = None;
        }

        pub fn keep_awake(&mut self, awake: bool, display_awake: bool) -> Result<(), String> {
            let awake = awake || display_awake;
            // Windows can drop execution-state requests on resume or a power-
            // source change. Reassert active requests on the owning scheduler
            // thread; only an already cleared request is safe to cache.
            if !awake && !self.awake && !self.display_awake {
                return Ok(());
            }
            // Timer wakes leave the display off. Alarm preparation and ringing
            // need it on; an ordinary sleep countdown only requires the system.
            let flags = ES_CONTINUOUS
                | if awake { ES_SYSTEM_REQUIRED } else { 0 }
                | if display_awake {
                    ES_DISPLAY_REQUIRED
                } else {
                    0
                };
            // SAFETY: The flags are documented inputs and the call affects only
            // the calling thread's execution-state request.
            if unsafe { SetThreadExecutionState(flags) } != 0 {
                self.awake = awake;
                self.display_awake = display_awake;
                self.awake_request_failed = false;
                Ok(())
            } else {
                let error = format!(
                    "Windows refused the keep-awake request (system: {awake}, display: {display_awake})."
                );
                if !self.awake_request_failed {
                    eprintln!("{error}");
                    self.awake_request_failed = true;
                }
                Err(error)
            }
        }
    }

    impl Drop for PowerManager {
        fn drop(&mut self) {
            self.cancel();
            let _ = self.keep_awake(false, false);
        }
    }

    struct ShutdownPrivilege {
        token: OwnedHandle,
        previous: TOKEN_PRIVILEGES,
    }

    impl ShutdownPrivilege {
        fn enable() -> Result<Self, String> {
            let mut raw = null_mut();
            // SAFETY: GetCurrentProcess provides a process pseudo-handle.
            // OpenProcessToken writes the new token to the live output slot.
            if unsafe {
                OpenProcessToken(
                    GetCurrentProcess(),
                    TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
                    &raw mut raw,
                )
            } == 0
            {
                return Err(win_error(
                    "Could not open the Windows power permission",
                    last_error_code(),
                ));
            }
            let token = OwnedHandle(raw);
            let mut luid = LUID::default();
            // SAFETY: Null selects the local system, SE_SHUTDOWN_NAME is a
            // terminated UTF-16 constant and luid is a writable output buffer.
            if unsafe { LookupPrivilegeValueW(null(), SE_SHUTDOWN_NAME, &raw mut luid) } == 0 {
                return Err(win_error(
                    "Could not find the Windows power permission",
                    last_error_code(),
                ));
            }
            let requested = TOKEN_PRIVILEGES {
                PrivilegeCount: 1,
                Privileges: [LUID_AND_ATTRIBUTES {
                    Luid: luid,
                    Attributes: SE_PRIVILEGE_ENABLED,
                }],
            };
            let mut guard = Self {
                token,
                previous: TOKEN_PRIVILEGES::default(),
            };
            let mut written = 0;
            reset_last_error();
            // SAFETY: The token stays open with query and adjustment rights.
            // The request contains one entry and the mutable output buffers
            // have space for that entry and its returned size.
            let result = unsafe {
                AdjustTokenPrivileges(
                    guard.token.0,
                    0,
                    &raw const requested,
                    u32::try_from(size_of::<TOKEN_PRIVILEGES>())
                        .expect("token buffer size fits in DWORD"),
                    &raw mut guard.previous,
                    &raw mut written,
                )
            };
            let code = last_error_code();
            if result == 0 || code == ERROR_NOT_ALL_ASSIGNED {
                return Err(win_error(
                    "Windows did not grant permission to sleep or shut down",
                    code,
                ));
            }
            Ok(guard)
        }
    }

    impl Drop for ShutdownPrivilege {
        fn drop(&mut self) {
            // SAFETY: The token is still live, previous holds at most the one
            // privilege requested on entry, and no output is requested.
            unsafe {
                AdjustTokenPrivileges(
                    self.token.0,
                    0,
                    &raw const self.previous,
                    0,
                    null_mut(),
                    null_mut(),
                );
            }
        }
    }

    pub fn modern_standby(window: Option<isize>) -> Result<(), String> {
        let window = window.filter(|handle| *handle != 0).ok_or_else(|| {
            "Could not find the Aerowave window needed to start Modern Standby.".to_string()
        })?;
        // S0-only PCs can reject SetSuspendState with ERROR_NOT_SUPPORTED.
        // Display power-off starts their Modern Standby transition. Send once
        // to our own window: broadcasting can block on unrelated applications
        // and deliver another display-off request after the alarm has woken us.
        reset_last_error();
        // SAFETY: The supplied value is an HWND, and WM_SYSCOMMAND with
        // SC_MONITORPOWER uses integer parameters. No output pointer is needed.
        let sent = unsafe {
            SendMessageTimeoutW(
                window as HWND,
                WM_SYSCOMMAND,
                SC_MONITORPOWER as usize,
                2,
                SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
                2_000,
                null_mut(),
            )
        };
        if sent != 0 {
            Ok(())
        } else {
            let code = last_error_code();
            if code == ERROR_SUCCESS {
                Err("Windows did not acknowledge the Modern Standby display-off request.".into())
            } else {
                Err(win_error("Could not start Modern Standby", code))
            }
        }
    }

    pub fn execute(action: SleepAction, window: Option<isize>) -> Result<(), String> {
        if action == SleepAction::Stop {
            return Ok(());
        }
        if action == SleepAction::Sleep {
            match sleep_method(power_facts()) {
                Some(SleepMethod::ModernStandby) => return super::modern_standby(window),
                Some(SleepMethod::Suspend) => {}
                None => return Err("Windows could not confirm a supported PC sleep method.".into()),
            }
        }
        let _permission = ShutdownPrivilege::enable()?;
        // SAFETY: Both Win32 calls take only documented flags and values. The
        // privilege guard stays live for the duration of the operation.
        let result = unsafe {
            match action {
                SleepAction::Stop => true,
                // Wake events stay enabled so our alarm can resume the PC.
                SleepAction::Sleep => SetSuspendState(false, false, false),
                // Without FORCE or FORCEIFHUNG, Windows lets applications with
                // unsaved work block shutdown instead of discarding their data.
                SleepAction::Shutdown => {
                    ExitWindowsEx(
                        EWX_POWEROFF,
                        SHTDN_REASON_MAJOR_APPLICATION
                            | SHTDN_REASON_MINOR_OTHER
                            | SHTDN_REASON_FLAG_PLANNED,
                    ) != 0
                }
            }
        };
        if result {
            Ok(())
        } else {
            Err(win_error(
                "Windows could not complete the sleep timer action",
                last_error_code(),
            ))
        }
    }

    fn wake_policy(on_battery: Option<bool>) -> Option<u32> {
        let on_battery = on_battery?;
        let mut scheme = null_mut();
        // SAFETY: The root key argument is reserved and must be null. Scheme
        // points at a writable slot for the allocated GUID pointer.
        if unsafe { PowerGetActiveScheme(null_mut(), &raw mut scheme) } != ERROR_SUCCESS
            || scheme.is_null()
        {
            return None;
        }
        let mut value = 0;
        // SAFETY: The returned scheme GUID is still allocated, both setting
        // GUIDs are valid constants and value is writable throughout the call.
        let result = unsafe {
            if on_battery {
                PowerReadDCValueIndex(
                    null_mut(),
                    scheme,
                    &GUID_SLEEP_SUBGROUP,
                    &GUID_ALLOW_RTC_WAKE,
                    &raw mut value,
                )
            } else {
                PowerReadACValueIndex(
                    null_mut(),
                    scheme,
                    &GUID_SLEEP_SUBGROUP,
                    &GUID_ALLOW_RTC_WAKE,
                    &raw mut value,
                )
            }
        };
        // SAFETY: PowerGetActiveScheme allocated this GUID for us. The reads
        // above have finished and Win32 requires this buffer be freed by LocalFree.
        unsafe { LocalFree(scheme.cast()) };
        (result == ERROR_SUCCESS).then_some(value)
    }

    pub fn capabilities() -> PowerCapabilities {
        classify_capabilities(power_facts())
    }

    fn power_facts() -> PowerFacts {
        let mut status = SYSTEM_POWER_STATUS::default();
        // SAFETY: status provides writable storage for one SYSTEM_POWER_STATUS.
        let on_battery = if unsafe { GetSystemPowerStatus(&raw mut status) } != 0 {
            match status.ACLineStatus {
                0 => Some(true),
                1 => Some(false),
                _ => None,
            }
        } else {
            None
        };
        let mut caps = SYSTEM_POWER_CAPABILITIES::default();
        // SAFETY: caps provides writable storage for one SYSTEM_POWER_CAPABILITIES.
        let known = unsafe { GetPwrCapabilities(&raw mut caps) };
        #[allow(non_upper_case_globals)]
        let rtc_wake = match caps.RtcWake {
            PowerSystemSleeping1 => Some(SleepState::Sleep1),
            PowerSystemSleeping2 => Some(SleepState::Sleep2),
            PowerSystemSleeping3 => Some(SleepState::Sleep3),
            PowerSystemHibernate => Some(SleepState::Hibernate),
            PowerSystemShutdown => Some(SleepState::PowerOff),
            _ => None,
        };
        let policy = match wake_policy(on_battery) {
            Some(0) => WakePolicy::Disabled,
            Some(1) => WakePolicy::Enabled,
            Some(2) => WakePolicy::ImportantOnly,
            _ => WakePolicy::Unknown,
        };
        let deepest_sleep = if caps.SystemS3 {
            Some(SleepState::Sleep3)
        } else if caps.SystemS2 {
            Some(SleepState::Sleep2)
        } else if caps.SystemS1 {
            Some(SleepState::Sleep1)
        } else if caps.SystemS4 {
            Some(SleepState::Hibernate)
        } else {
            None
        };
        let standby = if caps.AoAc {
            Standby::Modern {
                wake_alarm_present: caps.WakeAlarmPresent,
            }
        } else {
            Standby::Traditional
        };
        PowerFacts {
            known,
            deepest_sleep,
            rtc_wake,
            standby,
            on_battery,
            policy,
        }
    }
}

#[cfg(not(windows))]
pub struct PowerManager;

#[cfg(not(windows))]
impl PowerManager {
    pub fn new() -> Self {
        Self
    }
    pub fn sync_wake(&mut self, at_ms: Option<i64>) -> Result<(), String> {
        if at_ms.is_some() {
            Err("Alarm wake is only supported on Windows.".into())
        } else {
            Ok(())
        }
    }
    pub fn keep_awake(&mut self, _awake: bool, _display_awake: bool) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(not(windows))]
pub fn execute(action: SleepAction, _window: Option<isize>) -> Result<(), String> {
    if action == SleepAction::Stop {
        Ok(())
    } else {
        Err("PC power actions are only supported on Windows.".into())
    }
}

#[cfg(not(windows))]
pub fn capabilities() -> PowerCapabilities {
    PowerCapabilities {
        sleep_supported: false,
        shutdown_supported: false,
        wake_supported: false,
        wake_allowed: Some(false),
        on_battery: None,
        message: "PC power actions and alarm wake are only supported on Windows.".into(),
    }
}
