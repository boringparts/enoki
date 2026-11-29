use std::process::Command;

use serde_json::Value;

#[test]
fn command_logs_record_outcomes_without_exposing_arguments() {
    for (argument, exit_code, operation, error_code) in [
        ("--version", 0, "version", Value::Null),
        (
            "private-argument",
            2,
            "unknown",
            Value::from("invalid_command"),
        ),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_enoki-edge"))
            .arg(argument)
            .output()
            .expect("start the edge binary");
        assert_eq!(output.status.code(), Some(exit_code));
        let stderr = String::from_utf8(output.stderr).expect("edge logs are UTF-8");
        let log: Value = serde_json::from_str(&stderr).expect("one structured edge log");
        assert_eq!(log["event"], "command");
        assert_eq!(log["operation"], operation);
        assert_eq!(log["errorCode"], error_code);
        assert!(log["durationMs"].as_f64().is_some_and(|ms| ms >= 0.0));
        assert!(!stderr.contains("private-argument"));
    }
}
