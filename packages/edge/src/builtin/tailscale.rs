use std::collections::BTreeMap;
use std::io;
use std::net::SocketAddr;
use std::path::PathBuf;

use ipnet::IpNet;
use serde::Deserialize;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::collector::{Collection, CollectionContext, Collector, hostname};
use crate::config::{Config, http_client};

use super::{LatestNetwork, direct_lan_addresses};

pub(super) struct Tailscale {
    client: reqwest::Client,
    socket: PathBuf,
    network: LatestNetwork,
    published: bool,
}

impl Tailscale {
    pub(super) fn new(config: &Config, network: LatestNetwork) -> Result<Self, reqwest::Error> {
        let socket = config.tailscale_socket.clone();
        let client = http_client()
            .timeout(config.request_timeout())
            .unix_socket(socket.clone())
            .build()?;
        Ok(Self {
            client,
            socket,
            network,
            published: false,
        })
    }

    fn stopped(&mut self) -> Option<Value> {
        let previously_published = std::mem::take(&mut self.published);
        previously_published.then(|| {
            json!({ "topology": {
                "anchors": [], "neighbors": [], "globalAddresses": []
            }})
        })
    }
}

impl Collector for Tailscale {
    fn id(&self) -> &'static str {
        "builtin:tailscale"
    }

    fn collect<'a>(&'a mut self, context: &'a CollectionContext) -> Collection<'a> {
        Box::pin(async move {
            match std::fs::symlink_metadata(&self.socket) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(self.stopped()),
                result => {
                    result?;
                }
            }
            let mut response = self
                .client
                .get("http://local-tailscaled.sock/localapi/v0/status")
                .send()
                .await?
                .error_for_status()?;
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                if body.len().saturating_add(chunk.len()) > 8 * 1024 * 1024 {
                    return Err(
                        io::Error::other("Tailscale status exceeds the response limit").into(),
                    );
                }
                body.extend_from_slice(&chunk);
            }
            let status: Status = serde_json::from_slice(&body)?;
            if status
                .backend_state
                .as_deref()
                .is_some_and(|state| state != "Running")
            {
                return Ok(self.stopped());
            }
            let Some(local) = status.local else {
                return Ok(self.stopped());
            };
            let Some(anchor) = local.anchor() else {
                return Ok(self.stopped());
            };
            self.published = true;
            let network = self.network.borrow();
            let addresses: Vec<_> = local
                .tailscale_ips
                .as_deref()
                .unwrap_or_default()
                .iter()
                .map(|address| json!({ "address": address, "role": "owned" }))
                .collect();
            let mut neighbors = Vec::new();
            for peer in status.peers.unwrap_or_default().into_values() {
                let Some(anchor) = peer.anchor() else {
                    continue;
                };
                let lan_addresses = peer
                    .direct_endpoint()
                    .and_then(|address| {
                        network
                            .as_ref()
                            .map(|sample| direct_lan_addresses(sample, address.ip()))
                    })
                    .unwrap_or_default();
                let mut contact = json!({ "active": peer.online });
                if let Some(last_seen_at) = timestamp(peer.last_seen.as_deref())
                    .filter(|value| *value <= context.observed_at)
                {
                    contact["lastSeenAt"] = json!(last_seen_at);
                }
                let mut neighbor = json!({
                    "anchors": [anchor],
                    "globalAddresses": peer.tailscale_ips.as_deref().unwrap_or_default(),
                    "lanAddresses": lan_addresses,
                    "contact": contact
                });
                if let Some(name) = hostname(&peer.dns_name) {
                    neighbor["name"] = json!(name.split('.').next().unwrap_or(&name));
                }
                neighbors.push(neighbor);
            }
            Ok(Some(json!({
                "topology": {
                    "anchors": [anchor],
                    "neighbors": neighbors,
                    "globalAddresses": addresses
                },
                "attributes": local.attributes()
            })))
        })
    }
}

#[derive(Deserialize)]
struct Status {
    #[serde(rename = "BackendState")]
    backend_state: Option<String>,
    #[serde(rename = "Self")]
    local: Option<Peer>,
    #[serde(rename = "Peer")]
    peers: Option<BTreeMap<String, Peer>>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "PascalCase")]
struct Peer {
    #[serde(rename = "ID")]
    id: String,
    #[serde(rename = "NodeID")]
    node_id: u64,
    #[serde(rename = "DNSName")]
    dns_name: String,
    #[serde(rename = "TailscaleIPs")]
    tailscale_ips: Option<Vec<String>>,
    cur_addr: String,
    relay: String,
    online: bool,
    primary_routes: Option<Vec<IpNet>>,
    exit_node: bool,
    key_expiry: Option<String>,
    last_seen: Option<String>,
}

impl Peer {
    fn anchor(&self) -> Option<String> {
        if self.id.is_empty() {
            (self.node_id != 0).then(|| format!("tailnet:{}", self.node_id))
        } else {
            Some(format!("tailnet:{}", self.id))
        }
    }

    fn direct_endpoint(&self) -> Option<SocketAddr> {
        self.cur_addr.parse().ok()
    }

    fn attributes(&self) -> Value {
        let mut attributes = json!({
            "overlay.tailnet.online": self.online,
            "overlay.tailnet.exit_node": self.exit_node,
            "overlay.tailnet.last_seen_at": (!self.online).then(|| timestamp(self.last_seen.as_deref())).flatten(),
        });
        if let Some(dns_name) = hostname(&self.dns_name) {
            attributes["overlay.dns_name"] = Value::from(dns_name);
        }
        if !self.relay.is_empty() {
            attributes["overlay.tailnet.home_derp"] = Value::from(self.relay.clone());
        }
        if let Some(routes) = &self.primary_routes {
            let mut routes: Vec<_> = routes
                .iter()
                .map(|route| route.trunc().to_string())
                .collect();
            routes.sort_unstable();
            routes.dedup();
            attributes["overlay.tailnet.primary_routes"] = Value::from(routes.join(","));
        }
        if let Some(expiry) = timestamp(self.key_expiry.as_deref()) {
            attributes["overlay.tailnet.key_expiry"] = Value::from(expiry);
        }
        attributes
    }
}

fn timestamp(value: Option<&str>) -> Option<i64> {
    let timestamp = OffsetDateTime::parse(value?, &Rfc3339).ok()?;
    if timestamp.year() < 1970 {
        return None;
    }
    i64::try_from(timestamp.unix_timestamp_nanos().div_euclid(1_000_000)).ok()
}
