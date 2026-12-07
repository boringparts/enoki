use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::rc::Rc;
use std::time::Duration;

use serde_json::{Value, json};

use crate::buffer::{BufferStats, now};

/// Number of recent durations retained for the per-collector p95 calculation.
const RECENT_LIMIT: usize = 64;
/// Error messages are summaries; the local socket must not expose unbounded script output.
const ERROR_LIMIT: usize = 512;

pub const METRIC_DURATION_MS: &str = "edge.collector.duration_ms";
pub const METRIC_STEPS: &str = "edge.collector.steps";
pub const METRIC_BACKLOG_COUNT: &str = "edge.buffer.backlog_count";
pub const METRIC_BACKLOG_BYTES: &str = "edge.buffer.backlog_bytes";
pub const METRIC_UPLOAD_RTT_MS: &str = "edge.uplink.last_rtt_ms";
pub const METRIC_UPLOAD_SUCCESS_AT: &str = "edge.uplink.last_success_at";

/// Aggregates edge runtime facts without any latency warning threshold.
///
/// Every task runs on the current-thread runtime, so the sink shares one `RefCell`
/// instead of paying cross-thread synchronization for diagnostics.
pub struct TelemetrySink {
    started_at: i64,
    state: RefCell<State>,
}

#[derive(Default)]
struct State {
    collectors: BTreeMap<String, CollectorTelemetry>,
    upload: UploadTelemetry,
    backlog_count: usize,
    backlog_bytes: usize,
}

#[derive(Default)]
struct CollectorTelemetry {
    runs: u64,
    failures: u64,
    last_duration_ms: f64,
    max_duration_ms: f64,
    recent_durations: VecDeque<f64>,
    last_steps: Option<u64>,
    max_steps: Option<u64>,
    last_error: Option<String>,
    last_run_at: i64,
    last_failure_at: Option<i64>,
}

#[derive(Default)]
struct UploadTelemetry {
    attempts: u64,
    successes: u64,
    failures: u64,
    consecutive_failures: u64,
    last_rtt_ms: Option<f64>,
    last_success_at: Option<i64>,
    last_error: Option<&'static str>,
}

impl TelemetrySink {
    pub fn new() -> Rc<Self> {
        Rc::new(Self {
            started_at: now(),
            state: RefCell::new(State::default()),
        })
    }

    /// Records one completed collector run. `steps` is present only for step-metered scripts.
    pub fn record_collection(
        &self,
        collector_id: &str,
        duration: Duration,
        steps: Option<u64>,
        error: Option<&str>,
    ) {
        let at = now();
        let duration_ms = duration.as_secs_f64() * 1000.0;
        let mut state = self.state.borrow_mut();
        let entry = state.collectors.entry(collector_id.to_owned()).or_default();
        entry.runs += 1;
        entry.last_duration_ms = duration_ms;
        entry.max_duration_ms = entry.max_duration_ms.max(duration_ms);
        if entry.recent_durations.len() == RECENT_LIMIT {
            entry.recent_durations.pop_front();
        }
        entry.recent_durations.push_back(duration_ms);
        entry.last_run_at = at;
        if let Some(steps) = steps {
            entry.last_steps = Some(steps);
            entry.max_steps = Some(entry.max_steps.unwrap_or(0).max(steps));
        }
        if let Some(error) = error {
            entry.failures += 1;
            entry.last_failure_at = Some(at);
            entry.last_error = Some(error.chars().take(ERROR_LIMIT).collect());
        } else {
            entry.last_error = None;
        }
    }

    pub fn record_buffer(&self, backlog: BufferStats) {
        let mut state = self.state.borrow_mut();
        state.backlog_count = backlog.count;
        state.backlog_bytes = backlog.bytes;
    }

    pub fn record_upload_success(&self, rtt: Duration) {
        let mut state = self.state.borrow_mut();
        let upload = &mut state.upload;
        upload.attempts += 1;
        upload.successes += 1;
        upload.consecutive_failures = 0;
        upload.last_rtt_ms = Some(rtt.as_secs_f64() * 1000.0);
        upload.last_success_at = Some(now());
        upload.last_error = None;
    }

