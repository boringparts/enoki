use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::fmt::{self, Display};
use std::future::Future;
use std::net::IpAddr;

use crate::uplink::is_shared_ipv4;
use std::pin::Pin;

use ipnet::IpNet;
use serde::de::{Error as _, MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer, Serialize};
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
pub fn normalize(value: Value, observed_at: i64) -> Result<Value, InvalidOutput> {
    let output: Output = serde_path_to_error::deserialize(value).map_err(|error| {
        let path = error.path().to_string();
        let path = if path == "." {
            "output".to_owned()
        } else {
            format!("output.{path}")
        };
        // Keep semantic diagnostics, but never echo arbitrary script values from serde errors.
        let reason = match error.inner().to_string().as_str() {
            "Expected a usable topology IP" => "Expected a usable topology IP",
            "Expected a global address or hostname" => "Expected a global address or hostname",
            "Expected a nonzero unicast MAC" => "Expected a nonzero unicast MAC",
            "Invalid network membership component" => "Invalid network membership component",
            _ => "Invalid collector field",
        };
        invalid(path, reason)
    })?;
    if let Some(attributes) = &output.attributes {
        validate_attributes(attributes, "output.attributes")?;
    }
    if let Some(topology) = &output.topology {
        topology.validate(observed_at)?;
    }
    let mut keys = BTreeSet::new();
    for (index, metric) in output.metrics.iter().flatten().enumerate() {
        if !keys.insert(&metric.key.0) {
            return Err(invalid(
                format!("output.metrics[{index}].key"),
                "Duplicate metric key",
            ));
        }
        if matches!(metric.kind, MetricKind::Counter)
            && metric.value.as_f64().is_some_and(|value| value < 0.0)
        {
            return Err(invalid(
                format!("output.metrics[{index}].value"),
                "Counter must be nonnegative",
            ));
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
    host_addresses: Option<Vec<HostAddress>>,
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

impl Topology {
    fn validate(&self, observed_at: i64) -> Result<(), InvalidOutput> {
        let mut roles = BTreeMap::new();
        for (i, global) in self.global_addresses.iter().flatten().enumerate() {
            if roles
                .insert(&global.address.0, global.role)
                .is_some_and(|role| role != global.role)
            {
                return Err(invalid(
                    format!("output.topology.globalAddresses[{i}].role"),
                    "Address cannot be both owned and egress",
                ));
            }
        }
        for (i, host) in self.host_addresses.iter().flatten().enumerate() {
            if roles.get(&format_ip(host.address.0)) == Some(&AddressRole::Owned) {
                return Err(invalid(
                    format!("output.topology.hostAddresses[{i}].address"),
                    "Address is already owned globally",
                ));
            }
        }
        let mut memberships = BTreeMap::new();
        for (i, lan) in self.lan_interfaces.iter().flatten().enumerate() {
            let path = format!("output.topology.lanInterfaces[{i}]");
            if let Some(membership) = &lan.network_membership
                && memberships
                    .insert(lan.interface.0.as_str(), membership)
                    .is_some_and(|previous| previous != membership)
            {
                return Err(invalid(
                    format!("{path}.networkMembership"),
                    "Conflicting network membership for interface",
                ));
            }
            lan.cidr
                .check_contains(lan.address, &format!("{path}.address"))?;
            if lan
                .gateway_ip
                .is_some_and(|gateway| gateway.0.is_ipv4() != lan.address.0.is_ipv4())
            {
                return Err(invalid(
                    format!("{path}.gatewayIp"),
                    "Gateway IP family must match interface address",
                ));
            }
            for (j, (address, _)) in lan.neighbors.iter().flatten().enumerate() {
                lan.cidr
                    .check_contains(*address, &format!("{path}.neighbors[{j}][0]"))?;
            }
        }
        for (i, neighbor) in self.neighbors.iter().flatten().enumerate() {
            let path = format!("output.topology.neighbors[{i}]");
            if neighbor.anchors.is_empty() {
                return Err(invalid(
                    format!("{path}.anchors"),
                    "A neighbor needs an identity anchor",
                ));
            }
            if neighbor.name.as_ref().is_some_and(|name| {
                name.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                    .is_empty()
                    || name.encode_utf16().count() > 253
                    || name.contains(['\r', '\n', '\u{2028}', '\u{2029}'])
            }) {
                return Err(invalid(
                    format!("{path}.name"),
                    "Expected a nonblank discovery name on one line",
                ));
            }
            if neighbor
                .contact
                .as_ref()
                .and_then(|contact| contact.last_seen_at)
                .is_some_and(|last_seen_at| {
                    i64::try_from(last_seen_at)
                        .map_or(true, |last_seen_at| last_seen_at > observed_at)
                })
            {
                return Err(invalid(
                    format!("{path}.contact.lastSeenAt"),
                    "Neighbor contact cannot be later than the observation",
                ));
            }
            for (j, lan) in neighbor.lan_addresses.iter().flatten().enumerate() {
                lan.cidr
                    .check_contains(lan.address, &format!("{path}.lanAddresses[{j}].address"))?;
            }
        }
        Ok(())
    }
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
#[serde(deny_unknown_fields)]
struct HostAddress {
    address: IpAddress,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    interface: Option<InterfaceName>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
    network_membership: Option<NetworkMembership>,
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
    bridge: Option<bool>,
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

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct NetworkMembership(MembershipFields);

impl<'de> Deserialize<'de> for NetworkMembership {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MembershipVisitor;

        impl<'de> Visitor<'de> for MembershipVisitor {
            type Value = MembershipFields;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a network membership object")
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                MembershipFields::deserialize(MapAccessDeserializer::new(map))
            }
        }

        deserializer.deserialize_map(MembershipVisitor).map(Self)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct MembershipFields {
    #[serde(deserialize_with = "membership_component")]
    namespace: String,
    #[serde(deserialize_with = "membership_component")]
    id: String,
}

fn membership_component<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if value.len() <= 128
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'/' | b'-')
        })
    {
        Ok(value)
    } else {
        Err(D::Error::custom("Invalid network membership component"))
    }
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
    name: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    contact: Option<NeighborContact>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NeighborContact {
    active: bool,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    last_seen_at: Option<u64>,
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

normalized_string!(MacAddress, mac, "Expected a nonzero unicast MAC");
normalized_string!(Endpoint, endpoint, "Expected a global address or hostname");
normalized_string!(InterfaceName, interface, "Invalid interface name");
normalized_string!(IdentityAnchor, anchor, "Invalid identity anchor");
normalized_string!(Key, key, "Invalid or reserved key");

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
struct IpAddress(IpAddr);

impl TryFrom<String> for IpAddress {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        value
            .parse::<IpAddr>()
            .ok()
            .filter(|&ip| classify_ip(ip) != AddressClass::Unusable)
            .map(Self)
            .ok_or("Expected a usable topology IP")
    }
}

impl From<IpAddress> for String {
    fn from(ip: IpAddress) -> Self {
        format_ip(ip.0)
    }
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
struct Network(IpNet);

impl TryFrom<String> for Network {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        value
            .parse::<IpNet>()
            .map(|net| Self(net.trunc()))
            .map_err(|_| "Invalid CIDR")
    }
}

impl From<Network> for String {
    fn from(net: Network) -> Self {
        format!("{}/{}", format_ip(net.0.network()), net.0.prefix_len())
    }
}

impl Network {
    fn check_contains(self, address: IpAddress, path: &str) -> Result<(), InvalidOutput> {
        if self.0.contains(&address.0) {
            Ok(())
        } else {
            Err(invalid(
                path.to_owned(),
                "Address must belong to the declared CIDR",
            ))
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum AddressClass {
    Unusable,
    Local,
    Overlay,
    Global,
}

/// Topology accepts documentation networks as public stand-ins. Overlay addresses
/// require an explicit or protocol claim and stay out of kernel LAN evidence.
pub fn classify_ip(address: IpAddr) -> AddressClass {
    match address {
        IpAddr::V4(ip) => {
            let [a, b, c, d] = ip.octets();
            if ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_link_local()
                || ip.is_multicast()
                || ip.is_broadcast()
            {
                AddressClass::Unusable
            } else if is_shared_ipv4(ip) {
                AddressClass::Overlay
            } else if ip.is_private()
                || a == 0
                || a >= 240
                || (a == 198 && b & 0xfe == 18)
                || ([a, b, c] == [192, 0, 0] && !matches!(d, 9 | 10))
                || [a, b, c] == [192, 88, 99]
            {
                AddressClass::Local
            } else {
                AddressClass::Global
            }
        }
        IpAddr::V6(ip) => {
            let words = ip.segments();
            if ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_unicast_link_local()
                || ip.is_multicast()
                || ip
                    .to_ipv4_mapped()
                    .is_some_and(|v4| classify_ip(v4.into()) == AddressClass::Unusable)
            {
                AddressClass::Unusable
            } else if words[..3] == [0xfd7a, 0x115c, 0xa1e0] {
                AddressClass::Overlay
            } else if public_ipv6(words) {
                AddressClass::Global
            } else {
                AddressClass::Local
            }
        }
    }
}

fn public_ipv6(words: [u16; 8]) -> bool {
    if words[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        return true;
    }
    let [a, b, ..] = words;
    if a == 0x2001 && b < 0x0200 {
        // Globally reachable exceptions inside the IETF protocol assignments.
        return matches!(
            words,
            [0x2001, 1, 0, 0, 0, 0, 0, 1..=3]
                | [0x2001, 3 | 0x20..=0x3f, ..]
                | [0x2001, 4, 0x112, ..]
        );
    }
    a >> 13 == 1 && a != 0x2002 && !(a == 0x3fff && b < 0x1000)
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
    .filter(|value| {
        value != "00:00:00:00:00:00"
            && u8::from_str_radix(&value[..2], 16).is_ok_and(|first| first & 1 == 0)
    })
}

pub fn endpoint(raw: &str) -> Option<String> {
    raw.parse::<IpAddr>().map_or_else(
        |_| hostname(raw),
        |ip| {
            matches!(
                classify_ip(ip),
                AddressClass::Global | AddressClass::Overlay
            )
            .then(|| format_ip(ip))
        },
    )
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

// ECMAScript also treats the byte order mark as whitespace in topology labels.
const fn invalid_identity_char(item: char) -> bool {
    item.is_whitespace() || item.is_control() || item == '\u{feff}'
}

pub fn interface(raw: &str) -> Option<String> {
    const IFNAMSIZ: usize = 16;
    (!raw.is_empty()
        && raw.len() < IFNAMSIZ
        && !matches!(raw, "." | "..")
        && !raw
            .chars()
            .any(|item| invalid_identity_char(item) || matches!(item, '/' | ':')))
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
        && !id.chars().any(invalid_identity_char))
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
