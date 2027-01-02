// AppKit positions windows from the bottom left. Remember the user's full
// height, including a partial-width window, in screen points.
#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "macos")]
pub(crate) use macos::install;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Frame {
    left: f64,
    width: f64,
    top: f64,
    bottom: f64,
}

// Allow a single point for the auto-hidden Dock and pixel rounding.
const EDGE_TOLERANCE: f64 = 1.0;

impl Frame {
    fn fills_height(
        self,
        area: Self,
    ) -> bool {
        (self.top - area.top).abs() <= EDGE_TOLERANCE && (self.bottom - area.bottom).abs() <= EDGE_TOLERANCE
    }

    fn lost_bottom_strip(
        self,
        previous: Self,
    ) -> bool {
        let loss = self.bottom - previous.bottom;

        // A tile or an unzoom can also keep the top edge. Only repair a
        // small bottom inset, never expand a substantially shorter window.
        (self.left - previous.left).abs() <= EDGE_TOLERANCE
            && (self.width - previous.width).abs() <= EDGE_TOLERANCE
            && (self.top - previous.top).abs() <= EDGE_TOLERANCE
            && loss > EDGE_TOLERANCE
            && loss <= (previous.top - previous.bottom) * 0.1
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Event {
    Resize,
    Layout,
    ScreenChanged,
    EndLiveResize,
    Deferred,
    #[cfg(target_os = "macos")]
    Close,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Change {
    Layout,
    User,
    Suspend,
}

impl Event {
    fn change(
        self,
        in_live_resize: bool,
        recent_command: bool,
    ) -> Change {
        match self {
            Self::EndLiveResize => Change::User,
            _ if in_live_resize => Change::Suspend,
            Self::Resize if recent_command => Change::User,
            _ => Change::Layout,
        }
    }
}

#[derive(Default)]
struct WindowHeight {
    screen: Option<Frame>,
    full: Option<Frame>,
}

impl WindowHeight {
    // didChangeScreen also fires when only visibleFrame changes. Use the
    // screen's full bounds to distinguish a different coordinate space.
    fn set_screen(
        &mut self,
        bounds: Frame,
    ) {
        if self.screen.replace(bounds) != Some(bounds) {
            self.full = None;
        }
    }

    fn observe(
        &mut self,
        frame: Frame,
        area: Frame,
        change: Change,
    ) -> Option<Frame> {
        if change == Change::Suspend {
            self.full = None;

            return None;
        }

        // A screen notification can precede the corresponding frame change.
        // Keep the old height while only the work area has changed.
        if change == Change::Layout && self.full == Some(frame) {
            return None;
        }

        if change == Change::Layout
            && let Some(previous) = self.full
            && frame.lost_bottom_strip(previous)
        {
            // If macOS currently reserves that strip, wait until the work
            // area returns. Never resize over a visible Dock.
            return previous.fills_height(area).then_some(previous);
        }

        self.full = frame.fills_height(area).then_some(frame);

        None
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Change,
        Event,
        Frame,
        WindowHeight,
    };

    const AREA: Frame = Frame {
        left: 0.0,
        width: 1728.0,
        top: 1084.0,
        bottom: 0.0,
    };

    const SHORT: Frame = Frame {
        bottom: 60.0,
        ..AREA
    };

    #[test]
    fn a_temporary_screen_inset_does_not_replace_the_users_full_height() {
        let mut height = WindowHeight::default();
        let screen = Frame {
            top: 1117.0,
            ..AREA
        };

        // AppKit reports the already-constrained window before didResize.
        // The second screen notification releases the strip without resizing it.
        for (event, frame, area, expected) in [
            (Event::EndLiveResize, AREA, AREA, None),
            (Event::ScreenChanged, SHORT, SHORT, None),
            (Event::Resize, SHORT, SHORT, None),
            (Event::ScreenChanged, SHORT, AREA, Some(AREA)),
            (Event::Deferred, SHORT, AREA, Some(AREA)),
            (Event::Resize, AREA, AREA, None),
            (Event::Layout, AREA, AREA, None),
        ] {
            height.set_screen(screen);
            assert_eq!(height.observe(frame, area, event.change(false, false)), expected, "{event:?}");
        }
    }

    #[test]
    fn changing_screen_bounds_cancels_a_pending_correction() {
        let mut height = WindowHeight::default();
        height.set_screen(AREA);
        height.observe(AREA, AREA, Change::Layout);
        assert_eq!(height.observe(SHORT, AREA, Change::Layout), Some(AREA));
        height.set_screen(Frame {
            width: 1920.0,
            ..AREA
        });
        assert_eq!(height.observe(SHORT, AREA, Event::Deferred.change(false, false)), None);
    }

    #[test]
    fn restores_an_unsolicited_height_loss_only_after_observing_full_height() {
        let mut height = WindowHeight::default();
        assert_eq!(height.observe(SHORT, AREA, Change::Layout), None);

        for full in [
            AREA,
            Frame {
                left: 120.0,
                width: 1100.0,
                ..AREA
            },
        ] {
            let short = Frame {
                bottom: 60.0,
                ..full
            };
            assert_eq!(height.observe(full, AREA, Change::User), None);
            assert_eq!(height.observe(short, AREA, Change::Layout), Some(full));
            assert_eq!(height.observe(full, AREA, Change::Layout), None);
        }
    }

    #[test]
    fn waits_for_the_work_area_to_return() {
        let mut height = WindowHeight::default();
        height.observe(AREA, AREA, Change::Layout);
        assert_eq!(height.observe(SHORT, SHORT, Change::Layout), None);
        assert_eq!(height.observe(SHORT, AREA, Change::Layout), Some(AREA));
    }

    #[test]
    fn keeps_the_original_height_when_the_screen_notification_arrives_first() {
        let mut height = WindowHeight::default();
        height.observe(AREA, AREA, Change::Layout);
        assert_eq!(height.observe(AREA, SHORT, Change::Layout), None);
        assert_eq!(height.observe(SHORT, SHORT, Change::Layout), None);
        assert_eq!(height.observe(SHORT, AREA, Change::Layout), Some(AREA));
    }

    #[test]
    fn a_drag_or_zoom_cancels_the_old_height_even_if_the_work_area_changes() {
        for change in [
            Event::Resize.change(true, false),
            Event::EndLiveResize.change(false, false),
            Event::Resize.change(false, true),
        ] {
            let mut height = WindowHeight::default();
            height.observe(AREA, AREA, Change::Layout);
            height.observe(SHORT, SHORT, Change::Layout);
            assert_eq!(height.observe(SHORT, AREA, change), None);
            assert_eq!(height.observe(SHORT, AREA, Change::Layout), None);
        }
    }

    #[test]
    fn leaves_moves_tiling_and_screen_transitions_alone() {
        for (frame, change) in [
            (
                Frame {
                    left: -1728.0,
                    ..SHORT
                },
                Change::Layout,
            ),
            (
                Frame {
                    top: 1040.0,
                    ..SHORT
                },
                Change::Layout,
            ),
            (
                Frame {
                    width: 864.0,
                    ..SHORT
                },
                Change::Layout,
            ),
            (
                Frame {
                    bottom: 542.0,
                    ..AREA
                },
                Change::Layout,
            ),
            (SHORT, Change::Suspend),
        ] {
            let mut height = WindowHeight::default();
            height.observe(AREA, AREA, Change::Layout);
            assert_eq!(height.observe(frame, AREA, change), None, "{frame:?}");
            assert_eq!(height.observe(SHORT, AREA, Change::Layout), None, "{frame:?}");
        }
    }
}
