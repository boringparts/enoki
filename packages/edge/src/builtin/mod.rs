mod network;
mod system;
mod tailscale;

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::net::IpAddr;
use std::path::Path;
use std::rc::Rc;

use ipnet::IpNet;
use rtnetlink::packet_route::AddressFamily;
use serde::Serialize;
use serde_json::{Value, json};

use crate::collector::{
    AddressClass, Attribute, Attributes, Collection, CollectionContext, Collector,
    NetworkMembership, classify_ip, format_ip,
};
use crate::config::Config;

use self::network::{Interface, InterfaceAddress, InterfaceKind, NetworkSample};

pub use network::monitor;

pub const NETWORK_COLLECTOR_ID: &str = "builtin:network";

type LatestNetwork = Rc<RefCell<Option<NetworkSample>>>;

pub fn collectors(config: &Config) -> Result<Vec<Box<dyn Collector>>, reqwest::Error> {
    let network = LatestNetwork::default();
    Ok(vec![
        Box::new(System {
            attributes: config.attributes.clone(),
            previous_cpu: None,
        }),
        Box::new(Network {
            announce_addresses: config.announce_addresses.clone(),
            memberships: config.lan_network_memberships.clone(),
            latest: Rc::clone(&network),
        }),
        Box::new(tailscale::Tailscale::new(config, network)?),
    ])
}

struct System {
    attributes: Attributes,
    previous_cpu: Option<system::CpuSample>,
}

impl Collector for System {
    fn id(&self) -> &'static str {
        "builtin:system"
    }

    fn collect<'a>(&'a mut self, _: &'a CollectionContext) -> Collection<'a> {
        Box::pin(async move {
            let sample = system::sample(Path::new("/"))?;
            let mut attributes = self.attributes.clone();
            attributes
                .entry("sys.hostname".to_owned())
                .or_insert_with(|| Attribute::Text(sample.hostname));
            let [one_minute, five_minutes, fifteen_minutes] = sample.load_average;
            let mut metrics = vec![
                metric("sys.cpu_count", "gauge", sample.cpu_count, "count"),
                metric("sys.load_1m", "gauge", one_minute, "count"),
                metric("sys.load_5m", "gauge", five_minutes, "count"),
                metric("sys.load_15m", "gauge", fifteen_minutes, "count"),
                metric(
                    "sys.mem_total_bytes",
                    "gauge",
                    sample.memory_total_bytes,
                    "bytes",
                ),
                metric(
                    "sys.mem_avail_bytes",
                    "gauge",
                    sample.memory_available_bytes,
                    "bytes",
                ),
                metric("sys.uptime_seconds", "gauge", sample.uptime_seconds, "s"),
                metric("sys.disk_total_bytes", "gauge", sample.disk.total, "bytes"),
                metric("sys.disk_used_bytes", "gauge", sample.disk.used, "bytes"),
                metric(
                    "sys.disk_avail_bytes",
                    "gauge",
                    sample.disk.available,
                    "bytes",
                ),
            ];
            if let Some(previous) = self.previous_cpu.replace(sample.cpu)
                && let Some(value) = sample.cpu.usage_percent_since(previous)
            {
                metrics.push(metric("sys.cpu_usage_pct", "gauge", value, "pct"));
            }
            Ok(Some(
                json!({ "attributes": attributes, "metrics": metrics }),
            ))
        })
    }
}

struct Network {
    announce_addresses: Vec<String>,
    memberships: BTreeMap<String, NetworkMembership>,
    latest: LatestNetwork,
}

impl Collector for Network {
    fn id(&self) -> &'static str {
        NETWORK_COLLECTOR_ID
    }

    fn collect<'a>(&'a mut self, _: &'a CollectionContext) -> Collection<'a> {
        Box::pin(async move {
            let sample = network::sample().await?;
            let output = network_output(&sample, &self.announce_addresses, &self.memberships);
            self.latest.replace(Some(sample));
            Ok(Some(output))
        })
    }
}

fn network_output(
    sample: &NetworkSample,
    announce_addresses: &[String],
    memberships: &BTreeMap<String, NetworkMembership>,
) -> Value {
    let mut global_addresses: BTreeMap<_, _> = announce_addresses
        .iter()
        .map(|address| {
            (
                address.clone(),
                json!({ "address": address, "role": "owned" }),
            )
        })
        .collect();
    let mut host_addresses = Vec::new();
    let mut lan_interfaces = Vec::new();
    let mut metrics = Vec::new();
    for (&index, link) in &sample.interfaces {
        if link.is_subordinate() {
            continue;
        }
        if let Some(counters) = link.counters {
            let key = metric_interface(&link.name);
            for (suffix, counter, unit) in [
                ("rx_bytes", counters.rx_bytes, "bytes"),
                ("tx_bytes", counters.tx_bytes, "bytes"),
                ("rx_packets", counters.rx_packets, "count"),
                ("tx_packets", counters.tx_packets, "count"),
            ] {
                metrics.push(metric(
                    &format!("net.{key}.{suffix}"),
                    "counter",
                    counter,
                    unit,
                ));
            }
        }
        if link.kind == InterfaceKind::Loopback {
            continue;
        }
        for address in &link.addresses {
            let ip = address.address;
            let class = classify_ip(ip);
            match class {
                AddressClass::Unusable | AddressClass::Overlay => continue,
                AddressClass::Global => {
                    let address = format_ip(ip);
                    let owned =
                        json!({ "address": address, "role": "owned", "interface": link.name });
                    global_addresses.entry(address).or_insert(owned);
                }
                AddressClass::Local if !link.broadcast => {
                    host_addresses
                        .push(json!({ "address": format_ip(ip), "interface": link.name }));
                }
                AddressClass::Local => {}
            }
            if let Some(cidr) = lan_subnet(link, address) {
                let mut port = lan_address(link, ip, cidr, link.mac);
                if let Some(membership) = memberships.get(&link.name) {
                    port["networkMembership"] = json!(membership);
                }
                if link.kind == InterfaceKind::Bridge {
                    port["bridge"] = Value::Bool(true);
                }
                if let Some(gateway) = sample.gateway(index, ip) {
                    port["gatewayIp"] = Value::from(format_ip(gateway));
                }
                let neighbors: Vec<_> = sample
                    .neighbors
                    .iter()
                    .filter(|peer| {
                        peer.interface_index == index
                            && kernel_unicast(peer.address)
                            && cidr.contains(&peer.address)
                    })
                    .map(|peer| [format_ip(peer.address), format_mac(peer.mac)])
                    .collect();
                port["neighbors"] = json!(neighbors);
                lan_interfaces.push(port);
            }
        }
    }
    json!({
        "topology": {
            "globalAddresses": global_addresses.into_values().collect::<Vec<_>>(),
            "hostAddresses": host_addresses,
            "lanInterfaces": lan_interfaces,
            "hostedGuestMacs": hosted_guest_macs(sample)
        },
        "metrics": metrics
    })
}

