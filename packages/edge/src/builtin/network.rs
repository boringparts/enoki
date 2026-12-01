use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use futures_util::StreamExt as _;
use rtnetlink::packet_core::{
    NLM_F_DUMP, NLM_F_DUMP_INTR, NLM_F_REQUEST, NetlinkMessage, NetlinkPayload,
};
use rtnetlink::packet_route::{
    AddressFamily, RouteNetlinkMessage,
    address::{AddressAttribute, AddressHeaderFlags, AddressMessage, AddressScope},
    link::{InfoKind, LinkAttribute, LinkFlags, LinkInfo, LinkMessage},
    neighbour::{NeighbourAddress, NeighbourAttribute, NeighbourMessage, NeighbourState},
    route::{RouteAddress, RouteAttribute, RouteMessage, RouteType, RouteVia},
};
use rtnetlink::{Handle, RouteMessageBuilder};

#[derive(Default)]
pub(super) struct NetworkSample {
    /// Interface indexes refer to the agent's network namespace.
    pub interfaces: BTreeMap<u32, Interface>,
    pub default_routes: Vec<DefaultRoute>,
    pub neighbors: Vec<Neighbor>,
}

pub(super) struct Interface {
    pub name: String,
    pub kind: InterfaceKind,
    pub mac: Option<[u8; 6]>,
    pub carrier_up: bool,
    /// Underlying link in the same namespace, such as a macvtap parent.
    pub lower_link_index: Option<u32>,
    /// A kernel bridge other than a Docker bridge, independent of host address filtering.
    pub guest_bridge: bool,
    /// Only tun/tap and cross-namespace veth ports can attest hosted guests.
    pub guest_port_controller: Option<u32>,
    pub forwarding_macs: BTreeSet<[u8; 6]>,
    pub addresses: Vec<InterfaceAddress>,
    pub counters: Option<TrafficCounters>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum InterfaceKind {
    Loopback,
    Bridge,
    DockerBridge,
    HostVirtual,
    MacVtap,
    Other,
}

pub(super) struct InterfaceAddress {
    pub address: IpAddr,
    pub prefix_len: u8,
    pub scope: AddressScope,
}

#[derive(Clone, Copy)]
pub(super) struct TrafficCounters {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_packets: u64,
    pub tx_packets: u64,
}

pub(super) struct DefaultRoute {
    pub family: AddressFamily,
    pub table: u32,
    pub priority: u32,
    /// A source prefix restricts this default route to matching traffic.
    pub source: Option<(IpAddr, u8)>,
    pub next_hops: Vec<NextHop>,
    /// References a separate kernel next-hop object whose details may be absent from the route.
    pub next_hop_id: Option<u32>,
}

pub(super) struct NextHop {
    pub interface_index: u32,
    pub gateway: Option<IpAddr>,
}

pub(super) struct Neighbor {
    pub interface_index: u32,
    pub address: IpAddr,
    pub mac: [u8; 6],
}

/// Reads links, addresses, unicast default routes, ARP/NDP, and the bridge forwarding database through `NETLINK_ROUTE`.
/// The dumps are sequential, so indexes can refer to links that changed during sampling.
pub(super) async fn sample() -> io::Result<NetworkSample> {
    let (mut connection, handle, _) = rtnetlink::new_connection()?;
    // Preserve the completion header so an interrupted dump cannot publish partial topology.
    connection.set_forward_done(true);
    // Poll the connection in this future so cancellation also closes the socket.
    tokio::select! {
        result = read_sample(handle) => result,
        () = connection => Err(io::Error::other("NETLINK_ROUTE connection closed")),
    }
}

async fn read_sample(mut handle: Handle) -> io::Result<NetworkSample> {
    let mut sample = NetworkSample::default();
    for request in [
        RouteNetlinkMessage::GetLink(LinkMessage::default()),
        RouteNetlinkMessage::GetAddress(AddressMessage::default()),
        RouteNetlinkMessage::GetRoute(RouteMessageBuilder::<Ipv4Addr>::new().build()),
        RouteNetlinkMessage::GetRoute(RouteMessageBuilder::<Ipv6Addr>::new().build()),
    ] {
        dump(&mut handle, request, &mut sample).await?;
    }
    for family in [
        AddressFamily::Inet,
        AddressFamily::Inet6,
        AddressFamily::Bridge,
    ] {
        let mut neighbors = NeighbourMessage::default();
        neighbors.header.family = family;
        dump(
            &mut handle,
            RouteNetlinkMessage::GetNeighbour(neighbors),
            &mut sample,
        )
        .await?;
    }
    Ok(sample)
}

async fn dump(
    handle: &mut Handle,
    request: RouteNetlinkMessage,
    sample: &mut NetworkSample,
) -> io::Result<()> {
    let mut request = NetlinkMessage::from(request);
    request.header.flags = NLM_F_REQUEST | NLM_F_DUMP;
    let mut responses = handle.request(request).map_err(io::Error::other)?;
    while let Some(response) = responses.next().await {
        if response.header.flags & NLM_F_DUMP_INTR != 0 {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "Kernel interrupted NETLINK_ROUTE dump",
            ));
        }
        match response.payload {
            NetlinkPayload::InnerMessage(message) => record(sample, message),
            NetlinkPayload::Done(done) if done.code == 0 => return Ok(()),
            NetlinkPayload::Done(done) => {
                return Err(io::Error::from_raw_os_error(done.code.saturating_abs()));
            }
            NetlinkPayload::Error(error) => return Err(error.into()),
            NetlinkPayload::Overrun(_) => {
                return Err(io::Error::other("NETLINK_ROUTE receive overrun"));
            }
            _ => {}
        }
    }
    Err(io::Error::new(
        io::ErrorKind::UnexpectedEof,
        "NETLINK_ROUTE dump ended before completion",
    ))
}

