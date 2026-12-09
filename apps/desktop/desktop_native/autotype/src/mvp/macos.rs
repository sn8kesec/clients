// MVP, delete with PM-41067

//! macOS implementation of the MVP Autotype primitives.
//!
//! [`get_foreground_window_title`] reads the title of the focused window through the
//! Accessibility (AX) API and captures the focused application PID and window identity;
//! [`type_input`] types the username and writes the password to the verified secure element. Both require
//! this process to hold the macOS Accessibility permission (System Settings › Privacy &
//! Security › Accessibility).
//!
//! The AX/CGEvent flow uses a private `CGEventSource` so hotkey modifiers do not leak into
//! typed text, waits for the shortcut's modifiers to clear before typing, and posts each
//! UTF-16 unit (or surrogate pair) as its own key-down/key-up pair with a non-navigation
//! virtual key code so targets that inspect key codes do not misinterpret text characters.
//!
//! Before each event, this implementation checks the focused application, window, and field.
//! Events are sent to the captured process, and `Tab` must move focus to a different secure field.

use std::{
    ffi::{c_void, CStr, OsStr},
    os::unix::ffi::OsStrExt,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    thread::sleep,
    time::{Duration, Instant},
};

use anyhow::{anyhow, Result};
use core_foundation::{
    base::{CFType, CFTypeRef, TCFType},
    string::{CFString, CFStringRef},
};
use tracing::{debug, error};

/// AppKit text fields receive the Unicode payload. Raw-key consumers see `kVK_ANSI_A`.
const K_VK_ANSI_A: u16 = 0;

/// Key code for `Tab`. See <https://developer.apple.com/documentation/carbon/mac-user-input/keyboard-carets/kVK_Tab>
const K_VK_TAB: u16 = 0x30;

/// The UTF-16 code unit for the `Tab` character, used by the renderer as the separator
/// between the username and the password.
const TAB_CODE_UNIT: u16 = 9;

/// `kCGEventSourceStateCombinedSessionState`: the combined modifier state of the login
/// session, covering both hardware keyboards and synthetic/remapped input sources.
const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: u32 = 0;

/// `kCGEventSourceStatePrivate`: an event state private to this process; events created
/// from it do not inherit the user's held modifier keys.
const K_CG_EVENT_SOURCE_STATE_PRIVATE: u32 = u32::MAX;

// CGEventFlags masks for the modifier keys.
const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;

// AX attribute names (defined as CFSTR macros in `AXAttributeConstants.h`, not exported
// symbols, so they are created as `CFString` values at runtime).
const AX_FOCUSED_APPLICATION_ATTR: &str = "AXFocusedApplication";
const AX_FOCUSED_UI_ELEMENT_ATTR: &str = "AXFocusedUIElement";
const AX_FOCUSED_WINDOW_ATTR: &str = "AXFocusedWindow";
const AX_WINDOW_ATTR: &str = "AXWindow";
const AX_PARENT_ATTR: &str = "AXParent";
const AX_WEB_AREA: &str = "AXWebArea";
const AX_ROLE_ATTR: &str = "AXRole";
const AX_SUBROLE_ATTR: &str = "AXSubrole";
const AX_TITLE_ATTR: &str = "AXTitle";
const AX_VALUE_ATTR: &str = "AXValue";

// A password field must have the AXTextField role and AXSecureTextField subrole.
const AX_TEXT_FIELD: &str = "AXTextField";
const AX_SECURE_TEXT_FIELD: &str = "AXSecureTextField";
const AX_TEXT_AREA: &str = "AXTextArea";

/// How long to wait, in 20ms ticks, for the user to release the shortcut's modifier keys
/// before aborting (75 × 20ms = 1.5s).
#[cfg(not(test))]
const MODIFIER_RELEASE_WAIT_TICKS: u32 = 75;
#[cfg(test)]
const MODIFIER_RELEASE_WAIT_TICKS: u32 = 3;

#[cfg(not(test))]
const MODIFIER_RELEASE_WAIT_TICK: Duration = Duration::from_millis(20);
#[cfg(test)]
const MODIFIER_RELEASE_WAIT_TICK: Duration = Duration::from_millis(1);

/// Pause between posted key events so apps that process one keystroke at a time keep up.
const KEY_EVENT_PAUSE: Duration = Duration::from_millis(7);

/// Extra settle pause after posting `Tab` so the target app can advance focus to the next
/// field before the destination element is validated.
const POST_TAB_SETTLE_PAUSE: Duration = Duration::from_millis(25);

/// Maximum age of a target snapshot captured by [`get_foreground_window_title`].
const CAPTURED_TARGET_TTL: Duration = Duration::from_secs(10);

// A query already in progress may take one more messaging timeout after the read budget.
const AX_MESSAGE_TIMEOUT: Duration = Duration::from_millis(250);
const AX_READ_BUDGET: Duration = Duration::from_millis(750);

/// `kAXSuccess`
const AX_SUCCESS: i32 = 0;

type AXUIElementRef = *const c_void;
type AXError = i32;
type CGEventSourceRef = *mut c_void;
type CGEventRef = *mut c_void;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> u8;
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementSetMessagingTimeout(element: AXUIElementRef, seconds: f32) -> AXError;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    fn AXUIElementIsAttributeSettable(
        element: AXUIElementRef,
        attribute: CFStringRef,
        settable: *mut u8,
    ) -> AXError;
    fn AXUIElementSetAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> AXError;
    fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut i32) -> AXError;
    fn AXUIElementGetTypeID() -> core_foundation::base::CFTypeID;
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
    fn CGEventPostToPid(pid: i32, event: CGEventRef);
    fn CGEventSourceFlagsState(state_id: u32) -> u64;
}

/// Wrapper around a Core Foundation `AXUIElement` object so it can be stored in the
/// mutex-guarded captured-target slot. `AXUIElementRef` is documented thread-safe for retain,
/// release, and equality checks (`CFEqual`).
#[derive(Debug)]
struct SendCfType(CFType);

// SAFETY: `AXUIElementRef` instances are thread-safe in macOS Accessibility APIs and access
// to the stored value is serialized behind a `Mutex`.
unsafe impl Send for SendCfType {}

/// Opaque identity of the focused window across AX queries (`CFEqual` in production, a
/// deterministic integer in unit tests).
#[derive(Debug)]
struct WindowToken(WindowTokenInner);

#[derive(Debug)]
enum WindowTokenInner {
    Ax(SendCfType),
    #[cfg(test)]
    Mock(u64),
}

impl PartialEq for WindowToken {
    fn eq(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (WindowTokenInner::Ax(a), WindowTokenInner::Ax(b)) => a.0 == b.0,
            #[cfg(test)]
            (WindowTokenInner::Mock(a), WindowTokenInner::Mock(b)) => a == b,
            #[cfg(test)]
            _ => false,
        }
    }
}

impl Eq for WindowToken {}

#[derive(Debug)]
struct FocusedTarget {
    pid: i32,
    window_title: String,
    window_token: Option<WindowToken>,
}

/// Target captured on the main thread before the typing task is queued.
pub struct PreparedTarget(CapturedTarget);

/// Consumes the captured target so later shortcuts cannot replace it in the worker queue.
pub fn prepare_type_input() -> Result<PreparedTarget> {
    take_captured_target()?
        .map(PreparedTarget)
        .ok_or_else(|| anyhow!("Autotype cancelled: no captured target is available."))
}

