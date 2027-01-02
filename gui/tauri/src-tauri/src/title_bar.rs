// AppKit draws the control oval above Chromium. The page handles dragging,
// double-click zoom and the panel toggles alongside it.
#[cfg(target_os = "macos")]
mod macos;
use std::thread;

#[cfg(target_os = "macos")]
pub(crate) use macos::startup_scheme;
#[cfg(any(target_os = "macos", test))]
use tauri::LogicalPosition;
#[cfg(target_os = "macos")]
use tauri::WindowEvent;
use tauri::{
    AppHandle,
    Manager,
    Url,
    WebviewWindow,
    ipc::CapabilityBuilder,
};

use crate::MAIN_WINDOW;

const START_DRAGGING: &str = "core:window:allow-start-dragging";
const TOGGLE_MAXIMIZE: &str = "core:window:allow-internal-toggle-maximize";

// The native oval shares the 34-point height and 9-point margin of the panel toggles.
#[cfg(any(target_os = "macos", test))]
pub(crate) const TITLE_BAR_HEIGHT: f64 = 52.0;

#[cfg(any(target_os = "macos", test))]
const CONTROL_SIZE: f64 = 34.0;

#[cfg(any(target_os = "macos", test))]
const BUTTON_SIZE: f64 = 14.0;

#[cfg(any(target_os = "macos", test))]
const BUTTONS_WIDTH: f64 = 60.0;

#[cfg(any(target_os = "macos", test))]
const CONTROL_PADDING: f64 = (CONTROL_SIZE - BUTTON_SIZE) / 2.0;

#[cfg(any(target_os = "macos", test))]
const CONTROL_WIDTH: f64 = BUTTONS_WIDTH + CONTROL_PADDING * 2.0;

#[cfg(any(target_os = "macos", test))]
const CONTROL_TOP: f64 = (TITLE_BAR_HEIGHT - CONTROL_SIZE) / 2.0;

// AppKit draws the buttons' centres this much higher than the `y` they are
// placed at. tao grows the native title bar container by `y` and the buttons
// keep their offset from its bottom, so their centres follow `y` point for
// point; this is the offset measured in the running app, with the buttons
// centred on the native oval.
#[cfg(any(target_os = "macos", test))]
const TRAFFIC_LIGHTS_RAISE: f64 = 2.0;

// The close button's left edge is at `x`, and the buttons are centred
// vertically in the row, inside their oval.
#[cfg(any(target_os = "macos", test))]
pub(crate) const TRAFFIC_LIGHTS: LogicalPosition<f64> = LogicalPosition {
    x: 16.0,
    y: TITLE_BAR_HEIGHT / 2.0 + TRAFFIC_LIGHTS_RAISE,
};

// AppKit restores the standard button group as a unit. Use its middle
// button as the anchor so macOS still controls the spacing between buttons.
#[cfg(any(target_os = "macos", test))]
fn traffic_lights_displaced(
    center_x: f64,
    center_y: f64,
) -> bool {
    let oval_center = TRAFFIC_LIGHTS.x - CONTROL_PADDING + CONTROL_WIDTH / 2.0;

    (center_x - oval_center).abs() > 0.5 || (center_y - TITLE_BAR_HEIGHT / 2.0).abs() > 0.5
}

// How much of the row's left end the three buttons and the space after them
// cover. The buttons end about 76 points in, and the page's first control
// starts here, a clear gap to their right.
#[cfg(any(target_os = "macos", test))]
const CONTROLS_INSET: f64 = 96.0;

