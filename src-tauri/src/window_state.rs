//! Window geometry is app state, independent of the vault and portable note content.
//!
//! Positions and sizes are kept in logical points, the one coordinate space shared by every
//! display: physical pixels mean something different on a Retina display and a 1x one, so a window
//! saved on one and restored against another landed on the wrong display or at the wrong size.
//! Moving and resizing only update the geometry in memory; it is written shortly after the window
//! settles, and at once when it closes.
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{LogicalPosition, LogicalSize, WebviewWindow, Window};

#[derive(Default, Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Geometry {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    maximized: bool,
    fullscreen: bool,
    /// Files from before 1.0.1 hold physical pixels at the window's scale at the time.
    #[serde(default)]
    logical: bool,
}

/// A display's area, in logical points.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Area {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

const MIN_WIDTH: f64 = 720.0;
const MIN_HEIGHT: f64 = 480.0;
/// How long the window must stay still before its place is written.
const SETTLE: Duration = Duration::from_millis(500);

fn path() -> Option<std::path::PathBuf> {
    mosaic_core::settings::app_support_dir().map(|p| p.join("window.json"))
}

fn read() -> Option<Geometry> {
    std::fs::read(path()?)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
}

/// Where a saved window goes: on the display that holds its top-left corner (or the first one, if
/// that display is gone), at least the minimum size, and entirely on that display.
fn place(saved: &Geometry, displays: &[Area]) -> Option<Area> {
    let display = displays
        .iter()
        .find(|d| {
            saved.x >= d.x && saved.y >= d.y && saved.x < d.x + d.width && saved.y < d.y + d.height
        })
        .or(displays.first())?;
    let width = saved.width.max(MIN_WIDTH).min(display.width);
    let height = saved.height.max(MIN_HEIGHT).min(display.height);
    Some(Area {
        x: saved
            .x
            .max(display.x)
            .min(display.x + display.width - width),
        y: saved
            .y
            .max(display.y)
            .min(display.y + display.height - height),
        width,
        height,
    })
}

pub fn restore(window: &WebviewWindow) {
    let Some(mut saved) = read() else {
        // Keep normal bounds even when the first interaction is entering fullscreen.
        save(&window.as_ref().window());
        return;
    };
    if !saved.logical {
        // An older file: read it the way it was written, at this window's scale.
        let scale = window.scale_factor().unwrap_or(1.0);
        saved.x /= scale;
        saved.y /= scale;
        saved.width /= scale;
        saved.height /= scale;
        saved.logical = true;
    }
    let displays: Vec<Area> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let scale = m.scale_factor();
            let at = m.position().to_logical::<f64>(scale);
            let size = m.size().to_logical::<f64>(scale);
            Area {
                x: at.x,
                y: at.y,
                width: size.width,
                height: size.height,
            }
        })
        .collect();
    if let Some(area) = place(&saved, &displays) {
        let _ = window.set_size(LogicalSize::new(area.width, area.height));
        let _ = window.set_position(LogicalPosition::new(area.x, area.y));
    }
    remember_normal(saved);
    if saved.maximized {
        let _ = window.maximize();
    }
    if saved.fullscreen {
        let _ = window.set_fullscreen(true);
    }
}

/// The window's geometry now, in logical points.
fn measure(window: &Window) -> Option<Geometry> {
    let scale = window.scale_factor().ok()?;
    let at = window.outer_position().ok()?.to_logical::<f64>(scale);
    let size = window.inner_size().ok()?.to_logical::<f64>(scale);
    Some(Geometry {
        x: at.x,
        y: at.y,
        width: size.width,
        height: size.height,
        maximized: window.is_maximized().unwrap_or(false),
        fullscreen: window.is_fullscreen().unwrap_or(false),
        logical: true,
    })
}

/// What is waiting to be written, and the last normal (not maximized or full screen) bounds.
#[derive(Default)]
struct Pending {
    latest: Option<Geometry>,
    normal: Option<Geometry>,
    due: Option<Instant>,
    writer: bool,
}

impl Pending {
    /// Records a new geometry; a maximized or full-screen window keeps its normal bounds.
    fn note(&mut self, mut geometry: Geometry, now: Instant) {
        if geometry.maximized || geometry.fullscreen {
            if let Some(normal) = self.normal {
                geometry = Geometry {
                    maximized: geometry.maximized,
                    fullscreen: geometry.fullscreen,
                    ..normal
                };
            }
        } else {
            self.normal = Some(geometry);
        }
        self.latest = Some(geometry);
        self.due = Some(now + SETTLE);
    }

    /// The geometry to write once the window has been still long enough; otherwise how long to wait.
    fn take_due(&mut self, now: Instant) -> Result<Option<Geometry>, Duration> {
        match self.due {
            Some(due) if now < due => Err(due - now),
            Some(_) => {
                self.due = None;
                Ok(self.latest)
            }
            None => Ok(None),
        }
    }
}

static PENDING: Mutex<Pending> = Mutex::new(Pending {
    latest: None,
    normal: None,
    due: None,
    writer: false,
});

fn remember_normal(saved: Geometry) {
    let mut pending = PENDING.lock().expect("window state lock");
    pending.normal = Some(Geometry {
        maximized: false,
        fullscreen: false,
        ..saved
    });
}

