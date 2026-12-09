use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt::Write as _;

const NS_PER_MS: f64 = 1_000_000.0;
const DEFAULT_HISTOGRAM_BUCKETS: usize = 10;

/// Exact percentile summary in milliseconds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Percentiles {
    pub p50_ms: f64,
    pub p90_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
}

impl Percentiles {
    fn zero() -> Self {
        Self {
            p50_ms: 0.0,
            p90_ms: 0.0,
            p95_ms: 0.0,
            p99_ms: 0.0,
        }
    }
}

/// Descriptive latency statistics computed from nanosecond samples.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LatencyStats {
    pub count: usize,
    pub min_ms: f64,
    pub max_ms: f64,
    pub mean_ms: f64,
    pub stddev_ms: f64,
    pub p50_ms: f64,
    pub p90_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub nearest_rank: Percentiles,
    pub interpolated: Percentiles,
}

impl LatencyStats {
    /// Computes exact min, max, mean, population stddev, and both nearest-rank
    /// and R-7 linear-interpolated percentiles from raw nanosecond samples.
    pub fn from_nanos(samples_ns: &[u64]) -> Self {
        if samples_ns.is_empty() {
            return Self {
                count: 0,
                min_ms: 0.0,
                max_ms: 0.0,
                mean_ms: 0.0,
                stddev_ms: 0.0,
                p50_ms: 0.0,
                p90_ms: 0.0,
                p95_ms: 0.0,
                p99_ms: 0.0,
                nearest_rank: Percentiles::zero(),
                interpolated: Percentiles::zero(),
            };
        }

        let mut sorted: Vec<u64> = samples_ns.to_vec();
        sorted.sort_unstable();

        let sorted_ms: Vec<f64> = sorted.iter().map(|&ns| ns as f64 / NS_PER_MS).collect();
        let n = sorted_ms.len();
        let min_ms = sorted_ms[0];
        let max_ms = sorted_ms[n - 1];

        let sum_ns: u128 = sorted.iter().map(|&ns| u128::from(ns)).sum();
        let mean_ms = (sum_ns as f64 / n as f64) / NS_PER_MS;

        let variance = if n <= 1 {
            0.0
        } else {
            let sum_sq_diff: f64 = sorted_ms
                .iter()
                .map(|&v| {
                    let diff = v - mean_ms;
                    diff * diff
                })
                .sum();
            sum_sq_diff / n as f64
        };
        let stddev_ms = variance.sqrt();

        let nearest_rank = Percentiles {
            p50_ms: percentile_nearest_rank(&sorted_ms, 50.0),
            p90_ms: percentile_nearest_rank(&sorted_ms, 90.0),
            p95_ms: percentile_nearest_rank(&sorted_ms, 95.0),
            p99_ms: percentile_nearest_rank(&sorted_ms, 99.0),
        };

        let interpolated = Percentiles {
            p50_ms: percentile_interpolated(&sorted_ms, 50.0),
            p90_ms: percentile_interpolated(&sorted_ms, 90.0),
            p95_ms: percentile_interpolated(&sorted_ms, 95.0),
            p99_ms: percentile_interpolated(&sorted_ms, 99.0),
        };

        Self {
            count: n,
            min_ms,
            max_ms,
            mean_ms,
            stddev_ms,
            p50_ms: interpolated.p50_ms,
            p90_ms: interpolated.p90_ms,
            p95_ms: interpolated.p95_ms,
            p99_ms: interpolated.p99_ms,
            nearest_rank,
            interpolated,
        }
    }
}

/// Nearest-rank percentile over a pre-sorted ascending slice.
/// Matches `ceil((p / 100) * n) - 1` clamped to `[0, n - 1]`.
pub fn percentile_nearest_rank(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let clamped_p = p.clamp(0.0, 100.0);
    if clamped_p <= 0.0 {
        return sorted[0];
    }
    let rank = ((clamped_p / 100.0) * sorted.len() as f64).ceil() as usize;
    let idx = rank.saturating_sub(1).min(sorted.len() - 1);
    sorted[idx]
}

/// Linear-interpolated (R-7 / NIST) percentile over a pre-sorted ascending slice.
pub fn percentile_interpolated(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let clamped_p = p.clamp(0.0, 100.0);
    let pos = (clamped_p / 100.0) * (sorted.len() - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    let frac = pos - lo as f64;
    sorted[lo] + frac * (sorted[hi] - sorted[lo])
}

/// Single bucket in a latency distribution histogram.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistogramBucket {
    pub lower_ms: f64,
    pub upper_ms: f64,
    pub count: usize,
    pub percent: f64,
}

