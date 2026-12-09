use crate::stats::{BenchmarkReport, ReportInputs};
use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const READ_BUF_SIZE: usize = 8192;

/// Parsed `http://` URL ready for raw TCP socket probing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUrl {
    pub host: String,
    pub port: u16,
    pub host_header: String,
    pub target_path: String,
    pub is_ipv6: bool,
}

impl ParsedUrl {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.starts_with("https://") {
            return Err(
                "https:// is not supported by pure-Rust zero-TLS coreblow-bench; use an http:// endpoint"
                    .to_string(),
            );
        }
        let rest = trimmed
            .strip_prefix("http://")
            .ok_or_else(|| format!("URL must start with http:// (got '{trimmed}')"))?;

        // Strip fragment if present
        let rest = rest.split('#').next().unwrap_or(rest);

        // Split authority from path/query
        let (authority, path_part) = match rest.find(['/', '?']) {
            Some(idx) => {
                let (a, p) = rest.split_at(idx);
                if p.starts_with('?') {
                    (a, format!("/{p}"))
                } else {
                    (a, p.to_string())
                }
            }
            None => (rest, "/".to_string()),
        };

        if authority.is_empty() {
            return Err("URL authority (host) is empty".to_string());
        }
        if authority.contains('@') {
            return Err("URL userinfo (@) is not supported; pass credentials via --header".to_string());
        }

        let (host, port, is_ipv6) = if let Some(after_open) = authority.strip_prefix('[') {
            let close_idx = after_open
                .find(']')
                .ok_or_else(|| "unterminated IPv6 host bracket '[' in URL".to_string())?;
            let ipv6_host = &after_open[..close_idx];
            if ipv6_host.is_empty() {
                return Err("empty IPv6 host in URL".to_string());
            }
            let tail = &after_open[close_idx + 1..];
            let port = if tail.is_empty() {
                80
            } else if let Some(port_str) = tail.strip_prefix(':') {
                parse_port(port_str)?
            } else {
                return Err(format!("invalid characters after IPv6 host: '{tail}'"));
            };
            (ipv6_host.to_string(), port, true)
        } else {
            match authority.rsplit_once(':') {
                Some((h, port_str)) => {
                    if h.is_empty() {
                        return Err("empty host before port in URL".to_string());
                    }
                    (h.to_string(), parse_port(port_str)?, false)
                }
                None => (authority.to_string(), 80, false),
            }
        };

        let host_header = if is_ipv6 {
            if port == 80 {
                format!("[{host}]")
            } else {
                format!("[{host}]:{port}")
            }
        } else if port == 80 {
            host.clone()
        } else {
            format!("{host}:{port}")
        };

        Ok(Self {
            host,
            port,
            host_header,
            target_path: path_part,
            is_ipv6,
        })
    }

    pub fn resolve(&self) -> Result<Vec<SocketAddr>, String> {
        let addrs: Vec<SocketAddr> = (self.host.as_str(), self.port)
            .to_socket_addrs()
            .map_err(|e| format!("failed to resolve '{}:{}': {e}", self.host, self.port))?
            .collect();
        if addrs.is_empty() {
            return Err(format!(
                "DNS resolution returned no addresses for '{}:{}'",
                self.host, self.port
            ));
        }
        Ok(addrs)
    }
}

fn parse_port(port_str: &str) -> Result<u16, String> {
    let port: u16 = port_str
        .parse()
        .map_err(|_| format!("invalid port '{port_str}'"))?;
    if port == 0 {
        return Err("port must be between 1 and 65535".to_string());
    }
    Ok(port)
}

/// Configuration for running an HTTP/1.1 benchmark.
#[derive(Debug, Clone)]
pub struct ProbeConfig {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub concurrency: usize,
    pub requests: usize,
    pub warmup: usize,
    pub timeout: Duration,
}

/// Result of a single HTTP/1.1 probe attempt.
#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub status_code: Option<u16>,
    pub connect_ns: u64,
    pub ttfb_ns: u64,
    pub rtt_ns: u64,
    pub bytes_read: u64,
    pub error: Option<String>,
}

