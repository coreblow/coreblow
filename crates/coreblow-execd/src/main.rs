#![deny(clippy::all)]

mod protocol;
mod sandbox;

use std::io::{self, BufReader, Read, Write};
use std::process::ExitCode;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;

use protocol::{
    read_frame, write_control_response, ControlRequest, ControlResponse, FrameType, ProtocolError,
};
use sandbox::HostFrameEvent;

fn emit_response<W: Write>(writer: &Arc<Mutex<W>>, response: &ControlResponse) -> bool {
    let mut guard = writer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match write_control_response(&mut *guard, response) {
        Ok(()) => true,
        Err(ProtocolError::Io(err)) if err.kind() == io::ErrorKind::BrokenPipe => false,
        Err(_) => false,
    }
}

fn run_loop<R, W>(mut reader: R, writer: Arc<Mutex<W>>)
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    let (frame_tx, frame_rx) = mpsc::channel::<HostFrameEvent>();
    let reader_handle = thread::spawn(move || loop {
        let event = read_frame(&mut reader);
        let is_terminal = matches!(event, Ok(None) | Err(_));
        if frame_tx.send(event).is_err() || is_terminal {
            break;
        }
    });

    let mut pending_event: Option<HostFrameEvent> = None;
    let mut reader_finished = false;

    loop {
        let next_event = match pending_event.take() {
            Some(ev) => ev,
            None => match frame_rx.recv() {
                Ok(ev) => ev,
                Err(_) => {
                    reader_finished = true;
                    break;
                }
            },
        };

        let frame = match next_event {
            Ok(Some(frame)) => frame,
            Ok(None) => {
                reader_finished = true;
                break;
            }
            Err(ProtocolError::Io(err)) if err.kind() == io::ErrorKind::BrokenPipe => {
                reader_finished = true;
                break;
            }
            Err(err) => {
                reader_finished = true;
                let _ = emit_response(
                    &writer,
                    &ControlResponse::Error {
                        message: err.to_string(),
                    },
                );
                // Framing sync cannot be recovered after a malformed frame header/length.
                break;
            }
        };

        match frame.frame_type {
            FrameType::ControlRequest => {
                let request: ControlRequest = match serde_json::from_slice(&frame.payload) {
                    Ok(req) => req,
                    Err(err) => {
                        if !emit_response(
                            &writer,
                            &ControlResponse::Error {
                                message: format!("Invalid control request JSON: {err}"),
                            },
                        ) {
                            break;
                        }
                        continue;
                    }
                };

                let response = match request {
                    ControlRequest::Probe => sandbox::probe_sandbox(),
                    ControlRequest::Exec(exec_req) => match sandbox::execute_command_with_stdin(
                        &exec_req,
                        Arc::clone(&writer),
                        Some(&frame_rx),
                        &mut pending_event,
                    ) {
                        Ok(result) => result,
                        Err(message) => ControlResponse::Error { message },
                    },
                };

                if !emit_response(&writer, &response) {
                    break;
                }
            }
            FrameType::Stdin => {
                // Ignore orphaned stdin frames outside an active exec request.
            }
            other => {
                if !emit_response(
                    &writer,
                    &ControlResponse::Error {
                        message: format!("Unexpected frame type from host: {other:?}"),
                    },
                ) {
                    break;
                }
            }
        }
    }

    drop(frame_rx);
    if reader_finished {
        let _ = reader_handle.join();
    }
}

