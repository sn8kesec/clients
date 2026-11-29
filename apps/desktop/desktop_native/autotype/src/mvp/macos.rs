// MVP, delete with PM-41067

//! macOS implementation of the MVP Autotype primitives.
//!
//! [`get_foreground_window_title`] reads the title of the focused window through the
//! Accessibility (AX) API; [`type_input`] posts CG keyboard events carrying the input as
//! unicode text. Both require this process to hold the macOS Accessibility permission
//! (System Settings › Privacy & Security › Accessibility).
//!
//! The AX/CGEvent idioms follow the proven pattern used by other native Mac password
//! managers (a private CGEventSource so hotkey modifiers never leak into the typed text,
//! waiting for the user to physically release the shortcut's modifiers before typing, and
//! posting each UTF-16 unit as its own key-down/key-up pair so apps with per-keystroke
//! input validation see real typing).
//!
//! Unlike a blind "type into whatever has focus" autotype, this implementation refuses to
//! inject unless the focused element is a text field, and refuses to type when the focused
//! application is this process, so a mistimed shortcut can never spray credentials into a
//! non-input surface.

use std::ffi::{c_char, c_void, CStr};
use std::sync::OnceLock;
use std::thread::sleep;
use std::time::Duration;

use anyhow::{anyhow, Result};
use tracing::{debug, error, warn};

/// Key code for `Tab`. See <https://developer.apple.com/documentation/carbon/mac-user-input/keyboard-carets/kVK_Tab>
const K_VK_TAB: u16 = 0x30;
/// Key code for `Return`. Reserved for future use; the MVP never presses submit.
const K_VK_RETURN: u16 = 0x24;

/// The UTF-16 code unit for the `Tab` character, used by the renderer as the separator
/// between the username and the password.
const TAB_CODE_UNIT: u16 = 9;

/// `kCGEventSourceStateCombinedSessionState`: the event state seen by the whole login
/// session; used to read which modifier keys the user is physically holding.
const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: u32 = 0;

/// `kCGEventSourceStatePrivate`: an event state private to this process; events created
/// from it do not inherit the user's held modifier keys.
const K_CG_EVENT_SOURCE_STATE_PRIVATE: u32 = u32::MAX;

/// `kCGHIDEventTap`: post events at the HID system tap, i.e. as if typed on the keyboard.
const K_CG_HID_EVENT_TAP: u32 = 0;

/// `kCFStringEncodingUTF8`
const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

// CGEventFlags masks for the modifier keys.
const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;

// AX roles of elements that accept typed text. Anything else — a button, a list, a chat
// message box implemented as something unusual — is refused.
const AX_TEXT_FIELD: &str = "AXTextField";
const AX_SECURE_TEXT_FIELD: &str = "AXSecureTextField";
const AX_TEXT_AREA: &str = "AXTextArea";

/// How long to wait, in 20ms ticks, for the user to release the shortcut's modifier keys
/// before typing anyway (75 × 20ms = 1.5s).
const MODIFIER_RELEASE_WAIT_TICKS: u32 = 75;
const MODIFIER_RELEASE_WAIT_TICK: Duration = Duration::from_millis(20);

/// Pause between posted key events, so apps that process one keystroke at a time keep up.
const KEY_EVENT_PAUSE: Duration = Duration::from_millis(7);

/// `kAXSuccess`
const AX_SUCCESS: i32 = 0;

