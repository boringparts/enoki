use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::{self, Display};
use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;

use ipnet::IpNet;
use serde::{Deserialize, Deserializer, Serialize, de::Error as _};
use serde_json::Value;

/// A collector provides one local observation. Absence skips the run without touching its lease.
pub trait Collector {
    fn id(&self) -> &str;

    #[expect(
        clippy::unnecessary_literal_bound,
        reason = "Dynamic collectors supply their content hash"
    )]
    fn version(&self) -> &str {
        env!("CARGO_PKG_VERSION")
    }

    fn collect<'a>(&'a mut self, context: &'a CollectionContext) -> Collection<'a>;
}

/// Clock values are epoch milliseconds on the observation timeline.
pub struct CollectionContext {
    pub observed_at: i64,
}

pub type CollectError = Box<dyn Error>;
pub type Collection<'a> = Pin<Box<dyn Future<Output = Result<Option<Value>, CollectError>> + 'a>>;

#[derive(Debug)]
pub struct InvalidOutput {
    pub path: String,
    reason: &'static str,
}

impl Display for InvalidOutput {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.path, self.reason)
    }
}

impl Error for InvalidOutput {}

/// Parses the shared output contract before a trial run returns or an observation is queued.
pub fn normalize(value: Value) -> Result<Value, InvalidOutput> {
    let output: Output = serde_path_to_error::deserialize(value).map_err(|error| {
        let path = error.path().to_string();
        let path = if path == "." {
            "output".to_owned()
        } else {
            format!("output.{path}")
        };
        invalid(path, "Invalid collector field")
    })?;
    if let Some(attributes) = &output.attributes {
        validate_attributes(attributes, "output.attributes")?;
    }
    if let Some(neighbors) = output
        .topology
        .as_ref()
        .and_then(|topology| topology.neighbors.as_ref())
    {
        for (index, neighbor) in neighbors.iter().enumerate() {
            if neighbor.anchors.is_empty() {
                return Err(invalid(
                    format!("output.topology.neighbors[{index}].anchors"),
                    "A neighbor needs an identity anchor",
                ));
            }
            if let Some(attributes) = &neighbor.attributes {
                validate_attributes(
                    attributes,
                    &format!("output.topology.neighbors[{index}].attributes"),
                )?;
            }
        }
    }
    serde_json::to_value(output)
        .map_err(|_| invalid("output".to_owned(), "Invalid collector output"))
}

const fn invalid(path: String, reason: &'static str) -> InvalidOutput {
    InvalidOutput { path, reason }
}

pub type Attributes = BTreeMap<String, Attribute>;

