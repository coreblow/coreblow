use std::fs;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::terminal::{build_augmented_env, find_project_root};
use crate::vault::{home_dir, resolve_state_dir};

pub const DEFAULT_GATEWAY_PORT: u16 = 19496;
pub const EXTERNAL_GATEWAY_RESTART_GUIDANCE: &str =
    "Gateway is managed externally — run `coreblow gateway restart` or stop the external daemon first.";

const HEALTH_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayTarget {
    pub base_url: String,
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayRestartResult {
    pub ok: bool,
    pub managed_by_desktop: bool,
    pub message: String,
}

#[derive(Default)]
pub struct GatewayManager {
    managed_child: Option<Child>,
    managed_by_desktop: bool,
}

impl GatewayManager {
    pub fn has_managed_process(&mut self) -> bool {
        if let Some(child) = self.managed_child.as_mut() {
            match child.try_wait() {
                Ok(None) => return true,
                Ok(Some(_)) | Err(_) => {
                    self.managed_child = None;
                    self.managed_by_desktop = false;
                    return false;
                }
            }
        }
        false
    }

    pub fn is_managed_by_desktop(&mut self) -> bool {
        self.has_managed_process() && self.managed_by_desktop
    }

    pub fn set_managed_child(&mut self, child: Child) {
        self.managed_child = Some(child);
        self.managed_by_desktop = true;
    }

    pub fn kill_and_clear(&mut self) {
        if let Some(mut child) = self.managed_child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.managed_by_desktop = false;
    }
}

/// Resolve Gateway target from explicit env values (pure, unit-testable).
pub fn resolve_gateway_target_from(
    raw_url: Option<&str>,
    raw_port: Option<&str>,
) -> GatewayTarget {
    if let Some(raw) = raw_url.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(target) = parse_gateway_url(raw) {
            return target;
        }
    }

    let port = raw_port
        .and_then(|p| p.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(DEFAULT_GATEWAY_PORT);

    GatewayTarget {
        base_url: format!("http://127.0.0.1:{port}"),
        host: "127.0.0.1".to_string(),
        port,
    }
}

fn parse_gateway_url(raw: &str) -> Option<GatewayTarget> {
    let (scheme_raw, rest) = raw.split_once("://")?;
    let scheme = match scheme_raw.to_ascii_lowercase().as_str() {
        "http" | "ws" => "http",
        "https" | "wss" => "https",
        _ => return None,
    };

    let authority = rest.split(['/', '?', '#']).next()?.trim();
    if authority.is_empty() {
        return None;
    }

    // Strip optional userinfo if ever present
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, hp)| hp);

    let (host, parsed_port) = if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let ipv6_host = &host_port[..=close];
        let port = host_port[close + 1..]
            .strip_prefix(':')
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p > 0);
        (ipv6_host.to_string(), port)
    } else if let Some((h, p_str)) = host_port.rsplit_once(':') {
        let p = p_str.parse::<u16>().ok().filter(|&v| v > 0)?;
        (h.to_string(), Some(p))
    } else {
        (host_port.to_string(), None)
    };

    if host.is_empty() {
        return None;
    }

    let port = parsed_port.unwrap_or(DEFAULT_GATEWAY_PORT);
    let base_url = if parsed_port.is_some() {
        format!("{scheme}://{host}:{port}")
    } else {
        format!("{scheme}://{host}")
    };

    Some(GatewayTarget {
        base_url,
        host,
        port,
    })
}

pub fn resolve_gateway_target() -> GatewayTarget {
    let raw_url = std::env::var("COREBLOW_GATEWAY_URL").ok();
    let raw_port = std::env::var("COREBLOW_GATEWAY_PORT").ok();
    resolve_gateway_target_from(raw_url.as_deref(), raw_port.as_deref())
}

pub fn parse_http_status_code(response: &str) -> Option<u16> {
    let status_line = response.lines().next()?;
    let mut parts = status_line.split_whitespace();
    let version = parts.next()?;
    if !version.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse::<u16>().ok()
}