type CFTypeRef = *const c_void;
type CFStringRef = *const c_void;
type AXUIElementRef = *mut c_void;
type AXError = i32;
type CGEventSourceRef = *mut c_void;
type CGEventRef = *mut c_void;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> u8;
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut i32) -> AXError;

    static kAXFocusedApplicationAttribute: CFStringRef;
    static kAXFocusedUIElementAttribute: CFStringRef;
    static kAXFocusedWindowAttribute: CFStringRef;
    static kAXMainWindowAttribute: CFStringRef;
    static kAXRoleAttribute: CFStringRef;
    static kAXTitleAttribute: CFStringRef;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: CFTypeRef);
    /// Returns a pointer to the string's internal C buffer, or null if not backed by one.
    fn CFStringGetCStringPtr(the_string: CFStringRef, encoding: u32) -> *const c_char;
    fn CFStringGetLength(the_string: CFStringRef) -> isize;
    /// Writes the string as UTF-8 into `buffer`; returns false when it does not fit.
    fn CFStringGetCString(
        the_string: CFStringRef,
        buffer: *mut c_char,
        buffer_size: isize,
        encoding: u32,
    ) -> u8;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceCreate(state_id: u32) -> CGEventSourceRef;
    fn CGEventCreateKeyboardEvent(
        source: CGEventSourceRef,
        virtual_key: u16,
        key_down: bool,
    ) -> CGEventRef;
    fn CGEventKeyboardSetUnicodeString(event: CGEventRef, length: isize, string: *const u16);
    fn CGEventSetFlags(event: CGEventRef, flags: u64);
    fn CGEventPost(tap: u32, event: CGEventRef);
    fn CGEventSourceFlagsState(state_id: u32) -> u64;
}

/// Releases a retained Core Foundation object when dropped.
struct CfGuard(CFTypeRef);

impl Drop for CfGuard {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) };
    }
}

/// `AxOperations` provides an interface to the macOS Accessibility (AX) API for
/// observing the focused application, its focused element, and its focused window.
///
/// Note: unlike the Win32 API, there is no per-call error code to inspect; a failed
/// read is reported as a missing value (pid `0`, empty strings).
#[cfg_attr(test, mockall::automock)]
trait AxOperations {
    /// Whether this process holds the macOS Accessibility permission.
    fn is_process_trusted() -> bool;

    /// The process id of the focused application, or `0` if it could not be read.
    fn focused_application_pid() -> i32;

    /// The AX role of the application's focused UI element (e.g. `AXTextField`), or an
    /// empty string if it could not be read (e.g. while Secure Input is active).
    fn focused_element_role() -> String;

    /// The title of the focused (or main) window of the focused application, or an empty
    /// string if it could not be read.
    fn focused_window_title() -> String;
}

/// `EventOperations` provides an interface to the CoreGraphics event API for reading
/// held modifier keys and posting synthetic keyboard events.
#[cfg_attr(test, mockall::automock)]
trait EventOperations {
    /// The modifier-key state of the combined login session.
    fn source_flags_state() -> u64;

    /// Types the given UTF-16 code units into whatever has keyboard focus.
    fn post_unicode_text(units: &[u16]);

    /// Presses and releases a single virtual key (e.g. `Tab`) wherever has keyboard focus.
    fn post_key_code(virtual_key: u16);
}

/// Default implementation of [`AxOperations`] backed by the AX API.
struct MacAxOperations;

impl AxOperations for MacAxOperations {
    fn is_process_trusted() -> bool {
        unsafe { AXIsProcessTrusted() != 0 }
    }

    fn focused_application_pid() -> i32 {
        unsafe {
            let Some(app) = focused_application() else {
                return 0;
            };

            let mut pid: i32 = 0;
            AXUIElementGetPid(app.0 as AXUIElementRef, &mut pid);
            pid
        }
    }

    fn focused_element_role() -> String {
        unsafe {
            let Some(app) = focused_application() else {
                return String::new();
            };

            let mut element: CFTypeRef = std::ptr::null();
            if AXUIElementCopyAttributeValue(
                app.0 as AXUIElementRef,
                kAXFocusedUIElementAttribute,
                &mut element,
            ) != AX_SUCCESS
                || element.is_null()
            {
                return String::new();
            }
            let element = CfGuard(element);

            let mut role: CFTypeRef = std::ptr::null();
            if AXUIElementCopyAttributeValue(
                element.0 as AXUIElementRef,
                kAXRoleAttribute,
                &mut role,
            ) != AX_SUCCESS
                || role.is_null()
            {
                return String::new();
            }
            let role = CfGuard(role);

            cfstring_to_string(role.0 as CFStringRef).unwrap_or_default()
        }
    }

