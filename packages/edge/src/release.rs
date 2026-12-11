use std::fs::Permissions;
use std::io::{self, Write as _};
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::time::Duration;

use flate2::read::GzDecoder;
use semver::Version;
use tempfile::NamedTempFile;
use url::Url;

const RELEASE_BASE: &str = "https://github.com/boringparts/enoki/releases/download/";

pub const RELEASE_VERSION: &str = match option_env!("ENOKI_EDGE_RELEASE_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

pub fn version(value: &str) -> io::Result<Version> {
    let parsed = Version::parse(value).map_err(io::Error::other)?;
    if parsed.build.is_empty() {
        Ok(parsed)
    } else {
        Err(io::Error::other(
            "Use the Enoki release version without build metadata",
        ))
    }
}

pub fn binary_version(binary: &Path) -> io::Result<Version> {
    let result = std::process::Command::new(binary)
        .arg("--version")
        .output()?;
    let output = String::from_utf8(result.stdout).map_err(io::Error::other)?;
    let reported = output
        .trim()
        .strip_prefix("enoki-edge ")
        .filter(|_| result.status.success())
        .ok_or_else(|| io::Error::other("Could not read the edge release version"))?;
    version(reported)
}

pub async fn download(version: &Version, base_url: Option<&str>) -> io::Result<NamedTempFile> {
    let arch = std::env::consts::ARCH;
    if !matches!(arch, "x86_64" | "aarch64") {
        return Err(io::Error::other(format!(
            "Unsupported edge architecture: {arch}"
        )));
    }
    let filename = format!("enoki-edge-{arch}-linux-musl.tar.gz");
    let mut base = Url::parse(base_url.unwrap_or(RELEASE_BASE)).map_err(io::Error::other)?;
    if base.scheme() != "https"
        || base.host_str().is_none()
        || base.query().is_some()
        || base.fragment().is_some()
    {
        return Err(io::Error::other("Expected an HTTPS release base URL"));
    }
    base.path_segments_mut()
        .map_err(|()| io::Error::other("Invalid release base URL"))?
        .pop_if_empty()
        .push(&format!("@boringparts/enoki@{version}"));
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(io::Error::other)?;
    let manifest = fetch(&client, &base, "SHA256SUMS").await?;
    let manifest = std::str::from_utf8(&manifest).map_err(io::Error::other)?;
    let mut checksums = manifest.lines().filter_map(|line| {
        let (hash, name) = line.split_once("  ")?;
        (name == filename).then_some(hash)
    });
    let expected = checksums
        .next()
        .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let Some(expected) = expected.filter(|_| checksums.next().is_none()) else {
        return Err(io::Error::other(format!(
            "Missing or invalid SHA256SUMS entry for {filename}"
        )));
    };
    let archive = fetch(&client, &base, &filename).await?;
    let hash = ring::digest::digest(&ring::digest::SHA256, &archive);
    let actual = hash
        .as_ref()
        .iter()
        .fold(String::with_capacity(64), |mut text, byte| {
            use std::fmt::Write as _;
            let _ = write!(text, "{byte:02x}");
            text
        });
    if !actual.eq_ignore_ascii_case(expected) {
        return Err(io::Error::other(format!(
            "SHA-256 checksum mismatch for {filename}"
        )));
    }
    unpack(&archive)
}

async fn fetch(client: &reqwest::Client, base: &Url, name: &str) -> io::Result<Vec<u8>> {
    let mut url = base.clone();
    url.path_segments_mut()
        .map_err(|()| io::Error::other("Invalid release base URL"))?
        .push(name);
    let response = client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| io::Error::other(format!("Could not download {name}: {error}")))?;
    Ok(response.bytes().await.map_err(io::Error::other)?.to_vec())
}

fn unpack(bytes: &[u8]) -> io::Result<NamedTempFile> {
    let mut archive = tar::Archive::new(GzDecoder::new(bytes));
    let mut entries = archive.entries()?;
    let invalid =
        || io::Error::other("Expected a release archive containing one enoki-edge executable");
    let mut entry = entries.next().ok_or_else(invalid)??;
    if !entry.header().entry_type().is_file() || entry.path()?.as_ref() != Path::new("enoki-edge") {
        return Err(invalid());
    }
    let mut binary = NamedTempFile::new()?;
    io::copy(&mut entry, &mut binary)?;
    if entries.next().is_some() {
        return Err(invalid());
    }
    binary.flush()?;
    binary
        .as_file()
        .set_permissions(Permissions::from_mode(0o700))?;
    Ok(binary)
}