/// Builds an equal-width latency histogram over nanosecond samples.
pub fn build_histogram(samples_ns: &[u64], max_buckets: usize) -> Vec<HistogramBucket> {
    if samples_ns.is_empty() || max_buckets == 0 {
        return Vec::new();
    }

    let mut min_ns = u64::MAX;
    let mut max_ns = 0u64;
    for &s in samples_ns {
        if s < min_ns {
            min_ns = s;
        }
        if s > max_ns {
            max_ns = s;
        }
    }

    let total = samples_ns.len();
    if min_ns == max_ns {
        let v = min_ns as f64 / NS_PER_MS;
        return vec![HistogramBucket {
            lower_ms: v,
            upper_ms: v,
            count: total,
            percent: 100.0,
        }];
    }

    let bucket_count = max_buckets.min(total).max(1);
    let min_ms = min_ns as f64 / NS_PER_MS;
    let max_ms = max_ns as f64 / NS_PER_MS;
    let span = max_ms - min_ms;
    let width = span / bucket_count as f64;

    let mut counts = vec![0usize; bucket_count];
    for &s in samples_ns {
        let ms = s as f64 / NS_PER_MS;
        let raw_idx = ((ms - min_ms) / width).floor() as usize;
        let idx = raw_idx.min(bucket_count - 1);
        counts[idx] += 1;
    }

    counts
        .into_iter()
        .enumerate()
        .map(|(i, count)| {
            let lower_ms = min_ms + width * i as f64;
            let upper_ms = if i + 1 == bucket_count {
                max_ms
            } else {
                min_ms + width * (i + 1) as f64
            };
            HistogramBucket {
                lower_ms,
                upper_ms,
                count,
                percent: (count as f64 / total as f64) * 100.0,
            }
        })
        .collect()
}

/// Complete aggregated report for a benchmark execution.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BenchmarkReport {
    pub target_url: String,
    pub method: String,
    pub concurrency: usize,
    pub warmup_requests: usize,
    pub total_requests: usize,
    pub successful_requests: usize,
    pub failed_requests: usize,
    pub elapsed_secs: f64,
    pub throughput_rps: f64,
    pub successful_rps: f64,
    pub total_bytes_read: u64,
    pub throughput_bytes_per_sec: f64,
    pub status_codes: BTreeMap<u16, usize>,
    pub errors: BTreeMap<String, usize>,
    pub connect: LatencyStats,
    pub ttfb: LatencyStats,
    pub rtt: LatencyStats,
    pub rtt_histogram: Vec<HistogramBucket>,
}

/// Inputs used to construct a [`BenchmarkReport`].
pub struct ReportInputs<'a> {
    pub target_url: String,
    pub method: String,
    pub concurrency: usize,
    pub warmup_requests: usize,
    pub total_requests: usize,
    pub successful_requests: usize,
    pub failed_requests: usize,
    pub elapsed_secs: f64,
    pub total_bytes_read: u64,
    pub status_codes: BTreeMap<u16, usize>,
    pub errors: BTreeMap<String, usize>,
    pub connect_ns: &'a [u64],
    pub ttfb_ns: &'a [u64],
    pub rtt_ns: &'a [u64],
}

impl BenchmarkReport {
    pub fn from_inputs(inputs: ReportInputs<'_>) -> Self {
        let elapsed_secs = inputs.elapsed_secs.max(0.0);
        let throughput_rps = if elapsed_secs > 0.0 {
            inputs.total_requests as f64 / elapsed_secs
        } else {
            0.0
        };
        let successful_rps = if elapsed_secs > 0.0 {
            inputs.successful_requests as f64 / elapsed_secs
        } else {
            0.0
        };
        let throughput_bytes_per_sec = if elapsed_secs > 0.0 {
            inputs.total_bytes_read as f64 / elapsed_secs
        } else {
            0.0
        };

        Self {
            target_url: inputs.target_url,
            method: inputs.method,
            concurrency: inputs.concurrency,
            warmup_requests: inputs.warmup_requests,
            total_requests: inputs.total_requests,
            successful_requests: inputs.successful_requests,
            failed_requests: inputs.failed_requests,
            elapsed_secs,
            throughput_rps,
            successful_rps,
            total_bytes_read: inputs.total_bytes_read,
            throughput_bytes_per_sec,
            status_codes: inputs.status_codes,
            errors: inputs.errors,
            connect: LatencyStats::from_nanos(inputs.connect_ns),
            ttfb: LatencyStats::from_nanos(inputs.ttfb_ns),
            rtt: LatencyStats::from_nanos(inputs.rtt_ns),
            rtt_histogram: build_histogram(inputs.rtt_ns, DEFAULT_HISTOGRAM_BUCKETS),
        }
    }