impl FocusedTarget {
    fn matches(&self, expected: &Self) -> bool {
        if self.pid != expected.pid {
            return false;
        }
        if !expected.window_title.is_empty() && self.window_title != expected.window_title {
            return false;
        }
        match (&self.window_token, &expected.window_token) {
            (Some(current), Some(original)) => current == original,
            (None, None) => true,
            _ => false,
        }
    }
}

struct CapturedTarget {
    target: FocusedTarget,
    field: WindowToken,
    captured_at: Instant,
    generation: u64,
}

fn last_captured_target() -> &'static Mutex<Option<CapturedTarget>> {
    static LAST_TARGET: OnceLock<Mutex<Option<CapturedTarget>>> = OnceLock::new();
    LAST_TARGET.get_or_init(|| Mutex::new(None))
}

fn store_captured_target(target: Option<(FocusedTarget, WindowToken)>) {
    let mut guard = last_captured_target()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = target.map(|(target, field)| CapturedTarget {
        target,
        field,
        captured_at: Instant::now(),
        generation: super::input_generation(),
    });
}

fn take_captured_target() -> Result<Option<CapturedTarget>> {
    let mut guard = last_captured_target()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(captured) = guard.take() else {
        return Ok(None);
    };
    if captured.captured_at.elapsed() <= CAPTURED_TARGET_TTL {
        super::validate_input_generation(captured.generation)?;
        Ok(Some(captured))
    } else {
        error!("Captured autotype target expired before typing began.");
        Err(anyhow!(
            "Autotype cancelled: the autotype request expired before typing started."
        ))
    }
}

/// `AxOperations` provides an interface to the macOS Accessibility (AX) API for
/// observing the focused application, its focused element, and its focused window.
///
/// Note: unlike the Win32 API, there is no per-call error code to inspect; a failed
/// read is reported as a missing value (pid `0`, empty strings, `None`).
#[cfg_attr(test, mockall::automock)]
trait AxOperations {
    /// Whether this process holds the macOS Accessibility permission.
    fn is_process_trusted() -> bool;

    fn set_secure_field_value(
        field: &WindowToken,
        password: &str,
        generation: Option<u64>,
    ) -> Result<()>;

    /// The process id of the focused application, or `0` if it could not be read.
    #[cfg(test)]
    fn focused_application_pid() -> i32;

    /// The AX role of the application's focused UI element (e.g. `AXTextField`), or an
    /// empty string if it could not be read.
    #[cfg(test)]
    fn focused_element_role() -> String;

    /// The title of the focused (or main) window of the focused application, or an empty
    /// string if it could not be read.
    #[cfg(test)]
    fn focused_window_title() -> String;

    /// An opaque handle identifying the focused (or main) window, or `None` if unavailable.
    #[cfg(test)]
    fn focused_window_token() -> Option<WindowToken>;

    #[cfg(test)]
    fn focused_element_token() -> Option<WindowToken>;
}

struct FocusedState {
    target: FocusedTarget,
    element_token: Option<WindowToken>,
    role: String,
}

trait SnapshotOperations {
    fn focused_state(include_element: bool) -> Option<FocusedState>;
}

/// `EventOperations` provides an interface to the CoreGraphics event API for reading
/// held modifier keys and posting synthetic keyboard events.
#[cfg_attr(test, mockall::automock)]
trait EventOperations {
    /// The modifier-key state of the combined login session.
    fn source_flags_state() -> u64;

    /// Types the given UTF-16 code units into whatever has keyboard focus.
    fn post_unicode_text(pid: i32, units: &[u16]) -> Result<()>;

    /// Presses and releases a single virtual key (e.g. `Tab`) wherever has keyboard focus.
    fn post_key_code(pid: i32, virtual_key: u16) -> Result<()>;
}

/// Default implementation of [`AxOperations`] backed by the AX API.
struct MacAxOperations;

impl AxOperations for MacAxOperations {
    fn set_secure_field_value(
        field: &WindowToken,
        password: &str,
        generation: Option<u64>,
    ) -> Result<()> {
        let element = match &field.0 {
            WindowTokenInner::Ax(element) => element.0.as_CFTypeRef(),
            #[cfg(test)]
            WindowTokenInner::Mock(_) => unreachable!("a macOS write requires an AX element"),
        };
        let attribute = CFString::new(AX_VALUE_ATTR);
        let mut settable = 0;
        if unsafe {
            AXUIElementIsAttributeSettable(element, attribute.as_concrete_TypeRef(), &mut settable)
        } != AX_SUCCESS
            || settable == 0
        {
            return Err(anyhow!(
                "Autotype cancelled: the password field does not support direct entry."
            ));
        }

        let value = CFString::new(password);
        if let Some(generation) = generation {
            super::validate_input_generation(generation)?;
        }
        if unsafe {
            AXUIElementSetAttributeValue(
                element,
                attribute.as_concrete_TypeRef(),
                value.as_CFTypeRef(),
            )
        } != AX_SUCCESS
        {
            return Err(anyhow!(
                "Autotype cancelled: the application refused direct password entry."
            ));
        }
        Ok(())
    }

    fn is_process_trusted() -> bool {
        unsafe { AXIsProcessTrusted() != 0 }
    }

    #[cfg(test)]
    fn focused_application_pid() -> i32 {
        unsafe {
            let Some(read) = AxRead::new() else {
                return 0;
            };
            let Some(app) = read.focused_application() else {
                return 0;
            };

            let mut pid: i32 = 0;
            if AXUIElementGetPid(app.as_CFTypeRef(), &mut pid) == AX_SUCCESS {
                pid
            } else {
                0
            }
        }
    }

    #[cfg(test)]
    fn focused_element_role() -> String {
        unsafe {
            let Some(read) = AxRead::new() else {
                return String::new();
            };
            let Some(app) = read.focused_application() else {
                return String::new();
            };

            read.element(&app, AX_FOCUSED_UI_ELEMENT_ATTR)
                .and_then(|element| read.string(&element, AX_ROLE_ATTR))
                .unwrap_or_default()
        }
    }

    #[cfg(test)]
    fn focused_window_title() -> String {
        unsafe {
            let Some(read) = AxRead::new() else {
                return String::new();
            };
            let Some(app) = read.focused_application() else {
                return String::new();
            };
            let Some(window) = read.element(&app, AX_FOCUSED_WINDOW_ATTR) else {
                return String::new();
            };

            read.string(&window, AX_TITLE_ATTR).unwrap_or_default()
        }
    }

    #[cfg(test)]
    fn focused_window_token() -> Option<WindowToken> {
        unsafe {
            let read = AxRead::new()?;
            let app = read.focused_application()?;
            let window = read.element(&app, AX_FOCUSED_WINDOW_ATTR)?;
            Some(WindowToken(WindowTokenInner::Ax(SendCfType(window))))
        }
    }

    #[cfg(test)]
    fn focused_element_token() -> Option<WindowToken> {
        unsafe {
            let read = AxRead::new()?;
            let app = read.focused_application()?;
            let element = read.element(&app, AX_FOCUSED_UI_ELEMENT_ATTR)?;
            Some(WindowToken(WindowTokenInner::Ax(SendCfType(element))))
        }
    }
}

