#[cfg(not(target_os = "windows"))]
use std::fs;
#[cfg(not(target_os = "windows"))]
use std::path::PathBuf;
#[cfg(not(target_os = "windows"))]
use std::process::Command;
#[cfg(not(target_os = "windows"))]
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(not(target_os = "windows"))]
fn next_capture_path() -> PathBuf {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    std::env::temp_dir().join(format!("coreblow-capture-{millis}.png"))
}

/// Capture the active screen to a temporary PNG file and return its path.
///
/// - macOS: uses `/usr/sbin/screencapture -x <tmp.png>` with actionable TCC Screen Recording guidance.
/// - Linux: tries `grim` (Wayland), `gnome-screenshot`, then `scrot`.
/// - Windows: returns a descriptive PoC message.
pub fn capture_active_screen() -> Result<String, String> {
    #[cfg(not(target_os = "windows"))]
    let capture_path = next_capture_path();

    #[cfg(target_os = "macos")]
    {
        let output = Command::new("/usr/sbin/screencapture")
            .arg("-x")
            .arg(&capture_path)
            .output()
            .map_err(|e| format!("Failed to invoke /usr/sbin/screencapture: {e}"))?;

        let file_ok = fs::metadata(&capture_path)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false);

        if output.status.success() && file_ok {
            return Ok(capture_path.to_string_lossy().into_owned());
        }

        let _ = fs::remove_file(&capture_path);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let detail = if stderr.is_empty() {
            "macOS denied screen capture or produced an empty image".to_string()
        } else {
            stderr
        };
        Err(format!(
            "Screen capture failed ({detail}). Grant Screen Recording permission to CoreBlow in System Settings > Privacy & Security > Screen & System Audio Recording, then restart CoreBlow."
        ))
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let attempts: [(&str, Option<&str>); 3] = [
            ("grim", None),
            ("gnome-screenshot", Some("-f")),
            ("scrot", None),
        ];

        let mut errors = Vec::new();
        for (tool, flag) in attempts {
            let mut cmd = Command::new(tool);
            if let Some(arg_flag) = flag {
                cmd.arg(arg_flag);
            }
            match cmd.arg(&capture_path).output() {
                Ok(out) if out.status.success() => {
                    if fs::metadata(&capture_path)
                        .map(|m| m.len() > 0)
                        .unwrap_or(false)
                    {
                        return Ok(capture_path.to_string_lossy().into_owned());
                    }
                    errors.push(format!("{tool}: produced empty file"));
                }
                Ok(out) => {
                    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    errors.push(format!("{tool}: {msg}"));
                }
                Err(e) => {
                    errors.push(format!("{tool}: {e}"));
                }
            }
            let _ = fs::remove_file(&capture_path);
        }

        Err(format!(
            "Screen capture unavailable on Linux (install `grim` for Wayland, or `gnome-screenshot`/`scrot` for X11). Details: {}",
            errors.join("; ")
        ))
    }

    #[cfg(target_os = "windows")]
    {
        Err("Screen capture is not yet implemented in the Windows Tauri 2.0 PoC; Windows Graphics Capture integration is planned for Phase 2B.".to_string())
    }
}
