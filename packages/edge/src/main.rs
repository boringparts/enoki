mod buffer;
mod builtin;
mod collector;
mod config;
mod daemon;
mod observability;
mod uplink;

use std::ffi::OsString;
use std::io::{Write, stdout};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

use config::{Config, DEFAULT_CONFIG};

fn main() -> ExitCode {
    let started = Instant::now();
    let arguments: Vec<_> = std::env::args_os().skip(1).collect();
    let (operation, output) = match arguments.as_slice() {
        [] => ("help", help()),
        [flag] if flag == "--help" || flag == "-h" => ("help", help()),
        [flag] if flag == "--version" || flag == "-V" => (
            "version",
            concat!(env!("CARGO_PKG_NAME"), " ", env!("CARGO_PKG_VERSION")),
        ),
        [command, options @ ..] if command == "run" => return run(options, started),
        _ => return invalid_command(started),
    };
    if writeln!(stdout().lock(), "{output}").is_err() {
        observability::record("internal_error", operation, started, Some("output_failed"));
        return ExitCode::FAILURE;
    }
    observability::record("command", operation, started, None);
    ExitCode::SUCCESS
}

const fn help() -> &'static str {
    "Usage: enoki-edge run [--config <edge.toml>]\n       enoki-edge [--help | --version]"
}

fn invalid_command(started: Instant) -> ExitCode {
    observability::record("command", "unknown", started, Some("invalid_command"));
    ExitCode::from(2)
}

fn run(options: &[OsString], started: Instant) -> ExitCode {
    let config_path = match options {
        [] => PathBuf::from(DEFAULT_CONFIG),
        [flag, path] if flag == "--config" => PathBuf::from(path),
        _ => return invalid_command(started),
    };
    let config = match Config::read(&config_path) {
        Ok(config) => config,
        Err(error) => {
            observability::record_detail(
                "command",
                "run",
                started,
                Some("invalid_config"),
                Some(&error),
            );
            return ExitCode::from(2);
        }
    };
    match daemon::run(&config) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            observability::record_detail(
                "command",
                "run",
                started,
                Some("daemon_failed"),
                Some(&error),
            );
            ExitCode::FAILURE
        }
    }
}
