use std::fs::{self, File, OpenOptions};
use std::io::{self, Read as _};
use std::os::fd::AsRawFd as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use rustix::fs::{Mode, OFlags, open, openat};
use serde_json::{Value, json};

use super::host::{HostResult, byte_limit};

#[derive(Clone, Copy)]
pub enum Operation {
    ReadText(Option<usize>),
    ReadJson,
    Exists,
    Stat,
    ReadDir,
}

pub fn run(path: &Path, roots: &[PathBuf], operation: Operation) -> HostResult {
    if !path.is_absolute()
        || path.components().any(|item| item == Component::ParentDir)
        || !roots.iter().any(|root| path.starts_with(root))
    {
        return Err("Path is outside the collector's read_roots".into());
    }

    let file = match open_path(path) {
        Ok(file) => file,
        Err(error)
            if matches!(operation, Operation::Exists)
                && error.kind() == io::ErrorKind::NotFound =>
        {
            return Ok(Value::Bool(false));
        }
        Err(error) => return Err(error.into()),
    };
    let metadata = file.metadata()?;
    if !(metadata.is_file() || metadata.is_dir()) {
        return Err("Path must name a regular file or directory without symlinks".into());
    }
    let opened = format!("/proc/self/fd/{}", file.as_raw_fd());
    match operation {
        Operation::ReadText(max_bytes) => {
            read_text(&opened, metadata.is_file(), byte_limit(max_bytes)?).map(Value::String)
        }
        Operation::ReadJson => {
            let text = read_text(&opened, metadata.is_file(), byte_limit(None)?)?;
            Ok(serde_json::from_str(&text)?)
        }
        Operation::Exists => Ok(Value::Bool(true)),
        Operation::Stat => {
            let modified = metadata.modified()?.duration_since(UNIX_EPOCH);
            let mtime_ms = modified.map_or_else(
                |error| -i64::try_from(error.duration().as_millis()).unwrap_or(i64::MAX),
                |duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
            );
            Ok(json!({ "size": metadata.len(), "mtimeMs": mtime_ms, "isDir": metadata.is_dir() }))
        }
        Operation::ReadDir => {
            let mut entries = Vec::new();
            for entry in fs::read_dir(opened)?.take(4097) {
                let entry = entry?;
                let name = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| "Directory entry name is not UTF-8")?;
                entries.push(json!({ "name": name, "isDir": entry.file_type()?.is_dir() }));
            }
            if entries.len() > 4096 {
                return Err("Directory exceeds 4096 entries".into());
            }
            Ok(Value::Array(entries))
        }
    }
}

/// Walk from the root with directory handles so renames and symlinks cannot redirect a read.
/// `O_PATH` also avoids opening special files until their type has been checked.
fn open_path(path: &Path) -> io::Result<File> {
    let flags = OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut directory = open("/", flags | OFlags::DIRECTORY, Mode::empty())?;
    for component in path.components() {
        if let Component::Normal(name) = component {
            directory = openat(&directory, name, flags, Mode::empty())?;
        }
    }
    Ok(File::from(directory))
}

fn read_text(path: &str, regular: bool, limit: usize) -> Result<String, super::host::HostError> {
    if !regular {
        return Err("Path must name a regular file".into());
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NONBLOCK | nix::libc::O_NOCTTY)
        .open(path)?;
    let mut text = String::new();
    file.take(u64::try_from(limit + 1)?)
        .read_to_string(&mut text)?;
    if text.len() > limit {
        return Err("File exceeds maxBytes".into());
    }
    Ok(text)
}
