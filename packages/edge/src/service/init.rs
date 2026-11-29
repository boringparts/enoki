use std::ffi::OsString;
use std::fs;
use std::io::{self, ErrorKind, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use super::{
    Locations, ServicePaths, definition_paths, optional_metadata, remove_file, replace,
    resolve_inside, stage,
};

const UNIT: &str = "enoki-edge.service";

pub(super) enum InitSystem {
    Systemd(PathBuf),
    Procd(PathBuf),
    Unraid,
}

impl InitSystem {
    pub(super) fn detect(root: &Path) -> io::Result<Self> {
        let has = |relative: &str| -> io::Result<bool> {
            let path = root.join(relative);
            if optional_metadata(&path)?.is_some() {
                resolve_inside(root, &path)?;
                Ok(true)
            } else {
                Ok(false)
            }
        };
        if has("etc/unraid-version")? {
            return Ok(Self::Unraid);
        }
        if has("etc/openwrt_release")? {
            return Ok(Self::Procd(resolve_inside(
                root,
                &root.join("etc/rc.common"),
            )?));
        }
        if has("run/systemd/system")? {
            for relative in ["usr/bin/systemctl", "bin/systemctl"] {
                if has(relative)? {
                    return Ok(Self::Systemd(resolve_inside(root, &root.join(relative))?));
                }
            }
            return Err(io::Error::new(
                ErrorKind::NotFound,
                "systemctl was not found",
            ));
        }
        Err(io::Error::new(
            ErrorKind::Unsupported,
            "Unsupported service manager",
        ))
    }

    pub(super) const fn definition_path(&self) -> &'static str {
        match self {
            Self::Systemd(_) => "etc/systemd/system/enoki-edge.service",
            Self::Procd(_) => "etc/init.d/enoki-edge",
            Self::Unraid => "boot/config/enoki-edge-init.sh",
        }
    }

    pub(super) const fn mode(&self) -> Option<u32> {
        match self {
            Self::Systemd(_) => Some(0o644),
            Self::Procd(_) => Some(0o755),
            Self::Unraid => None,
        }
    }

    pub(super) fn definition(
        &self,
        locations: &Locations,
        paths: &ServicePaths,
        args: &[OsString],
    ) -> io::Result<String> {
        let definition_paths = definition_paths(paths)?;
        let quote = if matches!(self, Self::Systemd(_)) {
            systemd_word
        } else {
            shell_word
        };
        let command = std::iter::once(locations.binary.as_os_str())
            .chain(args.iter().map(OsString::as_os_str))
            .map(|arg| quote(arg.to_str().ok_or_else(invalid_argument)?))
            .collect::<io::Result<Vec<_>>>()?
            .join(" ");
        let definition = match self {
            Self::Systemd(_) => format!(
                "{definition_paths}
[Unit]
Description=Enoki edge agent
After=network-online.target
Wants=network-online.target

[Service]
Type=exec
ExecStart=:{command}
Restart=on-failure

[Install]
WantedBy=multi-user.target
"
            ),
            Self::Procd(_) => {
                let pidfile = shell_path(locations.pid.as_deref().ok_or_else(missing_path)?)?;
                format!(
                    "#!/bin/sh /etc/rc.common
{definition_paths}
START=95
STOP=10
USE_PROCD=1

start_service() {{
    procd_open_instance
    procd_set_param command {command}
    procd_set_param pidfile {pidfile}
    procd_set_param respawn
    procd_set_param stdout 1
    procd_set_param stderr 1
    procd_close_instance
}}
"
                )
            }
            Self::Unraid => {
                let binary = shell_path(&locations.binary)?;
                let payload = shell_path(locations.payload.as_deref().ok_or_else(missing_path)?)?;
                let pidfile = shell_path(locations.pid.as_deref().ok_or_else(missing_path)?)?;
                format!(
                    "#!/bin/sh
{definition_paths}
binary={binary}
payload={payload}
pidfile={pidfile}

run_agent() {{
    exec {command}
}}

{}",
                    include_str!("unraid.sh")
                )
            }
        };
        Ok(definition)
    }

    pub(super) fn enable(&self, locations: &Locations) -> io::Result<()> {
        match self {
            Self::Systemd(program) => {
                run(Command::new(program).arg("daemon-reload"))?;
                run(Command::new(program).args(["enable", UNIT]))
            }
            Self::Procd(program) => run(&mut procd(program, locations, "enable")),
            Self::Unraid => update_go(locations, true),
        }
    }

    pub(super) fn restart(&self, locations: &Locations) -> io::Result<()> {
        match self {
            Self::Systemd(program) => run(Command::new(program).args(["restart", UNIT])),
            Self::Procd(program) => {
                stop_procd(program, locations)?;
                run(&mut procd(program, locations, "start"))?;
                let pidfile = locations.pid.as_deref().ok_or_else(missing_path)?;
                wait_procd("start", || {
                    Ok(procd_executable(pidfile)?.as_deref() == Some(locations.binary.as_path()))
                })
            }
            Self::Unraid => run(Command::new("/bin/sh")
                .arg(&locations.definition)
                .arg("restart")),
        }
    }

    pub(super) fn disable(&self, locations: &Locations) -> io::Result<()> {
        match self {
            Self::Systemd(program) => run(Command::new(program).args(["disable", "--now", UNIT])),
            Self::Procd(program) => {
                stop_procd(program, locations)?;
                run(&mut procd(program, locations, "disable"))?;
                remove_file(locations.pid.as_deref().ok_or_else(missing_path)?)?;
                if let Some(path) = &locations.procd_lock {
                    remove_file(path)?;
                }
                Ok(())
            }
            Self::Unraid => {
                run(Command::new("/bin/sh")
                    .arg(&locations.definition)
                    .arg("stop"))?;
                update_go(locations, false)
            }
        }
    }

    pub(super) fn remove_definition(&self, locations: &Locations) -> io::Result<()> {
        remove_file(&locations.definition)?;
        if let Self::Systemd(program) = self {
            run(Command::new(program).arg("daemon-reload"))?;
        }
        Ok(())
    }
}

