// The window owns this layer. Chromium can replace the entire page, including
// its top layer, without detaching it. A CALayer has no AppKit hit target.
#![expect(
    unsafe_code,
    reason = "Tauri exposes NSWindow as a raw pointer and Core Graphics requires a nullable transform pointer"
)]

use std::{
    cell::RefCell,
    io,
    ptr,
};

use objc2::{
    MainThreadMarker,
    rc::Retained,
};
use objc2_app_kit::{
    NSColor,
    NSWindow,
    NSWindowStyleMask,
};
use objc2_core_graphics::CGPath;
use objc2_foundation::{
    NSPoint,
    NSRect,
    NSSize,
    NSUserDefaults,
    ns_string,
};
use objc2_quartz_core::{
    CAAutoresizingMask,
    CALayer,
    CATransaction,
};
use tauri::{
    Theme,
    WebviewWindow,
};

use super::{
    CONTROL_PADDING,
    CONTROL_SIZE,
    CONTROL_TOP,
    CONTROL_WIDTH,
    TRAFFIC_LIGHTS,
};

struct Paint {
    rgb: [u8; 3],
    alpha: f64,
    shadow_offset: f64,
    shadow_radius: f64,
    shadow_inset: f64,
    shadow_opacity: f32,
}

// The desktop builder mounts this projection from @lixpi/themes.
include!("/usr/src/lixpi-themes/window-controls.rs");

struct Backdrop {
    layer: Retained<CALayer>,
    flipped: bool,
    follows_system: bool,
    #[cfg(feature = "diagnostics")]
    diagnostics: std::sync::Arc<crate::diagnostics::Diagnostics>,
}

thread_local! {
    // Only the main window has an overlay title bar. Its layer stays on the
    // AppKit thread and outlives all of the window's documents.
    static CONTROLS: RefCell<Option<Backdrop>> = const { RefCell::new(None) };
}

impl Backdrop {
    fn position(&self) {
        let Some(parent) = self.layer.superlayer() else {
            return;
        };

        let top = if self.flipped {
            CONTROL_TOP
        } else {
            parent.bounds().size.height - CONTROL_TOP - CONTROL_SIZE
        };
        self.layer.setFrame(NSRect::new(
            NSPoint::new(TRAFFIC_LIGHTS.x - CONTROL_PADDING, top),
            NSSize::new(CONTROL_WIDTH, CONTROL_SIZE),
        ));
    }

    fn paint(
        &self,
        dark: bool,
    ) {
        let paint = if dark { &DARK } else { &LIGHT };
        let [red, green, blue] = paint.rgb.map(|channel| f64::from(channel) / 255.0);
        let fill = NSColor::colorWithSRGBRed_green_blue_alpha(red, green, blue, paint.alpha);
        let inset = paint.shadow_inset;
        let radius = CONTROL_SIZE / 2.0 - inset;
        let rect = NSRect::new(
            NSPoint::new(inset, inset),
            NSSize::new(CONTROL_WIDTH - 2.0 * inset, CONTROL_SIZE - 2.0 * inset),
        );
        // SAFETY: A null transform requests an untransformed path in layer coordinates.
        let shadow = unsafe { CGPath::with_rounded_rect(rect, radius, radius, ptr::null()) };
        let offset = if self.flipped { paint.shadow_offset } else { -paint.shadow_offset };

        self.layer.setBackgroundColor(Some(&fill.CGColor()));
        self.layer.setShadowPath(Some(&shadow));
        self.layer.setShadowRadius(paint.shadow_radius);
        self.layer.setShadowOpacity(paint.shadow_opacity);
        self.layer.setShadowOffset(NSSize::new(0.0, offset));

        #[cfg(feature = "diagnostics")]
        if let Some(parent) = self.layer.superlayer() {
            let frame = self.layer.frame();
            let top = if self.flipped {
                frame.origin.y
            } else {
                parent.bounds().size.height - frame.origin.y - frame.size.height
            };

            self.diagnostics.record(&format!(
                "native window controls: attached=true, hidden={}, dark={dark}, system={}, rgb={:?}, left={}, top={top}, size={}x{}",
                self.layer.isHidden(),
                self.follows_system,
                paint.rgb,
                frame.origin.x,
                frame.size.width,
                frame.size.height,
            ));
        } else {
            self.diagnostics.record("native window controls: attached=false");
        }
    }
}

