use std::collections::BTreeMap;
use std::io::{self, ErrorKind};
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use hickory_resolver::Resolver;
use hickory_resolver::config::{NameServerConfig, ResolverConfig};
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::proto::rr::{RData, RecordType};
use reqwest::{Method, Proxy, Response};
use rustls::pki_types::ServerName;
use rustls_platform_verifier::ConfigVerifierExt as _;
use serde::Deserialize;
use serde_json::{Value, json};
use surge_ping::{
    Client as PingClient, Config as PingConfig, ICMP, PingIdentifier, PingSequence, SurgeError,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::net::{TcpSocket, TcpStream, lookup_host};
use tokio::time::{Instant, timeout, timeout_at};
use tokio_rustls::TlsConnector;
use url::Url;
use x509_parser::parse_x509_certificate;

use crate::collector::interface;
use crate::config::http_client;

use super::host::{HostError, HostResult, Operation, Request, byte_limit, operation_timeout};

pub async fn run(request: &Request) -> HostResult {
    let target = &request.target;
    match request.op {
        Operation::IcmpPing => ping(target, request.options()?).await,
        Operation::TcpConnect => tcp(target, request.options()?).await,
        Operation::TlsInspect => tls(target, request.options()?).await,
        Operation::HttpRequest => http(target, request.options()?).await,
        Operation::DnsLookup => dns(target, request.options()?).await,
        Operation::UnixSocketHttp => {
            let path = request
                .args
                .as_str()
                .ok_or("Expected a Unix socket URL path")?;
            unix_http(target, path, request.options()?).await
        }
        _ => unreachable!("Only network operations are dispatched to the network host"),
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PingOptions {
    timeout_ms: Option<u64>,
    count: Option<u16>,
    payload_bytes: Option<usize>,
}

async fn ping(target: &str, options: PingOptions) -> HostResult {
    let count = options.count.unwrap_or(1);
    let payload_bytes = options.payload_bytes.unwrap_or(32);
    if !(1..=10).contains(&count) || payload_bytes > 1024 {
        return Err("ICMP requires 1 to 10 packets with payloads of at most 1024 bytes".into());
    }
    let deadline = Instant::now() + operation_timeout(options.timeout_ms)?;
    let address = match target.parse::<IpAddr>() {
        Ok(address) => address,
        Err(_) => timeout_at(deadline, lookup_host((target, 0)))
            .await??
            .next()
            .ok_or("ICMP target did not resolve")?
            .ip(),
    };
    let kind = if address.is_ipv4() {
        ICMP::V4
    } else {
        ICMP::V6
    };
    let client = PingClient::new(&PingConfig::builder().kind(kind).build())?;
    let mut pinger = client.pinger(address, PingIdentifier(0)).await;
    let payload = vec![0; payload_bytes];
    let mut elapsed = Duration::ZERO;
    let mut received = 0;
    for sequence in 0..count {
        let limit =
            deadline.saturating_duration_since(Instant::now()) / u32::from(count - sequence);
        pinger.timeout(limit);
        match pinger.ping(PingSequence(sequence), &payload).await {
            Ok((_, duration)) => {
                elapsed += duration;
                received += 1;
            }
            Err(SurgeError::Timeout { .. }) => (),
            Err(error) => return Err(error.into()),
        }
    }
    let mut output = json!({
        "sent": count,
        "received": received,
        "lossPct": f64::from(count - received) / f64::from(count) * 100.0,
    });
    if received != 0 {
        output["rttAvgMs"] = json!(milliseconds(elapsed) / f64::from(received));
    }
    Ok(output)
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TcpOptions {
    timeout_ms: Option<u64>,
    bind_interface: Option<String>,
}

async fn tcp(target: &str, options: TcpOptions) -> HostResult {
    let name = device(options.bind_interface.as_deref())?;
    let started = Instant::now();
    let result = timeout(
        operation_timeout(options.timeout_ms)?,
        connect(target, name),
    )
    .await;
    Ok(match result {
        Ok(Ok(_)) => json!({ "ok": true, "rttMs": milliseconds(started.elapsed()) }),
        Ok(Err(error)) => failed_probe(&error.to_string()),
        Err(_) => failed_probe("TCP connection timed out"),
    })
}

async fn connect(target: &str, name: Option<&str>) -> io::Result<TcpStream> {
    let mut error = io::Error::new(ErrorKind::AddrNotAvailable, "Target did not resolve");
    for address in lookup_host(target).await? {
        let socket = if address.is_ipv4() {
            TcpSocket::new_v4()?
        } else {
            TcpSocket::new_v6()?
        };
        if let Some(name) = name {
            socket.bind_device(Some(name.as_bytes()))?;
        }
        match socket.connect(address).await {
            Ok(stream) => return Ok(stream),
            Err(failed) => error = failed,
        }
    }
    Err(error)
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TlsOptions {
    server_name: Option<String>,
    timeout_ms: Option<u64>,
}

async fn tls(target: &str, options: TlsOptions) -> HostResult {
    let name = ServerName::try_from(options.server_name.ok_or("Expected a TLS serverName")?)?;
    let started = Instant::now();
    let result = timeout(
        operation_timeout(options.timeout_ms)?,
        tls_expiry(target, name),
    )
    .await;
    Ok(match result {
        Ok(Ok(expiry)) => json!({
            "ok": true,
            "rttMs": milliseconds(started.elapsed()),
            "notAfter": expiry.format(&Rfc3339)?,
            "daysRemaining": (expiry - OffsetDateTime::now_utc()).whole_days(),
        }),
        Ok(Err(error)) => failed_probe(&error.to_string()),
        Err(_) => failed_probe("TLS handshake timed out"),
    })
}

async fn tls_expiry(target: &str, name: ServerName<'static>) -> Result<OffsetDateTime, HostError> {
    let config = rustls::ClientConfig::with_platform_verifier()?;
    let stream = connect(target, None).await?;
    let stream = TlsConnector::from(Arc::new(config))
        .connect(name, stream)
        .await?;
    let leaf = stream
        .get_ref()
        .1
        .peer_certificates()
        .and_then(|certificates| certificates.first())
        .ok_or("Missing TLS server certificate")?;
    let (_, certificate) =
        parse_x509_certificate(leaf.as_ref()).map_err(|_| "Cannot parse TLS server certificate")?;
    Ok(certificate.validity().not_after.to_datetime())
}

fn failed_probe(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct HttpOptions {
    timeout_ms: Option<u64>,
    max_body_bytes: Option<usize>,
    bind_interface: Option<String>,
    method: Option<HttpMethod>,
    headers: Option<BTreeMap<String, String>>,
    proxy: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
enum HttpMethod {
    Get,
    Head,
}

async fn http(url: &str, options: HttpOptions) -> HostResult {
    let url = Url::parse(url)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Expected an HTTP(S) URL without credentials".into());
    }
    let limit = byte_limit(options.max_body_bytes)?;
    let started = Instant::now();
    let mut client = http_client().timeout(operation_timeout(options.timeout_ms)?);
    if let Some(name) = device(options.bind_interface.as_deref())? {
        client = client.interface(name);
    }
    if let Some(proxy) = options.proxy {
        let proxy = Url::parse(&proxy)?;
        if !matches!(proxy.scheme(), "http" | "https" | "socks5" | "socks5h") {
            return Err("Expected an HTTP(S) or SOCKS5 proxy URL".into());
        }
        client = client.proxy(Proxy::all(proxy).map_err(reqwest::Error::without_url)?);
    }
    let method = match options.method.unwrap_or(HttpMethod::Get) {
        HttpMethod::Get => Method::GET,
        HttpMethod::Head => Method::HEAD,
    };
    let mut request = client.build()?.request(method, url);
    for (name, value) in options.headers.unwrap_or_default() {
        request = request.header(name, value);
    }
    let response = request.send().await.map_err(reqwest::Error::without_url)?;
    let rtt_ms = milliseconds(started.elapsed());
    let status = response.status().as_u16();
    let headers: BTreeMap<_, _> = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.to_string(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect();
    let body_text = read_body(response, limit).await?;
    Ok(json!({ "status": status, "rttMs": rtt_ms, "headers": headers, "bodyText": body_text }))
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UnixOptions {
    timeout_ms: Option<u64>,
}

async fn unix_http(socket: &str, path: &str, options: UnixOptions) -> HostResult {
    let socket = Path::new(socket);
    if !socket.is_absolute() || !path.starts_with('/') || path.chars().any(char::is_control) {
        return Err("Expected absolute Unix socket and request paths".into());
    }
    let url = Url::parse(&format!("http://localhost{path}"))?;
    let response = http_client()
        .timeout(operation_timeout(options.timeout_ms)?)
        .unix_socket(socket)
        .build()?
        .get(url)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    let status = response.status().as_u16();
    let body_text = read_body(response, byte_limit(None)?).await?;
    Ok(json!({ "status": status, "bodyText": body_text }))
}

async fn read_body(mut response: Response, limit: usize) -> Result<String, HostError> {
    let mut bytes = Vec::new();
    while bytes.len() < limit
        && let Some(chunk) = response
            .chunk()
            .await
            .map_err(reqwest::Error::without_url)?
    {
        bytes.extend_from_slice(&chunk[..chunk.len().min(limit - bytes.len())]);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DnsOptions {
    record_type: Option<DnsType>,
    server: Option<String>,
    timeout_ms: Option<u64>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
enum DnsType {
    A,
    Aaaa,
    Txt,
    Cname,
}

async fn dns(name: &str, options: DnsOptions) -> HostResult {
    let record_type = match options.record_type.unwrap_or(DnsType::A) {
        DnsType::A => RecordType::A,
        DnsType::Aaaa => RecordType::AAAA,
        DnsType::Txt => RecordType::TXT,
        DnsType::Cname => RecordType::CNAME,
    };
    let resolver = if let Some(server) = options.server {
        let server = server
            .parse::<SocketAddr>()
            .or_else(|_| server.parse::<IpAddr>().map(|ip| SocketAddr::new(ip, 53)))?;
        let mut server_config = NameServerConfig::udp_and_tcp(server.ip());
        for connection in &mut server_config.connections {
            connection.port = server.port();
        }
        Resolver::builder_with_config(
            ResolverConfig::from_name_servers(vec![server_config]),
            TokioRuntimeProvider::default(),
        )
    } else {
        Resolver::builder_tokio()?
    }
    .build()?;
    let lookup = timeout(
        operation_timeout(options.timeout_ms)?,
        resolver.lookup(name, record_type),
    )
    .await??;
    let values: Vec<_> = lookup
        .answers()
        .iter()
        .filter(|answer| answer.record_type() == record_type)
        .map(|answer| match &answer.data {
            RData::TXT(txt) => String::from_utf8_lossy(
                &txt.txt_data
                    .iter()
                    .flat_map(|part| part.iter().copied())
                    .collect::<Vec<_>>(),
            )
            .into_owned(),
            data => data.to_string(),
        })
        .collect();
    Ok(json!(values))
}

fn device(name: Option<&str>) -> Result<Option<&str>, HostError> {
    if name.is_some_and(|name| interface(name).is_none()) {
        return Err("Invalid bindInterface name".into());
    }
    Ok(name)
}

fn milliseconds(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}
