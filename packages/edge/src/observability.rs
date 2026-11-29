use std::io::{Write, stderr};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde_json::json;

/// Records one edge operation. Use stable labels and codes, keeping request data and errors out.
pub fn record(
    event: &'static str,
    operation: &'static str,
    started: Instant,
    error_code: Option<&'static str>,
) {
    record_detail(event, operation, started, error_code, None);
}

pub fn record_detail(
    event: &'static str,
    operation: &str,
    started: Instant,
    error_code: Option<&'static str>,
    detail: Option<&str>,
) {
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let level = match (event, error_code) {
        ("internal_error", _) => "error",
        (_, Some(_)) => "warn",
        _ => "info",
    };
    let log = json!({
        "event": event,
        "level": level,
        "at": at,
        "operation": operation,
        "durationMs": started.elapsed().as_secs_f64() * 1000.0,
        "errorCode": error_code,
        "detail": detail,
    });
    let _ = writeln!(stderr().lock(), "{log}");
}