// Marks the page as drawing its own title bar and gives it the row's
// geometry. Chromium can run startup scripts before the document element
// exists, so observe its insertion before the first page script uses it.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn initialization_script(
    web_ui: &Url,
    scheme: &'static str,
) -> String {
    let origin = web_ui.origin().ascii_serialization();

    format!(
        r"
(() => {{
  const apply = () => {{
    const root = document.documentElement
    if (!root)
      return false

    root.dataset.titleBar = 'overlay'
    root.dataset.nativeWindowControls = 'true'
    root.style.setProperty('--window-title-bar-height', '{TITLE_BAR_HEIGHT}px')
    root.style.setProperty('--window-controls-inset', '{CONTROLS_INSET}px')
    root.style.setProperty('--window-controls-start', '{start}px')
    root.style.setProperty('--window-controls-width', '{BUTTONS_WIDTH}px')
    root.style.setProperty('--window-controls-button-size', '{BUTTON_SIZE}px')
    root.style.setProperty('--window-title-bar-control-size', '{CONTROL_SIZE}px')
    root.style.setProperty('--window-title-bar-control-top', '{CONTROL_TOP}px')

    if (window === window.top && location.origin === '{origin}') {{
      root.dataset.desktopSession = 'true'
      if ('{scheme}')
        root.dataset.desktopStartupScheme = '{scheme}'
      const sync = () => {{
        const scheme = root.dataset.theme
        if (scheme !== 'dark' && scheme !== 'light')
          return
        window.__TAURI_INTERNALS__?.invoke('set_window_controls_theme', {{
          dark: scheme === 'dark',
          system: root.dataset.themePreference === 'system'
        }}).catch(error => console.error('Window controls theme sync failed', error))
      }}
      // CEF can report an opaque origin during document creation. The
      // native oval is already painted, so wait for the committed document
      // before sending any IPC and ignore the outgoing page during reload.
      const observer = new MutationObserver(sync)
      const follow = () => {{
        observer.observe(root, {{ attributeFilter: ['data-theme', 'data-theme-preference'] }})
        sync()
      }}
      addEventListener('pagehide', () => observer.disconnect())
      addEventListener('pageshow', follow)
      if (document.readyState === 'complete')
        follow()
    }}
    return true
  }}
  if (apply())
    return

  const observer = new MutationObserver(() => {{
    if (apply())
      observer.disconnect()
  }})
  observer.observe(document, {{ childList: true }})
}})()
",
        start = TRAFFIC_LIGHTS.x,
    )
}

#[cfg(target_os = "macos")]
pub(crate) fn install(
    window: &WebviewWindow,
    #[cfg(feature = "diagnostics")] diagnostics: std::sync::Arc<crate::diagnostics::Diagnostics>,
) -> tauri::Result<()> {
    macos::install(
        window,
        #[cfg(feature = "diagnostics")]
        diagnostics,
    )?;
    let resized_window = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::ThemeChanged(theme) => macos::system_theme_changed(*theme),
        WindowEvent::Resized(_) => reflect_fullscreen(&resized_window),
        _ => {},
    });

    Ok(())
}

// Only the main window's web-ui origin can select a preset. No paint values
// or window handles cross the IPC boundary.
#[cfg(target_os = "macos")]
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri injects WebviewWindow by value when dispatching a command"
)]
pub(crate) fn set_window_controls_theme(
    window: WebviewWindow,
    dark: bool,
    system: bool,
) -> Result<(), String> {
    window
        .run_on_main_thread(move || macos::select_theme(dark, system))
        .map_err(|error| error.to_string())
}

pub(crate) fn allow_title_bar_commands(
    app: &AppHandle,
    web_ui: &Url,
) -> tauri::Result<()> {
    let capability = CapabilityBuilder::new("window-title-bar")
        .remote(remote_pattern(web_ui))
        .local(false)
        .window(MAIN_WINDOW)
        .permission(START_DRAGGING)
        .permission(TOGGLE_MAXIMIZE)
        .permission("allow-set-window-controls-theme");

    app.add_capability(capability)
}

fn remote_pattern(web_ui: &Url) -> String {
    format!("{}/*", web_ui.origin().ascii_serialization())
}

// CEF can deliver page loads from AppKit's timer outside winit's dispatch.
// A synchronous window getter there would block the thread that must answer
// it. Let a worker wait while the native event loop keeps processing requests.
pub(crate) fn reflect_fullscreen_after_page_load(window: WebviewWindow) {
    if let Err(error) = thread::Builder::new()
        .name("lixpi-title-bar".to_owned())
        .spawn(move || reflect_fullscreen(&window))
    {
        eprintln!("Could not schedule title-bar synchronization after page load: {error}");
    }
}