impl SnapshotOperations for MacAxOperations {
    fn focused_state(include_element: bool) -> Option<FocusedState> {
        unsafe {
            let read = AxRead::new()?;
            let app = read.focused_application()?;
            let mut pid = 0;
            if AXUIElementGetPid(app.as_CFTypeRef(), &mut pid) != AX_SUCCESS || pid <= 0 {
                return None;
            }
            let window = read.element(&app, AX_FOCUSED_WINDOW_ATTR)?;
            let title = read.string(&window, AX_TITLE_ATTR)?;
            let element = if include_element {
                read.element(&app, AX_FOCUSED_UI_ELEMENT_ATTR)
            } else {
                None
            };
            let role = if let Some(element) = element.as_ref() {
                let owner = read.element(element, AX_WINDOW_ATTR)?;
                if owner != window {
                    return None;
                }

                let role = read.string(element, AX_ROLE_ATTR).unwrap_or_default();
                let subrole = (role == AX_TEXT_FIELD)
                    .then(|| read.string(element, AX_SUBROLE_ATTR))
                    .flatten();
                let role = text_field_role(role, subrole.as_deref());
                if role_is_text_field(&role)
                    && !is_native_window_descendant(
                        element.clone(),
                        &window,
                        |element| read.element(element, AX_PARENT_ATTR),
                        |element| read.string(element, AX_ROLE_ATTR),
                    )
                {
                    return None;
                }
                role
            } else {
                String::new()
            };
            if read.focused_application()? != app {
                return None;
            }
            if read.element(&app, AX_FOCUSED_WINDOW_ATTR)? != window {
                return None;
            }
            if include_element && read.element(&app, AX_FOCUSED_UI_ELEMENT_ATTR) != element {
                return None;
            }
            if !read.can_query() {
                return None;
            }
            Some(FocusedState {
                target: FocusedTarget {
                    pid,
                    window_title: title,
                    window_token: Some(WindowToken(WindowTokenInner::Ax(SendCfType(window)))),
                },
                element_token: element
                    .map(|element| WindowToken(WindowTokenInner::Ax(SendCfType(element)))),
                role,
            })
        }
    }
}

#[cfg(test)]
impl SnapshotOperations for MockAxOperations {
    fn focused_state(include_element: bool) -> Option<FocusedState> {
        let pid = Self::focused_application_pid();
        if pid <= 0 || pid == std::process::id() as i32 {
            return Some(FocusedState {
                target: FocusedTarget {
                    pid,
                    window_title: String::new(),
                    window_token: None,
                },
                element_token: None,
                role: String::new(),
            });
        }
        let window_token = Self::focused_window_token()?;
        let role = if include_element {
            Self::focused_element_role()
        } else {
            String::new()
        };
        Some(FocusedState {
            target: FocusedTarget {
                pid,
                window_title: Self::focused_window_title(),
                window_token: Some(window_token),
            },
            element_token: if role_is_text_field(&role) {
                Self::focused_element_token()
            } else {
                None
            },
            role,
        })
    }
}

struct AxRead {
    system: CFType,
    deadline: Instant,
}

impl AxRead {
    unsafe fn new() -> Option<Self> {
        let deadline = Instant::now() + AX_READ_BUDGET;
        let element = AXUIElementCreateSystemWide();
        if element.is_null() {
            return None;
        }
        let system = CFType::wrap_under_create_rule(element);
        // A system-wide element sets this client's process default, including the
        // new elements returned while walking the target's Accessibility tree.
        if AXUIElementSetMessagingTimeout(element, AX_MESSAGE_TIMEOUT.as_secs_f32()) != AX_SUCCESS {
            return None;
        }
        Some(Self { system, deadline })
    }

    fn can_query(&self) -> bool {
        Instant::now() < self.deadline
    }

    unsafe fn attribute(&self, element: &CFType, name: &str) -> Option<CFType> {
        if !self.can_query() {
            return None;
        }

        let attribute = CFString::new(name);
        let mut value: CFTypeRef = std::ptr::null();
        let status = AXUIElementCopyAttributeValue(
            element.as_CFTypeRef(),
            attribute.as_concrete_TypeRef(),
            &mut value,
        );
        if status != AX_SUCCESS || value.is_null() {
            return None;
        }
        Some(CFType::wrap_under_create_rule(value))
    }

    unsafe fn element(&self, element: &CFType, attribute: &str) -> Option<CFType> {
        self.attribute(element, attribute)
            .filter(|value| value.type_of() == AXUIElementGetTypeID())
    }

    unsafe fn string(&self, element: &CFType, attribute: &str) -> Option<String> {
        self.attribute(element, attribute)?
            .downcast_into::<CFString>()
            .map(|value| value.to_string())
    }

    unsafe fn focused_application(&self) -> Option<CFType> {
        self.element(&self.system, AX_FOCUSED_APPLICATION_ATTR)
    }
}

// A field in an embedded web surface can report the same text roles as a native control.
fn is_native_window_descendant<T: PartialEq>(
    mut element: T,
    window: &T,
    parent_of: impl Fn(&T) -> Option<T>,
    role_of: impl Fn(&T) -> Option<String>,
) -> bool {
    for _ in 0..64 {
        if &element == window {
            return true;
        }
        let Some(role) = role_of(&element) else {
            return false;
        };
        if role == AX_WEB_AREA {
            return false;
        }
        let Some(parent) = parent_of(&element) else {
            return false;
        };
        element = parent;
    }
    false
}

fn require_non_browser_pid(pid: i32) -> Result<()> {
    // PROC_PIDPATHINFO_MAXSIZE is four times PATH_MAX.
    let mut buffer = vec![0u8; 4 * libc::PATH_MAX as usize];
    // SAFETY: proc_pidpath writes at most the supplied capacity to the initialized buffer.
    let length =
        unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    if length <= 0 {
        return Err(anyhow!(
            "Autotype cancelled: could not identify the focused application."
        ));
    }
    let path = CStr::from_bytes_until_nul(&buffer)
        .map_err(|_| anyhow!("Autotype cancelled: could not identify the focused application."))?;
    super::require_non_browser_process(Path::new(OsStr::from_bytes(path.to_bytes())))
}

/// Default implementation of [`EventOperations`] backed by the CGEvent API.
struct MacEventOperations;

impl EventOperations for MacEventOperations {
    fn source_flags_state() -> u64 {
        unsafe { CGEventSourceFlagsState(K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE) }
    }

    fn post_unicode_text(pid: i32, units: &[u16]) -> Result<()> {
        post_key_event(pid, K_VK_ANSI_A, Some(units))
    }

    fn post_key_code(pid: i32, virtual_key: u16) -> Result<()> {
        post_key_event(pid, virtual_key, None)?;
        if virtual_key == K_VK_TAB {
            sleep(POST_TAB_SETTLE_PAUSE);
        }
        Ok(())
    }
}

/// A private CGEventSource, created once and kept for the life of the process. Events
/// created from a private source do not inherit the modifier keys the user is still
/// holding from the autotype shortcut, so they type exactly the given text.
fn private_event_source() -> CGEventSourceRef {
    static PRIVATE_SOURCE: OnceLock<usize> = OnceLock::new();
    *PRIVATE_SOURCE
        .get_or_init(|| unsafe { CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_PRIVATE) as usize })
        as CGEventSourceRef
}