    pub fn record_upload_failure(&self, error: &'static str) {
        let mut state = self.state.borrow_mut();
        let upload = &mut state.upload;
        upload.attempts += 1;
        upload.failures += 1;
        upload.consecutive_failures += 1;
        upload.last_error = Some(error);
    }

    /// Drops telemetry for collectors removed by a configuration reload.
    pub fn retain_collectors<'a>(&self, active: impl IntoIterator<Item = &'a String>) {
        let active: BTreeSet<_> = active.into_iter().collect();
        self.state
            .borrow_mut()
            .collectors
            .retain(|id, _| active.contains(id));
    }

    /// Envelope metrics describe this run plus the live buffer and last upload state.
    pub fn metrics(
        &self,
        duration: Duration,
        steps: Option<u64>,
        backlog: BufferStats,
    ) -> Vec<Value> {
        let mut state = self.state.borrow_mut();
        state.backlog_count = backlog.count;
        state.backlog_bytes = backlog.bytes;
        let mut metrics = vec![metric(
            METRIC_DURATION_MS,
            "ms",
            &json!(duration.as_secs_f64() * 1000.0),
        )];
        if let Some(steps) = steps {
            metrics.push(metric(METRIC_STEPS, "count", &json!(steps)));
        }
        metrics.push(metric(
            METRIC_BACKLOG_COUNT,
            "count",
            &json!(state.backlog_count),
        ));
        metrics.push(metric(
            METRIC_BACKLOG_BYTES,
            "bytes",
            &json!(state.backlog_bytes),
        ));
        if let Some(rtt) = state.upload.last_rtt_ms {
            metrics.push(metric(METRIC_UPLOAD_RTT_MS, "ms", &json!(rtt)));
        }
        if let Some(at) = state.upload.last_success_at {
            metrics.push(metric(METRIC_UPLOAD_SUCCESS_AT, "count", &json!(at)));
        }
        metrics
    }

    /// Stable JSON contract for `enoki-edge status`.
    pub fn snapshot(&self, observer_id: &str, buffer: BufferStats) -> Value {
        let at = now();
        let state = self.state.borrow();
        let collectors: Vec<Value> = state
            .collectors
            .iter()
            .map(|(id, entry)| {
                json!({
                    "id": id,
                    "runs": entry.runs,
                    "failures": entry.failures,
                    "lastRunAt": entry.last_run_at,
                    "lastDurationMs": entry.last_duration_ms,
                    "p95DurationMs": percentile_95(&entry.recent_durations),
                    "maxDurationMs": entry.max_duration_ms,
                    "lastSteps": entry.last_steps,
                    "maxSteps": entry.max_steps,
                    "lastError": entry.last_error,
                    "lastFailureAt": entry.last_failure_at,
                })
            })
            .collect();
        json!({
            "observerId": observer_id,
            "startedAt": self.started_at,
            "at": at,
            "buffer": {
                "count": buffer.count,
                "bytes": buffer.bytes,
                "capacity": buffer.capacity,
            },
            "upload": {
                "attempts": state.upload.attempts,
                "successes": state.upload.successes,
                "failures": state.upload.failures,
                "consecutiveFailures": state.upload.consecutive_failures,
                "lastRttMs": state.upload.last_rtt_ms,
                "lastSuccessAt": state.upload.last_success_at,
                "lastError": state.upload.last_error,
            },
            "collectors": collectors,
        })
    }
}

fn percentile_95(values: &VecDeque<f64>) -> f64 {
    let mut sorted: Vec<f64> = values.iter().copied().collect();
    sorted.sort_by(f64::total_cmp);
    sorted
        .get((sorted.len() * 95).div_ceil(100).saturating_sub(1))
        .copied()
        .unwrap_or(0.0)
}

fn metric(key: &'static str, unit: &'static str, value: &Value) -> Value {
    json!({ "key": key, "kind": "gauge", "unit": unit, "value": value })
}
