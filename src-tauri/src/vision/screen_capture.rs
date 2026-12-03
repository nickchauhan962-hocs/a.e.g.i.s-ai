use crate::guardrail::allowlist::AllowlistConfig;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, RgbaImage};
use std::io::Cursor;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureMode {
    PrimaryMonitor,
    ActiveWindow,
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub base64_jpeg: String,
    pub window_title: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone)]
pub enum VisionError {
    DisabledByPolicy,
    BlockedSensitiveWindow(String),
    CaptureFailed(String),
}

impl std::fmt::Display for VisionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            VisionError::DisabledByPolicy => {
                write!(f, "VISION_DISABLED_BY_POLICY: Optical capture is locked.")
            }
            VisionError::BlockedSensitiveWindow(title) => write!(
                f,
                "VISION_BLOCKED_SENSITIVE_WINDOW: Foreground window '{}' matched privacy denylist.",
                title
            ),
            VisionError::CaptureFailed(reason) => write!(f, "VISION_CAPTURE_FAILED: {}", reason),
        }
    }
}

#[cfg(windows)]
pub fn get_foreground_window_title() -> String {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW};
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return "UNKNOWN_WINDOW".to_string();
        }
        let mut buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, &mut buf);
        if len <= 0 {
            return "DESKTOP_WORKSPACE".to_string();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }
}

#[cfg(not(windows))]
pub fn get_foreground_window_title() -> String {
    "NON_WINDOWS_DISPLAY".to_string()
}

pub fn check_sensitive_window(title: &str, allowlist: &AllowlistConfig) -> Option<String> {
    let lower = title.to_lowercase();
    for blocked in &allowlist.vision_blocked_titles {
        let needle = blocked.trim().to_lowercase();
        if !needle.is_empty() && lower.contains(&needle) {
            return Some(blocked.clone());
        }
    }
    None
}

/// Captures the primary monitor or active window strictly in RAM, downscales to max 1600px width,
/// and encodes to JPEG (quality 80) + Base64.
pub fn capture_screen_guarded(
    target_mode: CaptureMode,
    allowlist: &AllowlistConfig,
) -> Result<CapturedFrame, VisionError> {
    if !allowlist.vision_enabled {
        return Err(VisionError::DisabledByPolicy);
    }

    let window_title = get_foreground_window_title();
    if check_sensitive_window(&window_title, allowlist).is_some() {
        return Err(VisionError::BlockedSensitiveWindow(window_title));
    }

    let raw_rgba = capture_rgba_buffer(target_mode, &window_title)?;
    let (orig_w, orig_h) = (raw_rgba.width(), raw_rgba.height());
    let mut dyn_img = DynamicImage::ImageRgba8(raw_rgba);

    if orig_w > 1600 {
        let new_h = ((orig_h as u64 * 1600) / orig_w as u64).max(1) as u32;
        dyn_img = dyn_img.resize_exact(1600, new_h, FilterType::Triangle);
    }

    let final_w = dyn_img.width();
    let final_h = dyn_img.height();
    let rgb_img = dyn_img.to_rgb8();

    let mut jpeg_bytes: Vec<u8> = Vec::with_capacity(256 * 1024);
    {
        let mut cursor = Cursor::new(&mut jpeg_bytes);
        let mut encoder = JpegEncoder::new_with_quality(&mut cursor, 80);
        encoder
            .encode_image(&rgb_img)
            .map_err(|e| VisionError::CaptureFailed(format!("JPEG encode error: {}", e)))?;
    }

    let base64_jpeg = STANDARD.encode(&jpeg_bytes);

    Ok(CapturedFrame {
        base64_jpeg,
        window_title,
        width: final_w,
        height: final_h,
    })
}

fn capture_rgba_buffer(target_mode: CaptureMode, fg_title: &str) -> Result<RgbaImage, VisionError> {
    if target_mode == CaptureMode::ActiveWindow {
        if let Ok(windows) = xcap::Window::all() {
            if let Some(win) = windows.into_iter().find(|w| w.title() == fg_title && !w.is_minimized()) {
                if let Ok(img) = win.capture_image() {
                    return Ok(img);
                }
            }
        }
    }

    let monitors = xcap::Monitor::all()
        .map_err(|e| VisionError::CaptureFailed(format!("Monitor enumeration failed: {}", e)))?;

    let primary = monitors
        .iter()
        .find(|m| m.is_primary())
        .or_else(|| monitors.first())
        .ok_or_else(|| VisionError::CaptureFailed("No display monitor found".to_string()))?;

    primary
        .capture_image()
        .map_err(|e| VisionError::CaptureFailed(format!("Monitor capture failed: {}", e)))
}