fn update(change: impl FnOnce(&mut Backdrop)) {
    CONTROLS.with_borrow_mut(|slot| {
        if let Some(controls) = slot {
            CATransaction::begin();
            CATransaction::setDisableActions(true);
            change(controls);
            CATransaction::commit();
        }
    });
}

fn saved_appearance() -> isize {
    NSUserDefaults::standardUserDefaults().integerForKey(ns_string!("LixpiWindowControlsAppearance"))
}

pub(crate) fn startup_scheme() -> &'static str {
    match saved_appearance() {
        1 => "light",
        2 => "dark",
        _ => "",
    }
}

pub(crate) fn install(
    window: &WebviewWindow,
    #[cfg(feature = "diagnostics")] diagnostics: std::sync::Arc<crate::diagnostics::Diagnostics>,
) -> tauri::Result<()> {
    let _main = MainThreadMarker::new().ok_or_else(|| io::Error::other("The title bar must be attached on the AppKit thread"))?;
    let handle = window.ns_window()?.cast::<NSWindow>();
    // SAFETY: Tauri returns the live main window's NSWindow on the AppKit
    // thread. The reference is used only during setup while Tauri owns it.
    let native = unsafe { handle.as_ref() }.ok_or_else(|| io::Error::other("Missing the native title bar window"))?;
    let view = native.contentView().ok_or_else(|| io::Error::other("Missing the native content view"))?;
    view.setWantsLayer(true);
    let parent = view.layer().ok_or_else(|| io::Error::other("Missing the content view's backing layer"))?;
    let flipped = view.isFlipped();
    let layer = CALayer::layer();
    let saved = saved_appearance();
    let dark = match saved {
        1 => false,
        2 => true,
        _ => window.theme()? == Theme::Dark,
    };
    let fullscreen = native.styleMask().contains(NSWindowStyleMask::FullScreen);
    let controls = Backdrop {
        layer,
        flipped,
        follows_system: saved == 0,
        #[cfg(feature = "diagnostics")]
        diagnostics,
    };

    // The content layer is below AppKit's standard controls. Keep the oval
    // above the CEF subview even when Chromium replaces that view's surface.
    CATransaction::begin();
    CATransaction::setDisableActions(true);
    controls.layer.setZPosition(1.0);
    controls.layer.setCornerRadius(CONTROL_SIZE / 2.0);
    controls.layer.setAutoresizingMask(if flipped {
        CAAutoresizingMask::LayerMaxYMargin
    } else {
        CAAutoresizingMask::LayerMinYMargin
    });
    controls.layer.setHidden(fullscreen);
    parent.addSublayer(&controls.layer);
    controls.position();
    controls.paint(dark);
    CATransaction::commit();
    CONTROLS.set(Some(controls));

    Ok(())
}

pub(crate) fn select_theme(
    dark: bool,
    system: bool,
) {
    let defaults = NSUserDefaults::standardUserDefaults();
    let key = ns_string!("LixpiWindowControlsAppearance");

    if system {
        defaults.removeObjectForKey(key);
    } else {
        defaults.setInteger_forKey(if dark { 2 } else { 1 }, key);
    }

    update(|controls| {
        controls.follows_system = system;
        controls.paint(dark);
    });
}

pub(crate) fn system_theme_changed(theme: Theme) {
    update(|controls| {
        if controls.follows_system {
            controls.paint(theme == Theme::Dark);
        }
    });
}

pub(crate) fn set_fullscreen(fullscreen: bool) {
    update(|controls| {
        controls.layer.setHidden(fullscreen);
        controls.position();
    });
}
