use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::vault::home_dir;

const EXEC_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_OUTPUT_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub shell: String,
    pub cwd: String,
    pub username: String,
    pub hostname: String,
    pub platform: String,
}

/// Returns Electron/Node-compatible platform name (`"darwin" | "linux" | "win32"`).
pub fn node_platform() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "darwin"
    }
    #[cfg(target_os = "windows")]
    {
        "win32"
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        "linux"
    }
}

/// Locate the CoreBlow project root (where `coreblow.mjs` or `pnpm-workspace.yaml` resides).
pub fn find_project_root() -> PathBuf {
    let start = std::env::current_dir()
        .ok()
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(Path::to_path_buf))
        })
        .or_else(home_dir)
        .unwrap_or_else(|| PathBuf::from("."));

    let mut curr = start.clone();
    for _ in 0..8 {
        if curr.join("coreblow.mjs").exists() || curr.join("pnpm-workspace.yaml").exists() {
            return curr;
        }
        match curr.parent() {
            Some(parent) if parent != curr => curr = parent.to_path_buf(),
            _ => break,
        }
    }
    start
}

pub fn get_default_shell() -> String {
    #[cfg(windows)]
    {
        "powershell.exe".to_string()
    }
    #[cfg(not(windows))]
    {
        if let Ok(shell) = std::env::var("SHELL") {
            let trimmed = shell.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        #[cfg(target_os = "macos")]
        {
            "/bin/zsh".to_string()
        }
        #[cfg(not(target_os = "macos"))]
        {
            "/bin/bash".to_string()
        }
    }
}

pub fn build_augmented_env() -> HashMap<String, String> {
    let mut env: HashMap<String, String> = std::env::vars().collect();
    let home = home_dir().unwrap_or_else(|| PathBuf::from("."));

    #[cfg(windows)]
    let extra_paths: Vec<PathBuf> = {
        let appdata = std::env::var("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home.join("AppData").join("Roaming"));
        vec![
            appdata.join("npm"),
            home.join(".local").join("bin"),
            home.join(".cargo").join("bin"),
            home.join(".bun").join("bin"),
        ]
    };

    #[cfg(not(windows))]
    let extra_paths: Vec<PathBuf> = {
        let mut paths = vec![
            home.join("Library").join("pnpm"),
            home.join(".local").join("share").join("pnpm"),
            home.join(".local").join("bin"),
            home.join(".cargo").join("bin"),
            home.join(".bun").join("bin"),
        ];
        #[cfg(target_os = "macos")]
        {
            paths.push(PathBuf::from("/opt/homebrew/bin"));
            paths.push(PathBuf::from("/opt/homebrew/sbin"));
        }
        paths.extend([
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/sbin"),
            PathBuf::from("/sbin"),
        ]);
        paths
    };

    // Match `PATH` case-insensitively so Windows's `Path` env var is preserved instead of shadowed.
    let existing_path_key = env
        .keys()
        .find(|k| k.eq_ignore_ascii_case("PATH"))
        .cloned();
    let mut all_paths: Vec<PathBuf> = existing_path_key
        .as_deref()
        .and_then(|k| env.get(k))
        .map(std::env::split_paths)
        .map(|iter| iter.collect())
        .unwrap_or_default();
    all_paths.extend(extra_paths);

    if let Ok(joined) = std::env::join_paths(all_paths) {
        if let Some(path_str) = joined.to_str() {
            let key = existing_path_key.unwrap_or_else(|| "PATH".to_string());
            env.insert(key, path_str.to_string());
        }
    }

    env.insert("TERM".to_string(), "xterm-256color".to_string());
    env.insert("COLORTERM".to_string(), "truecolor".to_string());
    env
}

fn is_valid_directory(candidate: Option<&str>) -> Option<PathBuf> {
    let trimmed = candidate?.trim();
    if trimmed.is_empty() || trimmed.contains(".asar") {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if path.is_dir() {
        Some(path)
    } else {
        None
    }
}

/// Resolves a verified existing directory path for terminal commands,
/// matching `apps/desktop/electron/terminal-launcher.ts` 1:1.
pub fn resolve_external_terminal_cwd(
    cwd: Option<&str>,
    fallback_dir: Option<&Path>,
    home: &Path,
) -> PathBuf {
    if let Some(dir) = is_valid_directory(cwd) {
        return dir;
    }
    if let Some(fb) = fallback_dir {
        if let Some(dir) = is_valid_directory(fb.to_str()) {
            return dir;
        }
    }
    home.to_path_buf()
}

fn read_capped<R: Read + Send + 'static>(mut reader: R) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let remaining = MAX_OUTPUT_BYTES.saturating_sub(buf.len());
                    if remaining > 0 {
                        buf.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                }
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    })
}

pub fn exec_command(command: &str, cwd: Option<&str>) -> TerminalExecResult {
    let home = home_dir().unwrap_or_else(|| PathBuf::from("."));
    let project_root = find_project_root();
    let target_cwd = resolve_external_terminal_cwd(cwd, Some(&project_root), &home);
    let shell_path = get_default_shell();
    let env = build_augmented_env();

    let mut cmd = Command::new(&shell_path);
    #[cfg(windows)]
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", command]);
    #[cfg(not(windows))]
    cmd.args(["-c", command]);

    cmd.current_dir(&target_cwd)
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return TerminalExecResult {
                stdout: String::new(),
                stderr: format!("Failed to spawn shell `{shell_path}`: {err}"),
                exit_code: 1,
            };
        }
    };

    let stdout_handle = child.stdout.take().map(read_capped);
    let stderr_handle = child.stderr.take().map(read_capped);

    let deadline = Instant::now() + EXEC_TIMEOUT;
    let mut timed_out = false;
    let exit_code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(1),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break 124;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => break 1,
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let mut stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    if timed_out {
        if !stderr.is_empty() && !stderr.ends_with('\n') {
            stderr.push('\n');
        }
        stderr.push_str("Command timed out after 60s");
    }

    TerminalExecResult {
        stdout,
        stderr,
        exit_code,
    }
}