/// Serializes an HTTP/1.1 request once so worker threads allocate zero request strings.
pub fn build_http_request(
    parsed: &ParsedUrl,
    method: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    let method_trimmed = method.trim();
    if method_trimmed.is_empty()
        || !method_trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!("invalid HTTP method '{method}'"));
    }

    let mut has_host = false;
    let mut has_user_agent = false;
    let mut has_accept = false;
    let mut has_connection = false;
    let mut has_content_length = false;
    let mut has_content_type = false;

    for (k, v) in headers {
        if k.is_empty() || k.contains('\r') || k.contains('\n') || k.contains(':') {
            return Err(format!("invalid header name '{k}'"));
        }
        if v.contains('\r') || v.contains('\n') {
            return Err(format!("invalid header value for '{k}' (contains CR/LF)"));
        }
        if k.eq_ignore_ascii_case("host") {
            has_host = true;
        } else if k.eq_ignore_ascii_case("user-agent") {
            has_user_agent = true;
        } else if k.eq_ignore_ascii_case("accept") {
            has_accept = true;
        } else if k.eq_ignore_ascii_case("connection") {
            has_connection = true;
        } else if k.eq_ignore_ascii_case("content-length") {
            has_content_length = true;
        } else if k.eq_ignore_ascii_case("content-type") {
            has_content_type = true;
        }
    }

    let mut req = Vec::with_capacity(256 + body.map_or(0, <[u8]>::len));
    req.extend_from_slice(method_trimmed.as_bytes());
    req.push(b' ');
    req.extend_from_slice(parsed.target_path.as_bytes());
    req.extend_from_slice(b" HTTP/1.1\r\n");

    if !has_host {
        req.extend_from_slice(b"Host: ");
        req.extend_from_slice(parsed.host_header.as_bytes());
        req.extend_from_slice(b"\r\n");
    }
    if !has_user_agent {
        req.extend_from_slice(b"User-Agent: coreblow-bench/0.1.0\r\n");
    }
    if !has_accept {
        req.extend_from_slice(b"Accept: */*\r\n");
    }
    if !has_connection {
        req.extend_from_slice(b"Connection: close\r\n");
    }

    if let Some(payload) = body {
        if !has_content_length {
            req.extend_from_slice(format!("Content-Length: {}\r\n", payload.len()).as_bytes());
        }
        if !has_content_type {
            req.extend_from_slice(b"Content-Type: application/json\r\n");
        }
    }

    for (k, v) in headers {
        req.extend_from_slice(k.as_bytes());
        req.extend_from_slice(b": ");
        req.extend_from_slice(v.as_bytes());
        req.extend_from_slice(b"\r\n");
    }

    req.extend_from_slice(b"\r\n");
    if let Some(payload) = body {
        req.extend_from_slice(payload);
    }

    Ok(req)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BodyFraming {
    Empty,
    ContentLength(u64),
    Chunked,
    ReadToEof,
}

struct ParsedResponseHead {
    status_code: u16,
    framing: BodyFraming,
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|pos| pos + 4)
}

fn parse_response_head(head_bytes: &[u8], is_head_method: bool) -> Result<ParsedResponseHead, String> {
    let head_str = std::str::from_utf8(head_bytes)
        .map_err(|_| "protocol_error: non-UTF8 response headers".to_string())?;
    let mut lines = head_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "protocol_error: empty HTTP response".to_string())?;

    let mut parts = status_line.split_ascii_whitespace();
    let version = parts
        .next()
        .ok_or_else(|| "protocol_error: missing HTTP version".to_string())?;
    if !version.starts_with("HTTP/1.") {
        return Err(format!(
            "protocol_error: unsupported response version '{version}'"
        ));
    }
    let code_str = parts
        .next()
        .ok_or_else(|| "protocol_error: missing HTTP status code".to_string())?;
    let status_code: u16 = code_str
        .parse()
        .map_err(|_| format!("protocol_error: invalid status code '{code_str}'"))?;

    let mut is_chunked = false;
    let mut content_length: Option<u64> = None;

    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim();
            let value = value.trim();
            if name.eq_ignore_ascii_case("transfer-encoding") {
                if value
                    .split(',')
                    .any(|token| token.trim().eq_ignore_ascii_case("chunked"))
                {
                    is_chunked = true;
                }
            } else if name.eq_ignore_ascii_case("content-length") {
                if let Ok(len) = value.parse::<u64>() {
                    content_length = Some(len);
                }
            }
        }
    }

    let framing = if is_head_method
        || (100..200).contains(&status_code)
        || status_code == 204
        || status_code == 304
    {
        BodyFraming::Empty
    } else if is_chunked {
        BodyFraming::Chunked
    } else if let Some(len) = content_length {
        BodyFraming::ContentLength(len)
    } else {
        BodyFraming::ReadToEof
    };

    Ok(ParsedResponseHead {
        status_code,
        framing,
    })
}