// In full screen macOS hides the traffic lights and slides its own title bar
// in on demand, so the page drops its row. The page can't ask the window, so
// the app tells it after each page load and each resize, which is how
// entering and leaving full screen arrive.
fn reflect_fullscreen(window: &WebviewWindow) {
    let fullscreen = match window.is_fullscreen() {
        Ok(fullscreen) => fullscreen,
        Err(error) => {
            eprintln!("Could not read whether the window is full screen: {error}");

            return;
        },
    };
    #[cfg(target_os = "macos")]
    if let Err(error) = window.run_on_main_thread(move || macos::set_fullscreen(fullscreen)) {
        eprintln!("Could not update the native window controls: {error}");
    }

    if let Err(error) = window.eval(fullscreen_script(fullscreen)) {
        eprintln!("Could not tell the page whether the window is full screen: {error}");
    }
}

fn fullscreen_script(fullscreen: bool) -> &'static str {
    if fullscreen {
        return "document.documentElement?.setAttribute('data-window-fullscreen', '')";
    }

    "document.documentElement?.removeAttribute('data-window-fullscreen')"
}

#[cfg(test)]
mod tests {
    use tauri::Url;

    use super::{
        CONTROL_PADDING,
        CONTROL_SIZE,
        CONTROL_TOP,
        CONTROL_WIDTH,
        TITLE_BAR_HEIGHT,
        TRAFFIC_LIGHTS,
        TRAFFIC_LIGHTS_RAISE,
        fullscreen_script,
        initialization_script,
        remote_pattern,
        traffic_lights_displaced,
    };

    #[test]
    fn the_page_learns_the_row_geometry() {
        let script = initialization_script(&Url::parse("https://localhost:3443/").unwrap(), "dark");

        for expected in [
            "titleBar = 'overlay'",
            "nativeWindowControls = 'true'",
            "desktopSession = 'true'",
            "desktopStartupScheme = 'dark'",
            "window === window.top && location.origin === 'https://localhost:3443'",
            "invoke('set_window_controls_theme'",
            "addEventListener('pageshow', follow)",
            "addEventListener('pagehide', () => observer.disconnect())",
            "attributeFilter: ['data-theme', 'data-theme-preference']",
            "'--window-title-bar-control-size', '34px'",
            "'--window-title-bar-control-top', '9px'",
            "'--window-title-bar-height', '52px'",
            "'--window-controls-inset', '96px'",
        ] {
            assert!(script.contains(expected), "{expected}");
        }
    }

    #[test]
    fn the_traffic_lights_are_centred_in_the_row() {
        assert!((TRAFFIC_LIGHTS.y - TRAFFIC_LIGHTS_RAISE - TITLE_BAR_HEIGHT / 2.0).abs() < f64::EPSILON);
        assert!((TRAFFIC_LIGHTS.x - CONTROL_PADDING - 6.0).abs() < f64::EPSILON);
        assert!((CONTROL_WIDTH - 80.0).abs() < f64::EPSILON);
        assert!((CONTROL_TOP + CONTROL_SIZE / 2.0 - TITLE_BAR_HEIGHT / 2.0).abs() < f64::EPSILON);
    }

    #[test]
    fn detects_the_stock_appkit_position_after_saved_window_restoration() {
        for (x, y) in [(39.0, 16.0), (39.0, 26.0), (46.0, 16.0)] {
            assert!(traffic_lights_displaced(x, y), "{x}, {y}");
        }

        assert!(!traffic_lights_displaced(46.0, 26.0));
        assert!(!traffic_lights_displaced(45.5, 26.5));
    }

    #[test]
    fn dragging_is_granted_to_the_web_ui_origin_only() {
        assert_eq!(
            remote_pattern(&Url::parse("https://localhost:3443/workspace/1?tab=2").unwrap()),
            "https://localhost:3443/*"
        );
        assert_eq!(remote_pattern(&Url::parse("https://lixpi.ai/").unwrap()), "https://lixpi.ai/*");
    }

    #[test]
    fn full_screen_sets_the_page_attribute_and_leaving_removes_it() {
        assert!(fullscreen_script(true).contains("setAttribute('data-window-fullscreen'"));
        assert!(fullscreen_script(false).contains("removeAttribute('data-window-fullscreen')"));
    }
}
