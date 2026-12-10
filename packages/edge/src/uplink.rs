use std::io;
use std::io::Write as _;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use flate2::Compression;
use flate2::write::GzEncoder;
use reqwest::StatusCode;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::RETRY_AFTER;
use serde_json::Value;
use url::{Host, Url};

use crate::config::{Config, http_client};

/// Compress only when a request grows past the small-batch range.
const COMPRESSION_THRESHOLD: usize = 512;

pub struct Uplink {
    client: reqwest::Client,
    url: Url,
    authorization: reqwest::header::HeaderValue,
}

pub enum UploadError {
    Serialization,
    Request {
        reason: &'static str,
        retry_after: Option<Duration>,
    },
}

impl UploadError {
    const fn request(reason: &'static str) -> Self {
        Self::Request {
            reason,
            retry_after: None,
        }
    }
}

impl Uplink {
    pub fn new(config: &Config) -> Result<Self, String> {
        let mut url = config.center_url.clone();
        let mut client = http_client().timeout(config.request_timeout());
        if url.scheme() == "http" {
            let permitted = match url.host() {
                Some(Host::Ipv4(ip)) => permitted_cleartext(ip.into()),
                Some(Host::Ipv6(ip)) => permitted_cleartext(ip.into()),
                Some(Host::Domain(_)) => true,
                None => false,
            };
            if !permitted {
                return Err(
                    "center_url: Cleartext HTTP requires a private or loopback destination"
                        .to_owned(),
                );
            }
            client = client.dns_resolver(Arc::new(PrivateDns));
        }
        url.path_segments_mut()
            .map_err(|()| "center_url: Expected a hierarchical HTTP(S) URL")?
            .pop_if_empty()
            .extend(["api", "ingest"]);
        let client = client
            .build()
            .map_err(|_| "Cannot initialize the center HTTP client")?;
        let mut authorization =
            reqwest::header::HeaderValue::from_str(&format!("Bearer {}", config.edge_token))
                .map_err(|_| "edge_token: Invalid bearer credential")?;
        authorization.set_sensitive(true);
        Ok(Self {
            client,
            url,
            authorization,
        })
    }

    pub async fn upload(&self, payload: &Value) -> Result<(), UploadError> {
        let body = serde_json::to_vec(payload).map_err(|_| UploadError::Serialization)?;
        let (body, compressed) = if body.len() >= COMPRESSION_THRESHOLD {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder
                .write_all(&body)
                .map_err(|_| UploadError::Serialization)?;
            let gzip = encoder.finish().map_err(|_| UploadError::Serialization)?;
            if gzip.len() < body.len() {
                (gzip, true)
            } else {
                (body, false)
            }
        } else {
            (body, false)
        };
        let mut request = self
            .client
            .post(self.url.clone())
            .header(reqwest::header::AUTHORIZATION, self.authorization.clone())
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body);
        if compressed {
            request = request.header(reqwest::header::CONTENT_ENCODING, "gzip");
        }
        let response = request.send().await.map_err(|error| {
            UploadError::request(if error.is_timeout() {
                "upload_timeout"
            } else {
                "upload_unreachable"
            })
        })?;
        // Requiring the center's acknowledgement also catches a disconnect mid-response.
        let status = response.status();
        if status != StatusCode::ACCEPTED {
            let retry_after = match status {
                StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE => response
                    .headers()
                    .get(RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .map(str::trim)
                    .filter(|seconds| seconds.bytes().all(|byte| byte.is_ascii_digit()))
                    .and_then(|seconds| seconds.parse::<u64>().ok())
                    .map(Duration::from_secs),
                _ => None,
            };
            return Err(UploadError::Request {
                reason: "upload_rejected",
                retry_after,
            });
        }
        let mut body = response;
        let mut acknowledgement = Vec::new();
        while let Some(chunk) = body.chunk().await.map_err(|error| {
            UploadError::request(if error.is_timeout() {
                "upload_timeout"
            } else {
                "upload_acknowledgement_lost"
            })
        })? {
            if acknowledgement.len().saturating_add(chunk.len()) > 1024 {
                return Err(UploadError::request("upload_invalid_acknowledgement"));
            }
            acknowledgement.extend_from_slice(&chunk);
        }
        let response = serde_json::from_slice::<Value>(&acknowledgement)
            .map_err(|_| UploadError::request("upload_invalid_acknowledgement"))?;
        if response.get("ok").and_then(Value::as_bool) == Some(true) {
            Ok(())
        } else {
            Err(UploadError::request("upload_invalid_acknowledgement"))
        }
    }
}

/// Supplies the actual socket addresses used by the HTTP connector. The checked results
/// are never resolved again by a separate preflight lookup.
struct PrivateDns;

impl Resolve for PrivateDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .filter(|address| permitted_cleartext(address.ip()))
                .collect();
            if addresses.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "No private HTTP destination",
                )
                .into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

fn permitted_cleartext(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => permitted_v4(address),
        IpAddr::V6(address) => address.to_ipv4_mapped().map_or_else(
            || {
                address.is_loopback()
                    || address.is_unique_local()
                    || address.is_unicast_link_local()
            },
            permitted_v4,
        ),
    }
}

const fn permitted_v4(address: Ipv4Addr) -> bool {
    address.is_loopback()
        || address.is_private()
        || address.is_link_local()
        || is_shared_ipv4(address)
}

pub const fn is_shared_ipv4(address: Ipv4Addr) -> bool {
    let octets = address.octets();
    octets[0] == 100 && octets[1] & 0xc0 == 64
}