/// Moving or resizing: remembers the geometry and writes it once the window settles, off the main
/// thread.
pub fn changed(window: &Window) {
    let Some(geometry) = measure(window) else {
        return;
    };
    let mut pending = PENDING.lock().expect("window state lock");
    pending.note(geometry, Instant::now());
    if pending.writer {
        return;
    }
    pending.writer = true;
    drop(pending);
    std::thread::spawn(|| {
        loop {
            let mut pending = PENDING.lock().expect("window state lock");
            match pending.take_due(Instant::now()) {
                Err(wait) => {
                    drop(pending);
                    std::thread::sleep(wait);
                }
                Ok(geometry) => {
                    pending.writer = false;
                    drop(pending);
                    if let Some(geometry) = geometry {
                        write(&geometry);
                    }
                    return;
                }
            }
        }
    });
}

/// Closing (or the first launch): writes the geometry now.
pub fn save(window: &Window) {
    let Some(geometry) = measure(window) else {
        return;
    };
    let geometry = {
        let mut pending = PENDING.lock().expect("window state lock");
        pending.note(geometry, Instant::now());
        pending.due = None;
        pending.latest
    };
    if let Some(geometry) = geometry {
        write(&geometry);
    }
}

/// On exit: writes a geometry still waiting for the window to settle (the process ends before the
/// writer would).
pub fn flush() {
    let geometry = {
        let mut pending = PENDING.lock().expect("window state lock");
        pending.due.take().and(pending.latest)
    };
    if let Some(geometry) = geometry {
        write(&geometry);
    }
}

/// One write at a time: the settle writer and a close or exit share the temporary file.
static WRITING: Mutex<()> = Mutex::new(());

fn write(geometry: &Geometry) {
    let Some(path) = path() else {
        return;
    };
    let _writing = WRITING.lock().expect("window state write lock");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec(geometry) {
        let temp = path.with_extension("json.tmp");
        if std::fs::write(&temp, bytes).is_ok() {
            let _ = std::fs::rename(temp, path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geometry(x: f64, y: f64, width: f64, height: f64) -> Geometry {
        Geometry {
            x,
            y,
            width,
            height,
            logical: true,
            ..Default::default()
        }
    }

    /// A MacBook (Retina, 1512×982 points) with a 1x 1920×1080 display to its right.
    const BUILT_IN: Area = Area {
        x: 0.0,
        y: 0.0,
        width: 1512.0,
        height: 982.0,
    };
    const EXTERNAL: Area = Area {
        x: 1512.0,
        y: 0.0,
        width: 1920.0,
        height: 1080.0,
    };

    #[test]
    fn a_window_on_the_external_display_comes_back_there_at_its_size() {
        // Before, physical values from one scale were read at another: this window came back on
        // the built-in display at 720×480.
        let saved = geometry(1700.0, 100.0, 1280.0, 820.0);
        assert_eq!(
            place(&saved, &[BUILT_IN, EXTERNAL]),
            Some(Area {
                x: 1700.0,
                y: 100.0,
                width: 1280.0,
                height: 820.0
            })
        );
    }

    #[test]
    fn a_window_stays_entirely_on_its_display_and_keeps_the_minimum_size() {
        let wide = geometry(1000.0, 500.0, 1400.0, 900.0);
        let placed = place(&wide, &[BUILT_IN, EXTERNAL]).unwrap();
        assert_eq!((placed.width, placed.height), (1400.0, 900.0));
        assert!(placed.x + placed.width <= BUILT_IN.width);
        assert!(placed.y + placed.height <= BUILT_IN.height);
        let tiny = geometry(10.0, 10.0, 100.0, 100.0);
        let placed = place(&tiny, &[BUILT_IN]).unwrap();
        assert_eq!((placed.width, placed.height), (MIN_WIDTH, MIN_HEIGHT));
    }

    #[test]
    fn a_window_on_a_removed_display_moves_to_the_first_one() {
        let saved = geometry(2500.0, 200.0, 1280.0, 820.0);
        let placed = place(&saved, &[BUILT_IN]).unwrap();
        assert!(placed.x >= 0.0 && placed.x + placed.width <= BUILT_IN.width);
        assert_eq!(place(&saved, &[]), None);
    }

    #[test]
    fn files_from_older_versions_still_load() {
        let old: Geometry = serde_json::from_str(
            r#"{"x":100,"y":50,"width":2560,"height":1640,"maximized":false,"fullscreen":false}"#,
        )
        .unwrap();
        assert!(!old.logical);
        assert_eq!(old.width, 2560.0);
        let new: Geometry = serde_json::from_str(
            &serde_json::to_string(&geometry(1.5, 2.0, 800.0, 600.0)).unwrap(),
        )
        .unwrap();
        assert!(new.logical);
    }

    #[test]
    fn moving_writes_once_after_the_window_settles() {
        let start = Instant::now();
        let mut pending = Pending::default();
        // A drag: many events in quick succession.
        for i in 0..50 {
            let at = start + Duration::from_millis(i * 10);
            pending.note(geometry(i as f64, 0.0, 800.0, 600.0), at);
            assert!(pending.take_due(at).is_err(), "nothing is written mid-drag");
        }
        let last = start + Duration::from_millis(490);
        assert_eq!(
            pending.take_due(last + SETTLE),
            Ok(Some(geometry(49.0, 0.0, 800.0, 600.0)))
        );
        assert_eq!(pending.take_due(last + SETTLE * 2), Ok(None));
    }

    #[test]
    fn maximizing_keeps_the_normal_bounds() {
        let now = Instant::now();
        let mut pending = Pending::default();
        pending.note(geometry(10.0, 20.0, 800.0, 600.0), now);
        let mut maximized = geometry(0.0, 0.0, 1512.0, 982.0);
        maximized.maximized = true;
        pending.note(maximized, now);
        let kept = pending.latest.unwrap();
        assert_eq!((kept.x, kept.width), (10.0, 800.0));
        assert!(kept.maximized);
    }
}