/// Probe `GET /health` over raw `std::net::TcpStream` with a 2s timeout (zero heavy HTTP deps).
/// Treats HTTP 200 and HTTP 401 as healthy (matching Electron `probeGatewayHealth`).
pub fn probe_gateway_health_at(host: &str, port: u16, timeout: Duration) -> bool {
    let connect_host = host.trim_start_matches('[').trim_end_matches(']');
    let Ok(addrs) = (connect_host, port).to_socket_addrs() else {
        return false;
    };

    let mut stream = None;
    for addr in addrs {
        if let Ok(s) = TcpStream::connect_timeout(&addr, timeout) {
            stream = Some(s);
            break;
        }
    }
    let Some(mut stream) = stream else {
        return false;
    };

    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let request = format!(
        "GET /health HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nUser-Agent: coreblow-tauri/2\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut buf = [0u8; 512];
    let n = match stream.read(&mut buf) {
        Ok(0) | Err(_) => return false,
        Ok(n) => n,
    };

    let head = String::from_utf8_lossy(&buf[..n]);
    matches!(parse_http_status_code(&head), Some(200 | 401))
}

pub fn probe_gateway_health() -> bool {
    let target = resolve_gateway_target();
    probe_gateway_health_at(&target.host, target.port, HEALTH_TIMEOUT)
}

/// Parse `COREBLOW_GATEWAY_TOKEN` from a `.env`-formatted string.
pub fn parse_env_file_token(contents: &str) -> Option<String> {
    for raw_line in contents.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let line = trimmed
            .strip_prefix("export ")
            .map(str::trim_start)
            .unwrap_or(trimmed);
        let Some((key, raw_val)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != "COREBLOW_GATEWAY_TOKEN" {
            continue;
        }
        let val = raw_val.trim();
        let unquoted = if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            &val[1..val.len() - 1]
        } else {
            val
        };
        let cleaned = unquoted.trim();
        if !cleaned.is_empty() {
            return Some(cleaned.to_string());
        }
    }
    None
}

/// Resolve the local Gateway auth token from env, `.env`, or `coreblow.json`.
pub fn resolve_gateway_auth_token_with(
    env_token: Option<&str>,
    env_file_path: Option<&Path>,
    config_path: Option<&Path>,
) -> Option<String> {
    if let Some(tok) = env_token.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(tok.to_string());
    }

    if let Some(path) = env_file_path {
        if let Ok(contents) = fs::read_to_string(path) {
            if let Some(tok) = parse_env_file_token(&contents) {
                return Some(tok);
            }
        }
    }

    if let Some(path) = config_path {
        if let Ok(raw) = fs::read_to_string(path) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(tok) = json
                    .pointer("/gateway/auth/token")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some(tok.to_string());
                }
            }
        }
    }

    None
}

pub fn resolve_gateway_auth_token() -> Option<String> {
    let env_token = std::env::var("COREBLOW_GATEWAY_TOKEN").ok();
    let state_dir = resolve_state_dir();
    let env_file = state_dir.as_ref().map(|d| d.join(".env"));
    let config_file = std::env::var("COREBLOW_CONFIG_PATH")
        .ok()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| state_dir.as_ref().map(|d| d.join("coreblow.json")));

    resolve_gateway_auth_token_with(
        env_token.as_deref(),
        env_file.as_deref(),
        config_file.as_deref(),
    )
}

fn spawn_gateway_process(port: u16) -> Option<Child> {
    let project_root = find_project_root();
    let coreblow_mjs = project_root.join("coreblow.mjs");
    let mut env = build_augmented_env();
    env.insert("PORT".to_string(), port.to_string());

    let port_str = port.to_string();
    let args = ["gateway", "run", "--port", &port_str, "--allow-unconfigured"];

    if coreblow_mjs.exists() {
        let mut cmd = Command::new("node");
        cmd.arg(&coreblow_mjs)
            .args(args)
            .current_dir(&project_root)
            .envs(&env)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        return cmd.spawn().ok();
    }

    let cli_bin = if cfg!(windows) {
        "coreblow.cmd"
    } else {
        "coreblow"
    };
    let cwd = home_dir().unwrap_or(project_root);
    let mut cmd = Command::new(cli_bin);
    cmd.args(args)
        .current_dir(cwd)
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn().ok()
}

