// Read live-resize state synchronously. By the time a queued Tauri resize
// reaches the app, AppKit may have already finished the user's drag.
#![expect(unsafe_code, reason = "AppKit notifications and main-queue block registration require unsafe bindings")]

use std::{
    cell::{
        Cell,
        RefCell,
    },
    ptr::NonNull,
    rc::Rc,
};

use block2::RcBlock;
use objc2::{
    MainThreadMarker,
    rc::{
        Retained,
        Weak,
    },
    runtime::{
        NSObjectProtocol,
        ProtocolObject,
    },
};
use objc2_app_kit::{
    NSApplicationDidChangeScreenParametersNotification,
    NSEventModifierFlags,
    NSEventType,
    NSWindow,
    NSWindowDidBecomeKeyNotification,
    NSWindowDidChangeScreenNotification,
    NSWindowDidEndLiveResizeNotification,
    NSWindowDidMoveNotification,
    NSWindowDidResizeNotification,
    NSWindowStyleMask,
    NSWindowWillCloseNotification,
};
use objc2_foundation::{
    NSNotification,
    NSNotificationCenter,
    NSOperationQueue,
    NSProcessInfo,
    NSRect,
};

use super::{
    Change,
    Event,
    Frame,
    WindowHeight,
};

impl From<NSRect> for Frame {
    fn from(rect: NSRect) -> Self {
        Self {
            left: rect.origin.x,
            width: rect.size.width,
            top: rect.origin.y + rect.size.height,
            bottom: rect.origin.y,
        }
    }
}

struct Watch {
    window: Weak<NSWindow>,
    height: RefCell<WindowHeight>,
    queued: Cell<bool>,
    observers: Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
    #[cfg(feature = "diagnostics")]
    diagnostics: std::sync::Arc<crate::diagnostics::Diagnostics>,
}

thread_local! {
    static WATCH: RefCell<Option<Rc<Watch>>> = const { RefCell::new(None) };
}

impl Drop for Watch {
    fn drop(&mut self) {
        let center = NSNotificationCenter::defaultCenter();

        for observer in &self.observers {
            // SAFETY: These tokens came from this center's block registrations.
            unsafe { center.removeObserver(observer.as_ref()) };
        }
    }
}

pub(crate) fn install(
    window: &NSWindow,
    #[cfg(feature = "diagnostics")] diagnostics: std::sync::Arc<crate::diagnostics::Diagnostics>,
) {
    let center = NSNotificationCenter::defaultCenter();
    // SAFETY: AppKit exports these immutable notification names on all supported systems.
    let notifications = unsafe {
        [
            (NSWindowWillCloseNotification, Some(window), Event::Close),
            (NSWindowDidResizeNotification, Some(window), Event::Resize),
            (NSWindowDidMoveNotification, Some(window), Event::Layout),
            (NSWindowDidEndLiveResizeNotification, Some(window), Event::EndLiveResize),
            // The window can already be shorter here, before didResize.
            // Treating this as the end of a drag would save the inset.
            (NSWindowDidChangeScreenNotification, Some(window), Event::ScreenChanged),
            (NSWindowDidBecomeKeyNotification, Some(window), Event::Layout),
            (NSApplicationDidChangeScreenParametersNotification, None, Event::Layout),
        ]
    };
    let mut observers = Vec::new();

    for (name, source, event) in notifications {
        let handler = RcBlock::new(move |_: NonNull<NSNotification>| check(event));
        let object = source.map(AsRef::as_ref);
        // SAFETY: The block captures only a Copy enum. These AppKit notifications
        // are delivered on the posting thread and check ignores non-main threads.
        let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), object, None, &handler) };
        observers.push(token);
    }

    WATCH.with_borrow_mut(|slot| {
        *slot = Some(Rc::new(Watch {
            window: Weak::new(window),
            height: RefCell::default(),
            queued: Cell::new(false),
            observers,
            #[cfg(feature = "diagnostics")]
            diagnostics,
        }));
    });
    check(Event::Layout);
}

// A title-bar zoom or menu shortcut can resize the window without a drag.
// currentEvent may still refer to an old click while the app is idle.
fn recent_window_command(window: &NSWindow) -> bool {
    window.currentEvent().is_some_and(|event| {
        if (NSProcessInfo::processInfo().systemUptime() - event.timestamp()).abs() > 0.5 {
            return false;
        }

        match event.r#type() {
            NSEventType::LeftMouseDown | NSEventType::LeftMouseUp => {
                event.windowNumber() != window.windowNumber()
                    || event.locationInWindow().y >= window.frame().size.height - crate::title_bar::TITLE_BAR_HEIGHT
            },
            NSEventType::KeyDown | NSEventType::KeyUp => event
                .modifierFlags()
                .intersects(NSEventModifierFlags::Command | NSEventModifierFlags::Control),
            _ => false,
        }
    })
}

fn check(event: Event) {
    if MainThreadMarker::new().is_none() {
        return;
    }

    if event == Event::Close {
        // Remove the object-filtered observers before AppKit releases the window.
        WATCH.take();

        return;
    }

    // A frame write can synchronously re-enter the notification handler.
    if let Some(watch) = WATCH.with_borrow(Clone::clone) {
        watch.check(event);
    }
}

impl Watch {
    fn check(
        &self,
        event: Event,
    ) {
        if event == Event::Deferred {
            self.queued.set(false);
        }

        let Some(window) = self.window.load() else {
            return;
        };

        let Some(screen) = window.screen() else {
            self.height.take();

            return;
        };

        let mut rect = window.frame();
        let frame = Frame::from(rect);
        let area = Frame::from(screen.visibleFrame());
        self.height.borrow_mut().set_screen(Frame::from(screen.frame()));
        let change = if window.styleMask().contains(NSWindowStyleMask::FullScreen) || window.isMiniaturized() {
            Change::Suspend
        } else {
            event.change(window.inLiveResize(), event == Event::Resize && recent_window_command(&window))
        };

        #[cfg(feature = "diagnostics")]
        let previous = self.height.borrow().full;
        let target = self.height.borrow_mut().observe(frame, area, change);

        #[cfg(feature = "diagnostics")]
        if change != Change::Suspend {
            self.diagnostics.record(&format!(
                "window geometry: {event:?} {change:?} previous={previous:?} frame={frame:?} visible={area:?} restore={target:?}"
            ));

            // Keep the initiating AppKit frames on an unexpected resize.
            // The deferred callback's stack would only show the main queue.
            if event == Event::Resize && previous.is_some_and(|full| frame.lost_bottom_strip(full)) {
                let stack = objc2_foundation::NSThread::callStackSymbols();
                let callers: Vec<_> = stack.iter().take(24).map(|symbol| symbol.to_string()).collect();
                self.diagnostics.record(&format!("window resize callers: {}", callers.join(" | ")));
            }
        }

        let Some(target) = target else {
            return;
        };

        // Don't set a frame inside didResize. Read both rectangles again on
        // the next turn so a move, drag or screen change cancels stale work.
        if event != Event::Deferred {
            if !self.queued.replace(true) {
                let operation = RcBlock::new(|| check(Event::Deferred));

                // SAFETY: The block captures nothing and executes on the main queue.
                unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&operation) };
            }

            return;
        }

        // AppKit may synchronously report a constrained frame. Only a new
        // observation of full height should arm another correction.
        self.height.take();
        rect.origin.y = target.bottom;
        rect.size.height = frame.top - target.bottom;
        window.setFrame_display(rect, true);
    }
}
