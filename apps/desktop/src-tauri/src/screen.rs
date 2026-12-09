use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(not(target_os = "windows"))]
use std::fs;
#[cfg(not(target_os = "windows"))]
use std::process::Command;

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
        let path_str = capture_path.to_string_lossy().into_owned();
        let attempts: [(&str, Vec<&str>); 3] = [
            ("grim", vec![&path_str]),
            ("gnome-screenshot", vec!["-f", &path_str]),
            ("scrot", vec![&path_str]),
        ];

        let mut errors = Vec::new();
        for (tool, args) in attempts {
            match Command::new(tool).args(args).output() {
                Ok(out) if out.status.success() => {
                    if fs::metadata(&capture_path)
                        .map(|m| m.len() > 0)
                        .unwrap_or(false)
                    {
                        return Ok(path_str);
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
        let _ = capture_path;
        Err("Screen capture is not yet implemented in the Windows Tauri 2.0 PoC; Windows Graphics Capture integration is planned for Phase 2B.".to_string())
    }
}
