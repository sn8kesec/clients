// MVP, delete with PM-41067

use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use anyhow::{anyhow, Result};
use itertools::Itertools;
use tracing::debug;
use windows::Win32::{
    Foundation::{GetLastError, SetLastError, WIN32_ERROR},
    UI::Input::KeyboardAndMouse::INPUT,
    UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId},
};

mod type_input;
mod window_title;

/// The error code from Win32 API that represents a non-error.
const WIN32_SUCCESS: WIN32_ERROR = WIN32_ERROR(0);

/// `ErrorOperations` provides an interface to the Win32 API for dealing with
/// win32 errors.
#[cfg_attr(test, mockall::automock)]
trait ErrorOperations {
    /// <https://learn.microsoft.com/en-us/windows/win32/api/errhandlingapi/nf-errhandlingapi-setlasterror>
    fn set_last_error(err: u32) {
        debug!(err, "Calling SetLastError");
        unsafe {
            SetLastError(WIN32_ERROR(err));
        }
    }

    /// <https://learn.microsoft.com/en-us/windows/win32/api/errhandlingapi/nf-errhandlingapi-getlasterror>
    fn get_last_error() -> WIN32_ERROR {
        let last_err = unsafe { GetLastError() };
        debug!("GetLastError(): {}", last_err.to_hresult().message());
        last_err
    }
}

/// Default implementation for Win32 API errors.
struct Win32ErrorOperations;
impl ErrorOperations for Win32ErrorOperations {}

pub fn get_foreground_window_title() -> Result<String> {
    let mut captured = CAPTURED_TARGET.lock().unwrap_or_else(|e| e.into_inner());
    *captured = None;
    let initial = foreground_identity()
        .ok_or_else(|| anyhow!("Autotype cancelled: could not identify the focused window."))?;
    let (title, handle) = window_title::get_foreground_window_title()?;
    if !title.is_empty() {
        let identity = foreground_identity()
            .filter(|identity| *identity == initial && identity.handle == handle)
            .ok_or_else(|| {
                anyhow!(
                    "Autotype cancelled: the focused window changed while capturing the target."
                )
            })?;
        *captured = Some(PreparedTarget {
            identity,
            captured_at: Instant::now(),
            generation: super::input_generation(),
        });
    }
    Ok(title)
}

static CAPTURED_TARGET: Mutex<Option<PreparedTarget>> = Mutex::new(None);
const CAPTURED_TARGET_TTL: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WindowIdentity {
    handle: isize,
    process_id: u32,
    thread_id: u32,
}

fn foreground_identity() -> Option<WindowIdentity> {
    let window = unsafe { GetForegroundWindow() };
    if window.is_invalid() {
        return None;
    }
    let mut process_id = 0;
    let thread_id = unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) };
    if process_id == 0 || thread_id == 0 || unsafe { GetForegroundWindow() } != window {
        return None;
    }
    Some(WindowIdentity {
        handle: window.0 as isize,
        process_id,
        thread_id,
    })
}

/// Foreground window captured by the shortcut before work enters the queue.
pub struct PreparedTarget {
    identity: WindowIdentity,
    captured_at: Instant,
    generation: u64,
}

impl PreparedTarget {
    fn validate(&self, current: Option<WindowIdentity>, now: Instant) -> Result<()> {
        super::validate_input_generation(self.generation)?;
        if now.saturating_duration_since(self.captured_at) > CAPTURED_TARGET_TTL {
            return Err(anyhow!(
                "Autotype cancelled: the autotype request expired before typing started."
            ));
        }
        if current != Some(self.identity) {
            return Err(anyhow!(
                "Autotype cancelled: the focused window changed before typing."
            ));
        }
        Ok(())
    }
}

pub fn prepare_type_input() -> Result<PreparedTarget> {
    let target = CAPTURED_TARGET
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .ok_or_else(|| anyhow!("Autotype cancelled: no captured target is available."))?;
    if Instant::now().saturating_duration_since(target.captured_at) > CAPTURED_TARGET_TTL {
        return Err(anyhow!(
            "Autotype cancelled: the autotype request expired before typing started."
        ));
    }
    Ok(target)
}

