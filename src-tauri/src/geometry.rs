use serde::{Deserialize, Serialize};
use std::{fs, path::Path, sync::Mutex};
use tauri::{utils::config::WindowConfig, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Bounds {
    x: i32,
    y: i32,
    width: f64,
    height: f64,
    maximized: bool,
}

#[derive(Default)]
pub struct WindowGeometry {
    normal: Mutex<Option<Bounds>>,
}

impl WindowGeometry {
    pub fn capture(&self, window: &WebviewWindow) {
        if !matches!(window.is_minimized(), Ok(false))
            || !matches!(window.is_maximized(), Ok(false))
            || !matches!(window.is_fullscreen(), Ok(false))
        {
            return;
        }
        if let (Ok(position), Ok(size), Ok(scale)) = (
            window.outer_position(),
            window.outer_size(),
            window.scale_factor(),
        ) {
            *self.normal.lock().unwrap() = Some(Bounds {
                x: position.x,
                y: position.y,
                width: size.width as f64 / scale,
                height: size.height as f64 / scale,
                maximized: false,
            });
        }
    }

    // Keep normal bounds in memory during moves and write once on approved shutdown.
    pub fn save(&self, window: &WebviewWindow, dir: &Path) {
        self.capture(window);
        let Some(mut bounds) = *self.normal.lock().unwrap() else {
            return;
        };
        bounds.maximized = window.is_maximized().unwrap_or(false) && !window.is_fullscreen().unwrap_or(false);
        if let Ok(bytes) = serde_json::to_vec(&bounds) {
            let result = fs::create_dir_all(dir).and_then(|_| fs::write(dir.join("window.json"), bytes));
            if let Err(error) = result {
                eprintln!("Could not save window bounds: {}", error.kind());
            }
        }
    }

    pub fn restore(
        &self,
        window: &WebviewWindow,
        dir: &Path,
        config: &WindowConfig,
    ) -> tauri::Result<()> {
        let min = (config.min_width.unwrap_or(900.0), config.min_height.unwrap_or(650.0));
        let scale = window.scale_factor()?;
        let inner = window.inner_size()?;
        let outer = window.outer_size()?;
        let frame = (
            outer.width.saturating_sub(inner.width),
            outer.height.saturating_sub(inner.height),
        );
        let inside = |width: f64, height: f64| {
            PhysicalSize::new(
                ((width * scale).round() as u32).saturating_sub(frame.0),
                ((height * scale).round() as u32).saturating_sub(frame.1),
            )
        };
        window.set_min_size(Some(inside(min.0, min.1)))?;
        window.set_size(inside(config.width, config.height))?;
        let saved = fs::read(dir.join("window.json")).ok()
            .and_then(|bytes| serde_json::from_slice::<Bounds>(&bytes).ok());
        let Some(bounds) = saved.filter(|b| {
            b.width >= min.0 && b.height >= min.1 && b.width <= 32768.0 && b.height <= 32768.0
        }) else {
            return Ok(());
        };
        let Ok(monitors) = window.available_monitors() else {
            return Ok(());
        };
        for monitor in monitors {
            let area = monitor.work_area();
            let left = i64::from(area.position.x);
            let top = i64::from(area.position.y);
            let right = left + i64::from(area.size.width);
            let bottom = top + i64::from(area.size.height);
            let (x, y) = (i64::from(bounds.x), i64::from(bounds.y));
            if x < left || x >= right || y < top || y >= bottom {
                continue;
            }
            let scale = monitor.scale_factor();
            if !scale.is_finite() || scale <= 0.0 {
                continue;
            }
            let width = bounds.width.min(area.size.width as f64 / scale);
            let height = bounds.height.min(area.size.height as f64 / scale);
            if width < min.0 || height < min.1 {
                continue;
            }
            let w = (width * scale).round() as i64;
            let h = (height * scale).round() as i64;
            let position = PhysicalPosition::new(x.min(right - w) as i32, y.min(bottom - h) as i32);
            if window.set_position(position).is_err() {
                break;
            }
            window.set_size(PhysicalSize::new(
                (w as u32).saturating_sub(frame.0),
                (h as u32).saturating_sub(frame.1),
            ))?;
            self.capture(window);
            if bounds.maximized {
                let _ = window.maximize();
            }
            break;
        }
        Ok(())
    }
}
