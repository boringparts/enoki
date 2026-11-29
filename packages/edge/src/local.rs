#![expect(
    clippy::future_not_send,
    reason = "Local commands share the current-thread edge collector runtime"
)]

use std::ffi::OsString;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::buffer::now;
use crate::builtin;
use crate::collector::{CollectionContext, Collector, normalize};
use crate::config::{Config, DEFAULT_CONFIG, DEFAULT_TRIGGER_SOCKET, install_crypto_provider};
use crate::script::{Limits, Script};
use crate::trigger;
use crate::uplink::Uplink;

pub fn runtime() -> Result<tokio::runtime::Runtime, String> {
    install_crypto_provider().map_err(|error| error.to_string())?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "Cannot initialize the edge runtime".to_owned())
}

pub fn config_option(options: &[OsString]) -> Result<(&[OsString], PathBuf), String> {
    match options {
        [arguments @ .., flag, path] if flag == "--config" => Ok((arguments, PathBuf::from(path))),
        _ if options.iter().any(|option| option == "--config") => {
            Err("Expected --config <edge.toml>".to_owned())
        }
        _ => Ok((options, DEFAULT_CONFIG.into())),
    }
}

pub fn collector(options: &[OsString]) -> Result<(), String> {
    let (command, config_path) = config_option(options)?;
    let runtime = runtime()?;
    let result = runtime.block_on(collect(command, &config_path));
    runtime.shutdown_background();
    result
}

async fn collect(command: &[OsString], config_path: &Path) -> Result<(), String> {
    let config = Config::read(config_path)?;
    let builtins = builtin::collectors(&config).map_err(|error| error.to_string())?;
    let limits = Limits::default();
    let mut scripts: Vec<_> = config
        .collectors
        .iter()
        .cloned()
        .map(|registration| Script::new(registration, config.observer_id.clone(), limits.clone()))
        .collect();

    match command {
        [operation] if operation == "list" => {
            let mut output = io::stdout().lock();
            for id in builtins
                .iter()
                .map(|collector| collector.id())
                .chain(scripts.iter().map(Script::id))
            {
                writeln!(output, "{id}").map_err(|error| error.to_string())?;
            }
        }
        [operation] if operation == "check" => {
            Uplink::new(&config)?;
            for script in &mut scripts {
                script
                    .check()
                    .await
                    .map_err(|error| format!("{}: {error}", script.id()))?;
            }
        }
        [operation, id] if operation == "dry-run" => {
            let output = if let Some(script) = scripts.iter_mut().find(|script| script.id() == id) {
                dry_run(script, None).await?
            } else {
                let mut collector = builtins
                    .into_iter()
                    .find(|collector| collector.id() == id)
                    .ok_or("Unknown collector ID")?;
                dry_run(
                    collector.as_mut(),
                    Some(config.request_timeout().max(Duration::from_secs(2))),
                )
                .await?
            };
            writeln!(io::stdout().lock(), "{output}").map_err(|error| error.to_string())?;
        }
        _ => {
            return Err(
                "Usage: enoki-edge collector list | check | dry-run <id> [--config <edge.toml>]"
                    .to_owned(),
            );
        }
    }
    Ok(())
}

async fn dry_run(
    collector: &mut dyn Collector,
    limit: Option<Duration>,
) -> Result<serde_json::Value, String> {
    let context = CollectionContext { observed_at: now() };
    let run = collector.collect(&context);
    let output = if let Some(limit) = limit {
        tokio::time::timeout(limit, run)
            .await
            .map_err(|_| "Collector timed out")?
    } else {
        run.await
    };
    output
        .map_err(|error| error.to_string())?
        .map_or(Ok(serde_json::Value::Null), |value| {
            normalize(value).map_err(|error| error.to_string())
        })
}

pub fn trigger(options: &[OsString]) -> Result<(), String> {
    let (arguments, path) = match options {
        [arguments @ .., flag, path] if flag == "--socket-path" => (arguments, PathBuf::from(path)),
        _ => {
            let (arguments, config_path) = config_option(options)?;
            let path = if arguments.len() == options.len() {
                PathBuf::from(DEFAULT_TRIGGER_SOCKET)
            } else {
                Config::read(&config_path)?.socket_path()
            };
            (arguments, path)
        }
    };
    let id = match arguments {
        [] => "",
        [id] => id
            .to_str()
            .filter(|id| !id.is_empty() && !id.starts_with("--"))
            .ok_or("Expected a collector ID")?,
        _ => {
            return Err(
                "Usage: enoki-edge trigger [id] [--config <edge.toml> | --socket-path <path>]"
                    .to_owned(),
            );
        }
    };
    runtime()?
        .block_on(trigger::send(&path, id))
        .map_err(|error| format!("Cannot trigger local collection: {error}"))
}

