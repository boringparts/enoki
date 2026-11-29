use std::io;
use std::os::unix::process::ExitStatusExt as _;
use std::path::Path;
use std::process::Stdio;

use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt as _};
use tokio::process::Command;
use tokio::time::timeout;

use super::host::{HostResult, byte_limit, operation_timeout};

pub async fn run(
    binary: &Path,
    args: Vec<String>,
    timeout_ms: Option<u64>,
    limit: Option<usize>,
) -> HostResult {
    let limit = byte_limit(limit)?;
    let duration = operation_timeout(timeout_ms)?;
    let mut child = Command::new(binary)
        .args(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .process_group(0)
        .spawn()?;
    let pid = child
        .id()
        .ok_or("Cannot identify the collector subprocess")?;
    let mut group = ProcessGroup(Some(Pid::from_raw(i32::try_from(pid)?)));
    let stdout = child.stdout.take().ok_or("Cannot read subprocess stdout")?;
    let stderr = child.stderr.take().ok_or("Cannot read subprocess stderr")?;
    let result = timeout(duration, async {
        // Keep the group leader unreaped while reading its pipes so its process-group ID
        // remains reserved. Children holding copied pipe handles remain subject to the timeout.
        let (stdout, stderr) =
            tokio::try_join!(read_output(stdout, limit), read_output(stderr, limit))?;
        Ok::<_, io::Error>((child.wait().await?, stdout, stderr))
    })
    .await;
    let (status, stdout, stderr) = match result {
        Ok(Ok(output)) => {
            group.0 = None;
            output
        }
        failed => {
            group.kill();
            child.wait().await?;
            return Err(match failed {
                Ok(Err(error)) => error.into(),
                _ => "Subprocess timed out".into(),
            });
        }
    };
    if stdout.len().saturating_add(stderr.len()) > limit {
        return Err("Subprocess exceeds maxOutputBytes".into());
    }
    Ok(json!({
        "exitCode": status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
        "stdout": String::from_utf8_lossy(&stdout),
        "stderr": String::from_utf8_lossy(&stderr),
    }))
}

struct ProcessGroup(Option<Pid>);

impl ProcessGroup {
    fn kill(&mut self) {
        if let Some(pid) = self.0.take() {
            let _ = killpg(pid, Signal::SIGKILL);
        }
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.kill();
    }
}

async fn read_output(reader: impl AsyncRead + Unpin, limit: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(u64::try_from(limit + 1).unwrap_or(u64::MAX))
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > limit {
        return Err(io::Error::other("Subprocess exceeds maxOutputBytes"));
    }
    Ok(bytes)
}