/// Posts a key-down/key-up pair for `virtual_key`, optionally carrying `units` as the
/// event's unicode string. Empty flags are set explicitly so no modifiers are included.
fn post_key_event(pid: i32, virtual_key: u16, units: Option<&[u16]>) -> Result<()> {
    let source = private_event_source();
    let create_event = |key_down| -> Result<CFType> {
        unsafe {
            let event = CGEventCreateKeyboardEvent(source, virtual_key, key_down);
            if event.is_null() {
                error!(key_down, "CGEventCreateKeyboardEvent() returned null.");
                return Err(anyhow!(
                    "Autotype cancelled: could not create a keyboard event."
                ));
            }

            CGEventSetFlags(event, 0);
            if let Some(units) = units {
                CGEventKeyboardSetUnicodeString(event, units.len() as isize, units.as_ptr());
            }
            Ok(CFType::wrap_under_create_rule(event.cast()))
        }
    };

    // Allocate both events before posting either so a missing key-up cannot leave a key held.
    let key_down = create_event(true)?;
    let key_up = create_event(false)?;
    for event in [key_down, key_up] {
        unsafe { CGEventPostToPid(pid, event.as_CFTypeRef().cast_mut()) };
    }

    sleep(KEY_EVENT_PAUSE);
    Ok(())
}

/// Gets the title bar string for the foreground window and records the focused target
/// identity for the subsequent [`type_input`] call.
///
/// # Errors
///
/// Returns an error if Accessibility permission is missing or the focused target cannot
/// be identified.
pub fn get_foreground_window_title() -> Result<String> {
    get_foreground_window_title_impl::<MacAxOperations>(require_non_browser_pid)
}

fn get_foreground_window_title_impl<A: AxOperations + SnapshotOperations>(
    validate_process: impl FnOnce(i32) -> Result<()>,
) -> Result<String> {
    if !A::is_process_trusted() {
        store_captured_target(None);
        error!("The Accessibility permission is required for Autotype.");
        return Err(anyhow!(
            "The macOS Accessibility permission is required for Autotype. Grant it to the \
             Bitwarden app in System Settings › Privacy & Security › Accessibility, then \
             try again."
        ));
    }

    store_captured_target(None);
    let (target, field, _) = validate_focused_target::<A>(None)?;
    validate_process(target.pid)?;
    if target.window_title.is_empty() || target.window_token.is_none() {
        return Err(anyhow!(
            "Autotype cancelled: could not read the focused window title or identity."
        ));
    }
    let title = target.window_title.clone();
    store_captured_target(Some((target, field)));

    Ok(title)
}

/// Attempts to type the input text into the focused text field of another application.
///
/// `input` is a vector of UTF-16 encoded characters to insert, with `Tab` code units
/// acting as the separator between the username and the password.
/// `keyboard_shortcut` is a vector of valid shortcut keys: Control, Alt, Super, Shift,
/// letters a - Z. Its modifier keys are held by the user when this runs; typing waits
/// briefly for them to be released first.
///
/// # Errors
///
/// Returns an `anyhow::Error` if the Accessibility permission is missing, if the focused
/// target changed since [`get_foreground_window_title`] or during typing, if shortcut
/// modifiers remain held, if the focused element is not a text field, if the focused
/// application is this process or cannot be identified, or if another autotype session is
/// in progress. The input itself is never logged.
pub fn type_input(input: &[u16], keyboard_shortcut: &[String]) -> Result<()> {
    type_input_prepared(input, keyboard_shortcut, prepare_type_input()?)
}

pub fn type_input_prepared(
    input: &[u16],
    keyboard_shortcut: &[String],
    target: PreparedTarget,
) -> Result<()> {
    type_input_with_target::<MacAxOperations, MacEventOperations>(
        input,
        keyboard_shortcut,
        Some(target),
    )
}

/// Whether an autotype session is currently running. Sessions run on the libuv threadpool
/// through the N-API task, so the JS thread no longer blocks and a second shortcut press
/// could otherwise race a running session and interleave two CGEvent streams.
static AUTOTYPE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

/// Clears [`AUTOTYPE_IN_PROGRESS`] when the session ends, including on error returns via `?`.
struct InProgressGuard;

impl Drop for InProgressGuard {
    fn drop(&mut self) {
        AUTOTYPE_IN_PROGRESS.store(false, Ordering::Release);
    }
}

#[cfg(test)]
fn type_input_impl<A: AxOperations + SnapshotOperations, E: EventOperations>(
    input: &[u16],
    keyboard_shortcut: &[String],
) -> Result<()> {
    let target = take_captured_target()?.map(PreparedTarget);
    type_input_with_target::<A, E>(input, keyboard_shortcut, target)
}

fn type_input_with_target<A: AxOperations + SnapshotOperations, E: EventOperations>(
    input: &[u16],
    keyboard_shortcut: &[String],
    captured_target: Option<PreparedTarget>,
) -> Result<()> {
    if AUTOTYPE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return Err(anyhow!(
            "Autotype cancelled: another autotype session is in progress."
        ));
    }
    let _in_progress_guard = InProgressGuard;

    if input.split(|&unit| unit == TAB_CODE_UNIT).nth(2).is_some() {
        return Err(anyhow!(
            "Autotype cancelled: a username or password contains a Tab character."
        ));
    }

    if !A::is_process_trusted() {
        error!("The Accessibility permission is required for Autotype.");
        return Err(anyhow!(
            "The macOS Accessibility permission is required for Autotype. Grant it to the \
             Bitwarden app in System Settings › Privacy & Security › Accessibility, then \
             try again."
        ));
    }

    if captured_target
        .as_ref()
        .is_some_and(|target| target.0.captured_at.elapsed() > CAPTURED_TARGET_TTL)
    {
        return Err(anyhow!(
            "Autotype cancelled: the autotype request expired before typing started."
        ));
    }
    if let Some(target) = &captured_target {
        super::validate_input_generation(target.0.generation)?;
    }
    let (baseline, field, _) =
        validate_focused_target::<A>(captured_target.as_ref().map(|target| &target.0.target))?;
    if captured_target
        .as_ref()
        .is_some_and(|target| target.0.field != field)
    {
        return Err(anyhow!(
            "Autotype cancelled: the focused field changed before typing."
        ));
    }

    wait_for_modifier_release::<E>(shortcut_modifier_flags(keyboard_shortcut))?;

    // Revalidate after waiting for modifier release in case focus shifted during the wait.
    let (_, current_field, _) = validate_focused_target::<A>(Some(&baseline))?;
    if current_field != field {
        return Err(anyhow!(
            "Autotype cancelled: the focused field changed before typing."
        ));
    }

    let generation = captured_target.as_ref().map(|target| target.0.generation);
    let username_end = input.iter().position(|&unit| unit == TAB_CODE_UNIT);
    for units in group_utf16(&input[..username_end.unwrap_or(input.len())]) {
        let (_, current_field, _) = validate_focused_target::<A>(Some(&baseline))?;
        if current_field != field {
            return Err(anyhow!(
                "Autotype cancelled: the focused field changed during typing."
            ));
        }
        if let Some(generation) = generation {
            super::validate_input_generation(generation)?;
        }
        E::post_unicode_text(baseline.pid, &units)?;
    }

    if let Some(separator) = username_end {
        let (_, current_field, _) = validate_focused_target::<A>(Some(&baseline))?;
        if current_field != field {
            return Err(anyhow!(
                "Autotype cancelled: the focused field changed during typing."
            ));
        }
        if let Some(generation) = generation {
            super::validate_input_generation(generation)?;
        }
        E::post_key_code(baseline.pid, K_VK_TAB)?;
        let start = Instant::now();
        let password_field = loop {
            if let Some(generation) = generation {
                super::validate_input_generation(generation)?;
            }
            // Accessibility may temporarily return an incomplete snapshot while focus moves.
            if let Some(state) = A::focused_state(true) {
                let state = verify_focused_target(state, Some(&baseline))?;
                if let Some(next_field) = state.element_token {
                    if next_field != field && role_is_text_field(&state.role) {
                        if state.role != AX_SECURE_TEXT_FIELD {
                            return Err(anyhow!(
                                "Autotype cancelled: Tab did not move focus to a secure password field."
                            ));
                        }
                        break next_field;
                    }
                }
            }
            if start.elapsed() >= Duration::from_millis(250) {
                return Err(anyhow!(
                    "Autotype cancelled: Tab did not move focus to another text field."
                ));
            }
            sleep(Duration::from_millis(20));
        };
        let (_, current_field, role) = validate_focused_target::<A>(Some(&baseline))?;
        if current_field != password_field || role != AX_SECURE_TEXT_FIELD {
            return Err(anyhow!(
                "Autotype cancelled: the secure password field changed before entry."
            ));
        }
        let password = String::from_utf16(&input[separator + 1..])
            .map_err(|_| anyhow!("Autotype cancelled: the password contains invalid UTF-16."))?;
        A::set_secure_field_value(&password_field, &password, generation)?;
    }

    debug!("Finished typing.");

    Ok(())
}

