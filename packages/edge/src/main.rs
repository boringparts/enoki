mod buffer;
mod builtin;
mod collector;
mod config;
mod daemon;
mod local;
mod observability;
mod release;
mod script;
mod service;
mod telemetry;
mod trigger;
mod uplink;

use std::ffi::OsString;
use std::io::{Write, stdout};
use std::process::ExitCode;
use std::time::Instant;

use config::Config;

fn main() -> ExitCode {
    let started = Instant::now();
    let arguments: Vec<_> = std::env::args_os().skip(1).collect();
    let version_output;
    let (operation, output) = match arguments.as_slice() {
        [] => ("help", help()),
        [flag] if flag == "--help" || flag == "-h" => ("help", help()),
        [flag] if flag == "--version" || flag == "-V" => {
            version_output = format!("enoki-edge {}", release::RELEASE_VERSION);
            ("version", version_output.as_str())
        }
        [command, options @ ..] if command == "run" => return run(options, started),
        [command, options @ ..] if command == "collector" => {
            return local_command("collector", started, local::collector(options));
        }
        [command, options @ ..] if command == "trigger" => {
            return local_command("trigger", started, local::trigger(options));
        }
        [command, options @ ..] if command == "status" => {
            return local_command("status", started, local::status(options));
        }
        [command, options @ ..] if command == "service" => {
            return local_command("service", started, local::service(options));
        }
        [command] if command == "types" => ("types", script::TYPES.trim_end()),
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
    "Usage: enoki-edge run [--config <edge.toml>] [--socket-path <path>] [--buffer-path <path>]\n       enoki-edge collector list | check | dry-run <id> [--config <edge.toml>]\n       enoki-edge types\n       enoki-edge trigger [id] [--config <edge.toml> | --socket-path <path>]\n       enoki-edge status [--config <edge.toml> | --socket-path <path>] [--json]\n       enoki-edge service install [--config-dir <path>] [--if-absent]\n       enoki-edge service upgrade --from <path> | --version <version> [--release-base-url <url>]\n       enoki-edge service uninstall [--purge]\n       enoki-edge [--help | --version]"
}

fn invalid_command(started: Instant) -> ExitCode {
    observability::record("command", "unknown", started, Some("invalid_command"));
    ExitCode::from(2)
}

fn run(options: &[OsString], started: Instant) -> ExitCode {
    let Ok(paths) = local::RunPaths::parse(options) else {
        return invalid_command(started);
    };
    let config_path = paths.config.as_path();
    let mut config = match Config::read(config_path) {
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
    paths.apply(&mut config);
    match daemon::run(config_path, &config) {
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

fn local_command(
    operation: &'static str,
    started: Instant,
    result: Result<(), String>,
) -> ExitCode {
    match result {
        Ok(()) => {
            observability::record("command", operation, started, None);
            ExitCode::SUCCESS
        }
        Err(error) => {
            observability::record_detail(
                "command",
                operation,
                started,
                Some("command_failed"),
                Some(&error),
            );
            ExitCode::FAILURE
        }
    }
}