    fn focused_window_title() -> String {
        unsafe {
            let Some(app) = focused_application() else {
                return String::new();
            };

            let mut window: CFTypeRef = std::ptr::null();
            let window_result = AXUIElementCopyAttributeValue(
                app.0 as AXUIElementRef,
                kAXFocusedWindowAttribute,
                &mut window,
            );
            if window_result != AX_SUCCESS || window.is_null() {
                AXUIElementCopyAttributeValue(
                    app.0 as AXUIElementRef,
                    kAXMainWindowAttribute,
                    &mut window,
                );
            }
            if window.is_null() {
                return String::new();
            }
            let window = CfGuard(window);

            let mut title: CFTypeRef = std::ptr::null();
            if AXUIElementCopyAttributeValue(
                window.0 as AXUIElementRef,
                kAXTitleAttribute,
                &mut title,
            ) != AX_SUCCESS
                || title.is_null()
            {
                return String::new();
            }
            let title = CfGuard(title);

            cfstring_to_string(title.0 as CFStringRef).unwrap_or_default()
        }
    }
}

/// Returns the AX element of the focused application, wrapped for release.
unsafe fn focused_application() -> Option<CfGuard> {
    let system_wide = CfGuard(AXUIElementCreateSystemWide());
    if system_wide.0.is_null() {
        return None;
    }

    let mut app: CFTypeRef = std::ptr::null();
    if AXUIElementCopyAttributeValue(
        system_wide.0 as AXUIElementRef,
        kAXFocusedApplicationAttribute,
        &mut app,
    ) != AX_SUCCESS
        || app.is_null()
    {
        return None;
    }

    Some(CfGuard(app))
}

/// Converts a CFString into a Rust `String` (UTF-8).
unsafe fn cfstring_to_string(cf: CFStringRef) -> Option<String> {
    if cf.is_null() {
        return None;
    }

    // Fast path: the string is backed by a C buffer.
    let c_ptr = CFStringGetCStringPtr(cf, K_CF_STRING_ENCODING_UTF8);
    if !c_ptr.is_null() {
        return Some(CStr::from_ptr(c_ptr).to_string_lossy().into_owned());
    }

    // Slow path: copy into a buffer large enough for the UTF-16 length in UTF-8.
    let length = CFStringGetLength(cf);
    if length <= 0 {
        return Some(String::new());
    }

    // UTF-8 uses at most 4 bytes per UTF-16 code unit, plus the NUL terminator.
    let mut buffer = vec![0u8; (length as usize * 4) + 1];
    if CFStringGetCString(
        cf,
        buffer.as_mut_ptr() as *mut c_char,
        buffer.len() as isize,
        K_CF_STRING_ENCODING_UTF8,
    ) != 0
    {
        return Some(String::from_utf8_lossy(&buffer).into_owned());
    }

    None
}

/// Default implementation of [`EventOperations`] backed by the CGEvent API.
struct MacEventOperations;

impl EventOperations for MacEventOperations {
    fn source_flags_state() -> u64 {
        unsafe { CGEventSourceFlagsState(K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE) }
    }

    fn post_unicode_text(units: &[u16]) {
        post_key_event(K_VK_TAB, Some(units));
    }

    fn post_key_code(virtual_key: u16) {
        post_key_event(virtual_key, None);
    }
}

/// A private CGEventSource, created once and kept for the life of the process. Events
/// created from a private source do not inherit the modifier keys the user is still
/// holding from the autotype shortcut, so they type exactly the given text.
fn private_event_source() -> CGEventSourceRef {
    static PRIVATE_SOURCE: OnceLock<usize> = OnceLock::new();
    *PRIVATE_SOURCE.get_or_init(|| unsafe {
        CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_PRIVATE) as usize
    }) as CGEventSourceRef
}