/// Incremental RFC 9112 chunked transfer-encoding decoder.
enum ChunkedState {
    SizeLine(Vec<u8>),
    Data(usize),
    DataCr,
    DataLf,
    Trailers(Vec<u8>),
    Done,
}

struct ChunkedDecoder {
    state: ChunkedState,
}

impl ChunkedDecoder {
    fn new() -> Self {
        Self {
            state: ChunkedState::SizeLine(Vec::with_capacity(16)),
        }
    }

    fn is_done(&self) -> bool {
        matches!(self.state, ChunkedState::Done)
    }

    fn feed(&mut self, mut input: &[u8]) -> Result<bool, String> {
        while !input.is_empty() {
            match &mut self.state {
                ChunkedState::Done => return Ok(true),
                ChunkedState::SizeLine(line) => {
                    let b = input[0];
                    input = &input[1..];
                    line.push(b);
                    if line.len() > 1024 {
                        return Err("protocol_error: chunk size line too long".to_string());
                    }
                    if line.ends_with(b"\r\n") {
                        let raw = std::str::from_utf8(&line[..line.len() - 2])
                            .map_err(|_| "protocol_error: invalid UTF-8 chunk size".to_string())?;
                        let size_hex = raw.split(';').next().unwrap_or("").trim();
                        let size = usize::from_str_radix(size_hex, 16).map_err(|_| {
                            format!("protocol_error: invalid chunk size '{size_hex}'")
                        })?;
                        if size == 0 {
                            self.state = ChunkedState::Trailers(Vec::new());
                        } else {
                            self.state = ChunkedState::Data(size);
                        }
                    }
                }
                ChunkedState::Data(remaining) => {
                    let consume = (*remaining).min(input.len());
                    *remaining -= consume;
                    input = &input[consume..];
                    if *remaining == 0 {
                        self.state = ChunkedState::DataCr;
                    }
                }
                ChunkedState::DataCr => {
                    let b = input[0];
                    input = &input[1..];
                    if b == b'\r' {
                        self.state = ChunkedState::DataLf;
                    } else if b == b'\n' {
                        self.state = ChunkedState::SizeLine(Vec::with_capacity(16));
                    } else {
                        return Err("protocol_error: missing CRLF after chunk data".to_string());
                    }
                }
                ChunkedState::DataLf => {
                    let b = input[0];
                    input = &input[1..];
                    if b == b'\n' {
                        self.state = ChunkedState::SizeLine(Vec::with_capacity(16));
                    } else {
                        return Err("protocol_error: malformed CRLF after chunk data".to_string());
                    }
                }
                ChunkedState::Trailers(line) => {
                    let b = input[0];
                    input = &input[1..];
                    line.push(b);
                    if line.len() > 8192 {
                        return Err("protocol_error: chunk trailer line too long".to_string());
                    }
                    if line.ends_with(b"\r\n") {
                        if line.len() == 2 {
                            self.state = ChunkedState::Done;
                            return Ok(true);
                        }
                        line.clear();
                    }
                }
            }
        }
        Ok(self.is_done())
    }
}

fn remaining_until(deadline: Instant) -> Result<Duration, String> {
    let now = Instant::now();
    if now >= deadline {
        Err("timeout".to_string())
    } else {
        Ok(deadline.saturating_duration_since(now))
    }
}

fn classify_io_error(phase: &str, err: &io::Error) -> String {
    match err.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => "timeout".to_string(),
        io::ErrorKind::ConnectionRefused => "connection_refused".to_string(),
        io::ErrorKind::ConnectionReset => "connection_reset".to_string(),
        io::ErrorKind::BrokenPipe => "broken_pipe".to_string(),
        io::ErrorKind::UnexpectedEof => "unexpected_eof".to_string(),
        _ => format!("{phase}_error: {}", err.kind()),
    }
}