/// Validates that the currently focused application is another valid process, matches
/// `expected` when provided (PID, window identity, and title), and has keyboard focus on a
/// text field.
fn validate_focused_target<A: AxOperations + SnapshotOperations>(
    expected: Option<&FocusedTarget>,
) -> Result<(FocusedTarget, WindowToken, String)> {
    let state = read_focused_target::<A>(expected)?;
    let role = state.role;
    if role.is_empty() {
        error!("Could not read the focused element of the target application.");
        return Err(anyhow!(
            "Autotype cancelled: could not read the focused element of the target \
             application. Secure Input may be active, or the target application may not \
             expose Accessibility focus for this field."
        ));
    }
    if !role_is_text_field(&role) {
        error!(role = %role, "The focused element is not a text field.");
        return Err(anyhow!(
            "Autotype cancelled: the focused element of the target application is '{role}', \
             not a text field. Click into the login field and try again."
        ));
    }

    let field = state
        .element_token
        .ok_or_else(|| anyhow!("Autotype cancelled: could not identify the focused field."))?;
    Ok((state.target, field, role))
}

fn read_focused_target<A: AxOperations + SnapshotOperations>(
    expected: Option<&FocusedTarget>,
) -> Result<FocusedState> {
    let state = A::focused_state(true).ok_or_else(|| {
        anyhow!("Autotype cancelled: could not identify the focused application or window.")
    })?;
    verify_focused_target(state, expected)
}

fn verify_focused_target(
    state: FocusedState,
    expected: Option<&FocusedTarget>,
) -> Result<FocusedState> {
    let focused_pid = state.target.pid;
    if focused_pid <= 0 {
        error!(focused_pid, "Could not identify the focused application.");
        return Err(anyhow!(
            "Autotype cancelled: could not identify the focused application."
        ));
    }
    if focused_pid == std::process::id() as i32 {
        error!(
            focused_pid,
            "The focused application is the Bitwarden window itself."
        );
        return Err(anyhow!(
            "Autotype cancelled: the focused application is the Bitwarden window itself."
        ));
    }

    let current = &state.target;

    if let Some(expected) = expected {
        if !current.matches(expected) {
            error!(
                expected_pid = expected.pid,
                current_pid = current.pid,
                "Focused target changed before typing completed."
            );
            return Err(anyhow!(
                "Autotype cancelled: the focused window changed before typing completed."
            ));
        }
    }

    Ok(state)
}

