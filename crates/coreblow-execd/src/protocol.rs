use std::collections::BTreeMap;
use std::fmt;
use std::io::{self, Read, Write};

use serde::{Deserialize, Serialize};

/// Maximum payload size per binary frame (16 MiB).
pub const MAX_FRAME_SIZE: usize = 16 * 1024 * 1024;

/// Default command execution timeout (60 seconds).
pub const DEFAULT_TIMEOUT_MS: u64 = 60_000;

/// Default combined stdout + stderr output cap (10 MiB).
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 10 * 1024 * 1024;

/// Frame header size: 1 byte type + 4 bytes big-endian u32 length.
pub const FRAME_HEADER_LEN: usize = 5;

/// Binary framing discriminator on stdio.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameType {
    /// Control request from host (UTF-8 JSON).
    ControlRequest = 0x01,
    /// Control response / terminal event to host (UTF-8 JSON).
    ControlResponse = 0x02,
    /// Raw stdout bytes from child process (no JSON, no base64).
    Stdout = 0x03,
    /// Raw stderr bytes from child process (no JSON, no base64).
    Stderr = 0x04,
    /// Raw stdin bytes from host to child process.
    Stdin = 0x05,
}

impl TryFrom<u8> for FrameType {
    type Error = ProtocolError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0x01 => Ok(Self::ControlRequest),
            0x02 => Ok(Self::ControlResponse),
            0x03 => Ok(Self::Stdout),
            0x04 => Ok(Self::Stderr),
            0x05 => Ok(Self::Stdin),
            other => Err(ProtocolError::InvalidFrameType(other)),
        }
    }
}

/// A decoded binary protocol frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub frame_type: FrameType,
    pub payload: Vec<u8>,
}

/// Protocol and framing errors.
#[derive(Debug)]
pub enum ProtocolError {
    Io(io::Error),
    InvalidFrameType(u8),
    FrameTooLarge { length: usize, max: usize },
    TruncatedHeader,
    TruncatedPayload { expected: usize },
    Json(serde_json::Error),
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "I/O error: {err}"),
            Self::InvalidFrameType(byte) => write!(f, "invalid frame type: 0x{byte:02x}"),
            Self::FrameTooLarge { length, max } => {
                write!(f, "frame length {length} exceeds maximum {max} bytes")
            }
            Self::TruncatedHeader => write!(f, "unexpected EOF while reading frame header"),
            Self::TruncatedPayload { expected } => {
                write!(f, "unexpected EOF while reading {expected}-byte payload")
            }
            Self::Json(err) => write!(f, "JSON serialization/deserialization error: {err}"),
        }
    }
}

impl std::error::Error for ProtocolError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            Self::Json(err) => Some(err),
            _ => None,
        }
    }
}

impl From<io::Error> for ProtocolError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

impl From<serde_json::Error> for ProtocolError {
    fn from(err: serde_json::Error) -> Self {
        Self::Json(err)
    }
}

/// Sandbox isolation engine identifier reported in probe and exec results.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SandboxEngine {
    #[serde(rename = "seatbelt")]
    Seatbelt,
    #[serde(rename = "landlock")]
    Landlock,
    #[serde(rename = "bwrap")]
    Bwrap,
    #[serde(rename = "job-object")]
    JobObject,
    #[serde(rename = "direct")]
    Direct,
}

/// Control request (`0x01`) sent from host to `coreblow-execd`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ControlRequest {
    Probe,
    Exec(ExecRequest),
}

/// Parameters for an `exec` control request.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecRequest {
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_write_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protected_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deny_read_credentials: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_toolchain_caches: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oom_score_adj: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
}

impl ExecRequest {
    pub fn effective_timeout_ms(&self) -> u64 {
        self.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).max(1)
    }

    pub fn effective_max_output_bytes(&self) -> usize {
        self.max_output_bytes.unwrap_or(DEFAULT_MAX_OUTPUT_BYTES)
    }

    pub fn effective_sandbox(&self) -> bool {
        self.sandbox.unwrap_or(true)
    }

    #[cfg(any(target_os = "macos", target_os = "linux", test))]
    pub fn effective_deny_read_credentials(&self) -> bool {
        self.deny_read_credentials.unwrap_or(false)
    }

    #[cfg(any(target_os = "macos", target_os = "linux", test))]
    pub fn effective_allow_toolchain_caches(&self) -> bool {
        self.allow_toolchain_caches.unwrap_or(true)
    }
}