fn connect_with_fallback(addrs: &[SocketAddr], deadline: Instant) -> Result<TcpStream, String> {
    let mut last_err: Option<String> = None;
    for addr in addrs {
        let rem = remaining_until(deadline)?;
        match TcpStream::connect_timeout(addr, rem) {
            Ok(stream) => return Ok(stream),
            Err(e) => {
                let classified = classify_io_error("connect", &e);
                if classified == "timeout" {
                    return Err("timeout".to_string());
                }
                last_err = Some(classified);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| "connect_error: no addresses".to_string()))
}

fn write_all_with_deadline(
    stream: &mut TcpStream,
    data: &[u8],
    deadline: Instant,
) -> Result<(), String> {
    let mut written = 0;
    while written < data.len() {
        let rem = remaining_until(deadline)?;
        stream
            .set_write_timeout(Some(rem))
            .map_err(|e| classify_io_error("write", &e))?;
        match stream.write(&data[written..]) {
            Ok(0) => return Err("write_error: zero bytes written".to_string()),
            Ok(n) => written += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(classify_io_error("write", &e)),
        }
    }
    Ok(())
}

/// Executes a single raw HTTP/1.1 probe measuring connect, TTFB/TTFT, and full RTT.
pub fn execute_probe(
    addrs: &[SocketAddr],
    request_bytes: &[u8],
    is_head_method: bool,
    timeout: Duration,
) -> ProbeOutcome {
    let t0 = Instant::now();
    let deadline = t0 + timeout;

    let mut stream = match connect_with_fallback(addrs, deadline) {
        Ok(s) => s,
        Err(err) => {
            let elapsed = t0.elapsed().as_nanos() as u64;
            return ProbeOutcome {
                status_code: None,
                connect_ns: elapsed,
                ttfb_ns: elapsed,
                rtt_ns: elapsed,
                bytes_read: 0,
                error: Some(err),
            };
        }
    };

    let connect_ns = t0.elapsed().as_nanos() as u64;
    let _ = stream.set_nodelay(true);

    if let Err(err) = write_all_with_deadline(&mut stream, request_bytes, deadline) {
        let rtt_ns = (t0.elapsed().as_nanos() as u64).max(connect_ns);
        return ProbeOutcome {
            status_code: None,
            connect_ns,
            ttfb_ns: rtt_ns,
            rtt_ns,
            bytes_read: 0,
            error: Some(err),
        };
    }

    let mut buf = [0u8; READ_BUF_SIZE];
    let mut header_buf: Vec<u8> = Vec::with_capacity(512);
    let mut parsed_head: Option<ParsedResponseHead> = None;
    let mut chunked_decoder: Option<ChunkedDecoder> = None;
    let mut body_bytes_read: u64 = 0;
    let mut total_bytes_read: u64 = 0;
    let mut ttfb_ns: Option<u64> = None;

    let read_result: Result<(), String> = loop {
        let rem = match remaining_until(deadline) {
            Ok(d) => d,
            Err(e) => break Err(e),
        };
        if let Err(e) = stream.set_read_timeout(Some(rem)) {
            break Err(classify_io_error("read", &e));
        }

        let n = match stream.read(&mut buf) {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => break Err(classify_io_error("read", &e)),
        };

        if n == 0 {
            match &parsed_head {
                None => break Err("unexpected_eof".to_string()),
                Some(head) => match head.framing {
                    BodyFraming::ReadToEof | BodyFraming::Empty => break Ok(()),
                    BodyFraming::ContentLength(expected) => {
                        if body_bytes_read >= expected {
                            break Ok(());
                        }
                        break Err("unexpected_eof".to_string());
                    }
                    BodyFraming::Chunked => {
                        if chunked_decoder.as_ref().is_some_and(ChunkedDecoder::is_done) {
                            break Ok(());
                        }
                        break Err("unexpected_eof".to_string());
                    }
                },
            }
        }

        if ttfb_ns.is_none() {
            ttfb_ns = Some((t0.elapsed().as_nanos() as u64).max(connect_ns));
        }
        total_bytes_read += n as u64;
        let chunk = &buf[..n];

        if parsed_head.is_none() {
            header_buf.extend_from_slice(chunk);
            if header_buf.len() > MAX_HEADER_BYTES {
                break Err("protocol_error: response headers exceeded 64 KiB".to_string());
            }
            if let Some(head_end) = find_header_end(&header_buf) {
                let head = match parse_response_head(&header_buf[..head_end], is_head_method) {
                    Ok(h) => h,
                    Err(e) => break Err(e),
                };
                let leftover = &header_buf[head_end..];
                let done = match head.framing {
                    BodyFraming::Empty => true,
                    BodyFraming::ContentLength(expected) => {
                        body_bytes_read += leftover.len() as u64;
                        body_bytes_read >= expected
                    }
                    BodyFraming::Chunked => {
                        let mut dec = ChunkedDecoder::new();
                        let finished = match dec.feed(leftover) {
                            Ok(f) => f,
                            Err(e) => break Err(e),
                        };
                        chunked_decoder = Some(dec);
                        finished
                    }
                    BodyFraming::ReadToEof => {
                        body_bytes_read += leftover.len() as u64;
                        false
                    }
                };
                parsed_head = Some(head);
                header_buf.clear();
                if done {
                    break Ok(());
                }
            }
        } else if let Some(head) = &parsed_head {
            match head.framing {
                BodyFraming::Empty => break Ok(()),
                BodyFraming::ContentLength(expected) => {
                    body_bytes_read += chunk.len() as u64;
                    if body_bytes_read >= expected {
                        break Ok(());
                    }
                }
                BodyFraming::Chunked => {
                    if let Some(dec) = chunked_decoder.as_mut() {
                        match dec.feed(chunk) {
                            Ok(true) => break Ok(()),
                            Ok(false) => {}
                            Err(e) => break Err(e),
                        }
                    }
                }
                BodyFraming::ReadToEof => {
                    body_bytes_read += chunk.len() as u64;
                }
            }
        }
    };

    let rtt_ns = (t0.elapsed().as_nanos() as u64).max(connect_ns);
    let final_ttfb = ttfb_ns.unwrap_or(rtt_ns).min(rtt_ns).max(connect_ns);

    match read_result {
        Ok(()) => ProbeOutcome {
            status_code: parsed_head.map(|h| h.status_code),
            connect_ns,
            ttfb_ns: final_ttfb,
            rtt_ns,
            bytes_read: total_bytes_read,
            error: None,
        },
        Err(err) => ProbeOutcome {
            status_code: parsed_head.map(|h| h.status_code),
            connect_ns,
            ttfb_ns: final_ttfb,
            rtt_ns,
            bytes_read: total_bytes_read,
            error: Some(err),
        },
    }
}

/// Runs warmup probes (discarded) followed by concurrent measured HTTP/1.1 probes.
pub fn run_benchmark(config: &ProbeConfig) -> Result<BenchmarkReport, String> {
    if config.concurrency == 0 {
        return Err("concurrency must be >= 1".to_string());
    }
    if config.requests == 0 {
        return Err("requests must be >= 1".to_string());
    }
    if config.timeout.is_zero() {
        return Err("timeout must be > 0ms".to_string());
    }

    let parsed = ParsedUrl::parse(&config.url)?;
    let addrs = parsed.resolve()?;
    let request_bytes = build_http_request(
        &parsed,
        &config.method,
        &config.headers,
        config.body.as_deref(),
    )?;
    let is_head_method = config.method.eq_ignore_ascii_case("HEAD");

    // Warmup phase (samples discarded)
    if config.warmup > 0 {
        let warmup_workers = config.concurrency.min(config.warmup).max(1);
        let warmup_counter = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..warmup_workers {
                scope.spawn(|| {
                    while warmup_counter.fetch_add(1, Ordering::Relaxed) < config.warmup {
                        let _ = execute_probe(
                            &addrs,
                            &request_bytes,
                            is_head_method,
                            config.timeout,
                        );
                    }
                });
            }
        });
    }

    // Measured phase (lock-free atomic work stealing + thread-local buffers)
    let workers = config.concurrency.min(config.requests).max(1);
    let request_counter = AtomicUsize::new(0);
    let bench_start = Instant::now();

    let per_worker_outcomes: Vec<Vec<ProbeOutcome>> = std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            handles.push(scope.spawn(|| {
                let mut local = Vec::with_capacity(config.requests / workers + 1);
                while request_counter.fetch_add(1, Ordering::Relaxed) < config.requests {
                    local.push(execute_probe(
                        &addrs,
                        &request_bytes,
                        is_head_method,
                        config.timeout,
                    ));
                }
                local
            }));
        }
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });

    let elapsed_secs = bench_start.elapsed().as_secs_f64();

    let mut connect_ns = Vec::with_capacity(config.requests);
    let mut ttfb_ns = Vec::with_capacity(config.requests);
    let mut rtt_ns = Vec::with_capacity(config.requests);
    let mut status_codes: BTreeMap<u16, usize> = BTreeMap::new();
    let mut errors: BTreeMap<String, usize> = BTreeMap::new();
    let mut successful_requests: usize = 0;
    let mut failed_requests: usize = 0;
    let mut total_bytes_read: u64 = 0;

    for worker_vec in per_worker_outcomes {
        for outcome in worker_vec {
            total_bytes_read += outcome.bytes_read;
            if let Some(err) = outcome.error {
                failed_requests += 1;
                *errors.entry(err).or_insert(0) += 1;
            } else {
                successful_requests += 1;
                if let Some(code) = outcome.status_code {
                    *status_codes.entry(code).or_insert(0) += 1;
                }
                connect_ns.push(outcome.connect_ns);
                ttfb_ns.push(outcome.ttfb_ns);
                rtt_ns.push(outcome.rtt_ns);
            }
        }
    }

    Ok(BenchmarkReport::from_inputs(ReportInputs {
        target_url: config.url.clone(),
        method: config.method.clone(),
        concurrency: config.concurrency,
        warmup_requests: config.warmup,
        total_requests: config.requests,
        successful_requests,
        failed_requests,
        elapsed_secs,
        total_bytes_read,
        status_codes,
        errors,
        connect_ns: &connect_ns,
        ttfb_ns: &ttfb_ns,
        rtt_ns: &rtt_ns,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_http_urls_and_rejects_invalid() {
        let u = ParsedUrl::parse("http://127.0.0.1:19496/health?verbose=1#frag").unwrap();
        assert_eq!(u.host, "127.0.0.1");
        assert_eq!(u.port, 19496);
        assert_eq!(u.host_header, "127.0.0.1:19496");
        assert_eq!(u.target_path, "/health?verbose=1");
        assert!(!u.is_ipv6);

        let default_port = ParsedUrl::parse("http://example.com").unwrap();
        assert_eq!(default_port.port, 80);
        assert_eq!(default_port.host_header, "example.com");
        assert_eq!(default_port.target_path, "/");

        let ipv6 = ParsedUrl::parse("http://[::1]:19496/api/chat").unwrap();
        assert_eq!(ipv6.host, "::1");
        assert_eq!(ipv6.port, 19496);
        assert_eq!(ipv6.host_header, "[::1]:19496");
        assert!(ipv6.is_ipv6);

        assert!(ParsedUrl::parse("https://127.0.0.1:19496/health").is_err());
        assert!(ParsedUrl::parse("127.0.0.1:19496/health").is_err());
        assert!(ParsedUrl::parse("http://127.0.0.1:0/health").is_err());
    }

    #[test]
    fn builds_http_request_with_headers_and_body() {
        let parsed = ParsedUrl::parse("http://127.0.0.1:19496/api/chat").unwrap();
        let req = build_http_request(
            &parsed,
            "POST",
            &[("Authorization".to_string(), "Bearer tok123".to_string())],
            Some(br#"{"prompt":"hi"}"#),
        )
        .unwrap();
        let text = String::from_utf8(req).unwrap();
        assert!(text.starts_with("POST /api/chat HTTP/1.1\r\n"));
        assert!(text.contains("Host: 127.0.0.1:19496\r\n"));
        assert!(text.contains("Content-Length: 15\r\n"));
        assert!(text.contains("Content-Type: application/json\r\n"));
        assert!(text.contains("Authorization: Bearer tok123\r\n"));
        assert!(text.ends_with("\r\n\r\n{\"prompt\":\"hi\"}"));
    }

    #[test]
    fn chunked_decoder_handles_single_byte_fragmentation() {
        let wire = b"5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nX-Trailer: ok\r\n\r\n";
        let mut dec = ChunkedDecoder::new();
        for (i, byte) in wire.iter().enumerate() {
            let done = dec.feed(&[*byte]).unwrap();
            if i + 1 < wire.len() {
                assert!(!done, "finished prematurely at index {i}");
            } else {
                assert!(done, "expected decoder to finish on final byte");
            }
        }
    }
}
