mod init;

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::os::unix::fs::{MetadataExt as _, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::{Builder, NamedTempFile, TempPath};

use self::init::InitSystem;
use crate::buffer::lock_path;
use crate::release::binary_version;

const PATHS_PREFIX: &str = "# enoki-edge paths: ";
const BINARY: &str = "/usr/local/bin/enoki-edge";
const OPENWRT_LOCK: &str = "/var/lock/procd_enoki-edge.lock";
const OPENWRT_PID: &str = "/var/run/enoki-edge.pid";

#[derive(Eq, PartialEq)]
pub struct ServicePaths {
    pub config_dir: PathBuf,
    pub socket_path: PathBuf,
    pub buffer_path: PathBuf,
}

pub struct Service {
    init: InitSystem,
}

impl Service {
    /// Discovers the native manager and verifies that its installation can survive a reboot.
    pub fn detect() -> io::Result<Self> {
        use nix::sys::statfs::{FsType, TMPFS_MAGIC, statfs};

        const RAMFS_MAGIC: FsType = FsType(0x8584_58f6_u32 as _);
        let init = InitSystem::detect()?;
        if matches!(statfs("/")?.filesystem_type(), TMPFS_MAGIC | RAMFS_MAGIC) {
            return Err(io::Error::new(
                ErrorKind::Unsupported,
                "Native services cannot be managed on a volatile root filesystem; supervise enoki-edge run instead",
            ));
        }
        Ok(Self { init })
    }

    /// Installs the current executable. Build daemon arguments using the resolved managed paths.
    pub fn install(
        &self,
        source: &Path,
        paths: &ServicePaths,
        if_absent: bool,
        daemon_args: impl FnOnce(&ServicePaths) -> Vec<OsString>,
    ) -> io::Result<()> {
        let locations = self.locations()?;
        let _lock = lock_installation(&locations.binary)?;
        if if_absent && optional_metadata(&locations.definition)?.is_some() {
            return Err(io::Error::new(
                ErrorKind::AlreadyExists,
                "The edge service is already registered. Use enoki-edge service upgrade. To resume an interrupted first install, verify the configuration and run service install with a verified binary.",
            ));
        }
        let paths = resolve_paths(paths, &locations)?;
        if optional_metadata(&paths.config_dir)?.is_some_and(|metadata| !metadata.is_dir()) {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "The configuration path must be a directory",
            ));
        }
        if installed_paths(&locations)?.is_some_and(|existing| existing != paths) {
            return Err(io::Error::other(
                "The installed service uses different paths",
            ));
        }

        if optional_metadata(&paths.buffer_path)?.is_some_and(|metadata| !metadata.is_file()) {
            return Err(io::Error::other(
                "The observation buffer must be a regular file",
            ));
        }
        fs::create_dir_all(parent(&paths.socket_path)?)?;
        fs::create_dir_all(parent(&paths.buffer_path)?)?;
        let definition = self
            .init
            .definition(&locations, &paths, &daemon_args(&paths))?;
        let binary = stage_copy(source, &locations.binary)?;
        // Save the definition first so an interrupted installation can be retried or uninstalled.
        replace(
            stage(&locations.definition, self.init.mode(), |file| {
                file.write_all(definition.as_bytes())
            })?,
            &locations.definition,
        )?;
        replace(binary, &locations.binary)?;
        self.init.enable(&locations)?;
        self.restart(&locations, &paths)
    }

    /// Preflight runs the staged executable with the installed paths. Returning an error leaves
    /// the active binary and service untouched. A rejected restart restores the previous binary.
    pub fn upgrade(
        &self,
        source: &Path,
        preflight: impl FnOnce(&Path, &ServicePaths) -> io::Result<()>,
    ) -> io::Result<()> {
        let locations = self.locations()?;
        let _lock = lock_installation(&locations.binary)?;
        let paths = installed_paths(&locations)?
            .ok_or_else(|| io::Error::new(ErrorKind::NotFound, "The service is not installed"))?;
        self.replace_and_restart(&locations, &paths, source, preflight)
    }

    pub fn upgrade_online(
        &self,
        version: &semver::Version,
        download: impl FnOnce() -> io::Result<NamedTempFile>,
        preflight: impl FnOnce(&Path, &ServicePaths) -> io::Result<()>,
    ) -> io::Result<bool> {
        let locations = self.locations()?;
        let _lock = lock_installation(&locations.binary)?;
        let paths = installed_paths(&locations)?
            .ok_or_else(|| io::Error::new(ErrorKind::NotFound, "The service is not installed"))?;
        let current = binary_version(&locations.binary)?;
        match version.cmp(&current) {
            std::cmp::Ordering::Less => {
                return Err(io::Error::other(format!(
                    "Online upgrade requires a version newer than {current}; requested {version}"
                )));
            }
            std::cmp::Ordering::Equal => {
                verify_running_binary(&locations.binary, &paths.socket_path).map_err(|error| {
                    io::Error::other(format!(
                        "Version {version} is installed, but the edge service is not ready: {error}"
                    ))
                })?;
                return Ok(false);
            }
            std::cmp::Ordering::Greater => {}
        }
        let candidate = download()?;
        self.replace_and_restart(&locations, &paths, candidate.path(), |staged, paths| {
            if binary_version(staged)? != *version {
                return Err(io::Error::other(format!(
                    "Downloaded edge does not report release version {version}"
                )));
            }
            preflight(staged, paths)
        })?;
        Ok(true)
    }

    fn replace_and_restart(
        &self,
        locations: &Locations,
        paths: &ServicePaths,
        source: &Path,
        preflight: impl FnOnce(&Path, &ServicePaths) -> io::Result<()>,
    ) -> io::Result<()> {
        config_file(&paths.config_dir)?;
        let binary = stage_copy(source, &locations.binary)?;
        preflight(&binary, paths)?;

        let previous = stage_copy(&locations.binary, &locations.binary)?;
        replace(binary, &locations.binary)?;
        if let Err(error) = self.restart(locations, paths) {
            return Err(upgrade_error(
                error,
                replace(previous, &locations.binary).and_then(|()| self.restart(locations, paths)),
            ));
        }
        Ok(())
    }

    /// Stops the service before removing runtime files. Purge uses the recorded config directory.
    pub fn uninstall(&self, purge: bool) -> io::Result<()> {
        let locations = self.locations()?;
        let _lock = lock_installation(&locations.binary)?;
        let Some(paths) = installed_paths(&locations)? else {
            return Ok(());
        };
        self.init.disable(&locations)?;
        remove_file(&paths.socket_path)?;
        remove_file(&paths.buffer_path)?;
        remove_file(&lock_path(&paths.buffer_path))?;
        if purge {
            match fs::remove_dir_all(&paths.config_dir) {
                Err(error) if error.kind() == ErrorKind::NotFound => (),
                result => result?,
            }
        }
        remove_file(&locations.binary)?;
        self.init.remove_definition(&locations)
    }

    fn restart(&self, locations: &Locations, paths: &ServicePaths) -> io::Result<()> {
        self.init.restart(locations)?;
        // Some service managers return as soon as exec succeeds. Confirm that the new
        // daemon reached its local trigger socket before accepting the upgrade.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match UnixStream::connect(&paths.socket_path) {
                Ok(_) => return Ok(()),
                Err(error)
                    if matches!(
                        error.kind(),
                        ErrorKind::NotFound | ErrorKind::ConnectionRefused
                    ) && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(error) => {
                    return Err(io::Error::new(
                        error.kind(),
                        format!(
                            "The restarted edge service did not open its trigger socket: {error}"
                        ),
                    ));
                }
            }
        }
    }

    fn locations(&self) -> io::Result<Locations> {
        let owned = |absolute: &str| owned_path(Path::new(absolute));
        let pid = matches!(self.init, InitSystem::Procd(_))
            .then(|| owned(OPENWRT_PID))
            .transpose()?;
        let procd_lock = matches!(self.init, InitSystem::Procd(_))
            .then(|| owned(OPENWRT_LOCK))
            .transpose()?;
        Ok(Locations {
            definition: owned(self.init.definition_path())?,
            binary: owned(BINARY)?,
            pid,
            procd_lock,
        })
    }
}