    pub fn to_json_pretty(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string_pretty(self)
    }

    pub fn format_human_table(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "CoreBlow Bench (pure-Rust HTTP/1.1 RTT & TTFT)");
        let _ = writeln!(
            out,
            "================================================================================"
        );
        let _ = writeln!(out, "Target       : {} {}", self.method, self.target_url);
        let _ = writeln!(
            out,
            "Config       : requests={} concurrency={} warmup={}",
            self.total_requests, self.concurrency, self.warmup_requests
        );
        let _ = writeln!(
            out,
            "Summary      : ok={} failed={} elapsed={:.4}s throughput={:.2} req/s (ok {:.2} req/s)",
            self.successful_requests,
            self.failed_requests,
            self.elapsed_secs,
            self.throughput_rps,
            self.successful_rps
        );
        let _ = writeln!(
            out,
            "Transfer     : {} bytes ({:.2} KiB/s)",
            self.total_bytes_read,
            self.throughput_bytes_per_sec / 1024.0
        );

        if !self.status_codes.is_empty() {
            let codes: Vec<String> = self
                .status_codes
                .iter()
                .map(|(code, count)| format!("[{code}]={count}"))
                .collect();
            let _ = writeln!(out, "Status Codes : {}", codes.join("  "));
        }

        if !self.errors.is_empty() {
            let errs: Vec<String> = self
                .errors
                .iter()
                .map(|(kind, count)| format!("{kind}={count}"))
                .collect();
            let _ = writeln!(out, "Errors       : {}", errs.join("  "));
        }

        let _ = writeln!(out);
        let _ = writeln!(
            out,
            "Latency (ms, linear-interpolated percentiles)"
        );
        let _ = writeln!(
            out,
            "{:<10} {:>9} {:>9} {:>9} {:>9} {:>9} {:>9} {:>9} {:>9}",
            "Metric", "Min", "Mean", "StdDev", "p50", "p90", "p95", "p99", "Max"
        );
        let _ = writeln!(
            out,
            "{:-<10} {:-<9} {:-<9} {:-<9} {:-<9} {:-<9} {:-<9} {:-<9} {:-<9}",
            "", "", "", "", "", "", "", "", ""
        );
        write_latency_row(&mut out, "Connect", &self.connect, false);
        write_latency_row(&mut out, "TTFB/TTFT", &self.ttfb, false);
        write_latency_row(&mut out, "RTT", &self.rtt, false);

        let _ = writeln!(out);
        let _ = writeln!(out, "Percentiles (ms, nearest-rank)");
        let _ = writeln!(
            out,
            "{:<10} {:>9} {:>9} {:>9} {:>9}",
            "Metric", "p50", "p90", "p95", "p99"
        );
        let _ = writeln!(
            out,
            "{:-<10} {:-<9} {:-<9} {:-<9} {:-<9}",
            "", "", "", "", ""
        );
        write_nearest_row(&mut out, "Connect", &self.connect.nearest_rank);
        write_nearest_row(&mut out, "TTFB/TTFT", &self.ttfb.nearest_rank);
        write_nearest_row(&mut out, "RTT", &self.rtt.nearest_rank);

        if !self.rtt_histogram.is_empty() {
            let _ = writeln!(out);
            let _ = writeln!(out, "RTT Latency Histogram");
            let max_count = self
                .rtt_histogram
                .iter()
                .map(|b| b.count)
                .max()
                .unwrap_or(1)
                .max(1);
            const BAR_WIDTH: usize = 32;
            for bucket in &self.rtt_histogram {
                let filled = ((bucket.count as f64 / max_count as f64) * BAR_WIDTH as f64).round()
                    as usize;
                let bar = "#".repeat(filled);
                let _ = writeln!(
                    out,
                    "  [{:>8.3}ms .. {:>8.3}ms] {:>6} ({:>5.1}%) | {}",
                    bucket.lower_ms, bucket.upper_ms, bucket.count, bucket.percent, bar
                );
            }
        }

