use std::fs;
use std::os::unix::fs::PermissionsExt as _;
use std::process::Command;

use serde_json::Value;

#[test]
fn rejects_a_collector_interval_outside_the_supported_range() {
    let directory = tempfile::tempdir().expect("create a fresh config directory");
    let config = directory.path().join("edge.toml");
    fs::write(
        &config,
        "observer_id = \"device\"\nedge_token = \"credentialcredentialcredentialcredentialcre\"\ncenter_url = \"http://127.0.0.1:1\"\n[[collectors]]\nid = \"sample\"\npath = \"sample.js\"\ninterval_ms = 0\n",
    )
    .expect("write edge config");
    fs::write(
        directory.path().join("sample.js"),
        "export async function collect() { return {}; }",
    )
    .expect("write a collector script");
    let output = Command::new(env!("CARGO_BIN_EXE_enoki-edge"))
        .arg("collector")
        .arg("list")
        .arg("--config")
        .arg(&config)
        .output()
        .expect("start the edge binary");
    assert!(!output.status.success());
    let logs = String::from_utf8(output.stderr).expect("edge logs are UTF-8");
    assert!(logs.contains("collectors[0]"), "{logs}");
    assert!(logs.contains("interval"), "{logs}");
}

#[test]
fn reports_the_exact_path_of_invalid_configured_collector_output() {
    let directory = tempfile::tempdir().expect("create a fresh config directory");
    let config = directory.path().join("edge.toml");
    let buffer = directory.path().join("buffer");
    let lock = directory.path().join("buffer.lock");
    // A regression must still terminate before it can open a network connection.
    fs::write(&lock, "").expect("write an invalid buffer lock");
    fs::set_permissions(&lock, fs::Permissions::from_mode(0o644))
        .expect("make the lock unacceptable");
    let token = "credentialcredentialcredentialcredentialcre";
    for (url, fields, expected_path) in [
        (
            "http://127.0.0.1:1",
            "announce_addresses = [\"https://device.example/path\"]",
            "announce_addresses[0]",
        ),
        (
            "http://127.0.0.1:1",
            "[attributes]\n\"edge.collector.system.last_error\" = \"forged\"",
            "output.attributes[\"edge.collector.system.last_error\"]",
        ),
        (
            "http://127.0.0.1:1",
            "[attributes]\n\"custom.value\" = inf",
            "attributes.custom.value",
        ),
        (
            "http://127.0.0.1:1",
            "[lan_network_memberships.eth0]\nnamespace = \"cloud\"\nid = \"/subnet\"",
            "lan_network_memberships.eth0.id",
        ),
        (
            "http://127.0.0.1:1",
            "[lan_network_memberships.\"bad/if\"]\nnamespace = \"cloud\"\nid = \"subnet\"",
            "lan_network_memberships[\"bad/if\"]",
        ),
        (
            "http://127.0.0.1:1",
            "[lan_network_memberships]\neth0 = [\"cloud\", \"subnet\"]",
            "lan_network_memberships.eth0",
        ),
        ("http://203.0.113.1:1", "", "center_url"),
        ("http://[::ffff:203.0.113.1]:1", "", "center_url"),
        ("http://[2001:db8::1]:1", "", "center_url"),
    ] {
        fs::write(
            &config,
            format!("observer_id = \"device\"\nedge_token = \"{token}\"\ncenter_url = \"{url}\"\nbuffer_path = {buffer:?}\n{fields}\n"),
        )
        .expect("write edge config");
        let output = Command::new(env!("CARGO_BIN_EXE_enoki-edge"))
            .arg("run")
            .arg("--config")
            .arg(&config)
            .output()
            .expect("start the edge binary");
        assert!(!output.status.success());
        let logs = String::from_utf8(output.stderr).expect("edge logs are UTF-8");
        let log: Value = serde_json::from_str(&logs).expect("one structured edge error");
        assert!(
            log["detail"]
                .as_str()
                .is_some_and(|detail| detail.contains(expected_path)),
            "{logs}"
        );
        assert!(!logs.contains(token), "{logs}");
    }
}
