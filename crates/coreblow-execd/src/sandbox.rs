#[cfg(any(target_os = "macos", target_os = "linux", test))]
use std::collections::HashSet;
#[cfg(any(target_os = "macos", target_os = "linux", test))]
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::protocol::{
    write_frame, ControlResponse, ExecRequest, Frame, FrameType, ProtocolError, SandboxEngine,
};

/// Default protected paths denied write access even when inside a writable directory.
/// Mirrors `DEFAULT_PROTECTED_PATHS` in `src/security/os-sandbox.ts`.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub const DEFAULT_PROTECTED_PATHS: &[&str] = &[
    ".coreblow",
    ".git/hooks",
    ".git/config",
    ".zshrc",
    ".bashrc",
    ".bash_profile",
    ".profile",
    ".coreblow/.env",
];

/// Sensitive credential locations optionally blocked from read access when
/// `denyReadCredentials` is enabled.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
const DEFAULT_CREDENTIAL_READ_DENY_SUBPATHS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".coreblow/credentials",
    ".coreblow/.env",
];

/// Developer toolchain cache subdirectories allowed writes when
/// `allowToolchainCaches` is enabled. Mirrors `getToolchainCacheDirs`.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
const TOOLCHAIN_CACHE_SUBDIRS: &[&str] = &[
    ".npm",
    ".pnpm-store",
    ".local/share/pnpm",
    ".bun",
    ".cargo",
    ".cache",
    "Library/Caches",
    "Library/pnpm",
];

const STREAM_CHUNK_SIZE: usize = 64 * 1024;

#[cfg(target_os = "macos")]
const SEATBELT_BIN: &str = "/usr/bin/sandbox-exec";

#[cfg(target_os = "linux")]
const BWRAP_CANDIDATES: &[&str] = &["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];

struct OutputBudget {
    written: usize,
    truncated: bool,
}

struct PreparedCommand {
    command: Command,
    sandboxed: bool,
    engine: SandboxEngine,
    fallback_reason: Option<String>,
}

/// Returns the Node-compatible platform identifier (`darwin`, `linux`, `windows`).
pub fn platform_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "darwin"
    }
    #[cfg(target_os = "linux")]
    {
        "linux"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        std::env::consts::OS
    }
}