fn run_cli_gateway_restart(port: u16) -> bool {
    let project_root = find_project_root();
    let coreblow_mjs = project_root.join("coreblow.mjs");
    let mut env = build_augmented_env();
    env.insert("PORT".to_string(), port.to_string());

    let status = if coreblow_mjs.exists() {
        Command::new("node")
            .arg(&coreblow_mjs)
            .args(["gateway", "restart"])
            .current_dir(&project_root)
            .envs(&env)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
    } else {
        let cli_bin = if cfg!(windows) {
            "coreblow.cmd"
        } else {
            "coreblow"
        };
        let cwd = home_dir().unwrap_or(project_root);
        Command::new(cli_bin)
            .args(["gateway", "restart"])
            .current_dir(cwd)
            .envs(&env)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
    };

    status.map(|s| s.success()).unwrap_or(false)
}

/// Ensure the local CoreBlow Gateway daemon is healthy, spawning it if needed.
pub fn ensure_gateway_blocking(manager: &Arc<Mutex<GatewayManager>>) -> bool {
    let target = resolve_gateway_target();
    if probe_gateway_health_at(&target.host, target.port, HEALTH_TIMEOUT) {
        return true;
    }

    if let Some(child) = spawn_gateway_process(target.port) {
        if let Ok(mut guard) = manager.lock() {
            guard.set_managed_child(child);
        }

        let deadline = Instant::now() + Duration::from_secs(30);
        let mut delay_ms: u64 = 300;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(delay_ms));
            if probe_gateway_health_at(&target.host, target.port, HEALTH_TIMEOUT) {
                return true;
            }
            // Bail out early if the spawned child exited prematurely
            if let Ok(mut guard) = manager.lock() {
                if !guard.has_managed_process() {
                    break;
                }
            }
            delay_ms = ((delay_ms as f64) * 1.5).round().min(1500.0) as u64;
        }
    }

    probe_gateway_health_at(&target.host, target.port, HEALTH_TIMEOUT)
}

