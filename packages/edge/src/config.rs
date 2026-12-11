use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use url::Url;

use crate::collector::{Attributes, NetworkMembership, endpoint, interface, normalize};
use crate::script::Registration;

pub const DEFAULT_CONFIG: &str = "/etc/enoki/edge.toml";
pub const DEFAULT_TRIGGER_SOCKET: &str = "/run/enoki-edge.sock";

/// The local settings used for either daemon operation or offline collection.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub observer_id: String,
    pub edge_token: String,
    pub center_url: Url,
    #[serde(default = "tailscale_socket")]
    pub tailscale_socket: PathBuf,
    #[serde(default = "collection_interval")]
    interval_ms: u64,
    #[serde(default = "request_timeout")]
    request_timeout_ms: u64,
    #[serde(default = "buffer_capacity")]
    pub buffer_capacity: usize,
    #[serde(default)]
    pub buffer_path: Option<PathBuf>,
    #[serde(default)]
    pub socket_path: Option<PathBuf>,
    #[serde(default)]
    pub announce_addresses: Vec<String>,
    #[serde(default)]
    pub lan_network_memberships: BTreeMap<String, NetworkMembership>,
    #[serde(default)]
    pub attributes: Attributes,
    #[serde(default)]
    pub collectors: Vec<Registration>,
}

impl Config {
    pub fn read(path: &Path) -> Result<Self, String> {
        let text = fs::read_to_string(path)
            .map_err(|error| format!("Cannot read edge config: {:?}", error.kind()))?;
        let parser =
            toml::de::Deserializer::parse(&text).map_err(|_| "Invalid TOML in edge config")?;
        let mut config: Self = serde_path_to_error::deserialize(parser)
            .map_err(|error| format!("Invalid configuration field at {}", error.path()))?;

        if !valid_observer_id(&config.observer_id) {
            return Err("observer_id: Expected a valid observer ID".to_owned());
        }
        if config.edge_token.len() != 43
            || !config
                .edge_token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err("edge_token: Expected an issued edge token".to_owned());
        }
        if !matches!(config.center_url.scheme(), "http" | "https")
            || config.center_url.host().is_none()
            || !config.center_url.username().is_empty()
            || config.center_url.password().is_some()
            || config.center_url.query().is_some()
            || config.center_url.fragment().is_some()
        {
            return Err(
                "center_url: Expected a center HTTP(S) URL without credentials, query or fragment"
                    .to_owned(),
            );
        }
        if !(1..=86_400_000).contains(&config.interval_ms) {
            return Err("interval_ms: Expected an interval between 1 ms and 24 hours".to_owned());
        }
        if !(1..=60_000).contains(&config.request_timeout_ms) {
            return Err("request_timeout_ms: Expected a timeout between 1 and 60000 ms".to_owned());
        }
        if !(1..=4096).contains(&config.buffer_capacity) {
            return Err(
                "buffer_capacity: Expected a capacity between 1 and 4096 observations".to_owned(),
            );
        }
        for (index, address) in config.announce_addresses.iter_mut().enumerate() {
            *address = endpoint(address).ok_or_else(|| {
                format!("announce_addresses[{index}]: Expected a global address or hostname")
            })?;
        }
        for name in config.lan_network_memberships.keys() {
            if interface(name).is_none() {
                return Err(format!(
                    "lan_network_memberships[{name:?}]: Invalid interface name"
                ));
            }
        }
        normalize(json!({ "attributes": config.attributes }), 0)
            .map_err(|error| error.to_string())?;
        let directory = path
            .parent()
            .filter(|directory| !directory.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let directory = std::path::absolute(directory).map_err(|error| error.to_string())?;
        let mut ids = HashSet::new();
        for (index, script) in config.collectors.iter_mut().enumerate() {
            script
                .resolve(&directory)
                .map_err(|error| format!("collectors[{index}]: {error}"))?;
            if !ids.insert(&script.id) {
                return Err(format!("collectors[{index}]: Duplicate collector ID"));
            }
        }
        Ok(config)
    }

    pub const fn interval(&self) -> Duration {
        Duration::from_millis(self.interval_ms)
    }

    /// Freshness window for an envelope: three effective collection intervals.
    pub fn lease_ms(cadence: Duration) -> u64 {
        u64::try_from(cadence.as_millis())
            .unwrap_or(u64::MAX)
            .saturating_mul(3)
    }

    pub const fn request_timeout(&self) -> Duration {
        Duration::from_millis(self.request_timeout_ms)
    }

    pub fn buffer_path(&self) -> PathBuf {
        self.buffer_path
            .clone()
            .unwrap_or_else(|| std::env::temp_dir().join(self.buffer_name()))
    }

    pub fn buffer_name(&self) -> String {
        format!("enoki-edge-{}.json", self.observer_id)
    }

    pub fn socket_path(&self) -> PathBuf {
        self.socket_path
            .clone()
            .unwrap_or_else(|| DEFAULT_TRIGGER_SOCKET.into())
    }
}

fn valid_observer_id(value: &str) -> bool {
    value.len() <= 128
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

pub fn http_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
}

pub fn install_crypto_provider() -> io::Result<()> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        rustls::crypto::ring::default_provider()
            .install_default()
            .map_err(|_| io::Error::other("Cannot initialize the TLS provider"))?;
    }
    Ok(())
}

const fn collection_interval() -> u64 {
    30_000
}
const fn request_timeout() -> u64 {
    5_000
}
const fn buffer_capacity() -> usize {
    120
}

fn tailscale_socket() -> PathBuf {
    PathBuf::from("/var/run/tailscale/tailscaled.sock")
}
