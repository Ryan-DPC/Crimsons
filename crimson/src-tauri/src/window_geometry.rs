//! Persists and restores the main window geometry while guaranteeing that the
//! window always reopens on a connected monitor with a usable size.
//!
//! Windows reports a minimized window at (-32000, -32000) with a near-zero
//! size. Persisting those values (or the bounds of a monitor that has since
//! been unplugged) used to make the window reopen invisible or unusable.

use lcu_commands::storage::{self, AppData};
use tauri::{Manager, Monitor, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow, Window};

/// Default logical size, must match `tauri.conf.json`.
const DEFAULT_WIDTH: f64 = 1200.0;
const DEFAULT_HEIGHT: f64 = 800.0;

/// Minimum logical size, must match `tauri.conf.json`.
const MIN_WIDTH: f64 = 800.0;
const MIN_HEIGHT: f64 = 600.0;

/// Minimum number of physical pixels of the custom title bar that must stay
/// on a monitor so the user can still grab and move the window.
const MIN_VISIBLE_PIXELS: i64 = 120;

/// Coordinate Windows assigns to minimized windows.
const MINIMIZED_SENTINEL: i32 = -32000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorArea {
    pub bounds: Rect,
    pub scale_factor: f64,
}

impl From<&Monitor> for MonitorArea {
    fn from(monitor: &Monitor) -> Self {
        let position = monitor.position();
        let size = monitor.size();
        Self {
            bounds: Rect {
                x: position.x,
                y: position.y,
                width: size.width,
                height: size.height,
            },
            scale_factor: monitor.scale_factor(),
        }
    }
}

/// Returns true when the reported position/size is an artifact of a
/// minimized window and must never be persisted.
pub fn is_transient_position(x: i32, y: i32) -> bool {
    x <= MINIMIZED_SENTINEL || y <= MINIMIZED_SENTINEL
}

/// Returns true when the window's title bar is reachable on the monitor and
/// the window is at least the configured minimum size for that monitor's DPI.
pub fn is_usable_on(window: &Rect, monitor: &MonitorArea) -> bool {
    let min_width = (MIN_WIDTH * monitor.scale_factor).round() as u32;
    let min_height = (MIN_HEIGHT * monitor.scale_factor).round() as u32;
    if window.width < min_width || window.height < min_height {
        return false;
    }

    let m = &monitor.bounds;
    let monitor_left = i64::from(m.x);
    let monitor_right = monitor_left + i64::from(m.width);
    let monitor_top = i64::from(m.y);
    let monitor_bottom = monitor_top + i64::from(m.height);

    let window_left = i64::from(window.x);
    let window_right = window_left + i64::from(window.width);
    let window_top = i64::from(window.y);

    let horizontal_overlap = window_right.min(monitor_right) - window_left.max(monitor_left);
    let title_bar_on_screen =
        window_top >= monitor_top && window_top <= monitor_bottom - MIN_VISIBLE_PIXELS;

    horizontal_overlap >= MIN_VISIBLE_PIXELS && title_bar_on_screen
}

/// Finds the first monitor on which the window rectangle is usable.
pub fn find_usable_monitor<'a>(window: &Rect, monitors: &'a [MonitorArea]) -> Option<&'a MonitorArea> {
    monitors.iter().find(|monitor| is_usable_on(window, monitor))
}

fn saved_rect(data: &AppData) -> Option<Rect> {
    match (data.window_x, data.window_y, data.window_width, data.window_height) {
        (Some(x), Some(y), Some(width), Some(height)) => Some(Rect { x, y, width, height }),
        _ => None,
    }
}

fn monitor_areas<R: Runtime>(window: &WebviewWindow<R>) -> Vec<MonitorArea> {
    window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(MonitorArea::from)
        .collect()
}

fn current_rect<R: Runtime>(window: &WebviewWindow<R>) -> Option<Rect> {
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some(Rect {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    })
}

