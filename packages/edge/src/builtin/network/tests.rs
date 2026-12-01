use serde_json::json;

use super::*;
use crate::builtin::network_output;

fn link(
    index: u32,
    name: &str,
    kind: Option<InfoKind>,
    attributes: Vec<LinkAttribute>,
) -> RouteNetlinkMessage {
    let mut link = LinkMessage::default();
    link.header.index = index;
    link.attributes = vec![LinkAttribute::IfName(name.to_owned())];
    if let Some(kind) = kind {
        link.attributes
            .push(LinkAttribute::LinkInfo(vec![LinkInfo::Kind(kind)]));
    }
    link.attributes.extend(attributes);
    RouteNetlinkMessage::NewLink(link)
}

#[test]
fn macvtap_needs_a_local_parent_and_a_unicast_address() {
    let mut sample = NetworkSample::default();
    record(&mut sample, link(1, "eth0", None, vec![]));
    for (index, mac, parent, remote) in [
        (2, [2, 0, 0, 0, 0, 2], 1, false),
        (3, [2, 0, 0, 0, 0, 3], 1, true),
        (4, [2, 0, 0, 0, 0, 4], 9, false),
        (5, [1, 0, 0, 0, 0, 5], 1, false),
    ] {
        let mut attrs = vec![
            LinkAttribute::Address(mac.into()),
            LinkAttribute::Link(parent),
        ];
        if remote {
            attrs.extend([LinkAttribute::LinkNetNsId(0), LinkAttribute::Controller(1)]);
        }
        record(
            &mut sample,
            link(
                index,
                &format!("guest{index}"),
                Some(InfoKind::MacVtap),
                attrs,
            ),
        );
    }
    assert_eq!(
        network_output(&sample, &[])["topology"]["hostedGuestMacs"],
        json!([
            {"interface": "guest2", "mac": "02:00:00:00:00:02"}
        ])
    );
}

#[test]
fn bridge_fdb_attributes_guests_only_to_virtual_guest_ports() {
    let mut sample = NetworkSample::default();
    for (index, name) in [(1, "tun-lan"), (2, "docker0"), (3, "br-A12b34c56d78")] {
        record(
            &mut sample,
            link(index, name, Some(InfoKind::Bridge), vec![]),
        );
    }
    let host_mac = [2, 0, 0, 0, 0, 240];
    for (index, name, kind, bridge, remote) in [
        (4, "tap-guest", Some(InfoKind::Tun), 1, false),
        (5, "guest-peer", Some(InfoKind::Veth), 1, true),
        (6, "uplink", None, 1, false),
        (7, "veth-local", Some(InfoKind::Veth), 1, false),
        (8, "tap-docker", Some(InfoKind::Tun), 2, false),
        (9, "tap-container", Some(InfoKind::Tun), 3, false),
        (10, "tap-unbridged", Some(InfoKind::Tun), 6, false),
    ] {
        let mut attrs = vec![LinkAttribute::Controller(bridge)];
        if index == 6 {
            attrs.push(LinkAttribute::Address(host_mac.into()));
        }
        if remote {
            attrs.push(LinkAttribute::LinkNetNsId(0));
        }
        record(&mut sample, link(index, name, kind, attrs));
    }
    for (port, mac, state) in [
        (4, [2, 0, 0, 0, 0, 41], NeighbourState::Reachable),
        (4, [2, 0, 0, 0, 0, 41], NeighbourState::Reachable),
        (5, [2, 0, 0, 0, 0, 51], NeighbourState::Stale),
        (6, [2, 0, 0, 0, 0, 61], NeighbourState::Reachable),
        (7, [2, 0, 0, 0, 0, 71], NeighbourState::Reachable),
        (8, [2, 0, 0, 0, 0, 81], NeighbourState::Reachable),
        (9, [2, 0, 0, 0, 0, 91], NeighbourState::Reachable),
        (10, [2, 0, 0, 0, 0, 101], NeighbourState::Reachable),
        (4, host_mac, NeighbourState::Reachable),
        (4, [1, 0, 0, 0, 0, 42], NeighbourState::Reachable),
        (4, [0; 6], NeighbourState::Reachable),
        (4, [2, 0, 0, 0, 0, 43], NeighbourState::Permanent),
    ] {
        let mut fdb = NeighbourMessage::default();
        fdb.header.family = AddressFamily::Bridge;
        fdb.header.ifindex = port;
        fdb.header.state = state;
        fdb.attributes
            .push(NeighbourAttribute::LinkLayerAddress(mac.into()));
        record(&mut sample, RouteNetlinkMessage::NewNeighbour(fdb));
    }

    assert_eq!(
        network_output(&sample, &[])["topology"]["hostedGuestMacs"],
        json!([
            {"interface": "tap-guest", "mac": "02:00:00:00:00:29"},
            {"interface": "guest-peer", "mac": "02:00:00:00:00:33"}
        ])
    );
}