/// Probes host OS sandbox capabilities and returns a `probe_result` response.
pub fn probe_sandbox() -> ControlResponse {
    let version = env!("CARGO_PKG_VERSION").to_string();
    let platform = platform_name().to_string();

    #[cfg(target_os = "macos")]
    {
        if Path::new(SEATBELT_BIN).exists() {
            ControlResponse::ProbeResult {
                ok: true,
                version,
                platform,
                engine: SandboxEngine::Seatbelt,
                sandbox_available: true,
                landlock_abi: None,
                details: format!("Apple Seatbelt ({SEATBELT_BIN}) active"),
            }
        } else {
            ControlResponse::ProbeResult {
                ok: true,
                version,
                platform,
                engine: SandboxEngine::Direct,
                sandbox_available: false,
                landlock_abi: None,
                details: format!("Apple Seatbelt binary not found at {SEATBELT_BIN}"),
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        match linux::probe_landlock_abi() {
            Ok(abi) => ControlResponse::ProbeResult {
                ok: true,
                version,
                platform,
                engine: SandboxEngine::Landlock,
                sandbox_available: true,
                landlock_abi: Some(abi),
                details: format!("Linux Landlock LSM active (ABI v{abi})"),
            },
            Err(errno) => {
                if let Some(bwrap) = linux::find_bwrap_binary() {
                    ControlResponse::ProbeResult {
                        ok: true,
                        version,
                        platform,
                        engine: SandboxEngine::Bwrap,
                        sandbox_available: true,
                        landlock_abi: None,
                        details: format!(
                            "Bubblewrap ({bwrap}) active (Landlock unavailable: errno {errno})"
                        ),
                    }
                } else {
                    ControlResponse::ProbeResult {
                        ok: true,
                        version,
                        platform,
                        engine: SandboxEngine::Direct,
                        sandbox_available: false,
                        landlock_abi: None,
                        details: format!(
                            "Landlock unavailable (errno {errno}) and bwrap not found"
                        ),
                    }
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        ControlResponse::ProbeResult {
            ok: true,
            version,
            platform,
            engine: SandboxEngine::Direct,
            sandbox_available: false,
            landlock_abi: None,
            details: "Direct Windows cmd execution (OS sandbox unavailable)".to_string(),
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        ControlResponse::ProbeResult {
            ok: true,
            version,
            platform,
            engine: SandboxEngine::Direct,
            sandbox_available: false,
            landlock_abi: None,
            details: format!("OS sandboxing not supported on {}", std::env::consts::OS),
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn resolve_path_against(raw: &str, cwd: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "~" {
        return home.map(Path::to_path_buf);
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        let stripped = rest.trim_start_matches('/');
        return home.map(|h| h.join(stripped));
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        Some(candidate.to_path_buf())
    } else {
        Some(cwd.join(candidate))
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn canonicalize_with_ancestor(path: &Path) -> Option<PathBuf> {
    if let Ok(real) = fs::canonicalize(path) {
        return Some(real);
    }

    // Walk up ancestors to resolve symlinks (e.g. /var -> /private/var on macOS)
    // even when the target leaf file or directory does not exist yet.
    let mut current = path.to_path_buf();
    let mut suffix_parts = Vec::new();
    while let Some(name) = current.file_name() {
        suffix_parts.push(name.to_os_string());
        if !current.pop() {
            break;
        }
        if current.as_os_str().is_empty() {
            break;
        }
        if let Ok(mut real_ancestor) = fs::canonicalize(&current) {
            for part in suffix_parts.into_iter().rev() {
                real_ancestor.push(part);
            }
            return Some(real_ancestor);
        }
    }
    None
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn expand_with_real_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for path in paths {
        if path.as_os_str().is_empty() {
            continue;
        }
        if seen.insert(path.clone()) {
            out.push(path.clone());
        }
        if let Some(real) = canonicalize_with_ancestor(&path) {
            if seen.insert(real.clone()) {
                out.push(real);
            }
        }
    }

    out
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn collect_allow_write_paths(cwd: &Path, req: &ExecRequest, home: Option<&Path>) -> Vec<PathBuf> {
    let mut raw = vec![cwd.to_path_buf(), std::env::temp_dir()];
    #[cfg(target_os = "macos")]
    {
        raw.push(PathBuf::from("/tmp"));
        raw.push(PathBuf::from("/private/tmp"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        raw.push(PathBuf::from("/tmp"));
    }

    if let Some(extra) = &req.allow_write_paths {
        for p in extra {
            if let Some(resolved) = resolve_path_against(p, cwd, home) {
                raw.push(resolved);
            }
        }
    }

    if req.effective_allow_toolchain_caches() {
        if let Some(h) = home {
            for sub in TOOLCHAIN_CACHE_SUBDIRS {
                raw.push(h.join(sub));
            }
        }
    }

    expand_with_real_paths(raw)
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn collect_protected_paths(cwd: &Path, req: &ExecRequest, home: Option<&Path>) -> Vec<PathBuf> {
    let mut raw = Vec::new();
    match &req.protected_paths {
        Some(custom) => {
            for p in custom {
                if let Some(resolved) = resolve_path_against(p, cwd, home) {
                    raw.push(resolved);
                }
            }
        }
        None => {
            for p in DEFAULT_PROTECTED_PATHS {
                if let Some(resolved) = resolve_path_against(p, cwd, home) {
                    raw.push(resolved);
                }
            }
        }
    }
    expand_with_real_paths(raw)
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn collect_credential_paths(home: Option<&Path>) -> Vec<PathBuf> {
    let Some(h) = home else {
        return Vec::new();
    };
    let raw = DEFAULT_CREDENTIAL_READ_DENY_SUBPATHS
        .iter()
        .map(|sub| h.join(sub))
        .collect();
    expand_with_real_paths(raw)
}

#[cfg(any(target_os = "macos", test))]
fn escape_seatbelt_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\r' | '\n' | '\0' => {}
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            other => out.push(other),
        }
    }
    out
}

/// Generates an Apple Seatbelt (SBPL) profile matching `src/security/os-sandbox.ts`.
#[cfg(any(target_os = "macos", test))]
pub fn generate_seatbelt_profile(cwd: &Path, req: &ExecRequest) -> String {
    let home = home_dir();
    let allow_write = collect_allow_write_paths(cwd, req, home.as_deref());
    let protected = collect_protected_paths(cwd, req, home.as_deref());

    let mut lines = vec![
        "(version 1)".to_string(),
        "(debug deny)".to_string(),
        "(allow default)".to_string(),
    ];

    if req.effective_deny_read_credentials() {
        for cred in collect_credential_paths(home.as_deref()) {
            let escaped = escape_seatbelt_string(&cred.to_string_lossy());
            lines.push(format!("(deny file-read* (subpath \"{escaped}\"))"));
        }
    }

    lines.push("(deny file-write*)".to_string());
    lines.push("(allow file-write* (literal \"/dev/null\"))".to_string());
    lines.push("(allow file-write* (literal \"/dev/zero\"))".to_string());

    for path in allow_write {
        let escaped = escape_seatbelt_string(&path.to_string_lossy());
        lines.push(format!("(allow file-write* (subpath \"{escaped}\"))"));
    }

    for path in protected {
        let escaped = escape_seatbelt_string(&path.to_string_lossy());
        lines.push(format!("(deny file-write* (subpath \"{escaped}\"))"));
    }

    lines.join("\n")
}

/// Incoming host-frame event delivered by the stdin reader thread.
pub type HostFrameEvent = Result<Option<Frame>, ProtocolError>;

/// Executes a command under the configured OS sandbox (or direct fallback),
/// concurrently streaming raw stdout (`0x03`) and stderr (`0x04`) frames to `writer`,
/// enforcing `maxOutputBytes` truncation and process-group timeout termination.
#[cfg(test)]
pub fn execute_command<W: Write + Send + 'static>(
    req: &ExecRequest,
    writer: Arc<Mutex<W>>,
) -> Result<ControlResponse, String> {
    let mut pending = None;
    execute_command_with_stdin(req, writer, None, &mut pending)
}

/// Executes a command while optionally forwarding incoming `0x05` raw stdin frames
/// from `host_rx` into the child process's stdin. Any non-`Stdin` frame or EOF
/// observed while waiting is preserved in `pending_event` for the caller's loop.
pub fn execute_command_with_stdin<W: Write + Send + 'static>(
    req: &ExecRequest,
    writer: Arc<Mutex<W>>,
    host_rx: Option<&Receiver<HostFrameEvent>>,
    pending_event: &mut Option<HostFrameEvent>,
) -> Result<ControlResponse, String> {
    let cwd = resolve_working_directory(req.cwd.as_deref())?;
    if !cwd.is_dir() {
        return Err(format!(
            "Working directory does not exist or is not a directory: {}",
            cwd.display()
        ));
    }

    let use_piped_stdin = host_rx.is_some();
    let mut prepared = build_platform_command(&cwd, req);
    prepared
        .command
        .current_dir(&cwd)
        .stdin(if use_piped_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(env_overrides) = &req.env {
        for (key, value) in env_overrides {
            prepared.command.env(key, value);
        }
    }

    let start = Instant::now();
    let mut child = prepared
        .command
        .spawn()
        .map_err(|err| format!("Failed to spawn process: {err}"))?;
    let child_pid = child.id();

    let (mut stdin_tx, stdin_handle) = if let Some(mut child_stdin) = child.stdin.take() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let handle = thread::spawn(move || {
            for chunk in rx {
                if !chunk.is_empty() && child_stdin.write_all(&chunk).is_err() {
                    break;
                }
            }
            let _ = child_stdin.flush();
        });
        (Some(tx), Some(handle))
    } else {
        (None, None)
    };

    let child_stdout = child.stdout.take();
    let child_stderr = child.stderr.take();

    let max_output_bytes = req.effective_max_output_bytes();
    let budget = Arc::new(Mutex::new(OutputBudget {
        written: 0,
        truncated: false,
    }));

    let stdout_handle = child_stdout.map(|pipe| {
        spawn_stream_reader(
            pipe,
            FrameType::Stdout,
            max_output_bytes,
            Arc::clone(&budget),
            Arc::clone(&writer),
        )
    });
    let stderr_handle = child_stderr.map(|pipe| {
        spawn_stream_reader(
            pipe,
            FrameType::Stderr,
            max_output_bytes,
            Arc::clone(&budget),
            Arc::clone(&writer),
        )
    });

    let timeout = Duration::from_millis(req.effective_timeout_ms());
    let deadline = start + timeout;
    let mut sleep_step = Duration::from_millis(2);

    let (status, timed_out) = loop {
        // Drain any queued 0x05 stdin frames without blocking the timeout supervisor.
        if let (Some(rx), Some(tx)) = (host_rx, stdin_tx.as_ref()) {
            let mut close_stdin = false;
            loop {
                match rx.try_recv() {
                    Ok(Ok(Some(frame))) if frame.frame_type == FrameType::Stdin => {
                        if tx.send(frame.payload).is_err() {
                            close_stdin = true;
                            break;
                        }
                    }
                    Ok(other_event) => {
                        *pending_event = Some(other_event);
                        close_stdin = true;
                        break;
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        *pending_event = Some(Ok(None));
                        close_stdin = true;
                        break;
                    }
                }
            }
            if close_stdin {
                stdin_tx.take();
            }
        }

        match child.try_wait() {
            Ok(Some(status)) => break (status, false),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    terminate_process_group(child_pid);
                    let _ = child.kill();
                    stdin_tx.take();
                    let status = child
                        .wait()
                        .map_err(|err| format!("Failed to reap timed-out process: {err}"))?;
                    break (status, true);
                }
                let remaining = deadline.saturating_duration_since(now);
                let wait_dur = sleep_step.min(remaining);

                if let (Some(rx), Some(tx)) = (host_rx, stdin_tx.as_ref()) {
                    match rx.recv_timeout(wait_dur) {
                        Ok(Ok(Some(frame))) if frame.frame_type == FrameType::Stdin => {
                            if tx.send(frame.payload).is_err() {
                                stdin_tx.take();
                            }
                            continue;
                        }
                        Ok(other_event) => {
                            *pending_event = Some(other_event);
                            stdin_tx.take();
                            continue;
                        }
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => {
                            *pending_event = Some(Ok(None));
                            stdin_tx.take();
                            continue;
                        }
                    }
                } else {
                    thread::sleep(wait_dur);
                }

                if sleep_step < Duration::from_millis(10) {
                    sleep_step = (sleep_step * 2).min(Duration::from_millis(10));
                }
            }
            Err(err) => {
                terminate_process_group(child_pid);
                let _ = child.kill();
                stdin_tx.take();
                let _ = child.wait();
                if let Some(handle) = stdin_handle {
                    let _ = handle.join();
                }
                return Err(format!("Failed while waiting for process: {err}"));
            }
        }
    };

    // Close child stdin and join all I/O worker threads before emitting exec_result.
    stdin_tx.take();
    if let Some(handle) = stdin_handle {
        let _ = handle.join();
    }
    if let Some(handle) = stdout_handle {
        let _ = handle.join();
    }
    if let Some(handle) = stderr_handle {
        let _ = handle.join();
    }

    let truncated = budget
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .truncated;

    let duration_ms = start.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
    let exit_code = exit_status_to_code(status);

    Ok(ControlResponse::ExecResult {
        ok: true,
        exit_code,
        timed_out,
        truncated,
        sandboxed: prepared.sandboxed,
        engine: prepared.engine,
        fallback_reason: prepared.fallback_reason,
        duration_ms,
    })
}

fn resolve_working_directory(cwd: Option<&str>) -> Result<PathBuf, String> {
    let base = std::env::current_dir()
        .map_err(|err| format!("Failed to determine current directory: {err}"))?;
    let Some(raw) = cwd.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(base);
    };
    let path = Path::new(raw);
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(base.join(path))
    }
}

fn spawn_stream_reader<R, W>(
    mut reader: R,
    frame_type: FrameType,
    max_output_bytes: usize,
    budget: Arc<Mutex<OutputBudget>>,
    writer: Arc<Mutex<W>>,
) -> thread::JoinHandle<()>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    thread::spawn(move || {
        let mut buf = vec![0u8; STREAM_CHUNK_SIZE];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let to_emit = {
                        let mut state = budget
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if state.written >= max_output_bytes {
                            state.truncated = true;
                            0
                        } else {
                            let remaining = max_output_bytes - state.written;
                            if n > remaining {
                                state.written = max_output_bytes;
                                state.truncated = true;
                                remaining
                            } else {
                                state.written += n;
                                n
                            }
                        }
                    };

                    if to_emit > 0 {
                        let mut guard = writer
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        let _ = write_frame(&mut *guard, frame_type, &buf[..to_emit]);
                    }
                    // Continue draining pipe until EOF even after truncation so the child
                    // cannot block on a full OS pipe buffer.
                }
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    })
}

fn exit_status_to_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return 128 + sig;
        }
    }
    1
}

#[cfg(unix)]
fn terminate_process_group(pid: u32) {
    if let Ok(pgid) = libc::pid_t::try_from(pid) {
        if pgid > 0 {
            // SAFETY: Killing the dedicated process group created via setpgid(0, 0)
            // ensures both the shell and all descendant processes terminate on timeout.
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
}

#[cfg(not(unix))]
fn terminate_process_group(_pid: u32) {}

#[cfg(target_os = "macos")]
fn build_platform_command(cwd: &Path, req: &ExecRequest) -> PreparedCommand {
    use std::os::unix::process::CommandExt;

    let mut prepared = if req.effective_sandbox() {
        if Path::new(SEATBELT_BIN).exists() {
            let profile = generate_seatbelt_profile(cwd, req);
            let mut cmd = Command::new(SEATBELT_BIN);
            cmd.arg("-p")
                .arg(profile)
                .arg("/bin/sh")
                .arg("-c")
                .arg(&req.command);
            PreparedCommand {
                command: cmd,
                sandboxed: true,
                engine: SandboxEngine::Seatbelt,
                fallback_reason: None,
            }
        } else {
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-c").arg(&req.command);
            PreparedCommand {
                command: cmd,
                sandboxed: false,
                engine: SandboxEngine::Direct,
                fallback_reason: Some(format!("{SEATBELT_BIN} not found")),
            }
        }
    } else {
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(&req.command);
        PreparedCommand {
            command: cmd,
            sandboxed: false,
            engine: SandboxEngine::Direct,
            fallback_reason: None,
        }
    };

    // SAFETY: `setpgid(0, 0)` is async-signal-safe and places the child in its own
    // process group so timeout kills the entire tree cleanly.
    unsafe {
        prepared.command.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }

    prepared
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;

    const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1 << 0;
    const LANDLOCK_RULE_PATH_BENEATH: u32 = 1;

    const LANDLOCK_ACCESS_FS_WRITE_FILE: u64 = 1 << 1;
    const LANDLOCK_ACCESS_FS_REMOVE_DIR: u64 = 1 << 4;
    const LANDLOCK_ACCESS_FS_REMOVE_FILE: u64 = 1 << 5;
    const LANDLOCK_ACCESS_FS_MAKE_CHAR: u64 = 1 << 6;
    const LANDLOCK_ACCESS_FS_MAKE_DIR: u64 = 1 << 7;
    const LANDLOCK_ACCESS_FS_MAKE_REG: u64 = 1 << 8;
    const LANDLOCK_ACCESS_FS_MAKE_SOCK: u64 = 1 << 9;
    const LANDLOCK_ACCESS_FS_MAKE_FIFO: u64 = 1 << 10;
    const LANDLOCK_ACCESS_FS_MAKE_BLOCK: u64 = 1 << 11;
    const LANDLOCK_ACCESS_FS_MAKE_SYM: u64 = 1 << 12;
    const LANDLOCK_ACCESS_FS_TRUNCATE: u64 = 1 << 14;

    const LANDLOCK_WRITE_DIR_ACCESS: u64 = LANDLOCK_ACCESS_FS_WRITE_FILE
        | LANDLOCK_ACCESS_FS_REMOVE_DIR
        | LANDLOCK_ACCESS_FS_REMOVE_FILE
        | LANDLOCK_ACCESS_FS_MAKE_CHAR
        | LANDLOCK_ACCESS_FS_MAKE_DIR
        | LANDLOCK_ACCESS_FS_MAKE_REG
        | LANDLOCK_ACCESS_FS_MAKE_SOCK
        | LANDLOCK_ACCESS_FS_MAKE_FIFO
        | LANDLOCK_ACCESS_FS_MAKE_BLOCK
        | LANDLOCK_ACCESS_FS_MAKE_SYM;

    #[repr(C)]
    struct LandlockRulesetAttr {
        handled_access_fs: u64,
    }

    #[repr(C, packed)]
    struct LandlockPathBeneathAttr {
        allowed_access: u64,
        parent_fd: i32,
    }

    struct LandlockRuleEntry {
        path: CString,
        is_dir: bool,
    }

    pub fn probe_landlock_abi() -> Result<u32, i32> {
        // SAFETY: Passing NULL attr and size 0 with LANDLOCK_CREATE_RULESET_VERSION
        // queries the kernel's Landlock ABI version without dereferencing any pointer.
        let rc = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                std::ptr::null::<libc::c_void>(),
                0usize,
                LANDLOCK_CREATE_RULESET_VERSION,
            )
        };
        if rc > 0 {
            Ok(rc as u32)
        } else {
            let errno = io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::ENOSYS);
            Err(errno)
        }
    }

    pub fn find_bwrap_binary() -> Option<&'static str> {
        BWRAP_CANDIDATES
            .iter()
            .copied()
            .find(|candidate| Path::new(candidate).exists())
    }

    fn format_oom_score_adj(score: Option<i32>) -> Option<Vec<u8>> {
        score.map(|raw| {
            let clamped = raw.clamp(-1000, 1000);
            clamped.to_string().into_bytes()
        })
    }

    /// Best-effort write to `/proc/self/oom_score_adj` using async-signal-safe syscalls only.
    unsafe fn apply_oom_score_adj(oom_bytes: &[u8]) {
        let fd = libc::open(
            c"/proc/self/oom_score_adj".as_ptr(),
            libc::O_WRONLY | libc::O_CLOEXEC,
        );
        if fd >= 0 {
            let _ = libc::write(fd, oom_bytes.as_ptr().cast::<libc::c_void>(), oom_bytes.len());
            libc::close(fd);
        }
    }

    /// Applies Landlock write-restriction rules using async-signal-safe syscalls only.
    unsafe fn apply_landlock_write_policy(abi: u32, rules: &[LandlockRuleEntry]) -> Result<(), io::Error> {
        let mut dir_access = LANDLOCK_WRITE_DIR_ACCESS;
        let mut file_access = LANDLOCK_ACCESS_FS_WRITE_FILE;
        if abi >= 3 {
            dir_access |= LANDLOCK_ACCESS_FS_TRUNCATE;
            file_access |= LANDLOCK_ACCESS_FS_TRUNCATE;
        }

        let attr = LandlockRulesetAttr {
            handled_access_fs: dir_access,
        };
        let ruleset_fd = libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &attr as *const LandlockRulesetAttr,
            std::mem::size_of::<LandlockRulesetAttr>(),
            0u32,
        );
        if ruleset_fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let ruleset_fd = ruleset_fd as i32;

        for entry in rules {
            let fd = libc::open(entry.path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC);
            if fd < 0 {
                continue;
            }
            let rule = LandlockPathBeneathAttr {
                allowed_access: if entry.is_dir { dir_access } else { file_access },
                parent_fd: fd,
            };
            let _ = libc::syscall(
                libc::SYS_landlock_add_rule,
                ruleset_fd,
                LANDLOCK_RULE_PATH_BENEATH,
                &rule as *const LandlockPathBeneathAttr,
                0u32,
            );
            libc::close(fd);
        }

        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            let err = io::Error::last_os_error();
            libc::close(ruleset_fd);
            return Err(err);
        }

        let restrict_rc = libc::syscall(libc::SYS_landlock_restrict_self, ruleset_fd, 0u32);
        let restrict_err = if restrict_rc != 0 {
            Some(io::Error::last_os_error())
        } else {
            None
        };
        libc::close(ruleset_fd);

        if let Some(err) = restrict_err {
            return Err(err);
        }
        Ok(())
    }

    pub fn build_command(cwd: &Path, req: &ExecRequest) -> PreparedCommand {
        let home = home_dir();
        let oom_bytes = format_oom_score_adj(req.oom_score_adj);

        if !req.effective_sandbox() {
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-c").arg(&req.command);
            unsafe {
                cmd.pre_exec(move || {
                    if libc::setpgid(0, 0) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    if let Some(bytes) = &oom_bytes {
                        apply_oom_score_adj(bytes);
                    }
                    Ok(())
                });
            }
            return PreparedCommand {
                command: cmd,
                sandboxed: false,
                engine: SandboxEngine::Direct,
                fallback_reason: None,
            };
        }

        match probe_landlock_abi() {
            Ok(abi) => {
                let mut allow_paths = collect_allow_write_paths(cwd, req, home.as_deref());
                allow_paths.push(PathBuf::from("/dev/null"));
                allow_paths.push(PathBuf::from("/dev/zero"));

                let rules: Vec<LandlockRuleEntry> = allow_paths
                    .into_iter()
                    .filter_map(|p| {
                        let meta = fs::metadata(&p).ok()?;
                        let cstr = CString::new(p.as_os_str().as_bytes()).ok()?;
                        Some(LandlockRuleEntry {
                            path: cstr,
                            is_dir: meta.is_dir(),
                        })
                    })
                    .collect();

                let mut cmd = Command::new("/bin/sh");
                cmd.arg("-c").arg(&req.command);
                unsafe {
                    cmd.pre_exec(move || {
                        if libc::setpgid(0, 0) != 0 {
                            return Err(io::Error::last_os_error());
                        }
                        if let Some(bytes) = &oom_bytes {
                            apply_oom_score_adj(bytes);
                        }
                        apply_landlock_write_policy(abi, &rules)?;
                        Ok(())
                    });
                }

                PreparedCommand {
                    command: cmd,
                    sandboxed: true,
                    engine: SandboxEngine::Landlock,
                    fallback_reason: None,
                }
            }
            Err(errno) => {
                if let Some(bwrap_bin) = find_bwrap_binary() {
                    let mut cmd = Command::new(bwrap_bin);
                    cmd.args(["--ro-bind", "/", "/"]);

                    for wpath in collect_allow_write_paths(cwd, req, home.as_deref()) {
                        if wpath.exists() {
                            cmd.arg("--bind").arg(&wpath).arg(&wpath);
                        }
                    }

                    for ppath in collect_protected_paths(cwd, req, home.as_deref()) {
                        if ppath.exists() {
                            cmd.arg("--ro-bind").arg(&ppath).arg(&ppath);
                        }
                    }

                    if req.effective_deny_read_credentials() {
                        for cred in collect_credential_paths(home.as_deref()) {
                            if cred.is_dir() {
                                cmd.arg("--tmpfs").arg(&cred);
                            }
                        }
                    }

                    cmd.args(["--dev", "/dev", "--proc", "/proc", "/bin/sh", "-c"])
                        .arg(&req.command);

                    unsafe {
                        cmd.pre_exec(move || {
                            if libc::setpgid(0, 0) != 0 {
                                return Err(io::Error::last_os_error());
                            }
                            if let Some(bytes) = &oom_bytes {
                                apply_oom_score_adj(bytes);
                            }
                            Ok(())
                        });
                    }

                    PreparedCommand {
                        command: cmd,
                        sandboxed: true,
                        engine: SandboxEngine::Bwrap,
                        fallback_reason: Some(format!(
                            "Landlock unavailable (errno {errno}); falling back to bwrap"
                        )),
                    }
                } else {
                    let mut cmd = Command::new("/bin/sh");
                    cmd.arg("-c").arg(&req.command);
                    unsafe {
                        cmd.pre_exec(move || {
                            if libc::setpgid(0, 0) != 0 {
                                return Err(io::Error::last_os_error());
                            }
                            if let Some(bytes) = &oom_bytes {
                                apply_oom_score_adj(bytes);
                            }
                            Ok(())
                        });
                    }

                    PreparedCommand {
                        command: cmd,
                        sandboxed: false,
                        engine: SandboxEngine::Direct,
                        fallback_reason: Some(format!(
                            "Landlock unavailable (errno {errno}) and bwrap not found"
                        )),
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn build_platform_command(cwd: &Path, req: &ExecRequest) -> PreparedCommand {
    linux::build_command(cwd, req)
}

#[cfg(target_os = "windows")]
fn build_platform_command(_cwd: &Path, req: &ExecRequest) -> PreparedCommand {
    let mut cmd = Command::new("cmd");
    cmd.args(["/C", &req.command]);

    PreparedCommand {
        command: cmd,
        sandboxed: false,
        engine: SandboxEngine::Direct,
        fallback_reason: if req.effective_sandbox() {
            Some("OS sandbox unavailable on Windows; using direct cmd execution".to_string())
        } else {
            None
        },
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn build_platform_command(_cwd: &Path, req: &ExecRequest) -> PreparedCommand {
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c").arg(&req.command);

    PreparedCommand {
        command: cmd,
        sandboxed: false,
        engine: SandboxEngine::Direct,
        fallback_reason: if req.effective_sandbox() {
            Some(format!("OS sandbox unsupported on {}", std::env::consts::OS))
        } else {
            None
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::read_frame;
    use std::io::Cursor;

    fn make_temp_dir(label: &str) -> PathBuf {
        let unique = format!(
            "coreblow-execd-test-{label}-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn drain_frames(bytes: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let mut cursor = Cursor::new(bytes);
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        while let Some(frame) = read_frame(&mut cursor).expect("decode frame") {
            match frame.frame_type {
                FrameType::Stdout => stdout.extend_from_slice(&frame.payload),
                FrameType::Stderr => stderr.extend_from_slice(&frame.payload),
                other => panic!("unexpected frame type during exec stream: {other:?}"),
            }
        }
        (stdout, stderr)
    }

    #[test]
    fn probe_returns_valid_platform_and_engine() {
        let resp = probe_sandbox();
        match resp {
            ControlResponse::ProbeResult {
                ok,
                version,
                platform,
                engine,
                sandbox_available,
                details,
                ..
            } => {
                assert!(ok);
                assert_eq!(version, env!("CARGO_PKG_VERSION"));
                assert_eq!(platform, platform_name());
                assert!(!details.is_empty());
                #[cfg(target_os = "macos")]
                {
                    assert_eq!(platform, "darwin");
                    if Path::new(SEATBELT_BIN).exists() {
                        assert_eq!(engine, SandboxEngine::Seatbelt);
                        assert!(sandbox_available);
                    }
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = (engine, sandbox_available);
                }
            }
            other => panic!("expected ProbeResult, got {other:?}"),
        }
    }

    #[test]
    fn seatbelt_profile_includes_allow_protected_and_credentials() {
        let dir = make_temp_dir("profile");
        let req = ExecRequest {
            command: "true".to_string(),
            cwd: Some(dir.to_string_lossy().to_string()),
            deny_read_credentials: Some(true),
            allow_toolchain_caches: Some(false),
            protected_paths: Some(vec![".secret-protected".to_string()]),
            ..Default::default()
        };

        let profile = generate_seatbelt_profile(&dir, &req);
        assert!(profile.contains("(version 1)"));
        assert!(profile.contains("(deny file-write*)"));
        assert!(profile.contains("(allow file-write* (literal \"/dev/null\"))"));
        assert!(profile.contains(".secret-protected"));
        if home_dir().is_some() {
            assert!(profile.contains("(deny file-read*"));
            assert!(profile.contains(".ssh"));
            assert!(
                profile.contains(".coreblow/.env") || profile.contains(".coreblow\\\\.env"),
                "expected .coreblow/.env entry in profile: {profile}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn executes_sandboxed_command_and_streams_stdout_stderr() {
        let dir = make_temp_dir("exec");
        #[cfg(unix)]
        let command = "printf 'hello-out'; printf 'hello-err' >&2";
        #[cfg(windows)]
        let command = "echo hello-out& echo hello-err 1>&2";
        let req = ExecRequest {
            command: command.to_string(),
            cwd: Some(dir.to_string_lossy().to_string()),
            timeout_ms: Some(10_000),
            max_output_bytes: Some(1024 * 1024),
            sandbox: Some(true),
            deny_read_credentials: Some(true),
            allow_toolchain_caches: Some(true),
            ..Default::default()
        };

        let sink = Arc::new(Mutex::new(Vec::<u8>::new()));
        let result = execute_command(&req, Arc::clone(&sink)).expect("execute");
        let wire = sink.lock().expect("lock").clone();
        let (stdout, stderr) = drain_frames(&wire);

        #[cfg(unix)]
        {
            assert_eq!(String::from_utf8_lossy(&stdout), "hello-out");
            assert_eq!(String::from_utf8_lossy(&stderr), "hello-err");
        }
        #[cfg(windows)]
        {
            assert_eq!(String::from_utf8_lossy(&stdout).trim(), "hello-out");
            assert_eq!(String::from_utf8_lossy(&stderr).trim(), "hello-err");
        }

        match result {
            ControlResponse::ExecResult {
                ok,
                exit_code,
                timed_out,
                truncated,
                sandboxed,
                engine,
                ..
            } => {
                assert!(ok);
                assert_eq!(exit_code, 0);
                assert!(!timed_out);
                assert!(!truncated);
                #[cfg(target_os = "macos")]
                if Path::new(SEATBELT_BIN).exists() {
                    assert!(sandboxed);
                    assert_eq!(engine, SandboxEngine::Seatbelt);
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = (sandboxed, engine);
                }
            }
            other => panic!("expected ExecResult, got {other:?}"),
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn seatbelt_blocks_writes_to_protected_paths_and_outside_cwd() {
        if !Path::new(SEATBELT_BIN).exists() {
            return;
        }
        let dir = make_temp_dir("seatbelt-deny");
        let protected_dir = dir.join(".coreblow");
        fs::create_dir_all(&protected_dir).expect("create protected dir");

        let req = ExecRequest {
            command: "echo allowed > ok.txt && (echo blocked > .coreblow/.env 2>/dev/null; echo status=$?)"
                .to_string(),
            cwd: Some(dir.to_string_lossy().to_string()),
            timeout_ms: Some(10_000),
            sandbox: Some(true),
            ..Default::default()
        };

        let sink = Arc::new(Mutex::new(Vec::<u8>::new()));
        let result = execute_command(&req, Arc::clone(&sink)).expect("execute");
        let wire = sink.lock().expect("lock").clone();
        let (stdout, _stderr) = drain_frames(&wire);
        let out_str = String::from_utf8_lossy(&stdout);

        assert!(dir.join("ok.txt").exists(), "write in cwd should succeed");
        assert!(
            !protected_dir.join(".env").exists(),
            "write to protected .coreblow/.env must be blocked"
        );
        assert!(
            out_str.contains("status=1") || out_str.contains("status=2"),
            "expected non-zero redirect status, got: {out_str:?}"
        );
        assert!(matches!(
            result,
            ControlResponse::ExecResult {
                sandboxed: true,
                engine: SandboxEngine::Seatbelt,
                ..
            }
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn timeout_terminates_entire_process_group() {
        let dir = make_temp_dir("timeout");
        // Spawn a background child process that also holds stdout open.
        // Without setpgid + kill(-pgid, SIGKILL), the orphaned `sleep 30` would keep
        // stdout open and hang stdout_handle.join() for 30 seconds!
        let req = ExecRequest {
            command: "sleep 30 & wait".to_string(),
            cwd: Some(dir.to_string_lossy().to_string()),
            timeout_ms: Some(250),
            sandbox: Some(false),
            ..Default::default()
        };

        let started = Instant::now();
        let sink = Arc::new(Mutex::new(Vec::<u8>::new()));
        let result = execute_command(&req, Arc::clone(&sink)).expect("execute");
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(5),
            "process group was not killed promptly; elapsed={elapsed:?}"
        );
        match result {
            ControlResponse::ExecResult {
                timed_out,
                exit_code,
                ..
            } => {
                assert!(timed_out, "expected timed_out=true");
                assert_ne!(exit_code, 0, "timed-out command must have non-zero exitCode");
            }
            other => panic!("expected ExecResult, got {other:?}"),
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn truncates_output_at_max_output_bytes() {
        let dir = make_temp_dir("truncate");
        #[cfg(unix)]
        let command = "i=0; while [ $i -lt 500 ]; do printf '0123456789'; i=$((i+1)); done";
        #[cfg(windows)]
        let command = "for /L %i in (1,1,500) do @echo 0123456789";

        let req = ExecRequest {
            command: command.to_string(),
            cwd: Some(dir.to_string_lossy().to_string()),
            timeout_ms: Some(10_000),
            max_output_bytes: Some(256),
            sandbox: Some(false),
            ..Default::default()
        };

        let sink = Arc::new(Mutex::new(Vec::<u8>::new()));
        let result = execute_command(&req, Arc::clone(&sink)).expect("execute");
        let wire = sink.lock().expect("lock").clone();
        let (stdout, stderr) = drain_frames(&wire);

        assert_eq!(stdout.len() + stderr.len(), 256);
        match result {
            ControlResponse::ExecResult {
                ok,
                exit_code,
                timed_out,
                truncated,
                ..
            } => {
                assert!(ok);
                assert_eq!(exit_code, 0);
                assert!(!timed_out);
                assert!(truncated, "expected truncated=true");
            }
            other => panic!("expected ExecResult, got {other:?}"),
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
