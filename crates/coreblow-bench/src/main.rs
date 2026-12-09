#![deny(clippy::all)]

mod http_probe;
mod stats;

use http_probe::{run_benchmark, ProbeConfig};
use std::env;
use std::process::ExitCode;
use std::time::Duration;

const DEFAULT_URL: &str = "http://127.0.0.1:19496/health";
const DEFAULT_CONCURRENCY: usize = 4;
const DEFAULT_REQUESTS: usize = 100;
const DEFAULT_WARMUP: usize = 5;
const DEFAULT_TIMEOUT_MS: u64 = 5000;
const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutputFormat {
    Human,
    Json,
    Markdown,
}

#[derive(Debug, Clone)]
struct CliOptions {
    config: ProbeConfig,
    format: OutputFormat,
}

enum ParseOutcome {
    Run(CliOptions),
    Help,
    Version,
}

fn usage() -> String {
    format!(
        "coreblow-bench {VERSION} — Zero-jitter pure-Rust HTTP/1.1 RTT & TTFT benchmarker\n\
\n\
USAGE:\n    coreblow-bench [OPTIONS] [URL]\n\
\n\
ARGS:\n    [URL]                        Target HTTP/1.1 URL [default: {DEFAULT_URL}]\n\
\n\
OPTIONS:\n        --url <URL>              Target HTTP/1.1 URL (alternative to positional URL)\n    -c, --concurrency <N>        Concurrent worker threads [default: {DEFAULT_CONCURRENCY}]\n    -n, --requests <N>           Total measured requests [default: {DEFAULT_REQUESTS}]\n    -w, --warmup <N>             Warmup requests discarded before timing [default: {DEFAULT_WARMUP}]\n    -X, --method <METHOD>        HTTP method [default: GET]\n    -H, --header <Name: Value>   Custom HTTP header (repeatable)\n        --token <TOKEN>          Bearer token (adds Authorization: Bearer <TOKEN>)\n    -d, --body <BODY>            Request body string\n    -t, --timeout-ms <MS>        Per-request timeout in milliseconds [default: {DEFAULT_TIMEOUT_MS}]\n        --json                   Emit machine-readable JSON report to stdout\n        --markdown               Emit Markdown summary table to stdout\n    -h, --help                   Show this help message\n    -V, --version                Print version\n"
    )
}

fn parse_header(raw: &str) -> Result<(String, String), String> {
    let (name, value) = raw
        .split_once(':')
        .ok_or_else(|| format!("invalid --header '{raw}': expected 'Name: Value'"))?;
    let name = name.trim();
    if name.is_empty() {
        return Err(format!("invalid --header '{raw}': empty header name"));
    }
    Ok((name.to_string(), value.trim().to_string()))
}