fn record(sample: &mut NetworkSample, message: RouteNetlinkMessage) {
    match message {
        RouteNetlinkMessage::NewLink(link) => {
            let index = link.header.index;
            if let Some(interface) = read_link(link) {
                sample.interfaces.insert(index, interface);
            }
        }
        RouteNetlinkMessage::NewAddress(message) => {
            if let Some(interface) = sample.interfaces.get_mut(&message.header.index)
                && let Some(address) = read_address(&message)
            {
                interface.addresses.push(address);
            }
        }
        RouteNetlinkMessage::NewRoute(route) => {
            if let Some(default_route) = read_default_route(&route) {
                sample.default_routes.push(default_route);
            }
        }
        RouteNetlinkMessage::NewNeighbour(entry)
            if entry.header.family == AddressFamily::Bridge =>
        {
            let permanent =
                u16::from(entry.header.state) & u16::from(NeighbourState::Permanent) != 0;
            if !permanent
                && let Some(port) = sample.interfaces.get_mut(&entry.header.ifindex)
                && port.guest_port_controller.is_some()
                && let Some(mac) = entry.attributes.iter().find_map(|attr| match attr {
                    NeighbourAttribute::LinkLayerAddress(bytes) => unicast_mac(bytes),
                    _ => None,
                })
            {
                port.forwarding_macs.insert(mac);
            }
        }
        RouteNetlinkMessage::NewNeighbour(entry) => {
            if let Some(neighbor) = read_neighbor(&entry) {
                sample.neighbors.push(neighbor);
            }
        }
        _ => {}
    }
}

fn read_link(link: LinkMessage) -> Option<Interface> {
    let mut name = None;
    let mut mac = None;
    let mut info_kind = None;
    let mut lower_link_index = None;
    let mut controller_index = None;
    let mut lower_link_is_remote = false;
    let mut counters = None;

    for attribute in link.attributes {
        match attribute {
            LinkAttribute::IfName(value) => name = Some(value),
            LinkAttribute::Address(value) => mac = unicast_mac(&value),
            LinkAttribute::LinkInfo(info) => {
                info_kind = info.into_iter().find_map(|item| match item {
                    LinkInfo::Kind(kind) => Some(kind),
                    _ => None,
                });
            }
            LinkAttribute::Link(index) => lower_link_index = Some(index),
            LinkAttribute::Controller(index) => controller_index = Some(index),
            LinkAttribute::LinkNetNsId(_) => lower_link_is_remote = true,
            LinkAttribute::Stats64(stats) => {
                counters = Some(TrafficCounters {
                    rx_bytes: stats.rx_bytes,
                    tx_bytes: stats.tx_bytes,
                    rx_packets: stats.rx_packets,
                    tx_packets: stats.tx_packets,
                });
            }
            _ => {}
        }
    }

    let name = name?;
    let flags = link.header.flags;
    Some(Interface {
        guest_bridge: info_kind == Some(InfoKind::Bridge) && !is_docker_bridge_name(&name),
        kind: classify_link(&name, flags, info_kind.as_ref()),
        name,
        mac,
        carrier_up: flags.contains(LinkFlags::LowerUp),
        lower_link_index: if lower_link_is_remote {
            None
        } else {
            lower_link_index
        },
        guest_port_controller: match info_kind {
            Some(InfoKind::Tun) => controller_index,
            Some(InfoKind::Veth) if lower_link_is_remote => controller_index,
            _ => None,
        },
        forwarding_macs: BTreeSet::new(),
        addresses: Vec::new(),
        counters,
    })
}