        out
    }

    pub fn format_markdown(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "# CoreBlow Bench RTT & TTFT Profile");
        let _ = writeln!(out);
        let _ = writeln!(out, "- **Target**: `{} {}`", self.method, self.target_url);
        let _ = writeln!(
            out,
            "- **Requests**: {}/{} successful (concurrency={}, warmup={})",
            self.successful_requests, self.total_requests, self.concurrency, self.warmup_requests
        );
        let _ = writeln!(
            out,
            "- **Throughput**: {:.2} req/s ({:.4}s elapsed)",
            self.throughput_rps, self.elapsed_secs
        );
        let _ = writeln!(out);
        let _ = writeln!(
            out,
            "| Metric | Min (ms) | Mean (ms) | StdDev (ms) | p50 (ms) | p90 (ms) | p95 (ms) | p99 (ms) | Max (ms) |"
        );
        let _ = writeln!(
            out,
            "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
        );
        for (label, stats) in [
            ("Connect", &self.connect),
            ("TTFB / TTFT", &self.ttfb),
            ("RTT", &self.rtt),
        ] {
            let _ = writeln!(
                out,
                "| {} | {:.3} | {:.3} | {:.3} | {:.3} | {:.3} | {:.3} | {:.3} | {:.3} |",
                label,
                stats.min_ms,
                stats.mean_ms,
                stats.stddev_ms,
                stats.p50_ms,
                stats.p90_ms,
                stats.p95_ms,
                stats.p99_ms,
                stats.max_ms
            );
        }
        out
    }
}

fn write_latency_row(out: &mut String, label: &str, stats: &LatencyStats, use_nearest: bool) {
    let pct = if use_nearest {
        &stats.nearest_rank
    } else {
        &stats.interpolated
    };
    let _ = writeln!(
        out,
        "{:<10} {:>9.3} {:>9.3} {:>9.3} {:>9.3} {:>9.3} {:>9.3} {:>9.3} {:>9.3}",
        label,
        stats.min_ms,
        stats.mean_ms,
        stats.stddev_ms,
        pct.p50_ms,
        pct.p90_ms,
        pct.p95_ms,
        pct.p99_ms,
        stats.max_ms
    );
}