fn hosted_guest_macs(sample: &NetworkSample) -> Vec<Value> {
    let local_macs: BTreeSet<_> = sample
        .interfaces
        .values()
        .filter_map(|link| link.mac)
        .collect();
    let mut guests = Vec::new();
    for link in sample.interfaces.values() {
        if link.kind == InterfaceKind::MacVtap
            && link
                .lower_link_index
                .is_some_and(|parent| sample.interfaces.contains_key(&parent))
            && let Some(mac) = link.mac
        {
            guests.push(json!({ "mac": format_mac(mac), "interface": link.name }));
        }
        if link
            .guest_port_controller
            .and_then(|index| sample.interfaces.get(&index))
            .is_some_and(|master| master.kind == InterfaceKind::Bridge)
        {
            for &mac in link.forwarding_macs.difference(&local_macs) {
                guests.push(json!({ "mac": format_mac(mac), "interface": link.name }));
            }
        }
    }
    guests
}

fn direct_lan_addresses(sample: &NetworkSample, endpoint: IpAddr) -> Vec<Value> {
    sample
        .neighbors
        .iter()
        .filter(|peer| peer.address == endpoint && kernel_unicast(endpoint))
        .filter_map(|peer| {
            let link = sample.interfaces.get(&peer.interface_index)?;
            if link.kind == InterfaceKind::Loopback || link.is_subordinate() {
                return None;
            }
            let cidr = link
                .addresses
                .iter()
                .filter_map(|address| lan_subnet(link, address))
                .filter(|cidr| cidr.contains(&peer.address))
                .max_by_key(IpNet::prefix_len)?;
            Some(lan_address(link, endpoint, cidr, Some(peer.mac)))
        })
        .collect()
}

// Overlay ownership comes from the protocol collector or an explicit announcement.
fn kernel_unicast(address: IpAddr) -> bool {
    matches!(
        classify_ip(address),
        AddressClass::Global | AddressClass::Local
    )
}

fn lan_subnet(link: &Interface, address: &InterfaceAddress) -> Option<IpNet> {
    if !link.broadcast || !kernel_unicast(address.address) {
        return None;
    }
    IpNet::new(address.address, address.prefix_len)
        .ok()
        .map(|net| net.trunc())
}

fn lan_address(link: &Interface, ip: IpAddr, cidr: IpNet, mac: Option<[u8; 6]>) -> Value {
    let mut output =
        json!({ "interface": link.name, "address": format_ip(ip), "cidr": cidr.to_string() });
    if let Some(mac) = mac {
        output["mac"] = Value::from(format_mac(mac));
    }
    output
}

fn format_mac(bytes: [u8; 6]) -> String {
    bytes.map(|byte| format!("{byte:02x}")).join(":")
}

fn metric(key: &str, kind: &str, value: impl Serialize, unit: &str) -> Value {
    json!({ "key": key, "kind": kind, "value": value, "unit": unit })
}

fn metric_interface(interface: &str) -> String {
    let mut key = String::new();
    for byte in interface.bytes() {
        if byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' {
            key.push(char::from(byte));
        } else {
            // Escape the marker too so arbitrary interface names cannot collide.
            let _ = write!(key, "_{byte:02x}");
        }
    }
    key
}

impl NetworkSample {
    fn gateway(&self, interface: u32, address: IpAddr) -> Option<IpAddr> {
        let family = if address.is_ipv4() {
            AddressFamily::Inet
        } else {
            AddressFamily::Inet6
        };
        self.default_routes
            .iter()
            .filter(|route| {
                route.family == family
                    && route.next_hop_id.is_none()
                    && route.source.is_none_or(|(ip, prefix)| {
                        IpNet::new(ip, prefix).is_ok_and(|net| net.contains(&address))
                    })
            })
            .filter_map(|route| {
                route
                    .next_hops
                    .iter()
                    .find(|hop| {
                        hop.interface_index == interface
                            && hop.gateway.is_some_and(|gateway| {
                                gateway.is_ipv4() == address.is_ipv4() && kernel_unicast(gateway)
                            })
                    })
                    .and_then(|hop| {
                        hop.gateway
                            .map(|gateway| (route.table != 254, route.priority, gateway))
                    })
            })
            .min()
            .map(|(_, _, gateway)| gateway)
    }
}