pub struct RunPaths {
    pub config: PathBuf,
    socket: Option<PathBuf>,
    buffer: Option<PathBuf>,
}

impl RunPaths {
    pub fn parse(options: &[OsString]) -> Result<Self, String> {
        let mut config = None;
        let mut socket = None;
        let mut buffer = None;
        let mut remaining = options;
        while let [opt, value, tail @ ..] = remaining {
            let target = match opt.to_str() {
                Some("--config") => &mut config,
                Some("--socket-path") => &mut socket,
                Some("--buffer-path") => &mut buffer,
                _ => return Err("Unknown run option".to_owned()),
            };
            if target.replace(PathBuf::from(value)).is_some() {
                return Err("Repeated run option".to_owned());
            }
            remaining = tail;
        }
        if !remaining.is_empty() {
            return Err("Missing run option value".to_owned());
        }
        Ok(Self {
            config: config.unwrap_or_else(|| DEFAULT_CONFIG.into()),
            socket,
            buffer,
        })
    }

    pub fn apply(&self, config: &mut Config) {
        if self.socket.is_some() {
            config.socket_path.clone_from(&self.socket);
        }
        if self.buffer.is_some() {
            config.buffer_path.clone_from(&self.buffer);
        }
    }
}

pub fn service(arguments: &[OsString]) -> Result<(), String> {
    let [command, options @ ..] = arguments else {
        return Err("Expected service install, upgrade, or uninstall".to_owned());
    };
    let mut root = None;
    let mut config_dir = None;
    let mut from = None;
    let mut purge = false;
    let mut remaining = options;
    while let Some((flag, tail)) = remaining.split_first() {
        if flag == "--purge" && !purge {
            purge = true;
            remaining = tail;
            continue;
        }
        let [path, tail @ ..] = tail else {
            return Err("Missing service option value".to_owned());
        };
        let selected = match flag.to_str() {
            Some("--root") => &mut root,
            Some("--config-dir") => &mut config_dir,
            Some("--from") => &mut from,
            _ => return Err("Unknown service option".to_owned()),
        };
        if selected.replace(PathBuf::from(path)).is_some() {
            return Err("Repeated service option".to_owned());
        }
        remaining = tail;
    }
    let root = root.as_deref().unwrap_or_else(|| Path::new("/"));
    let manager = crate::service::Service::detect(root).map_err(|error| error.to_string())?;
    let result = match command.to_str() {
        Some("install") if from.is_none() && !purge => install_service(&manager, config_dir),
        Some("upgrade") if config_dir.is_none() && !purge => {
            let from = from.ok_or("Expected service upgrade --from <path>")?;
            manager.upgrade(&from, preflight)
        }
        Some("uninstall") if config_dir.is_none() && from.is_none() => manager.uninstall(purge),
        _ => return Err("Invalid service operation or options".to_owned()),
    };
    result.map_err(|error| error.to_string())
}

fn install_service(
    manager: &crate::service::Service,
    directory: Option<PathBuf>,
) -> io::Result<()> {
    let directory = manager.config_dir(directory)?;
    let config = Config::read(&manager.config_file(&directory)?).map_err(io::Error::other)?;
    let socket_path = config.socket_path.as_ref().map_or_else(
        || manager.root().join("run/enoki-edge.sock"),
        |path| directory.join(path),
    );
    let buffer_path = config.buffer_path.as_ref().map_or_else(
        || manager.root().join("tmp").join(config.buffer_name()),
        |path| directory.join(path),
    );
    let paths = crate::service::ServicePaths {
        config_dir: directory,
        socket_path,
        buffer_path,
    };
    manager.install(&std::env::current_exe()?, &paths, |paths| {
        vec![
            "run".into(),
            "--config".into(),
            paths.config_dir.join("edge.toml").into_os_string(),
            "--socket-path".into(),
            paths.socket_path.clone().into_os_string(),
            "--buffer-path".into(),
            paths.buffer_path.clone().into_os_string(),
        ]
    })
}

/// Ask the staged binary to interpret the existing configuration using its own output contract.
fn preflight(candidate: &Path, paths: &crate::service::ServicePaths) -> io::Result<()> {
    let config = paths.config_dir.join("edge.toml");
    let collect = |arguments: &[&str]| -> io::Result<Vec<u8>> {
        let output = std::process::Command::new(candidate)
            .arg("collector")
            .args(arguments)
            .arg("--config")
            .arg(&config)
            .output()?;
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr);
            return Err(io::Error::other(format!(
                "Collector {} failed: {}",
                arguments.join(" "),
                detail.trim()
            )));
        }
        Ok(output.stdout)
    };
    collect(&["check"])?;
    let ids = String::from_utf8(collect(&["list"])?).map_err(io::Error::other)?;
    for id in ids.lines().filter(|id| !id.starts_with("builtin:")) {
        collect(&["dry-run", id])?;
    }
    Ok(())
}
