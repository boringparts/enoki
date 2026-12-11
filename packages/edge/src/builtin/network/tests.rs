use rtnetlink::packet_route::address::AddressScope;
use rtnetlink::packet_route::link::Stats64;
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
    link.header.flags = LinkFlags::Broadcast;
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
        network_output(&sample, &[], &BTreeMap::new())["topology"]["hostedGuestMacs"],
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
        let mut attrs = vec![
            LinkAttribute::Controller(bridge),
            LinkAttribute::Stats64(Stats64::default()),
        ];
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
        (4, [2, 0, 0, 0, 0, 44], NeighbourState::Noarp),
    ] {
        let mut fdb = NeighbourMessage::default();
        fdb.header.family = AddressFamily::Bridge;
        fdb.header.ifindex = port;
        fdb.header.state = state;
        fdb.attributes
            .push(NeighbourAttribute::LinkLayerAddress(mac.into()));
        record(&mut sample, RouteNetlinkMessage::NewNeighbour(fdb));
    }

    let output = network_output(&sample, &[], &BTreeMap::new());
    assert_eq!(
        output["topology"]["hostedGuestMacs"],
        json!([
            {"interface": "tap-guest", "mac": "02:00:00:00:00:29"},
            {"interface": "guest-peer", "mac": "02:00:00:00:00:33"},
            {"interface": "tap-docker", "mac": "02:00:00:00:00:51"},
            {"interface": "tap-container", "mac": "02:00:00:00:00:5b"}
        ])
    );
    let counters: BTreeSet<_> = output["metrics"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|metric| metric["key"].as_str())
        .filter(|key| key.ends_with(".rx_bytes"))
        .collect();
    assert_eq!(
        counters,
        BTreeSet::from([
            "net.tap-container.rx_bytes",
            "net.tap-docker.rx_bytes",
            "net.tap-guest.rx_bytes",
            "net.tap-unbridged.rx_bytes",
            "net.uplink.rx_bytes",
        ])
    );
}

#[test]
fn broadcast_flags_and_bridge_controllers_determine_address_scopes() {
    let mut sample = NetworkSample::default();
    for (index, name, kind, broadcast, attrs) in [
        (1, "br-012345abcdef", InfoKind::Bridge, true, vec![]),
        (2, "singtun0", InfoKind::Tun, false, vec![]),
        (
            3,
            "uplink",
            InfoKind::Veth,
            true,
            vec![LinkAttribute::Controller(1), LinkAttribute::LinkNetNsId(0)],
        ),
        (
            4,
            "tun-public",
            InfoKind::Veth,
            true,
            vec![LinkAttribute::LinkNetNsId(0)],
        ),
    ] {
        let RouteNetlinkMessage::NewLink(mut message) = link(index, name, Some(kind), attrs) else {
            unreachable!()
        };
        if !broadcast {
            message.header.flags = LinkFlags::empty();
        }
        record(&mut sample, RouteNetlinkMessage::NewLink(message));
        let public = format!("198.51.100.{index}");
        for address in [
            public.as_str(),
            "198.18.0.1",
            "169.254.7.8",
            "fe80::1",
            "100.64.5.7",
            "fd7a:115c:a1e0::5",
        ] {
            let mut message = AddressMessage::default();
            message.header.index = index;
            message.header.prefix_len = if address.contains(':') { 64 } else { 24 };
            message.header.scope = AddressScope::Universe;
            message
                .attributes
                .push(AddressAttribute::Local(address.parse().unwrap()));
            record(&mut sample, RouteNetlinkMessage::NewAddress(message));
        }
    }
    let topology = &network_output(&sample, &[], &BTreeMap::new())["topology"];
    assert_eq!(
        topology["hostAddresses"],
        json!([{"address":"198.18.0.1","interface":"singtun0"}])
    );
    assert_eq!(
        topology["globalAddresses"],
        json!([
            {"address":"198.51.100.1","interface":"br-012345abcdef","role":"owned"},
            {"address":"198.51.100.2","interface":"singtun0","role":"owned"},
            {"address":"198.51.100.4","interface":"tun-public","role":"owned"}
        ])
    );
    let ports = topology["lanInterfaces"].as_array().unwrap();
    assert_eq!(ports.len(), 4);
    for port in ports {
        assert!(matches!(
            port["interface"].as_str(),
            Some("br-012345abcdef" | "tun-public")
        ));
        assert_eq!(
            port["bridge"].as_bool().unwrap_or(false),
            port["interface"] == "br-012345abcdef"
        );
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
        network_output(&sample, &[], &BTreeMap::new())["topology"]["lanInterfaces"][0]["gatewayIp"],
        "192.168.1.5"
    );
}