/// Posts a key-down/key-up pair for `virtual_key`, optionally carrying `units` as the
/// event's unicode string. The empty flags are set explicitly so no modifiers are included.
fn post_key_event(virtual_key: u16, units: Option<&[u16]>) {
    let source = private_event_source();
    for key_down in [true, false] {
        unsafe {
            let event = CGEventCreateKeyboardEvent(source, virtual_key, key_down);
            if event.is_null() {
                // Without the event there is nothing to post or release.
                error!(key_down, "CGEventCreateKeyboardEvent() returned null.");
                continue;
            }

            CGEventSetFlags(event, 0);
            if let Some(units) = units {
                CGEventKeyboardSetUnicodeString(event, units.len() as isize, units.as_ptr());
            }
            CGEventPost(K_CG_HID_EVENT_TAP, event);
            CFRelease(event);
        }
    }

    sleep(KEY_EVENT_PAUSE);
}

/// Gets the title bar string for the foreground window.
///
/// # Errors
///
/// Returns an `anyhow::Error` if this process does not hold the macOS Accessibility
/// permission. An unreadable window title is not an error; it is returned as an empty
/// string, matching the Win32 implementation's behavior of returning whatever
/// `GetWindowTextW` reports.
pub fn get_foreground_window_title() -> Result<String> {
    get_foreground_window_title::<MacAxOperations>()
}

fn get_foreground_window_title<A: AxOperations>() -> Result<String> {
    if !A::is_process_trusted() {
        error!("The Accessibility permission is required for Autotype.");
        return Err(anyhow!(
            "The macOS Accessibility permission is required for Autotype. Grant it to the \
             Bitwarden app in System Settings › Privacy & Security › Accessibility, then \
             try again."
        ));
    }

    let title = A::focused_window_title();
    debug!(empty = title.is_empty(), "Got the focused window title.");

    Ok(title)
}

/// Attempts to type the input text into the focused text field of another application.
///
/// `input` is a vector of utf-16 encoded characters to insert, with `Tab` code units
/// acting as the separator between the username and the password.
/// `keyboard_shortcut` is a vector of valid shortcut keys: Control, Alt, Super, Shift,
/// letters a - Z. Its modifier keys are held by the user when this runs; typing waits
/// briefly for them to be released first.
///
/// # Errors
///
/// Returns an `anyhow::Error` if the Accessibility permission is missing, if the
/// focused element is not a text field, or if the focused application is this process,
/// so that credentials can never be typed into a non-input surface. The input itself is
/// never logged; it holds vault secrets.
pub fn type_input(input: &[u16], keyboard_shortcut: &[String]) -> Result<()> {
    type_input::<MacAxOperations, MacEventOperations>(input, keyboard_shortcut)
}

fn type_input<A: AxOperations, E: EventOperations>(
    input: &[u16],
    keyboard_shortcut: &[String],
) -> Result<()> {
    if !A::is_process_trusted() {
        error!("The Accessibility permission is required for Autotype.");
        return Err(anyhow!(
            "The macOS Accessibility permission is required for Autotype. Grant it to the \
             Bitwarden app in System Settings › Privacy & Security › Accessibility, then \
             try again."
        ));
    }

    let focused_pid = A::focused_application_pid();
    if focused_pid == std::process::id() as i32 {
        error!(
            focused_pid,
            "The focused application is the Bitwarden window itself."
        );
        return Err(anyhow!(
            "Autotype cancelled: the focused application is the Bitwarden window itself."
        ));
    }

    let role = A::focused_element_role();
    if role.is_empty() {
        error!("Could not read the focused element of the target application.");
        return Err(anyhow!(
            "Autotype cancelled: could not read the focused element of the target \
             application. Secure Input may be active (for example a Keychain or sudo \
             password prompt); close it and try again."
        ));
    }
    if !role_is_text_field(&role) {
        error!(role = %role, "The focused element is not a text field.");
        return Err(anyhow!(
            "Autotype cancelled: the focused element of the target application is '{role}', \
             not a text field. Click into the login field and try again."
        ));
    }

    wait_for_modifier_release::<E>(shortcut_modifier_flags(keyboard_shortcut));

    // The input holds vault secrets; log only its length.
    debug!(input_len = input.len(), role = %role, "Typing into the focused element.");

    for units in group_utf16(input) {
        if units[0] == TAB_CODE_UNIT && units.len() == 1 {
            E::post_key_code(K_VK_TAB);
        } else {
            E::post_unicode_text(&units);
        }
    }

    debug!("Finished typing.");

    Ok(())
}

