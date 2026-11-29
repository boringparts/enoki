mod observability;

use std::io::{Write, stdout};
use std::process::ExitCode;
use std::time::Instant;

fn main() -> ExitCode {
    let started = Instant::now();
    let mut args = std::env::args_os().skip(1);
    let (operation, output) = match (args.next(), args.next()) {
        (None, None) => ("help", "Usage: enoki-edge [--help | --version]"),
        (Some(flag), None) if flag == "--help" || flag == "-h" => {
            ("help", "Usage: enoki-edge [--help | --version]")
        }
        (Some(flag), None) if flag == "--version" || flag == "-V" => (
            "version",
            concat!(env!("CARGO_PKG_NAME"), " ", env!("CARGO_PKG_VERSION")),
        ),
        _ => {
            observability::record("command", "unknown", started, Some("invalid_command"));
            return ExitCode::from(2);
        }
    };
    if writeln!(stdout().lock(), "{output}").is_err() {
        observability::record("internal_error", operation, started, Some("output_failed"));
        return ExitCode::FAILURE;
    }
    observability::record("command", operation, started, None);
    ExitCode::SUCCESS
}