/// `KeyboardShortcutInput` is an `INPUT` of one of the valid shortcut keys:
///     - Control
///     - Alt
///     - Super
///     - \[a-z\]\[A-Z\]
struct KeyboardShortcutInput(INPUT);

pub fn type_input(input: &[u16], keyboard_shortcut: &[String]) -> Result<()> {
    type_input_prepared(input, keyboard_shortcut, prepare_type_input()?)
}

pub fn type_input_prepared(
    input: &[u16],
    keyboard_shortcut: &[String],
    target: PreparedTarget,
) -> Result<()> {
    debug!(?keyboard_shortcut, "type_input() called.");

    // convert the raw string input to Windows input and error
    // if any key is not a valid keyboard shortcut input
    let keyboard_shortcut: Vec<KeyboardShortcutInput> = keyboard_shortcut
        .iter()
        .map(|s| KeyboardShortcutInput::try_from(s.as_str()))
        .try_collect()?;

    type_input::type_input(input, &keyboard_shortcut, &target)
}

#[cfg(test)]
mod target_tests {
    use serial_test::serial;

    use super::*;

    fn identity(handle: isize, process_id: u32, thread_id: u32) -> WindowIdentity {
        WindowIdentity {
            handle,
            process_id,
            thread_id,
        }
    }

    #[test]
    #[serial]
    fn captured_target_is_single_use_and_bound_before_another_capture() {
        let first = identity(1, 11, 111);
        let second = identity(2, 22, 222);
        *CAPTURED_TARGET.lock().unwrap() = Some(PreparedTarget {
            identity: first,
            captured_at: Instant::now(),
            generation: crate::mvp::input_generation(),
        });
        let prepared_first = prepare_type_input().unwrap();
        *CAPTURED_TARGET.lock().unwrap() = Some(PreparedTarget {
            identity: second,
            captured_at: Instant::now(),
            generation: crate::mvp::input_generation(),
        });
        let prepared_second = prepare_type_input().unwrap();
        assert_eq!(prepared_first.identity, first);
        assert_eq!(prepared_second.identity, second);
        assert!(prepare_type_input().is_err());
    }

    #[test]
    #[serial]
    fn rejects_changed_window_reused_handle_and_expired_target() {
        let now = Instant::now();
        let original = identity(1, 11, 111);
        let target = PreparedTarget {
            identity: original,
            captured_at: now,
            generation: crate::mvp::input_generation(),
        };
        assert!(target.validate(Some(original), now).is_ok());
        assert!(target.validate(None, now).is_err());
        assert!(target.validate(Some(identity(2, 11, 111)), now).is_err());
        assert!(target.validate(Some(identity(1, 22, 111)), now).is_err());
        assert!(target.validate(Some(identity(1, 11, 222)), now).is_err());
        assert!(target
            .validate(
                Some(original),
                now + CAPTURED_TARGET_TTL + Duration::from_millis(1)
            )
            .is_err());
    }

    #[test]
    #[serial]
    fn disabling_autotype_invalidates_a_queued_target() {
        let original = identity(1, 11, 111);
        *CAPTURED_TARGET.lock().unwrap() = Some(PreparedTarget {
            identity: original,
            captured_at: Instant::now(),
            generation: crate::mvp::input_generation(),
        });
        let target = prepare_type_input().unwrap();
        crate::mvp::cancel_pending_input();

        let error = target.validate(Some(original), Instant::now()).unwrap_err();
        assert!(error
            .to_string()
            .contains("disabled or the vault was locked"));
    }

    #[test]
    #[serial]
    fn expired_capture_is_consumed_without_a_worker_target() {
        *CAPTURED_TARGET.lock().unwrap() = Some(PreparedTarget {
            identity: identity(1, 11, 111),
            captured_at: Instant::now() - CAPTURED_TARGET_TTL - Duration::from_millis(1),
            generation: crate::mvp::input_generation(),
        });
        assert!(prepare_type_input().is_err());
        assert!(prepare_type_input().is_err());
    }
}