/// Waits, briefly, for the user to let go of the shortcut's modifier keys, so they do
/// not mangle the first characters of the typed input. After 1.5s it proceeds anyway
/// with a warning, rather than failing the autotype entirely.
fn wait_for_modifier_release<E: EventOperations>(flags: u64) {
    if flags == 0 {
        return;
    }

    for _ in 0..MODIFIER_RELEASE_WAIT_TICKS {
        if E::source_flags_state() & flags == 0 {
            return;
        }
        sleep(MODIFIER_RELEASE_WAIT_TICK);
    }

    warn!("Shortcut modifiers still held after 1.5s; typing anyway.");
}

/// Maps a single shortcut key name to its CGEventFlags mask. Unknown keys, including
/// the shortcut's letter, map to no flags.
fn cg_event_flags(key: &str) -> u64 {
    match key {
        "Control" => K_CG_EVENT_FLAG_MASK_CONTROL,
        "Alt" | "Option" => K_CG_EVENT_FLAG_MASK_ALTERNATE,
        "Super" | "Command" => K_CG_EVENT_FLAG_MASK_COMMAND,
        "Shift" => K_CG_EVENT_FLAG_MASK_SHIFT,
        _ => 0,
    }
}

/// The combined CGEventFlags mask of every modifier in the shortcut.
fn shortcut_modifier_flags(keyboard_shortcut: &[String]) -> u64 {
    keyboard_shortcut
        .iter()
        .map(|key| cg_event_flags(key))
        .fold(0, |flags, key_flags| flags | key_flags)
}

/// Whether an AX role belongs to an element that accepts typed text.
fn role_is_text_field(role: &str) -> bool {
    matches!(role, AX_TEXT_FIELD | AX_SECURE_TEXT_FIELD | AX_TEXT_AREA)
}

/// Splits the UTF-16 input into units that can be posted as single keyboard events,
/// keeping surrogate pairs together so they type as one character.
fn group_utf16(input: &[u16]) -> Vec<Vec<u16>> {
    let mut groups = Vec::with_capacity(input.len());

    let mut i = 0;
    while i < input.len() {
        let unit = input[i];
        if (0xD800..=0xDBFF).contains(&unit)
            && i + 1 < input.len()
            && (0xDC00..=0xDFFF).contains(&input[i + 1])
        {
            groups.push(vec![unit, input[i + 1]]);
            i += 2;
        } else {
            groups.push(vec![unit]);
            i += 1;
        }
    }

    groups
}

#[cfg(test)]
mod tests {
    //! For the mocking of the traits that are static methods, we need to use the
    //! `serial_test` crate in order to mock those, since the mock expectations set have
    //! to be global in the absence of a `self`. More info:
    //! <https://docs.rs/mockall/latest/mockall/#static-methods>

    use serial_test::serial;

    use super::*;

    #[test]
    fn shortcut_modifier_flags_combines_modifiers() {
        assert_eq!(
            shortcut_modifier_flags(&["Control".to_string(), "Alt".to_string(), "B".to_string()]),
            K_CG_EVENT_FLAG_MASK_CONTROL | K_CG_EVENT_FLAG_MASK_ALTERNATE
        );
    }

    #[test]
    fn shortcut_modifier_flags_maps_every_modifier() {
        assert_eq!(cg_event_flags("Control"), K_CG_EVENT_FLAG_MASK_CONTROL);
        assert_eq!(cg_event_flags("Alt"), K_CG_EVENT_FLAG_MASK_ALTERNATE);
        assert_eq!(cg_event_flags("Option"), K_CG_EVENT_FLAG_MASK_ALTERNATE);
        assert_eq!(cg_event_flags("Super"), K_CG_EVENT_FLAG_MASK_COMMAND);
        assert_eq!(cg_event_flags("Command"), K_CG_EVENT_FLAG_MASK_COMMAND);
        assert_eq!(cg_event_flags("Shift"), K_CG_EVENT_FLAG_MASK_SHIFT);
    }