fn parse_args<I>(args: I) -> Result<ParseOutcome, String>
where
    I: IntoIterator<Item = String>,
{
    let mut iter = args.into_iter().peekable();

    let mut url: Option<String> = None;
    let mut concurrency = DEFAULT_CONCURRENCY;
    let mut requests = DEFAULT_REQUESTS;
    let mut warmup = DEFAULT_WARMUP;
    let mut method = "GET".to_string();
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut body: Option<Vec<u8>> = None;
    let mut timeout_ms = DEFAULT_TIMEOUT_MS;
    let mut format = OutputFormat::Human;

    while let Some(arg) = iter.next() {
        if arg == "-h" || arg == "--help" {
            return Ok(ParseOutcome::Help);
        }
        if arg == "-V" || arg == "--version" {
            return Ok(ParseOutcome::Version);
        }
        if arg == "--json" {
            format = OutputFormat::Json;
            continue;
        }
        if arg == "--markdown" {
            format = OutputFormat::Markdown;
            continue;
        }

        // Split `--flag=value` into `(flag, Some(value))`
        let (flag, inline_val) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_string(), Some(v.to_string())),
            _ => (arg.clone(), None),
        };

        let mut take_val = |flag_name: &str| -> Result<String, String> {
            if let Some(v) = inline_val.clone() {
                Ok(v)
            } else {
                iter.next()
                    .ok_or_else(|| format!("missing value for {flag_name}"))
            }
        };

        match flag.as_str() {
            "--url" => {
                url = Some(take_val("--url")?);
            }
            "-c" | "--concurrency" => {
                let raw = take_val(&flag)?;
                concurrency = raw
                    .parse::<usize>()
                    .map_err(|_| format!("invalid --concurrency '{raw}': expected positive integer"))?;
                if concurrency == 0 {
                    return Err("--concurrency must be >= 1".to_string());
                }
            }
            "-n" | "--requests" => {
                let raw = take_val(&flag)?;
                requests = raw
                    .parse::<usize>()
                    .map_err(|_| format!("invalid --requests '{raw}': expected positive integer"))?;
                if requests == 0 {
                    return Err("--requests must be >= 1".to_string());
                }
            }
            "-w" | "--warmup" => {
                let raw = take_val(&flag)?;
                warmup = raw
                    .parse::<usize>()
                    .map_err(|_| format!("invalid --warmup '{raw}': expected non-negative integer"))?;
            }
            "-X" | "--method" => {
                method = take_val(&flag)?.trim().to_ascii_uppercase();
            }
            "-H" | "--header" => {
                let raw = take_val(&flag)?;
                headers.push(parse_header(&raw)?);
            }
            "--token" => {
                let token = take_val("--token")?;
                if !token.is_empty() {
                    headers.push(("Authorization".to_string(), format!("Bearer {token}")));
                }
            }
            "-d" | "--body" => {
                let raw = take_val(&flag)?;
                body = Some(raw.into_bytes());
            }
            "-t" | "--timeout-ms" => {
                let raw = take_val(&flag)?;
                timeout_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --timeout-ms '{raw}': expected positive integer"))?;
                if timeout_ms == 0 {
                    return Err("--timeout-ms must be >= 1".to_string());
                }
            }
            other if other.starts_with('-') => {
                return Err(format!("unknown option '{other}' (use --help for usage)"));
            }
            positional => {
                if url.is_some() {
                    return Err(format!("unexpected extra positional argument '{positional}'"));
                }
                url = Some(positional.to_string());
            }
        }
    }

    Ok(ParseOutcome::Run(CliOptions {
        config: ProbeConfig {
            url: url.unwrap_or_else(|| DEFAULT_URL.to_string()),
            method,
            headers,
            body,
            concurrency,
            requests,
            warmup,
            timeout: Duration::from_millis(timeout_ms),
        },
        format,
    }))
}

fn run_cli<I>(args: I) -> Result<(String, ExitCode), String>
where
    I: IntoIterator<Item = String>,
{
    match parse_args(args)? {
        ParseOutcome::Help => Ok((usage(), ExitCode::SUCCESS)),
        ParseOutcome::Version => Ok((format!("coreblow-bench {VERSION}\n"), ExitCode::SUCCESS)),
        ParseOutcome::Run(opts) => {
            let report = run_benchmark(&opts.config)?;
            let rendered = match opts.format {
                OutputFormat::Human => report.format_human_table(),
                OutputFormat::Json => {
                    let mut json = report
                        .to_json_pretty()
                        .map_err(|e| format!("failed to serialize JSON report: {e}"))?;
                    json.push('\n');
                    json
                }
                OutputFormat::Markdown => report.format_markdown(),
            };
            let code = if report.successful_requests == 0 {
                ExitCode::FAILURE
            } else {
                ExitCode::SUCCESS
            };
            Ok((rendered, code))
        }
    }
}