/// Resets the window to its default size, centered on the current monitor.
pub fn reset_geometry<R: Runtime>(window: &WebviewWindow<R>) {
    let _ = window.unmaximize();
    let _ = window.set_size(tauri::LogicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
    let _ = window.center();
}

/// Applies the persisted geometry at startup, or falls back to the default
/// centered geometry when the saved bounds are missing or unusable.
pub fn restore_geometry<R: Runtime>(window: &WebviewWindow<R>, data: &AppData) {
    let monitors = monitor_areas(window);
    match saved_rect(data) {
        Some(rect) if find_usable_monitor(&rect, &monitors).is_some() => {
            let _ = window.set_size(PhysicalSize::new(rect.width, rect.height));
            let _ = window.set_position(PhysicalPosition::new(rect.x, rect.y));
        }
        _ => reset_geometry(window),
    }
}

/// Brings the window back on screen with a usable size. Called whenever the
/// user explicitly asks to show the window (tray, second instance launch).
pub fn ensure_on_screen<R: Runtime>(window: &WebviewWindow<R>) {
    if window.is_minimized().unwrap_or(false) || window.is_maximized().unwrap_or(false) {
        return;
    }
    let monitors = monitor_areas(window);
    let usable = current_rect(window)
        .map(|rect| find_usable_monitor(&rect, &monitors).is_some())
        .unwrap_or(false);
    if !usable {
        reset_geometry(window);
    }
}

/// Shows, restores and focuses the main window, repairing its geometry if needed.
pub fn show_main_window<R: Runtime>(window: &WebviewWindow<R>) {
    let _ = window.unminimize();
    ensure_on_screen(window);
    let _ = window.show();
    let _ = window.set_focus();
}

fn is_normal_state(window: &Window) -> bool {
    !window.is_minimized().unwrap_or(true) && !window.is_maximized().unwrap_or(true)
}

/// Persists the window size, ignoring minimized/maximized states and
/// degenerate sizes so they can never be restored on next launch.
pub fn persist_size(window: &Window, size: &PhysicalSize<u32>) {
    if size.width == 0 || size.height == 0 || !is_normal_state(window) {
        return;
    }
    let handle = window.app_handle();
    let mut data = storage::load_data(handle);
    data.window_width = Some(size.width);
    data.window_height = Some(size.height);
    storage::save_data(handle, &data);
}

/// Persists the window position, ignoring minimized/maximized states and the
/// Windows off-screen sentinel used for minimized windows.
pub fn persist_position(window: &Window, position: &PhysicalPosition<i32>) {
    if is_transient_position(position.x, position.y) || !is_normal_state(window) {
        return;
    }
    let handle = window.app_handle();
    let mut data = storage::load_data(handle);
    data.window_x = Some(position.x);
    data.window_y = Some(position.y);
    storage::save_data(handle, &data);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(x: i32, y: i32, width: u32, height: u32, scale_factor: f64) -> MonitorArea {
        MonitorArea {
            bounds: Rect { x, y, width, height },
            scale_factor,
        }
    }

    fn rect(x: i32, y: i32, width: u32, height: u32) -> Rect {
        Rect { x, y, width, height }
    }

    #[test]
    fn accepts_window_fully_on_primary_monitor() {
        let monitors = [monitor(0, 0, 1920, 1080, 1.0)];
        assert!(find_usable_monitor(&rect(100, 100, 1200, 800), &monitors).is_some());
    }

    #[test]
    fn rejects_minimized_sentinel_geometry() {
        let monitors = [monitor(0, 0, 1920, 1080, 1.0)];
        assert!(find_usable_monitor(&rect(-32000, -32000, 160, 28), &monitors).is_none());
        assert!(is_transient_position(-32000, -32000));
    }

    #[test]
    fn rejects_window_below_minimum_size() {
        let monitors = [monitor(0, 0, 1920, 1080, 1.0)];
        assert!(find_usable_monitor(&rect(100, 100, 200, 120), &monitors).is_none());
    }

    #[test]
    fn minimum_size_scales_with_dpi() {
        let monitors = [monitor(0, 0, 3840, 2160, 1.5)];
        assert!(find_usable_monitor(&rect(0, 0, 1000, 800), &monitors).is_none());
        assert!(find_usable_monitor(&rect(0, 0, 1200, 900), &monitors).is_some());
    }

    #[test]
    fn rejects_window_on_disconnected_monitor() {
        let monitors = [monitor(0, 0, 1920, 1080, 1.0)];
        assert!(find_usable_monitor(&rect(2500, 100, 1200, 800), &monitors).is_none());
    }

    #[test]
    fn accepts_window_on_secondary_monitor_with_negative_origin() {
        let monitors = [monitor(0, 0, 1920, 1080, 1.0), monitor(-2560, -200, 2560, 1440, 1.0)];
        assert!(find_usable_monitor(&rect(-2000, 0, 1200, 800), &monitors).is_some());
    }

    #[test]
    fn rejects_window_with_title_bar_above_screen() {
        let monitors = [monitor(0, 0, 1920, 1080, 1.0)];
        assert!(find_usable_monitor(&rect(100, -400, 1200, 800), &monitors).is_none());
    }

    #[test]
    fn rejects_window_barely_overlapping_screen_edge() {
        let monitors = [monitor(0, 0, 1920, 1080, 1.0)];
        assert!(find_usable_monitor(&rect(1880, 100, 1200, 800), &monitors).is_none());
    }
}
