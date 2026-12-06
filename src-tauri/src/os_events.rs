//! Native OS session and power notifications.
//!
//! The vault must lock itself the moment the operating system session locks or
//! the machine suspends. The webview never sees those transitions on its own,
//! so this module forwards them as Tauri events:
//!
//! * `os-session-lock` — the interactive session locked (Win+L, RDP disconnect,
//!   screensaver policy, ...).
//! * `os-suspend` — the machine is about to sleep or hibernate.
//! * `os-resume` — the machine woke up. If a suspend event was missed, the
//!   frontend still locks on resume.
//!
//! On non-Windows targets this is a no-op; the webview fallback in
//! `src/lib/osLock.ts` covers sleep detection there.

use tauri::AppHandle;

#[cfg(windows)]
use std::time::{Duration, SystemTime};
#[cfg(windows)]
use tauri::Emitter;

/// The interactive OS session locked.
#[cfg(windows)]
pub const EVENT_SESSION_LOCK: &str = "os-session-lock";
/// The machine is going to sleep or hibernate.
#[cfg(windows)]
pub const EVENT_SUSPEND: &str = "os-suspend";
/// The machine resumed from sleep.
#[cfg(windows)]
pub const EVENT_RESUME: &str = "os-resume";

/// How often the Windows session state is polled for lock transitions.
#[cfg(windows)]
const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// A wall-clock jump this large between polls means the machine slept.
#[cfg(windows)]
const SUSPEND_GAP: Duration = Duration::from_secs(15);

/// Start forwarding OS lock/suspend notifications to the webview.
pub fn spawn(app: AppHandle) {
    #[cfg(windows)]
    {
        register_power_notifications(app.clone());
        spawn_session_monitor(app);
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

#[cfg(windows)]
fn register_power_notifications(app: AppHandle) {
    use std::ffi::c_void;

    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::DEVICE_NOTIFY_CALLBACK;

    const PBT_APMSUSPEND: u32 = 0x0004;
    const PBT_APMRESUMECRITICAL: u32 = 0x0006;
    const PBT_APMRESUMESUSPEND: u32 = 0x0007;
    const PBT_APMRESUMEAUTOMATIC: u32 = 0x0012;

    unsafe extern "system" fn callback(
        context: *const c_void,
        event: u32,
        _setting: *const c_void,
    ) -> u32 {
        if context.is_null() {
            return 0;
        }
        let app = &*(context as *const AppHandle);
        match event {
            PBT_APMSUSPEND => {
                crate::lock_session();
                let _ = app.emit(EVENT_SUSPEND, ());
            }
            PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND | PBT_APMRESUMECRITICAL => {
                crate::lock_session();
                let _ = app.emit(EVENT_RESUME, ());
            }
            _ => {}
        }
        0
    }

    // This registration lives for the whole process, so the parameters and the
    // app handle are intentionally leaked: the OS keeps a raw pointer to both
    // until the application exits.
    let parameters = Box::leak(Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
        Callback: Some(callback),
        Context: Box::into_raw(Box::new(app)) as *mut c_void,
    }));

    let mut handle: *mut c_void = std::ptr::null_mut();
    let result = unsafe {
        PowerRegisterSuspendResumeNotification(
            DEVICE_NOTIFY_CALLBACK,
            parameters as *mut _ as HANDLE,
            &mut handle,
        )
    };
    if result != 0 {
        eprintln!("[os-events] suspend/resume notifications unavailable ({result})");
    }
}

#[cfg(windows)]
fn spawn_session_monitor(app: AppHandle) {
    use windows_sys::Win32::System::RemoteDesktop::{
        WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW,
        WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK,
        WTS_SESSIONSTATE_UNLOCK,
    };

    // WTS_CONNECTSTATE_CLASS::WTSDisconnected — an RDP session that dropped.
    const WTS_DISCONNECTED: i32 = 4;

    /// `Some(true)` locked, `Some(false)` unlocked, `None` unknown.
    fn session_locked() -> Option<bool> {
        let mut buffer: *mut u16 = std::ptr::null_mut();
        let mut bytes: u32 = 0;
        let ok = unsafe {
            WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                WTS_CURRENT_SESSION,
                WTSSessionInfoEx,
                &mut buffer,
                &mut bytes,
            )
        };
        if ok == 0 || buffer.is_null() {
            return None;
        }

        let result = if (bytes as usize) >= std::mem::size_of::<WTSINFOEXW>() {
            let info = unsafe { &*(buffer as *const WTSINFOEXW) };
            if info.Level == 1 {
                let level = unsafe { &info.Data.WTSInfoExLevel1 };
                if level.SessionState == WTS_DISCONNECTED {
                    Some(true)
                } else {
                    match level.SessionFlags as u32 {
                        WTS_SESSIONSTATE_LOCK => Some(true),
                        WTS_SESSIONSTATE_UNLOCK => Some(false),
                        _ => None,
                    }
                }
            } else {
                None
            }
        } else {
            None
        };

        unsafe { WTSFreeMemory(buffer as *mut _) };
        result
    }

    std::thread::spawn(move || {
        let mut last_locked = false;
        let mut last_tick = SystemTime::now();

        loop {
            std::thread::sleep(POLL_INTERVAL);
            let now = SystemTime::now();

            // A large wall-clock jump means the machine slept, even if the
            // power callback never reached us.
            if now
                .duration_since(last_tick)
                .map(|gap| gap >= SUSPEND_GAP)
                .unwrap_or(false)
            {
                crate::lock_session();
                let _ = app.emit(EVENT_RESUME, ());
            }
            last_tick = now;

            if let Some(locked) = session_locked() {
                if locked && !last_locked {
                    crate::lock_session();
                    let _ = app.emit(EVENT_SESSION_LOCK, ());
                }
                last_locked = locked;
            }
        }
    });
}