fn main() -> ExitCode {
    match run_cli(env::args().skip(1)) {
        Ok((output, code)) => {
            print!("{output}");
            code
        }
        Err(err) => {
            eprintln!("coreblow-bench error: {err}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stats::BenchmarkReport;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;

    struct TestServer {
        addr: std::net::SocketAddr,
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl TestServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(std::net::TcpStream, usize) + Send + Sync + 'static,
        {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral listener");
            listener
                .set_nonblocking(true)
                .expect("set listener nonblocking");
            let addr = listener.local_addr().expect("listener local_addr");
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop);
            let handler = Arc::new(handler);
            let counter = Arc::new(AtomicUsize::new(0));

            let handle = thread::spawn(move || {
                while !stop_flag.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let idx = counter.fetch_add(1, Ordering::Relaxed);
                            let h = Arc::clone(&handler);
                            thread::spawn(move || h(stream, idx));
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(1));
                        }
                        Err(_) => break,
                    }
                }
            });

            Self {
                addr,
                stop,
                handle: Some(handle),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}{}", self.addr, path)
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> String {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut buf = Vec::new();
        let mut tmp = [0u8; 2048];
        let mut expected_total: Option<usize> = None;

        loop {
            match stream.read(&mut tmp) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if expected_total.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head_end = pos + 4;
                            let head = String::from_utf8_lossy(&buf[..head_end]);
                            let content_len = head
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        v.trim().parse::<usize>().ok()
                                    } else {
                                        None
                                    }
                                })
                                .unwrap_or(0);
                            expected_total = Some(head_end + content_len);
                        }
                    }
                    if let Some(total) = expected_total {
                        if buf.len() >= total {
                            break;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[test]
    fn cli_argument_parsing_defaults_and_flags() {
        let parsed = parse_args(Vec::<String>::new()).unwrap();
        match parsed {
            ParseOutcome::Run(opts) => {
                assert_eq!(opts.config.url, DEFAULT_URL);
                assert_eq!(opts.config.concurrency, DEFAULT_CONCURRENCY);
                assert_eq!(opts.config.requests, DEFAULT_REQUESTS);
                assert_eq!(opts.config.warmup, DEFAULT_WARMUP);
                assert_eq!(opts.config.method, "GET");
                assert_eq!(opts.config.timeout, Duration::from_millis(DEFAULT_TIMEOUT_MS));
                assert_eq!(opts.format, OutputFormat::Human);
            }
            _ => panic!("expected Run"),
        }

        let args: Vec<String> = [
            "--concurrency=8",
            "--requests",
            "50",
            "--warmup",
            "2",
            "--method",
            "post",
            "--header",
            "X-Custom: coreblow",
            "--body",
            "{\"ok\":true}",
            "--timeout-ms=1500",
            "--json",
            "http://127.0.0.1:19496/api/chat",
        ]
        .iter()
        .map(|s| (*s).to_string())
        .collect();

        match parse_args(args).unwrap() {
            ParseOutcome::Run(opts) => {
                assert_eq!(opts.config.url, "http://127.0.0.1:19496/api/chat");
                assert_eq!(opts.config.concurrency, 8);
                assert_eq!(opts.config.requests, 50);
                assert_eq!(opts.config.warmup, 2);
                assert_eq!(opts.config.method, "POST");
                assert_eq!(
                    opts.config.headers,
                    vec![("X-Custom".to_string(), "coreblow".to_string())]
                );
                assert_eq!(opts.config.body, Some(b"{\"ok\":true}".to_vec()));
                assert_eq!(opts.config.timeout, Duration::from_millis(1500));
                assert_eq!(opts.format, OutputFormat::Json);
            }
            _ => panic!("expected Run"),
        }
    }

    #[test]
    fn concurrent_http_probe_measures_rtt_ttfb_and_status_codes() {
        let server = TestServer::start(|mut stream, idx| {
            let _req = read_http_request(&mut stream);
            let (status, body) = match idx % 4 {
                0 => ("200 OK", "{\"status\":\"ok\"}"),
                1 => ("200 OK", "{\"status\":\"ok\"}"),
                2 => ("201 Created", "{\"created\":true}"),
                _ => ("503 Service Unavailable", "{\"busy\":true}"),
            };
            let resp = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let config = ProbeConfig {
            url: server.url("/health"),
            method: "GET".to_string(),
            headers: vec![],
            body: None,
            concurrency: 4,
            requests: 24,
            warmup: 4,
            timeout: Duration::from_secs(2),
        };

        let report = run_benchmark(&config).expect("benchmark should succeed");
        assert_eq!(report.total_requests, 24);
        assert_eq!(report.successful_requests, 24);
        assert_eq!(report.failed_requests, 0);
        assert!(report.throughput_rps > 0.0);
        assert!(report.total_bytes_read > 0);

        let total_status_counts: usize = report.status_codes.values().sum();
        assert_eq!(total_status_counts, 24);
        assert!(report.status_codes.contains_key(&200));
        assert!(report.status_codes.contains_key(&201));
        assert!(report.status_codes.contains_key(&503));

        // Monotonic invariants: min <= p50 <= p90 <= p95 <= p99 <= max
        for stats in [&report.connect, &report.ttfb, &report.rtt] {
            assert_eq!(stats.count, 24);
            assert!(stats.min_ms <= stats.p50_ms);
            assert!(stats.p50_ms <= stats.p90_ms);
            assert!(stats.p90_ms <= stats.p95_ms);
            assert!(stats.p95_ms <= stats.p99_ms);
            assert!(stats.p99_ms <= stats.max_ms);
        }
        assert!(report.connect.mean_ms <= report.ttfb.mean_ms);
        assert!(report.ttfb.mean_ms <= report.rtt.mean_ms);

        // Histogram accounts for all 24 samples
        let hist_total: usize = report.rtt_histogram.iter().map(|b| b.count).sum();
        assert_eq!(hist_total, 24);
    }

    #[test]
    fn custom_method_headers_body_and_chunked_streaming_ttfb_vs_rtt() {
        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured_srv = Arc::clone(&captured);

        let server = TestServer::start(move |mut stream, _idx| {
            let req = read_http_request(&mut stream);
            captured_srv.lock().unwrap().push(req);

            let head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nfirst\r\n";
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.flush();

            // Simulate streaming tail delay after TTFB
            thread::sleep(Duration::from_millis(25));
            let tail = "6\r\nsecond\r\n0\r\n\r\n";
            let _ = stream.write_all(tail.as_bytes());
            let _ = stream.flush();
        });

        let args: Vec<String> = [
            "--url",
            &server.url("/api/chat/stream"),
            "--method",
            "POST",
            "--header",
            "X-CoreBlow-Bench: yes",
            "--token",
            "secret-token",
            "--body",
            "{\"prompt\":\"hello\"}",
            "--concurrency",
            "2",
            "--requests",
            "4",
            "--warmup",
            "0",
            "--timeout-ms",
            "2000",
            "--json",
        ]
        .iter()
        .map(|s| (*s).to_string())
        .collect();

        let (output, exit_code) = run_cli(args).expect("cli run should succeed");
        assert_eq!(exit_code, ExitCode::SUCCESS);

        let report: BenchmarkReport = serde_json::from_str(&output).expect("valid JSON output");
        assert_eq!(report.successful_requests, 4);
        assert_eq!(report.failed_requests, 0);
        assert_eq!(report.status_codes.get(&200), Some(&4));
        // Streaming tail slept 25ms, so RTT must exceed TTFB meaningfully
        assert!(
            report.rtt.min_ms >= 20.0,
            "expected RTT >= 20ms, got {}",
            report.rtt.min_ms
        );
        assert!(
            report.ttfb.mean_ms < report.rtt.mean_ms,
            "expected TTFB ({}) < RTT ({})",
            report.ttfb.mean_ms,
            report.rtt.mean_ms
        );

        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 4);
        for req in reqs.iter() {
            assert!(req.starts_with("POST /api/chat/stream HTTP/1.1\r\n"));
            assert!(req.contains("X-CoreBlow-Bench: yes\r\n"));
            assert!(req.contains("Authorization: Bearer secret-token\r\n"));
            assert!(req.ends_with("{\"prompt\":\"hello\"}"));
        }
    }

    #[test]
    fn timeout_handling_counts_stalled_responses_as_timeout() {
        let server = TestServer::start(|mut stream, _idx| {
            let _req = read_http_request(&mut stream);
            // Stall longer than client timeout without sending response
            thread::sleep(Duration::from_millis(300));
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        });

        let args: Vec<String> = [
            "--concurrency",
            "2",
            "--requests",
            "4",
            "--warmup",
            "0",
            "--timeout-ms",
            "50",
            "--json",
            &server.url("/slow"),
        ]
        .iter()
        .map(|s| (*s).to_string())
        .collect();

        let (output, exit_code) = run_cli(args).expect("cli should produce report even on timeouts");
        assert_eq!(exit_code, ExitCode::FAILURE);

        let report: BenchmarkReport = serde_json::from_str(&output).expect("valid JSON report");
        assert_eq!(report.total_requests, 4);
        assert_eq!(report.successful_requests, 0);
        assert_eq!(report.failed_requests, 4);
        assert_eq!(report.errors.get("timeout"), Some(&4));
    }
}
