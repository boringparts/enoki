use std::error::Error;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use super::{Registration, exec, fs, net};

pub type HostError = Box<dyn Error + Send + Sync>;
pub type HostResult = Result<Value, HostError>;

const MAX_BYTES: usize = 1024 * 1024;
const DEFAULT_BYTES: usize = 64 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 3_000;

pub fn byte_limit(bytes: Option<usize>) -> Result<usize, HostError> {
    let bytes = bytes.unwrap_or(DEFAULT_BYTES);
    if bytes > MAX_BYTES {
        return Err("Byte limit must be between 0 and 1048576".into());
    }
    Ok(bytes)
}

pub fn operation_timeout(milliseconds: Option<u64>) -> Result<Duration, HostError> {
    let milliseconds = milliseconds.unwrap_or(DEFAULT_TIMEOUT_MS);
    if !(1..=60_000).contains(&milliseconds) {
        return Err("Timeout must be between 1 and 60000 ms".into());
    }
    Ok(Duration::from_millis(milliseconds))
}

#[derive(Clone)]
pub struct Limits {
    pub network: Arc<Semaphore>,
    files: Arc<Semaphore>,
    processes: Arc<Semaphore>,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            network: Arc::new(Semaphore::new(4)),
            files: Arc::new(Semaphore::new(4)),
            processes: Arc::new(Semaphore::new(2)),
        }
    }
}

#[derive(Clone)]
pub struct Host {
    pub directory: PathBuf,
    pub roots: Arc<[PathBuf]>,
    pub allow_exec: Arc<[PathBuf]>,
    pub limits: Limits,
}

impl Host {
    pub fn new(registration: &Registration, limits: Limits) -> Self {
        Self {
            directory: registration.directory.clone(),
            roots: Arc::from(registration.read_roots.clone()),
            allow_exec: Arc::from(registration.allow_exec.clone()),
            limits,
        }
    }

    pub async fn respond(&self, request: &str) -> String {
        let result = if request.len() <= MAX_BYTES {
            self.dispatch(request).await
        } else {
            Err("Collector request is too large".into())
        };
        match result {
            Ok(value) => json!({ "value": value }).to_string(),
            Err(error) => json!({ "error": error.to_string() }).to_string(),
        }
    }

    async fn dispatch(&self, request: &str) -> HostResult {
        let request: Request = serde_json::from_str(request)?;
        let operation = match request.op {
            Operation::ReadText => {
                fs::Operation::ReadText(request.options::<ReadOptions>()?.max_bytes)
            }
            Operation::ReadJson => fs::Operation::ReadJson,
            Operation::Exists => fs::Operation::Exists,
            Operation::Stat => fs::Operation::Stat,
            Operation::ReadDir => fs::Operation::ReadDir,
            Operation::Exec => return self.exec(&request).await,
            Operation::IcmpPing
            | Operation::TcpConnect
            | Operation::TlsInspect
            | Operation::HttpRequest
            | Operation::DnsLookup
            | Operation::UnixSocketHttp => {
                let _permit = self.limits.network.acquire().await?;
                return net::run(&request).await;
            }
        };
        let path = self.directory.join(&request.target);
        let roots = self.roots.clone();
        let permit = self.limits.files.clone().acquire_owned().await?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            fs::run(&path, &roots, operation)
        })
        .await?
    }

    async fn exec(&self, request: &Request) -> HostResult {
        let binary = Path::new(&request.target);
        if !binary.is_absolute() || !self.allow_exec.iter().any(|item| item == binary) {
            return Err("Executable is outside the collector's allow_exec".into());
        }
        let options: ExecOptions = request.options()?;
        let args: Vec<String> = serde_json::from_value(request.args.clone())?;
        let _permit = self.limits.processes.acquire().await?;
        exec::run(binary, args, options.timeout_ms, options.max_output_bytes).await
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub op: Operation,
    pub target: String,
    #[serde(default)]
    options: Value,
    #[serde(default)]
    pub args: Value,
}

impl Request {
    pub fn options<T: Default + DeserializeOwned>(&self) -> Result<T, HostError> {
        if self.options.is_null() {
            return Ok(T::default());
        }
        Ok(serde_json::from_value(self.options.clone())?)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Operation {
    ReadText,
    ReadJson,
    Exists,
    Stat,
    ReadDir,
    Exec,
    IcmpPing,
    TcpConnect,
    TlsInspect,
    HttpRequest,
    DnsLookup,
    UnixSocketHttp,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReadOptions {
    max_bytes: Option<usize>,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ExecOptions {
    timeout_ms: Option<u64>,
    max_output_bytes: Option<usize>,
}