fn write_nearest_row(out: &mut String, label: &str, pct: &Percentiles) {
    let _ = writeln!(
        out,
        "{:<10} {:>9.3} {:>9.3} {:>9.3} {:>9.3}",
        label, pct.p50_ms, pct.p90_ms, pct.p95_ms, pct.p99_ms
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx_eq(a: f64, b: f64, eps: f64) {
        assert!(
            (a - b).abs() <= eps,
            "expected {a} to be within {eps} of {b} (diff={})",
            (a - b).abs()
        );
    }

    #[test]
    fn empty_samples_produce_zero_stats() {
        let stats = LatencyStats::from_nanos(&[]);
        assert_eq!(stats.count, 0);
        assert_eq!(stats.min_ms, 0.0);
        assert_eq!(stats.max_ms, 0.0);
        assert_eq!(stats.mean_ms, 0.0);
        assert_eq!(stats.stddev_ms, 0.0);
        assert_eq!(stats.p50_ms, 0.0);
        assert_eq!(stats.p99_ms, 0.0);
        assert!(build_histogram(&[], 10).is_empty());
    }

    #[test]
    fn single_sample_stats_and_histogram() {
        let stats = LatencyStats::from_nanos(&[2_500_000]);
        assert_eq!(stats.count, 1);
        approx_eq(stats.min_ms, 2.5, 1e-9);
        approx_eq(stats.max_ms, 2.5, 1e-9);
        approx_eq(stats.mean_ms, 2.5, 1e-9);
        approx_eq(stats.stddev_ms, 0.0, 1e-9);
        approx_eq(stats.nearest_rank.p50_ms, 2.5, 1e-9);
        approx_eq(stats.nearest_rank.p99_ms, 2.5, 1e-9);
        approx_eq(stats.interpolated.p50_ms, 2.5, 1e-9);
        approx_eq(stats.interpolated.p99_ms, 2.5, 1e-9);

        let hist = build_histogram(&[2_500_000], 10);
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0].count, 1);
        approx_eq(hist[0].percent, 100.0, 1e-9);
    }

    #[test]
    fn exact_percentiles_nearest_rank_and_interpolated() {
        // 1.0 ms through 100.0 ms (unsorted input to verify sorting)
        let mut samples_ns: Vec<u64> = (1..=100).map(|v| v * 1_000_000).collect();
        samples_ns.reverse();

        let stats = LatencyStats::from_nanos(&samples_ns);
        assert_eq!(stats.count, 100);
        approx_eq(stats.min_ms, 1.0, 1e-9);
        approx_eq(stats.max_ms, 100.0, 1e-9);
        approx_eq(stats.mean_ms, 50.5, 1e-9);
        // Population stddev of 1..=100 is sqrt((100^2 - 1) / 12) = sqrt(833.25) ~= 28.8660700477
        approx_eq(stats.stddev_ms, (833.25_f64).sqrt(), 1e-9);

        // Nearest-rank for n=100: ceil(0.50*100)-1 = 49 -> 50.0, p90 -> 90.0, p95 -> 95.0, p99 -> 99.0
        approx_eq(stats.nearest_rank.p50_ms, 50.0, 1e-9);
        approx_eq(stats.nearest_rank.p90_ms, 90.0, 1e-9);
        approx_eq(stats.nearest_rank.p95_ms, 95.0, 1e-9);
        approx_eq(stats.nearest_rank.p99_ms, 99.0, 1e-9);

        // R-7 linear interpolation for n=100: pos = (p/100)*99
        // p50: pos=49.5 -> 50.5, p90: pos=89.1 -> 90.1, p95: pos=94.05 -> 95.05, p99: pos=98.01 -> 99.01
        approx_eq(stats.interpolated.p50_ms, 50.5, 1e-9);
        approx_eq(stats.interpolated.p90_ms, 90.1, 1e-9);
        approx_eq(stats.interpolated.p95_ms, 95.05, 1e-9);
        approx_eq(stats.interpolated.p99_ms, 99.01, 1e-9);

        // Convenience fields mirror linear-interpolated percentiles
        assert_eq!(stats.p50_ms, stats.interpolated.p50_ms);
        assert_eq!(stats.p95_ms, stats.interpolated.p95_ms);
        assert_eq!(stats.p99_ms, stats.interpolated.p99_ms);
    }

    #[test]
    fn histogram_preserves_total_sample_count() {
        let samples_ns: Vec<u64> = (1..=100).map(|v| v * 100_000).collect();
        let hist = build_histogram(&samples_ns, 10);
        assert_eq!(hist.len(), 10);
        let sum_counts: usize = hist.iter().map(|b| b.count).sum();
        assert_eq!(sum_counts, 100);
        let sum_pct: f64 = hist.iter().map(|b| b.percent).sum();
        approx_eq(sum_pct, 100.0, 1e-9);
        approx_eq(hist[0].lower_ms, 0.1, 1e-9);
        approx_eq(hist[9].upper_ms, 10.0, 1e-9);
    }

    #[test]
    fn report_json_and_human_formatting() {
        let mut status_codes = BTreeMap::new();
        status_codes.insert(200, 4);
        let report = BenchmarkReport::from_inputs(ReportInputs {
            target_url: "http://127.0.0.1:19496/health".to_string(),
            method: "GET".to_string(),
            concurrency: 2,
            warmup_requests: 1,
            total_requests: 4,
            successful_requests: 4,
            failed_requests: 0,
            elapsed_secs: 0.2,
            total_bytes_read: 512,
            status_codes,
            errors: BTreeMap::new(),
            connect_ns: &[100_000, 120_000, 150_000, 200_000],
            ttfb_ns: &[300_000, 350_000, 400_000, 500_000],
            rtt_ns: &[400_000, 450_000, 550_000, 700_000],
        });

        approx_eq(report.throughput_rps, 20.0, 1e-9);
        approx_eq(report.successful_rps, 20.0, 1e-9);

        let json = report.to_json_pretty().expect("serialize report");
        let parsed: BenchmarkReport = serde_json::from_str(&json).expect("deserialize report");
        assert_eq!(parsed.target_url, report.target_url);
        assert_eq!(parsed.status_codes.get(&200), Some(&4));

        let table = report.format_human_table();
        assert!(table.contains("CoreBlow Bench"));
        assert!(table.contains("RTT Latency Histogram"));
        assert!(table.contains("[200]=4"));

        let md = report.format_markdown();
        assert!(md.contains("# CoreBlow Bench RTT & TTFT Profile"));
        assert!(md.contains("| RTT |"));
    }
}
