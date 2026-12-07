use std::fs::{self, File};
use std::io;
use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _};
use std::os::unix::net::{UnixListener as StdListener, UnixStream as StdStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

use nix::sys::stat::{Mode, umask};
use nix::unistd::geteuid;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::time::timeout;

const REQUEST_LIMIT: u64 = 128;
/// The private local socket may carry one diagnostic row per configured collector.
const STATUS_LIMIT: u64 = 4 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);

/// Collector IDs cannot contain `@`, so this request cannot collide with a trigger.
pub const STATUS_REQUEST: &str = "@status";

pub struct TriggerSocket {
    pub listener: UnixListener,
    path: PathBuf,
    device: u64,
    inode: u64,
}

impl TriggerSocket {
    pub fn bind(path: &Path) -> io::Result<Self> {
        // Serialize stale-socket recovery and binding without a persistent lock file.
        let parent = path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let directory = File::open(parent)?;
        directory.lock()?;
        match path.symlink_metadata() {
            Ok(metadata)
                if metadata.file_type().is_socket()
                    && metadata.uid() == geteuid().as_raw()
                    && metadata.mode() & 0o777 == 0o600 =>
            {
                match StdStream::connect(path) {
                    Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
                        fs::remove_file(path)?;
                    }
                    _ => {
                        return Err(io::Error::new(
                            io::ErrorKind::AddrInUse,
                            "The trigger socket is already in use",
                        ));
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "The trigger socket path is occupied",
                ));
            }
        }

        // The daemon binds before spawning tasks. The socket is private from its creation.
        let previous = umask(Mode::from_bits_truncate(0o177));
        let listener = StdListener::bind(path);
        umask(previous);
        let listener = listener?;
        let metadata = path.symlink_metadata()?;
        let result = listener
            .set_nonblocking(true)
            .and_then(|()| UnixListener::from_std(listener));
        if result.is_err() {
            fs::remove_file(path)?;
        }
        Ok(Self {
            listener: result?,
            path: path.to_owned(),
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }
}

impl Drop for TriggerSocket {
    fn drop(&mut self) {
        if self
            .path
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.dev() == self.device && metadata.ino() == self.inode)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub async fn request(stream: &mut UnixStream) -> io::Result<String> {
    let mut reader = BufReader::new(stream.take(REQUEST_LIMIT));
    let mut line = String::new();
    timeout(REQUEST_TIMEOUT, reader.read_line(&mut line)).await??;
    line.strip_suffix('\n')
        .filter(|line| !line.chars().any(char::is_control))
        .map(str::to_owned)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid trigger request"))
}

pub async fn reply(stream: &mut UnixStream, accepted: bool) -> io::Result<()> {
    let message: &[u8] = if accepted {
        b"OK\n"
    } else {
        b"Unknown or unavailable collector\n"
    };
    timeout(REQUEST_TIMEOUT, stream.write_all(message)).await?
}

/// Replies with the complete status document on one line.
pub async fn reply_status(stream: &mut UnixStream, status: &Value) -> io::Result<()> {
    let mut message = serde_json::to_vec(status).map_err(io::Error::other)?;
    message.push(b'\n');
    timeout(REQUEST_TIMEOUT, stream.write_all(&message)).await?
}

/// Reads the daemon status document from the private local socket.
pub async fn status(path: &Path) -> io::Result<Value> {
    timeout(REQUEST_TIMEOUT + REQUEST_TIMEOUT, async {
        let mut stream = UnixStream::connect(path).await?;
        stream
            .write_all(format!("{STATUS_REQUEST}\n").as_bytes())
            .await?;
        let mut response = String::new();
        BufReader::new(stream.take(STATUS_LIMIT))
            .read_line(&mut response)
            .await?;
        let document = response
            .strip_suffix('\n')
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Truncated edge status"))?;
        serde_json::from_str(document)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Invalid edge status"))
    })
    .await?
}

pub async fn send(path: &Path, id: &str) -> io::Result<()> {
    if id.len() >= usize::try_from(REQUEST_LIMIT).unwrap_or(128) || id.chars().any(char::is_control)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid collector ID",
        ));
    }
    timeout(REQUEST_TIMEOUT + REQUEST_TIMEOUT, async {
        let mut stream = UnixStream::connect(path).await?;
        stream.write_all(format!("{id}\n").as_bytes()).await?;
        let mut response = String::new();
        BufReader::new(stream.take(REQUEST_LIMIT))
            .read_line(&mut response)
            .await?;
        if response == "OK\n" {
            Ok(())
        } else {
            Err(io::Error::other(if response.is_empty() {
                "No trigger acknowledgement"
            } else {
                response.trim_end()
            }))
        }
    })
    .await?
}
