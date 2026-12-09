// MVP, delete with PM-41067

#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(target_os = "macos")]
use std::path::Path;

#[cfg(target_os = "macos")]
use anyhow::anyhow;
use anyhow::Result;

#[cfg(target_os = "macos")]
static INPUT_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Cancels previously captured or queued input when autotype is disabled or the vault locks.
#[cfg(target_os = "macos")]
pub fn cancel_pending_input() {
    INPUT_GENERATION.fetch_add(1, Ordering::SeqCst);
}

#[cfg(target_os = "macos")]
pub(crate) fn input_generation() -> u64 {
    INPUT_GENERATION.load(Ordering::SeqCst)
}

#[cfg(target_os = "macos")]
pub(crate) fn validate_input_generation(generation: u64) -> Result<()> {
    if input_generation() != generation {
        return Err(anyhow!(
            "Autotype cancelled: autotype was disabled or the vault was locked."
        ));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn require_non_browser_process(executable: &Path) -> Result<()> {
    let name = executable
        .file_stem()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| {
            anyhow!("Autotype cancelled: could not identify the focused application.")
        })?;
    let name = name.to_ascii_lowercase();

    if matches!(
        name.as_str(),
        "safari"
            | "safari technology preview"
            | "chrome"
            | "google chrome"
            | "google chrome beta"
            | "google chrome dev"
            | "google chrome canary"
            | "chromium"
            | "msedge"
            | "microsoft edge"
            | "microsoft edge beta"
            | "microsoft edge dev"
            | "microsoft edge canary"
            | "firefox"
            | "firefoxdeveloperedition"
            | "firefox-bin"
            | "nightly"
            | "brave"
            | "brave browser"
            | "brave browser beta"
            | "brave browser nightly"
            | "opera"
            | "opera gx"
            | "vivaldi"
            | "arc"
            | "librewolf"
            | "waterfox"
            | "mullvad browser"
            | "tor browser"
            | "floorp"
            | "zen"
            | "zen browser"
            | "duckduckgo"
            | "orion"
            | "browser"
            | "yandex"
            | "yandex browser"
            | "thorium"
            | "comet"
            | "dia"
            | "sigmaos"
            | "iexplore"
    ) {
        return Err(anyhow!(
            "Autotype is unavailable in browser windows. Use the browser extension for website logins."
        ));
    }

    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod target_process_tests {
    use super::*;

    #[test]
    fn rejects_known_browser_executables() {
        for name in [
            "Safari",
            "Google Chrome Canary",
            "CHROME.EXE",
            "msedge.exe",
            "firefox.exe",
        ] {
            assert!(
                require_non_browser_process(Path::new(name)).is_err(),
                "{name}"
            );
        }
    }

    #[test]
    fn requires_an_identifiable_non_browser_executable() {
        assert!(require_non_browser_process(Path::new("")).is_err());
        assert!(require_non_browser_process(Path::new("Native App")).is_ok());
    }
}

#[cfg(target_os = "windows")]
mod modifier_keys;

#[cfg(target_os = "windows")]
pub(crate) use modifier_keys::*;

#[cfg_attr(target_os = "linux", path = "linux.rs")]
#[cfg_attr(target_os = "macos", path = "macos.rs")]
#[cfg_attr(target_os = "windows", path = "windows/mod.rs")]
mod windowing;

#[cfg(target_os = "macos")]
pub use windowing::PreparedTarget;

/// Takes the target captured by the most recent shortcut before queuing work.
///
/// # Errors
/// Returns an error when no valid target was captured.
#[cfg(target_os = "macos")]
pub fn prepare_type_input() -> Result<PreparedTarget> {
    windowing::prepare_type_input()
}

/// Types into a previously captured target.
///
/// # Errors
/// Returns an error when the target changes or input cannot be sent.
#[cfg(target_os = "macos")]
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