fn missing_path() -> io::Error {
    io::Error::other("Missing service path")
}

fn procd(program: &Path, locations: &Locations, operation: &str) -> Command {
    let mut command = Command::new("/bin/sh");
    command
        .env_remove("IPKG_INSTROOT")
        .arg(program)
        .arg(&locations.definition)
        .arg(operation);
    command
}

fn stop_procd(program: &Path, locations: &Locations) -> io::Result<()> {
    let pidfile = locations.pid.as_deref().ok_or_else(missing_path)?;
    let mut previous = locations.binary.as_os_str().to_owned();
    previous.push(" (deleted)");
    let is_running = || {
        let exe = procd_executable(pidfile)?;
        Ok::<_, io::Error>(
            exe.as_deref() == Some(locations.binary.as_path())
                || exe.as_deref() == Some(Path::new(&previous)),
        )
    };
    let was_running = is_running()?;
    run(&mut procd(program, locations, "stop"))?;
    if was_running {
        // Let procd remove the old PID file before registering a new instance with the same path.
        wait_procd("stop", || Ok(optional_metadata(pidfile)?.is_none()))
    } else {
        wait_procd("stop", || Ok(!is_running()?))
    }
}

fn wait_procd(operation: &str, complete: impl Fn() -> io::Result<bool>) -> io::Result<()> {
    // OpenWrt acknowledges the request before the process has started or exited.
    let started = Instant::now();
    loop {
        if complete()? {
            return Ok(());
        }
        if started.elapsed() >= Duration::from_secs(15) {
            return Err(io::Error::new(
                ErrorKind::TimedOut,
                format!("OpenWrt service did not {operation}"),
            ));
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn procd_executable(pidfile: &Path) -> io::Result<Option<PathBuf>> {
    let pid = match fs::read_to_string(pidfile) {
        Ok(pid) => pid.trim().parse::<u32>().ok().filter(|pid| *pid > 1),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let Some(pid) = pid else {
        return Ok(None);
    };
    match fs::read_link(format!("/proc/{pid}/exe")) {
        Ok(executable) => Ok(Some(executable)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn run(command: &mut Command) -> io::Result<()> {
    let status = command.status()?;
    if !status.success() {
        return Err(io::Error::other(format!(
            "Service manager command {command:?} failed with {status}"
        )));
    }
    Ok(())
}

fn invalid_argument() -> io::Error {
    io::Error::new(
        ErrorKind::InvalidInput,
        "Service arguments must be UTF-8 without NUL",
    )
}

fn shell_word(value: &str) -> io::Result<String> {
    if value.contains('\0') {
        return Err(invalid_argument());
    }
    Ok(format!("'{}'", value.replace('\'', "'\\''")))
}

fn shell_path(path: &Path) -> io::Result<String> {
    shell_word(path.to_str().ok_or_else(invalid_argument)?)
}

fn systemd_word(value: &str) -> io::Result<String> {
    if value.contains('\0') {
        return Err(invalid_argument());
    }
    if value == ";" {
        return Ok("\\;".to_owned());
    }
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\t', "\\t")
        .replace('%', "%%");
    Ok(format!("\"{escaped}\""))
}

fn update_go(locations: &Locations, enable: bool) -> io::Result<()> {
    let go = locations.go.as_deref().ok_or_else(missing_path)?;
    let Some(metadata) = optional_metadata(go)? else {
        if !enable {
            return Ok(());
        }
        return Err(io::Error::new(
            ErrorKind::NotFound,
            "Unraid startup script was not found",
        ));
    };
    if !metadata.is_file() {
        return Err(io::Error::other(
            "Unraid startup script must be a regular file",
        ));
    }
    // Insert after the shebang. Preserve the user's boot commands and their original bytes.
    let mut contents = fs::read(go)?;
    let line = format!(
        "/bin/sh {} boot || printf '%s\\n' 'Could not start Enoki edge agent' >&2\n",
        shell_path(&locations.definition)?
    );
    let line = line.as_bytes();
    if enable {
        let at = if contents.starts_with(b"#!") {
            contents
                .iter()
                .position(|byte| *byte == b'\n')
                .map(|index| index + 1)
                .ok_or_else(|| {
                    io::Error::other("Unraid startup script has an incomplete shebang")
                })?
        } else {
            0
        };
        if contains_line(&contents, line).is_some() {
            return Ok(());
        }
        contents.splice(at..at, line.iter().copied());
    } else if let Some(at) = contains_line(&contents, line) {
        contents.drain(at..at + line.len());
    } else {
        return Ok(());
    }
    replace(
        stage(go, Some(metadata.permissions().mode() & 0o777), |file| {
            file.write_all(&contents)
        })?,
        go,
    )
}

fn contains_line(contents: &[u8], line: &[u8]) -> Option<usize> {
    contents
        .windows(line.len())
        .enumerate()
        .find_map(|(at, window)| {
            (window == line && (at == 0 || contents[at - 1] == b'\n')).then_some(at)
        })
}