fn verify_running_binary(binary: &Path, socket: &Path) -> io::Result<()> {
    use nix::sys::socket::{getsockopt, sockopt::PeerCredentials};

    let socket = UnixStream::connect(socket)?;
    let peer = getsockopt(&socket, PeerCredentials)?;
    let running = fs::metadata(format!("/proc/{}/exe", peer.pid()))?;
    let installed = fs::metadata(binary)?;
    if running.dev() != installed.dev() || running.ino() != installed.ino() {
        return Err(io::Error::other(
            "The service is running a different binary; restart the service and retry",
        ));
    }
    Ok(())
}

pub fn config_dir(requested: Option<PathBuf>) -> io::Result<PathBuf> {
    let path = std::path::absolute(requested.unwrap_or_else(|| PathBuf::from("/etc/enoki")))?;
    resolve_path(&path)
}

pub fn config_file(directory: &Path) -> io::Result<PathBuf> {
    let path = directory.join("edge.toml");
    resolve_path(&path)?;
    Ok(path)
}

fn installed_paths(locations: &Locations) -> io::Result<Option<ServicePaths>> {
    let Some(metadata) = optional_metadata(&locations.definition)? else {
        return Ok(None);
    };
    if !metadata.is_file() {
        return Err(io::Error::other(
            "The service definition is not a regular file",
        ));
    }
    let definition = fs::read_to_string(&locations.definition)?;
    let invalid_definition = || io::Error::other("The service definition has no valid paths");
    let paths: Value = serde_json::from_str(
        definition
            .lines()
            .find_map(|line| line.strip_prefix(PATHS_PREFIX))
            .ok_or_else(invalid_definition)?,
    )?;
    let path = |key: &str| {
        paths[key]
            .as_str()
            .map(PathBuf::from)
            .ok_or_else(invalid_definition)
    };
    let recorded = ServicePaths {
        config_dir: path("config_dir")?,
        socket_path: path("socket_path")?,
        buffer_path: path("buffer_path")?,
    };
    let resolved = resolve_paths(&recorded, locations)?;
    if resolved != recorded {
        return Err(io::Error::other("An installed service path was redirected"));
    }
    Ok(Some(recorded))
}