/// Restart the Gateway matching `apps/desktop/electron/gateway-lifecycle.ts` 1:1.
pub fn restart_gateway_blocking(manager: &Arc<Mutex<GatewayManager>>) -> GatewayRestartResult {
    let target = resolve_gateway_target();

    let is_managed = manager
        .lock()
        .map(|mut g| g.is_managed_by_desktop())
        .unwrap_or(false);

    if is_managed {
        if let Ok(mut guard) = manager.lock() {
            guard.kill_and_clear();
        }
        std::thread::sleep(Duration::from_millis(400));

        let ok = ensure_gateway_blocking(manager);
        return GatewayRestartResult {
            ok,
            managed_by_desktop: true,
            message: if ok {
                "CoreBlow Gateway restarted.".to_string()
            } else {
                "Failed to restart CoreBlow Gateway.".to_string()
            },
        };
    }

    let was_online = probe_gateway_health_at(&target.host, target.port, HEALTH_TIMEOUT);
    if !was_online {
        let ok = ensure_gateway_blocking(manager);
        return GatewayRestartResult {
            ok,
            managed_by_desktop: ok,
            message: if ok {
                "CoreBlow Gateway started.".to_string()
            } else {
                "Failed to start CoreBlow Gateway.".to_string()
            },
        };
    }

    if run_cli_gateway_restart(target.port)
        && probe_gateway_health_at(&target.host, target.port, HEALTH_TIMEOUT)
    {
        return GatewayRestartResult {
            ok: true,
            managed_by_desktop: false,
            message: "External Gateway restarted via CoreBlow CLI.".to_string(),
        };
    }

    GatewayRestartResult {
        ok: false,
        managed_by_desktop: false,
        message: EXTERNAL_GATEWAY_RESTART_GUIDANCE.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn resolves_default_and_custom_gateway_targets() {
        let def = resolve_gateway_target_from(None, None);
        assert_eq!(def.base_url, "http://127.0.0.1:19496");
        assert_eq!(def.host, "127.0.0.1");
        assert_eq!(def.port, 19496);

        let custom_port = resolve_gateway_target_from(None, Some("20400"));
        assert_eq!(custom_port.base_url, "http://127.0.0.1:20400");
        assert_eq!(custom_port.port, 20400);

        let ws_url = resolve_gateway_target_from(Some("ws://localhost:18888/ws"), None);
        assert_eq!(ws_url.base_url, "http://localhost:18888");
        assert_eq!(ws_url.host, "localhost");
        assert_eq!(ws_url.port, 18888);

        let wss_url = resolve_gateway_target_from(Some("wss://127.0.0.1:19999"), None);
        assert_eq!(wss_url.base_url, "https://127.0.0.1:19999");
        assert_eq!(wss_url.port, 19999);

        let invalid = resolve_gateway_target_from(Some("not-a-url"), Some("19500"));
        assert_eq!(invalid.base_url, "http://127.0.0.1:19500");
    }

    #[test]
    fn parses_http_status_codes() {
        assert_eq!(parse_http_status_code("HTTP/1.1 200 OK\r\n"), Some(200));
        assert_eq!(
            parse_http_status_code("HTTP/1.1 401 Unauthorized\r\n"),
            Some(401)
        );
        assert_eq!(
            parse_http_status_code("HTTP/1.0 503 Service Unavailable\r\n"),
            Some(503)
        );
        assert_eq!(parse_http_status_code("GARBAGE"), None);
    }

    #[test]
    fn probes_tcp_health_200_401_and_503() {
        for (status_line, expected) in [
            ("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", true),
            (
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n",
                true,
            ),
            (
                "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n",
                false,
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
            let port = listener.local_addr().unwrap().port();
            let resp = status_line.to_string();

            let handle = std::thread::spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut req_buf = [0u8; 256];
                    let _ = stream.read(&mut req_buf);
                    let _ = stream.write_all(resp.as_bytes());
                }
            });

            let healthy = probe_gateway_health_at("127.0.0.1", port, Duration::from_secs(2));
            let _ = handle.join();
            assert_eq!(healthy, expected, "status line: {status_line}");
        }
    }

    #[test]
    fn resolves_auth_token_with_precedence() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("coreblow-tauri-gw-test-{nanos}"));
        fs::create_dir_all(&dir).unwrap();

        let env_path = dir.join(".env");
        let cfg_path = dir.join("coreblow.json");

        fs::write(
            &env_path,
            "# comment\nexport COREBLOW_GATEWAY_TOKEN=\"env-file-tok\"\n",
        )
        .unwrap();
        fs::write(
            &cfg_path,
            r#"{"gateway":{"auth":{"token":"json-config-tok"}}}"#,
        )
        .unwrap();

        // 1. Env var wins over everything
        assert_eq!(
            resolve_gateway_auth_token_with(Some("direct-env-tok"), Some(&env_path), Some(&cfg_path)),
            Some("direct-env-tok".to_string())
        );

        // 2. .env wins over coreblow.json
        assert_eq!(
            resolve_gateway_auth_token_with(None, Some(&env_path), Some(&cfg_path)),
            Some("env-file-tok".to_string())
        );

        // 3. coreblow.json fallback when .env absent
        let missing_env = dir.join("missing.env");
        assert_eq!(
            resolve_gateway_auth_token_with(None, Some(&missing_env), Some(&cfg_path)),
            Some("json-config-tok".to_string())
        );

        // 4. None when neither present
        let missing_cfg = dir.join("missing.json");
        assert_eq!(
            resolve_gateway_auth_token_with(None, Some(&missing_env), Some(&missing_cfg)),
            None
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