/// Control response (`0x02`) emitted by `coreblow-execd`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ControlResponse {
    #[serde(rename_all = "camelCase")]
    ProbeResult {
        ok: bool,
        version: String,
        platform: String,
        engine: SandboxEngine,
        sandbox_available: bool,
        landlock_abi: Option<u32>,
        details: String,
    },
    #[serde(rename_all = "camelCase")]
    ExecResult {
        ok: bool,
        exit_code: i32,
        timed_out: bool,
        truncated: bool,
        sandboxed: bool,
        engine: SandboxEngine,
        fallback_reason: Option<String>,
        duration_ms: u64,
    },
    Error {
        message: String,
    },
}

/// Reads a single length-prefixed binary frame from `reader`.
///
/// Returns `Ok(None)` on clean EOF at a frame boundary.
pub fn read_frame<R: Read>(reader: &mut R) -> Result<Option<Frame>, ProtocolError> {
    let mut header = [0u8; FRAME_HEADER_LEN];

    // Read the first byte to distinguish clean EOF from truncated header.
    loop {
        match reader.read(&mut header[0..1]) {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(ProtocolError::Io(err)),
        }
    }

    if let Err(err) = reader.read_exact(&mut header[1..FRAME_HEADER_LEN]) {
        if err.kind() == io::ErrorKind::UnexpectedEof {
            return Err(ProtocolError::TruncatedHeader);
        }
        return Err(ProtocolError::Io(err));
    }

    let frame_type = FrameType::try_from(header[0])?;
    let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;

    if length > MAX_FRAME_SIZE {
        return Err(ProtocolError::FrameTooLarge {
            length,
            max: MAX_FRAME_SIZE,
        });
    }

    let mut payload = vec![0u8; length];
    if length > 0 {
        if let Err(err) = reader.read_exact(&mut payload) {
            if err.kind() == io::ErrorKind::UnexpectedEof {
                return Err(ProtocolError::TruncatedPayload { expected: length });
            }
            return Err(ProtocolError::Io(err));
        }
    }

    Ok(Some(Frame {
        frame_type,
        payload,
    }))
}

/// Writes a single length-prefixed binary frame to `writer` and flushes it.
pub fn write_frame<W: Write>(
    writer: &mut W,
    frame_type: FrameType,
    payload: &[u8],
) -> Result<(), ProtocolError> {
    if payload.len() > MAX_FRAME_SIZE {
        return Err(ProtocolError::FrameTooLarge {
            length: payload.len(),
            max: MAX_FRAME_SIZE,
        });
    }

    let len_bytes = (payload.len() as u32).to_be_bytes();
    let header = [
        frame_type as u8,
        len_bytes[0],
        len_bytes[1],
        len_bytes[2],
        len_bytes[3],
    ];

    writer.write_all(&header)?;
    if !payload.is_empty() {
        writer.write_all(payload)?;
    }
    writer.flush()?;
    Ok(())
}