fn resolve_paths(paths: &ServicePaths, locations: &Locations) -> io::Result<ServicePaths> {
    let paths = ServicePaths {
        config_dir: resolve_path(&paths.config_dir)?,
        socket_path: owned_path(&paths.socket_path)?,
        buffer_path: owned_path(&paths.buffer_path)?,
    };
    let buffer_lock = lock_path(&paths.buffer_path);
    let data = [
        &paths.config_dir,
        &paths.socket_path,
        &paths.buffer_path,
        &buffer_lock,
    ];
    let reserved = [
        Some(&locations.definition),
        Some(&locations.binary),
        locations.pid.as_ref(),
        locations.procd_lock.as_ref(),
    ];
    for (index, path) in data.into_iter().enumerate() {
        if reserved
            .into_iter()
            .flatten()
            .chain(data[..index].iter().copied())
            .any(|other| path.starts_with(other) || other.starts_with(path))
        {
            return Err(io::Error::other("The service paths must be separate"));
        }
    }
    Ok(paths)
}

struct Locations {
    definition: PathBuf,
    binary: PathBuf,
    pid: Option<PathBuf>,
    procd_lock: Option<PathBuf>,
}

fn invalid_path() -> io::Error {
    io::Error::new(
        ErrorKind::InvalidInput,
        "Expected an absolute service path below / without parent components",
    )
}

// Keep the final directory entry intact so uninstall removes the installed entry itself.
fn owned_path(path: &Path) -> io::Result<PathBuf> {
    let parent = path.parent().ok_or_else(invalid_path)?;
    let name = path.file_name().ok_or_else(invalid_path)?;
    if parent == Path::new("/") {
        return Ok(path.to_owned());
    }
    Ok(resolve_path(parent)?.join(name))
}

fn resolve_path(path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute()
        || path.parent().is_none()
        || path
            .components()
            .any(|component| component == Component::ParentDir)
    {
        return Err(invalid_path());
    }
    // Resolve the deepest existing ancestor so paths may be supplied before installation.
    for ancestor in path.ancestors() {
        if optional_metadata(ancestor)?.is_some() {
            let mut resolved = ancestor.canonicalize()?;
            let remainder = path.strip_prefix(ancestor).map_err(io::Error::other)?;
            if !remainder.as_os_str().is_empty() {
                resolved.push(remainder);
            }
            return if resolved.parent().is_some() {
                Ok(resolved)
            } else {
                Err(invalid_path())
            };
        }
    }
    Err(invalid_path())
}

fn optional_metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match path.symlink_metadata() {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn remove_file(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn parent(path: &Path) -> io::Result<&Path> {
    path.parent().ok_or_else(invalid_path)
}

fn lock_installation(binary: &Path) -> io::Result<File> {
    let parent = parent(binary)?;
    fs::create_dir_all(parent)?;
    // A directory lock serializes lifecycle commands without leaving a lock file to uninstall.
    let directory = File::open(parent)?;
    directory.lock()?;
    Ok(directory)
}

fn stage_copy(source: &Path, destination: &Path) -> io::Result<TempPath> {
    if !source.metadata()?.is_file() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Expected a regular binary file",
        ));
    }
    let mut source = File::open(source)?;
    stage(destination, 0o755, |file| {
        io::copy(&mut source, file).map(|_| ())
    })
}

fn stage(
    destination: &Path,
    mode: u32,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<TempPath> {
    let parent = parent(destination)?;
    fs::create_dir_all(parent)?;
    let mut file = Builder::new().prefix(".enoki-edge-").tempfile_in(parent)?;
    write(file.as_file_mut())?;
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(mode))?;
    file.as_file().sync_all()?;
    // Close the write handle before a preflight exec to avoid ETXTBSY.
    Ok(file.into_temp_path())
}

fn replace(staged: TempPath, destination: &Path) -> io::Result<()> {
    staged.persist(destination).map_err(|error| error.error)
}

fn upgrade_error(error: io::Error, recovery: io::Result<()>) -> io::Error {
    match recovery {
        Ok(()) => error,
        Err(recovery) => io::Error::other(format!(
            "{error}. Restoring the previous service failed: {recovery}"
        )),
    }
}

fn definition_paths(paths: &ServicePaths) -> io::Result<String> {
    let text = |path: &Path| {
        path.to_str()
            .map(str::to_owned)
            .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "Service paths must be UTF-8"))
    };
    Ok(format!(
        "{PATHS_PREFIX}{}",
        json!({
            "config_dir": text(&paths.config_dir)?,
            "socket_path": text(&paths.socket_path)?,
            "buffer_path": text(&paths.buffer_path)?,
        })
    ))
}