fn validate_attributes(attributes: &Attributes, path: &str) -> Result<(), InvalidOutput> {
    for key in attributes.keys() {
        if !valid_key(key) {
            return Err(invalid(
                format!("{path}[{key:?}]"),
                "Invalid or reserved key",
            ));
        }
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Attribute {
    Text(String),
    Number(serde_json::Number),
    Boolean(bool),
    Null,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Output {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    topology: Option<Topology>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    attributes: Option<Attributes>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    metrics: Option<Vec<Metric>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Topology {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    anchors: Option<Vec<IdentityAnchor>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    global_addresses: Option<Vec<GlobalAddress>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    lan_interfaces: Option<Vec<LanInterface>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    neighbors: Option<Vec<Neighbor>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    hosted_guest_macs: Option<Vec<HostedGuestMac>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct GlobalAddress {
    address: Endpoint,
    role: AddressRole,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    interface: Option<InterfaceName>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum AddressRole {
    Owned,
    Egress,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LanInterface {
    interface: InterfaceName,
    address: IpAddress,
    cidr: Network,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    mac: Option<MacAddress>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    gateway_ip: Option<IpAddress>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    neighbors: Option<Vec<(IpAddress, MacAddress)>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct LanAddress {
    interface: InterfaceName,
    address: IpAddress,
    cidr: Network,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    mac: Option<MacAddress>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Neighbor {
    anchors: Vec<IdentityAnchor>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    global_addresses: Option<Vec<Endpoint>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    lan_addresses: Option<Vec<LanAddress>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    attributes: Option<Attributes>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostedGuestMac {
    mac: MacAddress,
    interface: InterfaceName,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Metric {
    key: Key,
    kind: MetricKind,
    value: serde_json::Number,
    unit: MetricUnit,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum MetricKind {
    Gauge,
    Counter,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum MetricUnit {
    Bytes,
    Bps,
    S,
    Ms,
    Pct,
    Count,
    Celsius,
    Watts,
    Volts,
}

macro_rules! normalized_string {
    ($name:ident, $parser:ident, $error:literal) => {
        #[derive(Serialize)]
        #[serde(transparent)]
        struct $name(String);

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let raw = String::deserialize(deserializer)?;
                $parser(&raw)
                    .map(Self)
                    .ok_or_else(|| D::Error::custom($error))
            }
        }
    };
}

normalized_string!(IpAddress, ip, "Invalid IP address");
normalized_string!(Network, network, "Invalid CIDR");
normalized_string!(MacAddress, mac, "Invalid MAC address");
normalized_string!(Endpoint, endpoint, "Invalid address or hostname");
normalized_string!(InterfaceName, interface, "Invalid interface name");
normalized_string!(IdentityAnchor, anchor, "Invalid identity anchor");
normalized_string!(Key, key, "Invalid or reserved key");

fn ip(raw: &str) -> Option<String> {
    raw.parse().ok().map(format_ip)
}

pub fn format_ip(address: IpAddr) -> String {
    if let IpAddr::V6(address) = address
        && address.to_ipv4_mapped().is_some()
    {
        let segments = address.segments();
        return format!("::ffff:{:x}:{:x}", segments[6], segments[7]);
    }
    address.to_string()
}

fn network(raw: &str) -> Option<String> {
    let net = raw.parse::<IpNet>().ok()?.trunc();
    Some(format!("{}/{}", format_ip(net.network()), net.prefix_len()))
}

fn mac(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    (bytes.len() == 17
        && bytes.iter().enumerate().all(|(index, byte)| {
            if index % 3 == 2 {
                *byte == b':'
            } else {
                byte.is_ascii_hexdigit()
            }
        }))
    .then(|| raw.to_ascii_lowercase())
}

pub fn endpoint(raw: &str) -> Option<String> {
    ip(raw).or_else(|| hostname(raw))
}

pub fn hostname(raw: &str) -> Option<String> {
    let host = raw.strip_suffix('.').unwrap_or(raw);
    let valid = host.len() <= 253
        && host.bytes().any(|byte| byte.is_ascii_alphabetic())
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        });
    valid.then(|| host.to_ascii_lowercase())
}

pub fn interface(raw: &str) -> Option<String> {
    const IFNAMSIZ: usize = 16;
    (!raw.is_empty()
        && raw.len() < IFNAMSIZ
        && !matches!(raw, "." | "..")
        && !raw
            .chars()
            .any(|item| item.is_whitespace() || item.is_control() || matches!(item, '/' | ':')))
    .then(|| raw.to_owned())
}

fn anchor(raw: &str) -> Option<String> {
    let (namespace, id) = raw.split_once(':')?;
    (raw.encode_utf16().count() <= 256
        && starts_lowercase(namespace)
        && namespace.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
        && !id.is_empty()
        && !id
            .chars()
            .any(|item| item.is_whitespace() || item.is_control()))
    .then(|| raw.to_owned())
}

fn key(raw: &str) -> Option<String> {
    valid_key(raw).then(|| raw.to_owned())
}

fn valid_key(raw: &str) -> bool {
    let Some((root, path)) = raw.split_once('.') else {
        return false;
    };
    if root == "edge" || !starts_lowercase(root) {
        return false;
    }
    root.bytes()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        && path.split('.').all(|segment| {
            !segment.is_empty()
                && segment.bytes().all(|byte| {
                    byte.is_ascii_lowercase()
                        || byte.is_ascii_digit()
                        || matches!(byte, b'_' | b'-')
                })
        })
}

fn starts_lowercase(value: &str) -> bool {
    value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
}
