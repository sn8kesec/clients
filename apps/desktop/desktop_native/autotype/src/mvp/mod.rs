// MVP, delete with PM-41067

use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{anyhow, Result};

static INPUT_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Cancels previously captured or queued input when autotype is disabled or the vault locks.
pub fn cancel_pending_input() {
    INPUT_GENERATION.fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn input_generation() -> u64 {
    INPUT_GENERATION.load(Ordering::SeqCst)
}

pub(crate) fn validate_input_generation(generation: u64) -> Result<()> {
    if input_generation() != generation {
        return Err(anyhow!(
            "Autotype cancelled: autotype was disabled or the vault was locked."
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
mod modifier_keys;

#[cfg(target_os = "windows")]
pub(crate) use modifier_keys::*;

#[cfg_attr(target_os = "linux", path = "linux.rs")]
#[cfg_attr(target_os = "macos", path = "macos.rs")]
#[cfg_attr(target_os = "windows", path = "windows/mod.rs")]
mod windowing;

pub use windowing::PreparedTarget;

/// Takes the target captured by the most recent shortcut before queuing work.
///
/// # Errors
/// Returns an error when no valid target was captured.
pub fn prepare_type_input() -> Result<PreparedTarget> {
    windowing::prepare_type_input()
}

/// Types into a previously captured target.
///
/// # Errors
/// Returns an error when the target changes or input cannot be sent.
pub fn type_input_prepared(
    input: &[u16],
    keyboard_shortcut: &[String],
    target: PreparedTarget,
) -> Result<()> {
    windowing::type_input_prepared(input, keyboard_shortcut, target)
}

/// Gets the title bar string for the foreground window.
///
/// # Errors
///
/// This function returns an `anyhow::Error` if there is any
/// issue obtaining the window title. Detailed reasons will
/// vary based on platform implementation.
pub fn get_foreground_window_title() -> Result<String> {
    windowing::get_foreground_window_title()
}

/// Attempts to type the input text wherever the user's cursor is.
///
/// # Arguments
///
/// * `input` an array of utf-16 encoded characters to insert.
/// * `keyboard_shortcut` a vector of valid shortcut keys: Control, Alt, Super, Shift, letters a - Z
///
/// # Errors
///
/// This function returns an `anyhow::Error` if there is any
/// issue in typing the input. Detailed reasons will
/// vary based on platform implementation.
pub fn type_input(input: &[u16], keyboard_shortcut: &[String]) -> Result<()> {
    windowing::type_input(input, keyboard_shortcut)
}