/// Serializes and writes a `0x02` JSON control response frame.
pub fn write_control_response<W: Write>(
    writer: &mut W,
    response: &ControlResponse,
) -> Result<(), ProtocolError> {
    let payload = serde_json::to_vec(response)?;
    write_frame(writer, FrameType::ControlResponse, &payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn frame_round_trip_all_types() {
        let mut wire = Vec::new();
        let samples: Vec<(FrameType, Vec<u8>)> = vec![
            (FrameType::ControlRequest, br#"{"op":"probe"}"#.to_vec()),
            (
                FrameType::ControlResponse,
                br#"{"op":"error","message":"boom"}"#.to_vec(),
            ),
            (FrameType::Stdout, vec![0x00, 0xff, 0x10, b'A', b'\n']),
            (FrameType::Stderr, b"stderr raw bytes".to_vec()),
            (FrameType::Stdin, vec![]),
        ];

        for (ft, payload) in &samples {
            write_frame(&mut wire, *ft, payload).expect("write frame");
        }

        let mut cursor = Cursor::new(wire);
        for (expected_type, expected_payload) in samples {
            let decoded = read_frame(&mut cursor)
                .expect("read frame")
                .expect("expected Some(Frame)");
            assert_eq!(decoded.frame_type, expected_type);
            assert_eq!(decoded.payload, expected_payload);
        }

        assert_eq!(read_frame(&mut cursor).expect("eof"), None);
    }

    #[test]
    fn rejects_frame_exceeding_max_size() {
        let oversized = (MAX_FRAME_SIZE as u32) + 1;
        let len_bytes = oversized.to_be_bytes();
        let header = [
            FrameType::Stdout as u8,
            len_bytes[0],
            len_bytes[1],
            len_bytes[2],
            len_bytes[3],
        ];
        let mut cursor = Cursor::new(header);
        let err = read_frame(&mut cursor).expect_err("must reject oversized frame");
        match err {
            ProtocolError::FrameTooLarge { length, max } => {
                assert_eq!(length, MAX_FRAME_SIZE + 1);
                assert_eq!(max, MAX_FRAME_SIZE);
            }
            other => panic!("expected FrameTooLarge, got {other:?}"),
        }
    }

    #[test]
    fn rejects_invalid_frame_type_and_truncated_data() {
        let bad_type = [0x99u8, 0, 0, 0, 0];
        let err = read_frame(&mut Cursor::new(bad_type)).expect_err("invalid type");
        assert!(matches!(err, ProtocolError::InvalidFrameType(0x99)));

        let truncated_hdr = [0x01u8, 0, 0];
        let err = read_frame(&mut Cursor::new(truncated_hdr)).expect_err("truncated header");
        assert!(matches!(err, ProtocolError::TruncatedHeader));

        let truncated_payload = [0x03u8, 0, 0, 0, 10, b'a', b'b'];
        let err = read_frame(&mut Cursor::new(truncated_payload)).expect_err("truncated payload");
        assert!(matches!(
            err,
            ProtocolError::TruncatedPayload { expected: 10 }
        ));
    }

    #[test]
    fn control_json_schema_matches_protocol() {
        let probe_req: ControlRequest =
            serde_json::from_str(r#"{"op":"probe"}"#).expect("parse probe");
        assert!(matches!(probe_req, ControlRequest::Probe));

        let exec_json = r#"{
            "op":"exec",
            "command":"echo hi",
            "cwd":"/tmp",
            "timeoutMs":5000,
            "maxOutputBytes":4096,
            "sandbox":true,
            "allowWritePaths":["/tmp"],
            "protectedPaths":[".git/hooks"],
            "denyReadCredentials":true,
            "allowToolchainCaches":false,
            "oomScoreAdj":500
        }"#;
        let exec_req: ControlRequest = serde_json::from_str(exec_json).expect("parse exec");
        match exec_req {
            ControlRequest::Exec(req) => {
                assert_eq!(req.command, "echo hi");
                assert_eq!(req.cwd.as_deref(), Some("/tmp"));
                assert_eq!(req.effective_timeout_ms(), 5000);
                assert_eq!(req.effective_max_output_bytes(), 4096);
                assert!(req.effective_sandbox());
                assert!(req.effective_deny_read_credentials());
                assert!(!req.effective_allow_toolchain_caches());
                assert_eq!(req.oom_score_adj, Some(500));
            }
            _ => panic!("expected Exec variant"),
        }

        let probe_resp = ControlResponse::ProbeResult {
            ok: true,
            version: "0.1.0".to_string(),
            platform: "darwin".to_string(),
            engine: SandboxEngine::Seatbelt,
            sandbox_available: true,
            landlock_abi: None,
            details: "ok".to_string(),
        };
        let val = serde_json::to_value(&probe_resp).expect("serialize probe_result");
        assert_eq!(val["op"], "probe_result");
        assert_eq!(val["ok"], true);
        assert_eq!(val["sandboxAvailable"], true);
        assert!(val["landlockAbi"].is_null());

        let exec_resp = ControlResponse::ExecResult {
            ok: true,
            exit_code: 0,
            timed_out: false,
            truncated: false,
            sandboxed: true,
            engine: SandboxEngine::Seatbelt,
            fallback_reason: None,
            duration_ms: 12,
        };
        let val = serde_json::to_value(&exec_resp).expect("serialize exec_result");
        assert_eq!(val["op"], "exec_result");
        assert_eq!(val["exitCode"], 0);
        assert_eq!(val["timedOut"], false);
        assert_eq!(val["truncated"], false);
        assert_eq!(val["sandboxed"], true);
        assert_eq!(val["engine"], "seatbelt");
        assert!(val["fallbackReason"].is_null());
        assert_eq!(val["durationMs"], 12);
    }
}