fn classify_link(name: &str, flags: LinkFlags, kind: Option<&InfoKind>) -> InterfaceKind {
    if flags.contains(LinkFlags::Loopback) {
        return InterfaceKind::Loopback;
    }
    match kind {
        Some(InfoKind::MacVtap) => InterfaceKind::MacVtap,
        Some(InfoKind::Bridge) if is_docker_bridge_name(name) => InterfaceKind::DockerBridge,
        // An edge agent can see its own uplink as eth0 with the kernel veth kind.
        _ if ["docker", "veth", "tun"]
            .iter()
            .any(|prefix| name.starts_with(prefix)) =>
        {
            InterfaceKind::HostVirtual
        }
        Some(InfoKind::Bridge) => InterfaceKind::Bridge,
        _ => InterfaceKind::Other,
    }
}

fn is_docker_bridge_name(name: &str) -> bool {
    name == "docker0"
        || name.strip_prefix("br-").is_some_and(|suffix| {
            suffix.len() == 12 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
}

fn read_address(message: &AddressMessage) -> Option<InterfaceAddress> {
    let header = &message.header;
    if header
        .flags
        .intersects(AddressHeaderFlags::Tentative | AddressHeaderFlags::Dadfailed)
    {
        return None;
    }
    let mut local = None;
    let mut address = None;
    for attribute in &message.attributes {
        match attribute {
            AddressAttribute::Local(value) => local = Some(*value),
            AddressAttribute::Address(value) => address = Some(*value),
            _ => {}
        }
    }
    Some(InterfaceAddress {
        // A point-to-point link's IFA_ADDRESS can be the peer's address.
        address: local.or(address)?,
        prefix_len: header.prefix_len,
        scope: header.scope,
    })
}

fn read_default_route(route: &RouteMessage) -> Option<DefaultRoute> {
    let header = &route.header;
    if header.destination_prefix_length != 0 || header.kind != RouteType::Unicast {
        return None;
    }

    let mut result = DefaultRoute {
        family: header.address_family,
        table: header.table.into(),
        priority: 0,
        source: None,
        next_hops: Vec::new(),
        next_hop_id: None,
    };
    let mut output_interface = None;
    for attribute in &route.attributes {
        match attribute {
            RouteAttribute::Oif(index) => output_interface = Some(*index),
            RouteAttribute::Priority(priority) => result.priority = *priority,
            RouteAttribute::Table(table) => result.table = *table,
            RouteAttribute::Source(source) if header.source_prefix_length != 0 => {
                result.source =
                    route_ip(source).map(|address| (address, header.source_prefix_length));
            }
            RouteAttribute::NhId(id) => result.next_hop_id = Some(*id),
            RouteAttribute::MultiPath(hops) => {
                result.next_hops.extend(hops.iter().map(|hop| NextHop {
                    interface_index: hop.interface_index,
                    gateway: route_gateway(&hop.attributes),
                }));
            }
            _ => {}
        }
    }
    if let Some(interface_index) = output_interface
        && result.next_hops.is_empty()
    {
        result.next_hops.push(NextHop {
            interface_index,
            gateway: route_gateway(&route.attributes),
        });
    }
    Some(result)
}

fn route_gateway(attributes: &[RouteAttribute]) -> Option<IpAddr> {
    attributes.iter().find_map(|attribute| match attribute {
        RouteAttribute::Gateway(address) => route_ip(address),
        RouteAttribute::Via(RouteVia::Inet(address)) => Some((*address).into()),
        RouteAttribute::Via(RouteVia::Inet6(address)) => Some((*address).into()),
        _ => None,
    })
}

const fn route_ip(address: &RouteAddress) -> Option<IpAddr> {
    match address {
        RouteAddress::Inet(value) => Some(IpAddr::V4(*value)),
        RouteAddress::Inet6(value) => Some(IpAddr::V6(*value)),
        _ => None,
    }
}

fn read_neighbor(entry: &NeighbourMessage) -> Option<Neighbor> {
    if !matches!(
        entry.header.state,
        NeighbourState::Reachable
            | NeighbourState::Stale
            | NeighbourState::Delay
            | NeighbourState::Probe
            | NeighbourState::Noarp
            | NeighbourState::Permanent
    ) {
        return None;
    }

    let mut address = None;
    let mut mac = None;
    for attribute in &entry.attributes {
        match attribute {
            NeighbourAttribute::Destination(NeighbourAddress::Inet(value)) => {
                address = Some(IpAddr::V4(*value));
            }
            NeighbourAttribute::Destination(NeighbourAddress::Inet6(value)) => {
                address = Some(IpAddr::V6(*value));
            }
            NeighbourAttribute::LinkLayerAddress(value) => mac = unicast_mac(value),
            _ => {}
        }
    }
    Some(Neighbor {
        interface_index: entry.header.ifindex,
        address: address.filter(|address| !address.is_multicast() && !address.is_unspecified())?,
        mac: mac?,
    })
}

fn unicast_mac(bytes: &[u8]) -> Option<[u8; 6]> {
    let mac: [u8; 6] = bytes.try_into().ok()?;
    (mac != [0; 6] && mac[0] & 1 == 0).then_some(mac)
}

/// Watches default routes and carrier transitions independently of collector sampling.
pub async fn monitor(mut changed: impl FnMut(serde_json::Value)) -> io::Result<()> {
    use rtnetlink::MulticastGroup::{Ipv4Route, Ipv6Route, Link};
    use serde_json::json;

    let (connection, _, mut messages) =
        rtnetlink::new_multicast_connection(&[Link, Ipv4Route, Ipv6Route])?;
    let mut carriers: BTreeMap<_, _> = sample()
        .await?
        .interfaces
        .into_iter()
        .map(|(index, link)| (index, link.carrier_up))
        .collect();
    let receive = async {
        while let Some((message, sender)) = messages.next().await {
            if sender.port_number() != 0 {
                continue;
            }
            match message.payload {
                NetlinkPayload::InnerMessage(RouteNetlinkMessage::NewLink(link)) => {
                    let index = link.header.index;
                    let carrier_up = link.header.flags.contains(LinkFlags::LowerUp);
                    if carriers
                        .insert(index, carrier_up)
                        .is_some_and(|previous| previous != carrier_up)
                    {
                        let name = link
                            .attributes
                            .iter()
                            .find_map(|attribute| match attribute {
                                LinkAttribute::IfName(name) => Some(name),
                                _ => None,
                            });
                        changed(
                            json!({ "kind": "carrier", "interface": name, "carrierUp": carrier_up }),
                        );
                    }
                }
                NetlinkPayload::InnerMessage(RouteNetlinkMessage::DelLink(link)) => {
                    if carriers.remove(&link.header.index) == Some(true) {
                        let name = link
                            .attributes
                            .iter()
                            .find_map(|attribute| match attribute {
                                LinkAttribute::IfName(name) => Some(name),
                                _ => None,
                            });
                        changed(
                            json!({ "kind": "carrier", "interface": name, "carrierUp": false }),
                        );
                    }
                }
                NetlinkPayload::InnerMessage(RouteNetlinkMessage::NewRoute(route)) => {
                    if let Some(route) = read_default_route(&route) {
                        changed(route_event("added", &route));
                    }
                }
                NetlinkPayload::InnerMessage(RouteNetlinkMessage::DelRoute(route)) => {
                    if let Some(route) = read_default_route(&route) {
                        changed(route_event("removed", &route));
                    }
                }
                NetlinkPayload::Overrun(_) => changed(json!({ "kind": "networkMonitorOverrun" })),
                _ => {}
            }
        }
    };
    tokio::select! {
        () = receive => Err(io::Error::other("NETLINK_ROUTE notifications closed")),
        () = connection => Err(io::Error::other("NETLINK_ROUTE monitor closed")),
    }
}

fn route_event(action: &str, route: &DefaultRoute) -> serde_json::Value {
    use serde_json::json;

    let family = if route.family == AddressFamily::Inet {
        "ipv4"
    } else {
        "ipv6"
    };
    let next_hops: Vec<_> = route
        .next_hops
        .iter()
        .map(|hop| json!({ "interfaceIndex": hop.interface_index, "gateway": hop.gateway }))
        .collect();
    json!({
        "kind": "defaultRoute", "action": action, "family": family,
        "table": route.table, "priority": route.priority, "source": route.source,
        "nextHops": next_hops, "nextHopId": route.next_hop_id,
    })
}

#[cfg(test)]
mod tests;