/// Launches the host OS external terminal in `cwd` using argument arrays (never shell interpolation).
pub fn open_external_terminal(cwd: Option<&str>) -> bool {
    let home = home_dir().unwrap_or_else(|| PathBuf::from("."));
    let project_root = find_project_root();
    let target_cwd = resolve_external_terminal_cwd(cwd, Some(&project_root), &home);

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-a", "Terminal"])
            .arg(&target_cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("powershell.exe")
            .arg("-NoExit")
            .current_dir(&target_cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .is_ok()
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let cwd_str = target_cwd.to_string_lossy().into_owned();
        let candidates: [(&str, &[&str]); 3] = [
            (
                "x-terminal-emulator",
                &["--working-directory", cwd_str.as_str()],
            ),
            ("gnome-terminal", &["--working-directory", cwd_str.as_str()]),
            ("xterm", &[]),
        ];
        for (bin, args) in candidates {
            if Command::new(bin)
                .args(args)
                .current_dir(&target_cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .is_ok()
            {
                return true;
            }
        }
        false
    }
}

fn resolve_username() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "user".to_string())
}

fn resolve_hostname() -> String {
    if let Ok(raw) = std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")) {
        let short = raw.trim().split('.').next().unwrap_or("").trim();
        if !short.is_empty() {
            return short.to_string();
        }
    }
    if let Ok(output) = Command::new("hostname").output() {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            let short = text.trim().split('.').next().unwrap_or("").trim();
            if !short.is_empty() {
                return short.to_string();
            }
        }
    }
    "localhost".to_string()
}

pub fn get_terminal_info(cwd: Option<&str>) -> TerminalInfo {
    let home = home_dir().unwrap_or_else(|| PathBuf::from("."));
    let project_root = find_project_root();
    let target_cwd = resolve_external_terminal_cwd(cwd, Some(&project_root), &home);

    TerminalInfo {
        shell: get_default_shell(),
        cwd: target_cwd.to_string_lossy().into_owned(),
        username: resolve_username(),
        hostname: resolve_hostname(),
        platform: node_platform().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("coreblow-tauri-term-test-{label}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_cwd_and_rejects_asar_or_files() {
        let root = unique_temp_dir("cwd");
        let valid_dir = root.join("project");
        let fallback_dir = root.join("fallback");
        let home_dir_path = root.join("home");
        let file_path = root.join("not-a-dir.txt");

        fs::create_dir_all(&valid_dir).unwrap();
        fs::create_dir_all(&fallback_dir).unwrap();
        fs::create_dir_all(&home_dir_path).unwrap();
        fs::write(&file_path, "hello").unwrap();

        assert_eq!(
            resolve_external_terminal_cwd(
                valid_dir.to_str(),
                Some(&fallback_dir),
                &home_dir_path
            ),
            valid_dir
        );

        // .asar path is rejected -> falls back to fallback_dir
        let asar_dir = root.join("app.asar").join("inner");
        fs::create_dir_all(&asar_dir).unwrap();
        assert_eq!(
            resolve_external_terminal_cwd(asar_dir.to_str(), Some(&fallback_dir), &home_dir_path),
            fallback_dir
        );

        // Regular file is rejected -> falls back to fallback_dir
        assert_eq!(
            resolve_external_terminal_cwd(
                file_path.to_str(),
                Some(&fallback_dir),
                &home_dir_path
            ),
            fallback_dir
        );

        // Missing cwd and missing fallback -> falls back to home
        let missing = root.join("does-not-exist");
        assert_eq!(
            resolve_external_terminal_cwd(missing.to_str(), Some(&missing), &home_dir_path),
            home_dir_path
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn exec_command_captures_stdout_stderr_and_exit_code() {
        let dir = unique_temp_dir("exec");
        let ok_res = exec_command("echo coreblow-tauri-ok", dir.to_str());
        assert_eq!(ok_res.exit_code, 0);
        assert!(ok_res.stdout.contains("coreblow-tauri-ok"));

        #[cfg(windows)]
        let err_cmd = "[Console]::Error.WriteLine('boom'); exit 7";
        #[cfg(not(windows))]
        let err_cmd = "echo boom >&2; exit 7";

        let err_res = exec_command(err_cmd, dir.to_str());
        assert_eq!(err_res.exit_code, 7);
        assert!(err_res.stderr.contains("boom"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn get_terminal_info_populates_fields() {
        let dir = unique_temp_dir("info");
        let info = get_terminal_info(dir.to_str());
        assert!(!info.shell.is_empty());
        assert_eq!(PathBuf::from(&info.cwd), dir);
        assert!(!info.username.is_empty());
        assert!(!info.hostname.is_empty());
        assert!(matches!(
            info.platform.as_str(),
            "darwin" | "linux" | "win32"
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