#[test]
fn link_local_and_host_virtual_addresses_do_not_create_global_or_neighbor_claims() {
    let mut sample = NetworkSample::default();
    for (index, name, kind) in [
        (1, "br-lan", InfoKind::Bridge),
        (2, "br-012345abcdef", InfoKind::Bridge),
        (3, "veth-host", InfoKind::Veth),
        (4, "eth0", InfoKind::Veth),
    ] {
        record(
            &mut sample,
            link(
                index,
                name,
                Some(kind),
                vec![LinkAttribute::Address(vec![2, 0, 0, 0, 0, 1])],
            ),
        );
        let public = format!("198.51.100.{index}");
        for address in [public.as_str(), "169.254.7.8", "fe80::1"] {
            let mut message = AddressMessage::default();
            message.header.index = index;
            message.header.prefix_len = if address.contains(':') { 64 } else { 0 };
            message.header.scope = AddressScope::Universe;
            message
                .attributes
                .push(AddressAttribute::Local(address.parse().unwrap()));
            record(&mut sample, RouteNetlinkMessage::NewAddress(message));
        }
        for address in [
            Ipv4Addr::new(198, 51, 100, 99),
            Ipv4Addr::new(169, 254, 1, 1),
        ] {
            let mut neighbor = NeighbourMessage::default();
            neighbor.header.ifindex = index;
            neighbor.header.family = AddressFamily::Inet;
            neighbor.header.state = NeighbourState::Reachable;
            neighbor.attributes = vec![
                NeighbourAttribute::Destination(address.into()),
                NeighbourAttribute::LinkLayerAddress(vec![2, 0, 0, 0, 0, 99]),
            ];
            record(&mut sample, RouteNetlinkMessage::NewNeighbour(neighbor));
        }
    }
    let topology = &network_output(&sample, &[])["topology"];
    assert_eq!(
        topology["globalAddresses"],
        json!([
            {"address":"198.51.100.1","interface":"br-lan","role":"owned"},
            {"address":"198.51.100.4","interface":"eth0","role":"owned"}
        ])
    );
    let ports = topology["lanInterfaces"].as_array().unwrap();
    assert_eq!(ports.len(), 4);
    for port in ports {
        assert_eq!(port["cidr"], "0.0.0.0/0");
        let is_lan = matches!(port["interface"].as_str(), Some("br-lan" | "eth0"));
        if is_lan {
            assert_eq!(
                port["neighbors"],
                json!([["198.51.100.99", "02:00:00:00:00:63"]])
            );
        } else {
            assert!(port.get("neighbors").is_none());
        }
    }
}

#[test]
fn selects_the_lowest_metric_matching_main_table_default_next_hop() {
    let mut sample = NetworkSample::default();
    record(&mut sample, link(1, "eth0", None, vec![]));
    let mut addr = AddressMessage::default();
    addr.header.index = 1;
    addr.header.scope = AddressScope::Universe;
    addr.header.prefix_len = 24;
    addr.attributes
        .push(AddressAttribute::Local("192.168.1.9".parse().unwrap()));
    record(&mut sample, RouteNetlinkMessage::NewAddress(addr));

    for (gateway, table, priority, index, destination_prefix, source) in [
        (1, 100, 0, 1, 0, None),
        (2, 254, 2, 2, 0, None),
        (3, 254, 3, 1, 24, None),
        (4, 254, 4, 1, 0, Some(Ipv4Addr::new(10, 0, 0, 0))),
        (5, 254, 50, 1, 0, None),
        (6, 254, 60, 1, 0, None),
    ] {
        let mut route = RouteMessageBuilder::<Ipv4Addr>::new()
            .output_interface(index)
            .priority(priority)
            .table_id(table)
            .gateway(Ipv4Addr::new(192, 168, 1, gateway))
            .build();
        route.header.destination_prefix_length = destination_prefix;
        if let Some(source) = source {
            route.header.source_prefix_length = 8;
            route
                .attributes
                .push(RouteAttribute::Source(RouteAddress::Inet(source)));
        }
        record(&mut sample, RouteNetlinkMessage::NewRoute(route));
    }
    assert_eq!(
        network_output(&sample, &[])["topology"]["lanInterfaces"][0]["gatewayIp"],
        "192.168.1.5"
    );
}