/// Waits briefly for the user to release the shortcut's modifier keys so they do not
/// mangle the typed input. Aborts with an error if the modifiers remain held after 1.5s.
fn wait_for_modifier_release<E: EventOperations>(flags: u64) -> Result<()> {
    if flags == 0 {
        return Ok(());
    }

    for _ in 0..MODIFIER_RELEASE_WAIT_TICKS {
        if E::source_flags_state() & flags == 0 {
            return Ok(());
        }
        sleep(MODIFIER_RELEASE_WAIT_TICK);
    }

    error!("Shortcut modifiers remained held after waiting for release.");
    Err(anyhow!(
        "Autotype cancelled: shortcut modifier keys were still held. Release the shortcut \
         keys and try again."
    ))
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

fn text_field_role(role: String, subrole: Option<&str>) -> String {
    match (role.as_str(), subrole) {
        (AX_TEXT_FIELD, Some(AX_SECURE_TEXT_FIELD)) => AX_SECURE_TEXT_FIELD.to_owned(),
        (AX_SECURE_TEXT_FIELD, _) => String::new(),
        _ => role,
    }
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

    use std::sync::atomic::{AtomicUsize, Ordering};

    use serial_test::serial;

    use super::*;

    fn mock_token(id: u64) -> Option<WindowToken> {
        Some(WindowToken(WindowTokenInner::Mock(id)))
    }

    fn clear_captured_target() {
        store_captured_target(None);
    }

    #[test]
    #[serial]
    fn prepared_targets_are_bound_before_another_shortcut() {
        clear_captured_target();
        assert!(prepare_type_input().is_err());
        store_captured_target(Some((
            FocusedTarget {
                pid: 111,
                window_title: "First".into(),
                window_token: mock_token(1),
            },
            mock_token(10).unwrap(),
        )));
        let first = prepare_type_input().unwrap();
        store_captured_target(Some((
            FocusedTarget {
                pid: 222,
                window_title: "Second".into(),
                window_token: mock_token(2),
            },
            mock_token(20).unwrap(),
        )));
        let second = prepare_type_input().unwrap();
        assert_eq!(first.0.target.pid, 111);
        assert_eq!(second.0.target.pid, 222);
        assert!(prepare_type_input().is_err());
    }

    #[test]
    #[serial]
    fn refuses_a_queued_target_after_it_expires() {
        clear_captured_target();
        store_captured_target(Some((
            FocusedTarget {
                pid: 1234,
                window_title: "Login".into(),
                window_token: mock_token(1),
            },
            mock_token(1).unwrap(),
        )));
        let mut target = prepare_type_input().unwrap();
        target.0.captured_at = Instant::now() - CAPTURED_TARGET_TTL - Duration::from_secs(1);
        let trusted = MockAxOperations::is_process_trusted_context();
        trusted.expect().returning(|| true);
        let error = type_input_with_target::<MockAxOperations, MockEventOperations>(
            &[0x61],
            &[],
            Some(target),
        )
        .unwrap_err();
        assert!(error.to_string().contains("request expired"));
    }

    #[test]
    #[serial]
    fn refuses_a_queued_target_after_autotype_is_disabled() {
        clear_captured_target();
        store_captured_target(Some((
            FocusedTarget {
                pid: 1234,
                window_title: "Login".into(),
                window_token: mock_token(1),
            },
            mock_token(1).unwrap(),
        )));
        let target = prepare_type_input().unwrap();
        super::super::cancel_pending_input();
        let trusted = MockAxOperations::is_process_trusted_context();
        trusted.expect().returning(|| true);
        let error = type_input_with_target::<MockAxOperations, MockEventOperations>(
            &[0x61],
            &[],
            Some(target),
        )
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("disabled or the vault was locked"));
    }

    #[test]
    #[serial]
    fn stops_typing_when_autotype_is_disabled_during_a_focus_check() {
        clear_captured_target();
        store_captured_target(Some((
            FocusedTarget {
                pid: 1234,
                window_title: "Login".into(),
                window_token: mock_token(1),
            },
            mock_token(1).unwrap(),
        )));
        let target = prepare_type_input().unwrap();
        let trusted = MockAxOperations::is_process_trusted_context();
        trusted.expect().returning(|| true);
        let pid = MockAxOperations::focused_application_pid_context();
        pid.expect().returning(|| 1234);
        let title = MockAxOperations::focused_window_title_context();
        title.expect().returning(|| "Login".into());
        let window = MockAxOperations::focused_window_token_context();
        window.expect().returning(|| mock_token(1));
        let role = MockAxOperations::focused_element_role_context();
        role.expect().returning(|| "AXTextField".into());
        let field = MockAxOperations::focused_element_token_context();
        let checks = AtomicUsize::new(0);
        field.expect().returning(move || {
            if checks.fetch_add(1, Ordering::SeqCst) == 3 {
                super::super::cancel_pending_input();
            }
            mock_token(1)
        });
        let text = MockEventOperations::post_unicode_text_context();
        text.expect().once().returning(|_, _| Ok(()));

        let error = type_input_with_target::<MockAxOperations, MockEventOperations>(
            &[0x61, 0x62],
            &[],
            Some(target),
        )
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("disabled or the vault was locked"));
    }

    #[test]
    #[serial]
    fn stops_typing_when_a_keyboard_event_cannot_be_created() {
        clear_captured_target();
        let trusted = MockAxOperations::is_process_trusted_context();
        trusted.expect().returning(|| true);
        let pid = MockAxOperations::focused_application_pid_context();
        pid.expect().returning(|| 1234);
        let title = MockAxOperations::focused_window_title_context();
        title.expect().returning(|| "Login".into());
        let window = MockAxOperations::focused_window_token_context();
        window.expect().returning(|| mock_token(1));
        let role = MockAxOperations::focused_element_role_context();
        role.expect().returning(|| AX_TEXT_FIELD.into());
        let field = MockAxOperations::focused_element_token_context();
        field.expect().returning(|| mock_token(1));
        let text = MockEventOperations::post_unicode_text_context();
        text.expect().once().returning(|_, _| {
            Err(anyhow!(
                "Autotype cancelled: could not create a keyboard event."
            ))
        });

        let error = type_input_impl::<MockAxOperations, MockEventOperations>(&[0x61, 0x62], &[])
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("could not create a keyboard event"));
    }

    #[test]
    #[serial]
    fn stops_after_tab_when_autotype_is_disabled() {
        clear_captured_target();
        store_captured_target(Some((
            FocusedTarget {
                pid: 1234,
                window_title: "Login".into(),
                window_token: mock_token(1),
            },
            mock_token(1).unwrap(),
        )));
        let target = prepare_type_input().unwrap();
        let trusted = MockAxOperations::is_process_trusted_context();
        trusted.expect().returning(|| true);
        let pid = MockAxOperations::focused_application_pid_context();
        pid.expect().returning(|| 1234);
        let title = MockAxOperations::focused_window_title_context();
        title.expect().returning(|| "Login".into());
        let window = MockAxOperations::focused_window_token_context();
        window.expect().returning(|| mock_token(1));
        let role = MockAxOperations::focused_element_role_context();
        role.expect().returning(|| "AXTextField".into());
        let field = MockAxOperations::focused_element_token_context();
        field.expect().returning(|| mock_token(1));
        let text = MockEventOperations::post_unicode_text_context();
        text.expect().times(0);
        let key = MockEventOperations::post_key_code_context();
        key.expect().once().returning(|_, _| {
            super::super::cancel_pending_input();
            Ok(())
        });

        let error = type_input_with_target::<MockAxOperations, MockEventOperations>(
            &[TAB_CODE_UNIT, 0x70],
            &[],
            Some(target),
        )
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("disabled or the vault was locked"));
    }

    #[test]
    #[serial]
    fn refuses_if_field_changes_while_the_task_is_queued() {
        clear_captured_target();
        store_captured_target(Some((
            FocusedTarget {
                pid: 1234,
                window_title: "Login".into(),
                window_token: mock_token(1),
            },
            mock_token(1).unwrap(),
        )));
        let target = prepare_type_input().unwrap();
        let trusted = MockAxOperations::is_process_trusted_context();
        trusted.expect().returning(|| true);
        let pid = MockAxOperations::focused_application_pid_context();
        pid.expect().returning(|| 1234);
        let title = MockAxOperations::focused_window_title_context();
        title.expect().returning(|| "Login".into());
        let window = MockAxOperations::focused_window_token_context();
        window.expect().returning(|| mock_token(1));
        let role = MockAxOperations::focused_element_role_context();
        role.expect().returning(|| "AXTextField".into());
        let field = MockAxOperations::focused_element_token_context();
        field.expect().returning(|| mock_token(2));
        let error = type_input_with_target::<MockAxOperations, MockEventOperations>(
            &[0x61],
            &[],
            Some(target),
        )
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("focused field changed before typing"));
    }

    #[test]
    #[serial]
    fn refuses_password_when_tab_does_not_change_fields() {
        assert_password_refused_for_plain_field(false, "Tab did not move focus");
    }

    #[test]
    #[serial]
    fn refuses_password_when_tab_moves_to_another_plain_field() {
        assert_password_refused_for_plain_field(true, "secure password field");
    }

    #[test]
    #[serial]
    fn refuses_ambiguous_username_password_separator_before_typing() {
        clear_captured_target();
        let input: Vec<u16> = "us\ter\tpw".encode_utf16().collect();
        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&input, &[]).unwrap_err();
        assert!(error.to_string().contains("contains a Tab character"));
    }

    fn assert_password_refused_for_plain_field(tab_moves_focus: bool, expected_error: &str) {
        clear_captured_target();
        let trusted = MockAxOperations::is_process_trusted_context();
        trusted.expect().returning(|| true);
        let pid = MockAxOperations::focused_application_pid_context();
        pid.expect().returning(|| 1234);
        let title = MockAxOperations::focused_window_title_context();
        title.expect().returning(|| "Login".to_string());
        let window = MockAxOperations::focused_window_token_context();
        window.expect().returning(|| mock_token(1));
        let role = MockAxOperations::focused_element_role_context();
        role.expect().returning(|| "AXTextField".to_string());
        let calls = AtomicUsize::new(0);
        let field = MockAxOperations::focused_element_token_context();
        field.expect().returning(move || {
            if tab_moves_focus && calls.fetch_add(1, Ordering::SeqCst) >= 5 {
                mock_token(2)
            } else {
                mock_token(1)
            }
        });
        let text = MockEventOperations::post_unicode_text_context();
        text.expect().times(2).returning(|_, _| Ok(()));
        let key = MockEventOperations::post_key_code_context();
        key.expect().once().returning(|_, _| Ok(()));

        let input: Vec<u16> = "us\tpw".encode_utf16().collect();
        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&input, &[]).unwrap_err();
        assert!(error.to_string().contains(expected_error));
    }

    #[test]
    #[serial]
    fn refuses_password_when_secure_field_changes_before_entry() {
        clear_captured_target();
        let trusted = MockAxOperations::is_process_trusted_context();
        trusted.expect().returning(|| true);
        let pid = MockAxOperations::focused_application_pid_context();
        pid.expect().returning(|| 1234);
        let title = MockAxOperations::focused_window_title_context();
        title.expect().returning(|| "Login".to_string());
        let window = MockAxOperations::focused_window_token_context();
        window.expect().returning(|| mock_token(1));
        let role = MockAxOperations::focused_element_role_context();
        let roles = AtomicUsize::new(0);
        role.expect().returning(move || {
            if roles.fetch_add(1, Ordering::SeqCst) < 5 {
                AX_TEXT_FIELD.into()
            } else {
                AX_SECURE_TEXT_FIELD.into()
            }
        });
        let calls = AtomicUsize::new(0);
        let field = MockAxOperations::focused_element_token_context();
        field
            .expect()
            .returning(move || match calls.fetch_add(1, Ordering::SeqCst) {
                0..=4 => mock_token(1),
                5 => mock_token(2),
                _ => mock_token(3),
            });
        let text = MockEventOperations::post_unicode_text_context();
        text.expect().times(2).returning(|_, _| Ok(()));
        let key = MockEventOperations::post_key_code_context();
        key.expect().once().returning(|_, _| Ok(()));

        let input: Vec<u16> = "us\tpw".encode_utf16().collect();
        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&input, &[]).unwrap_err();
        assert!(error
            .to_string()
            .contains("secure password field changed before entry"));
    }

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
    fn accepts_only_native_field_ancestry_in_the_matched_window() {
        let parent_of = |element: &u8| match element {
            1 => Some(2),
            3 => Some(4),
            4 => Some(2),
            5 => Some(6),
            _ => None,
        };
        let role_of = |element: &u8| {
            Some(
                if *element == 4 {
                    AX_WEB_AREA
                } else {
                    AX_TEXT_FIELD
                }
                .to_owned(),
            )
        };
        assert!(is_native_window_descendant(1, &2, parent_of, role_of));
        assert!(!is_native_window_descendant(3, &2, parent_of, role_of));
        assert!(!is_native_window_descendant(5, &2, parent_of, role_of));
        assert!(!is_native_window_descendant(7, &2, parent_of, role_of));
    }

    #[test]
    fn only_a_text_field_can_gain_secure_status_from_its_subrole() {
        assert_eq!(
            text_field_role(AX_TEXT_FIELD.into(), Some(AX_SECURE_TEXT_FIELD)),
            AX_SECURE_TEXT_FIELD
        );
        assert_eq!(text_field_role(AX_TEXT_FIELD.into(), None), AX_TEXT_FIELD);
        assert!(text_field_role(AX_SECURE_TEXT_FIELD.into(), None).is_empty());
        assert_eq!(
            text_field_role("AXButton".into(), Some(AX_SECURE_TEXT_FIELD)),
            "AXButton"
        );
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
    fn expired_read_refuses_to_query_ax() {
        let read = AxRead {
            system: CFString::new("not an Accessibility element").as_CFType(),
            deadline: Instant::now(),
        };
        // Querying this value as an AX element would be invalid.
        assert!(unsafe { read.attribute(&read.system, AX_ROLE_ATTR) }.is_none());
    }

    #[test]
    #[serial]
    fn get_foreground_window_title_fails_when_not_trusted() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| false);

        let error = get_foreground_window_title_impl::<MockAxOperations>(|_| Ok(())).unwrap_err();
        assert!(error.to_string().contains("Accessibility permission"));

        drop(ctx);
    }

    #[test]
    #[serial]
    fn captures_text_focus_and_clears_the_capture_on_non_text_focus() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.expect().returning(|| "AXTextField".to_string());
        let field_ctx = MockAxOperations::focused_element_token_context();
        field_ctx.expect().returning(|| mock_token(1));

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx
            .expect()
            .returning(|| "Slack - notifications".to_string());

        let token_ctx = MockAxOperations::focused_window_token_context();
        token_ctx.checkpoint();
        token_ctx.expect().returning(|| mock_token(1));

        assert_eq!(
            get_foreground_window_title_impl::<MockAxOperations>(|_| Ok(())).unwrap(),
            "Slack - notifications"
        );

        let error = get_foreground_window_title_impl::<MockAxOperations>(|_| {
            super::super::require_non_browser_process(Path::new("Safari"))
        })
        .unwrap_err();
        assert!(error.to_string().contains("unavailable in browser windows"));
        assert!(take_captured_target().unwrap().is_none());

        role_ctx.checkpoint();
        role_ctx.expect().returning(|| "AXButton".to_owned());
        let error = get_foreground_window_title_impl::<MockAxOperations>(|_| Ok(())).unwrap_err();
        assert!(error.to_string().contains("AXButton"));
        assert!(take_captured_target().unwrap().is_none());

        drop(token_ctx);
        drop(title_ctx);
        drop(pid_ctx);
        drop(ctx);
        clear_captured_target();
    }

    #[test]
    #[serial]
    fn type_input_fails_when_not_trusted() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| false);

        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("Accessibility permission"));

        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_focused_pid_is_zero() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 0);

        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("could not identify"));

        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_session_already_in_progress() {
        clear_captured_target();

        // Simulate a running session; the guard must refuse before any mock call, so no mock
        // contexts are set (an unexpected mock call would panic and fail the test).
        AUTOTYPE_IN_PROGRESS.store(true, Ordering::Release);

        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("another autotype session"));

        AUTOTYPE_IN_PROGRESS.store(false, Ordering::Release);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_focused_app_is_this_process() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| std::process::id() as i32);

        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("Bitwarden window itself"));

        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_role_cannot_be_read() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx.expect().returning(|| "Login".to_string());

        let token_ctx = MockAxOperations::focused_window_token_context();
        token_ctx.checkpoint();
        token_ctx.expect().returning(|| mock_token(1));

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        role_ctx.expect().returning(String::new);

        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("Secure Input"));

        drop(role_ctx);
        drop(token_ctx);
        drop(title_ctx);
        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_role_is_not_a_text_field() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx.expect().returning(|| "Login".to_string());

        let token_ctx = MockAxOperations::focused_window_token_context();
        token_ctx.checkpoint();
        token_ctx.expect().returning(|| mock_token(1));

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        role_ctx.expect().returning(|| "AXButton".to_string());

        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("AXButton"));

        drop(role_ctx);
        drop(token_ctx);
        drop(title_ctx);
        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_modifiers_remain_held() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx.expect().returning(|| "Login".to_string());

        let token_ctx = MockAxOperations::focused_window_token_context();
        token_ctx.checkpoint();
        token_ctx.expect().returning(|| mock_token(1));

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        role_ctx.expect().returning(|| "AXTextField".to_string());

        let field_ctx = MockAxOperations::focused_element_token_context();
        field_ctx.expect().returning(|| mock_token(1));

        let flags_ctx = MockEventOperations::source_flags_state_context();
        flags_ctx.checkpoint();
        flags_ctx
            .expect()
            .returning(|| K_CG_EVENT_FLAG_MASK_CONTROL);

        let error = type_input_impl::<MockAxOperations, MockEventOperations>(
            &[0x61],
            &["Control".to_string()],
        )
        .unwrap_err();
        assert!(error.to_string().contains("modifier keys were still held"));

        drop(flags_ctx);
        drop(role_ctx);
        drop(token_ctx);
        drop(title_ctx);
        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_different_window_has_same_title() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx.expect().returning(|| "Login".to_string());

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.expect().returning(|| "AXTextField".to_string());
        let field_ctx = MockAxOperations::focused_element_token_context();
        field_ctx.expect().returning(|| mock_token(1));

        let token_calls = AtomicUsize::new(0);
        let token_ctx = MockAxOperations::focused_window_token_context();
        token_ctx.checkpoint();
        token_ctx.expect().returning(move || {
            if token_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                mock_token(1)
            } else {
                mock_token(2)
            }
        });

        assert_eq!(
            get_foreground_window_title_impl::<MockAxOperations>(|_| Ok(())).unwrap(),
            "Login"
        );

        let error =
            type_input_impl::<MockAxOperations, MockEventOperations>(&[0x61], &[]).unwrap_err();
        assert!(error.to_string().contains("focused window changed"));

        drop(token_ctx);
        drop(title_ctx);
        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_focus_changes_during_modifier_wait() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_calls = AtomicUsize::new(0);
        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(move || {
            if pid_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                1234
            } else {
                5678
            }
        });

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx.expect().returning(|| "Login".to_string());

        let token_ctx = MockAxOperations::focused_window_token_context();
        token_ctx.checkpoint();
        token_ctx.expect().returning(|| mock_token(1));

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        role_ctx.expect().returning(|| "AXTextField".to_string());

        let field_ctx = MockAxOperations::focused_element_token_context();
        field_ctx.expect().returning(|| mock_token(1));

        let flags_ctx = MockEventOperations::source_flags_state_context();
        flags_ctx.checkpoint();
        flags_ctx.expect().returning(|| 0);

        let error = type_input_impl::<MockAxOperations, MockEventOperations>(
            &[0x61],
            &["Control".to_string()],
        )
        .unwrap_err();
        assert!(error.to_string().contains("focused window changed"));

        drop(flags_ctx);
        drop(role_ctx);
        drop(token_ctx);
        drop(title_ctx);
        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_fails_when_focus_moves_off_text_field_after_tab() {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx.expect().returning(|| "Login".to_string());

        let token_ctx = MockAxOperations::focused_window_token_context();
        token_ctx.checkpoint();
        token_ctx.expect().returning(|| mock_token(1));

        // Initial check and post-wait check see `AXTextField`; post-Tab check lands on a button.
        let role_calls = AtomicUsize::new(0);
        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        role_ctx.expect().returning(move || {
            if role_calls.fetch_add(1, Ordering::SeqCst) < 5 {
                "AXTextField".to_string()
            } else {
                "AXButton".to_string()
            }
        });

        let field_ctx = MockAxOperations::focused_element_token_context();
        field_ctx.expect().returning(|| mock_token(1));

        let flags_ctx = MockEventOperations::source_flags_state_context();
        flags_ctx.checkpoint();
        flags_ctx.expect().returning(|| 0);

        // Only the 2 username characters ("us") and the Tab should be posted; "pw" is blocked.
        let text_ctx = MockEventOperations::post_unicode_text_context();
        text_ctx.checkpoint();
        text_ctx.expect().times(2).returning(|_, _| Ok(()));

        let key_ctx = MockEventOperations::post_key_code_context();
        key_ctx.checkpoint();
        key_ctx.expect().times(1).returning(|_, _| Ok(()));

        let input: Vec<u16> = "us\tpw".encode_utf16().collect();
        let error = type_input_impl::<MockAxOperations, MockEventOperations>(
            &input,
            &["Control".to_string()],
        )
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("Tab did not move focus to another text field"));

        drop(key_ctx);
        drop(text_ctx);
        drop(flags_ctx);
        drop(role_ctx);
        drop(token_ctx);
        drop(title_ctx);
        drop(pid_ctx);
        drop(ctx);
    }

    #[test]
    #[serial]
    fn type_input_waits_for_secure_field_after_transient_tab_focus() {
        type_input_after_transient_tab_focus(true);
    }

    #[test]
    #[serial]
    fn refuses_unsupported_direct_entry_without_typing_the_password() {
        type_input_after_transient_tab_focus(false);
    }

    fn type_input_after_transient_tab_focus(settable: bool) {
        clear_captured_target();

        let ctx = MockAxOperations::is_process_trusted_context();
        ctx.checkpoint();
        ctx.expect().returning(|| true);

        let pid_ctx = MockAxOperations::focused_application_pid_context();
        pid_ctx.checkpoint();
        pid_ctx.expect().returning(|| 1234);

        let title_ctx = MockAxOperations::focused_window_title_context();
        title_ctx.checkpoint();
        title_ctx.expect().returning(|| "Login".to_string());

        let token_ctx = MockAxOperations::focused_window_token_context();
        token_ctx.checkpoint();
        let incomplete_snapshot = std::sync::Arc::new(AtomicBool::new(false));
        let take_incomplete_snapshot = incomplete_snapshot.clone();
        token_ctx.expect().returning(move || {
            if take_incomplete_snapshot.swap(false, Ordering::SeqCst) {
                None
            } else {
                mock_token(1)
            }
        });

        let role_ctx = MockAxOperations::focused_element_role_context();
        role_ctx.checkpoint();
        let role_calls = AtomicUsize::new(0);
        role_ctx
            .expect()
            .returning(move || match role_calls.fetch_add(1, Ordering::SeqCst) {
                0..=5 => AX_TEXT_FIELD.into(),
                6 => String::new(),
                _ => AX_SECURE_TEXT_FIELD.into(),
            });

        let field_calls = AtomicUsize::new(0);
        let field_ctx = MockAxOperations::focused_element_token_context();
        field_ctx.expect().returning(move || {
            if field_calls.fetch_add(1, Ordering::SeqCst) < 6 {
                mock_token(1)
            } else {
                mock_token(2)
            }
        });

        // The modifiers of the shortcut are already released.
        let flags_ctx = MockEventOperations::source_flags_state_context();
        flags_ctx.checkpoint();
        flags_ctx.expect().returning(|| 0);

        // Only the username and Tab use keyboard events.
        let text_ctx = MockEventOperations::post_unicode_text_context();
        text_ctx.checkpoint();
        text_ctx.expect().times(2).returning(|_, _| Ok(()));
        let write = MockAxOperations::set_secure_field_value_context();
        write
            .expect()
            .withf(|field, password, _| *field == mock_token(2).unwrap() && password == "pw")
            .once()
            .returning(move |_, _, _| {
                if settable {
                    Ok(())
                } else {
                    Err(anyhow!("the password field does not support direct entry"))
                }
            });

        let key_ctx = MockEventOperations::post_key_code_context();
        key_ctx.checkpoint();
        key_ctx.expect().times(1).returning(move |_, _| {
            incomplete_snapshot.store(true, Ordering::SeqCst);
            Ok(())
        });

        assert_eq!(
            get_foreground_window_title_impl::<MockAxOperations>(|_| Ok(())).unwrap(),
            "Login"
        );

        let input: Vec<u16> = "us\tpw".encode_utf16().collect();
        let result = type_input_impl::<MockAxOperations, MockEventOperations>(
            &input,
            &["Control".to_string()],
        );
        if settable {
            result.unwrap();
        } else {
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("does not support direct entry"));
        }

        drop(key_ctx);
        drop(text_ctx);
        drop(flags_ctx);
        drop(role_ctx);
        drop(token_ctx);
        drop(title_ctx);
        drop(pid_ctx);
        drop(ctx);
    }
}