    #[test]
    fn shortcut_modifier_flags_ignores_unknown_keys() {
        assert_eq!(cg_event_flags("B"), 0);
        assert_eq!(cg_event_flags("Win"), 0);
        assert_eq!(shortcut_modifier_flags(&["B".to_string()]), 0);
    }

    #[test]
    fn role_is_text_field_accepts_text_roles() {
        assert!(role_is_text_field("AXTextField"));
        assert!(role_is_text_field("AXSecureTextField"));
        assert!(role_is_text_field("AXTextArea"));
    }

    #[test]
    fn role_is_text_field_rejects_other_roles() {
        assert!(!role_is_text_field("AXButton"));
        assert!(!role_is_text_field("AXWebArea"));
        assert!(!role_is_text_field("chat message"));
        assert!(!role_is_text_field(""));
    }

    #[test]
    fn group_utf16_keeps_surrogate_pairs_together() {
        // U+1F600 "grinning face" is the surrogate pair D83D DE00.
        let input = [0x41, 0xD83D, 0xDE00, 0x42];
        let groups = group_utf16(&input);
        assert_eq!(groups, vec![vec![0x41], vec![0xD83D, 0xDE00], vec![0x42]]);
    }

    #[test]
    fn group_utf16_splits_plain_units() {
        let input = [0x61, 0x09, 0x62];
        let groups = group_utf16(&input);
        assert_eq!(groups, vec![vec![0x61], vec![0x09], vec![0x62]]);
    }

    #[test]
    #[serial]
    fn get_foreground_window_title_fails_when_not_trusted() {
        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| false);

        let error = get_foreground_window_title::<MockAxOperations>().unwrap_err();
        assert!(error.to_string().contains("Accessibility permission"));

        drop(ctx);
    }

    #[test]
    #[serial]
    fn get_foreground_window_title_succeeds() {
        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx.expect().returning(|| "Slack - notifications".to_string());

        assert_eq!(
            get_foreground_window_title::<MockAxOperations>().unwrap(),
            "Slack - notifications"
        );

        drop(title_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_not_trusted() {
        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| false);

        let error = type_input::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("Accessibility permission"));

        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_focused_app_is_this_process() {
        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| std::process::id() as i32);

        let error = type_input::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("Bitwarden window itself"));

        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_role_cannot_be_read() {
        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        role_ctx.expect().returning(String::new);

        let error = type_input::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("Secure Input"));

        drop(role_ctx);
        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_role_is_not_a_text_field() {
        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        role_ctx.expect().returning(|| "AXButton".to_string());

        let error = type_input::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("AXButton"));

        drop(role_ctx);
        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_types_username_tab_password() {
        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        role_ctx.expect().returning(|| "AXTextField".to_string());

        // The modifiers of the shortcut are already released.
        let flags_ctx = MockEventOperations::source_flags_state_context();
        flags_ctx.checkpoint();
        flags_ctx.expect().returning(|| 0);

        // "us" + Tab + "pw": four unicode characters and one Tab key code.
        let text_ctx = MockEventOperations::post_unicode_text_context();
        text_ctx.checkpoint();
        text_ctx.expect().times(4).returning(|_| ());

        let key_ctx = MockEventOperations::post_key_code_context();
        key_ctx.checkpoint();
        key_ctx.expect().times(1).returning(|_| ());

        let input: Vec<u16> = "us\tpw".encode_utf16().collect();
        type_input::<MockAxOperations, MockEventOperations>(&input, &["Control".to_string()])
            .unwrap();

        drop(key_ctx);
        drop(text_ctx);
        drop(flags_ctx);
        drop(role_ctx);
        drop(pid_ctx);
        drop(ctx);
    }
}