fn main() -> ExitCode {
    let reader = BufReader::new(io::stdin());
    let writer = Arc::new(Mutex::new(io::stdout()));
    run_loop(reader, writer);
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::write_frame;
    use std::io::Cursor;

    #[test]
    fn run_loop_handles_probe_exec_and_invalid_json_sequentially() {
        let mut input = Vec::new();
        write_frame(&mut input, FrameType::ControlRequest, br#"{"op":"probe"}"#).expect("probe");
        write_frame(&mut input, FrameType::ControlRequest, b"{not-json").expect("bad json");
        #[cfg(unix)]
        let exec_payload: &[u8] =
            br#"{"op":"exec","command":"printf 'raw-bytes'","sandbox":false,"timeoutMs":5000}"#;
        #[cfg(windows)]
        let exec_payload: &[u8] =
            br#"{"op":"exec","command":"echo raw-bytes","sandbox":false,"timeoutMs":5000}"#;
        write_frame(&mut input, FrameType::ControlRequest, exec_payload).expect("exec");

        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        run_loop(Cursor::new(input), Arc::clone(&output));

        let wire = output.lock().expect("lock").clone();
        let mut cursor = Cursor::new(wire);

        // 1. probe_result
        let f1 = read_frame(&mut cursor).expect("f1").expect("some");
        assert_eq!(f1.frame_type, FrameType::ControlResponse);
        let r1: ControlResponse = serde_json::from_slice(&f1.payload).expect("r1");
        assert!(matches!(r1, ControlResponse::ProbeResult { ok: true, .. }));

        // 2. error for bad json
        let f2 = read_frame(&mut cursor).expect("f2").expect("some");
        assert_eq!(f2.frame_type, FrameType::ControlResponse);
        let r2: ControlResponse = serde_json::from_slice(&f2.payload).expect("r2");
        assert!(matches!(r2, ControlResponse::Error { .. }));

        // 3. raw stdout chunks + final exec_result
        let mut stdout = Vec::new();
        let final_resp = loop {
            let f = read_frame(&mut cursor)
                .expect("stream frame")
                .expect("expected exec_result");
            match f.frame_type {
                FrameType::Stdout => stdout.extend_from_slice(&f.payload),
                FrameType::Stderr => {}
                FrameType::ControlResponse => {
                    let resp: ControlResponse = serde_json::from_slice(&f.payload).expect("resp");
                    break resp;
                }
                other => panic!("unexpected frame type {other:?}"),
            }
        };

        #[cfg(unix)]
        assert_eq!(stdout, b"raw-bytes");
        #[cfg(windows)]
        assert_eq!(String::from_utf8_lossy(&stdout).trim(), "raw-bytes");
        assert!(matches!(
            final_resp,
            ControlResponse::ExecResult {
                ok: true,
                exit_code: 0,
                timed_out: false,
                truncated: false,
                ..
            }
        ));
        assert_eq!(read_frame(&mut cursor).expect("eof"), None);
    }

    #[cfg(unix)]
    #[test]
    fn run_loop_forwards_raw_binary_stdin_to_child_and_streams_raw_stdout() {
        let binary_payload: Vec<u8> = vec![0x00, 0x01, 0xfe, 0xff, b'O', b'K', 0x00, 0x7f];
        let mut input = Vec::new();
        write_frame(
            &mut input,
            FrameType::ControlRequest,
            br#"{"op":"exec","command":"cat","sandbox":true,"timeoutMs":5000}"#,
        )
        .expect("exec");
        write_frame(&mut input, FrameType::Stdin, &binary_payload[..4]).expect("stdin 1");
        write_frame(&mut input, FrameType::Stdin, &binary_payload[4..]).expect("stdin 2");

        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        run_loop(Cursor::new(input), Arc::clone(&output));

        let wire = output.lock().expect("lock").clone();
        let mut cursor = Cursor::new(wire);

        let mut stdout = Vec::new();
        let final_resp = loop {
            let f = read_frame(&mut cursor)
                .expect("stream frame")
                .expect("expected exec_result");
            match f.frame_type {
                FrameType::Stdout => stdout.extend_from_slice(&f.payload),
                FrameType::Stderr => {}
                FrameType::ControlResponse => {
                    let resp: ControlResponse = serde_json::from_slice(&f.payload).expect("resp");
                    break resp;
                }
                other => panic!("unexpected frame type {other:?}"),
            }
        };

        assert_eq!(stdout, binary_payload);
        assert!(matches!(
            final_resp,
            ControlResponse::ExecResult {
                ok: true,
                exit_code: 0,
                timed_out: false,
                truncated: false,
                ..
            }
        ));
        assert_eq!(read_frame(&mut cursor).expect("eof"), None);
    }
}
