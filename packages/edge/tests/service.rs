use std::fs;
use std::io::{self, Read as _, Seek as _, SeekFrom, Write as _};
use std::net::TcpListener;
use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::thread;
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_enoki-edge");
const MANAGER: &str = include_str!("fixtures/service-manager.sh");
const UPGRADE_MARKER: &[u8] = b"enoki-test-candidate";
const GOOD: &str =
    r#"export async function collect() { return { attributes: { "service.value": 1 } }; }"#;

fn write(path: &Path, contents: &str) {
    fs::create_dir_all(path.parent().expect("path has a parent")).expect("create fixture path");
    fs::write(path, contents).expect("write a service fixture");
}

struct Installation {
    root_directory: tempfile::TempDir,
    installed: PathBuf,
}

impl Installation {
    fn service(&self, args: &[&str]) -> Output {
        Command::new(BIN)
            .arg("service")
            .args(args)
            .arg("--root")
            .arg(self.root_directory.path())
            .output()
            .expect("run the edge service command")
    }

    fn success(&self, args: &[&str]) {
        let output = self.service(args);
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

impl Drop for Installation {
    fn drop(&mut self) {
        if self.installed.exists() {
            self.service(&["uninstall"]);
        }
    }
}

#[test]
fn real_binary_installs_upgrades_and_uninstalls_with_each_service_manager() {
    let uplink =
        TcpListener::bind("127.0.0.1:0").expect("reserve a private loopback center address");
    let address = uplink
        .local_addr()
        .expect("read the loopback center address");

    for platform in ["systemd", "openwrt", "unraid"] {
        let directory = tempfile::tempdir().expect("create an isolated service root");
        let installed = directory.path().join("usr/local/bin/enoki-edge");
        let service = Installation {
            root_directory: directory,
            installed,
        };
        let root = service.root_directory.path();
        let config = root.join("operator config");
        let script = config.join("sample.js");
        let socket = root.join("run/enoki-edge.sock");
        let buffer = root.join("tmp/enoki-edge-device.json");
        let lock = root.join("tmp/enoki-edge-device.json.lock");
        let go = root.join("boot/config/go");
        let mut residue = prepare(root, platform);
        residue.extend([
            socket.clone(),
            buffer.clone(),
            lock.clone(),
            service.installed.clone(),
        ]);

        write(&script, GOOD);
        let tailscale = root.join("absent-tail.sock");
        write(
            &config.join("edge.toml"),
            &format!(
                "observer_id = \"device\"\nedge_token = \"credentialcredentialcredentialcredentialcre\"\ncenter_url = \"http://{address}\"\nrequest_timeout_ms = 100\ntailscale_socket = {tailscale:?}\n[[collectors]]\nid = \"sample\"\npath = \"sample.js\"\n",
            ),
        );
        let config_path = config.to_str().expect("fixture path is UTF-8");
        service.success(&["install", "--config-dir", config_path]);
        online(&service.installed, &socket);
        eventually(|| buffer.is_file() && lock.is_file());
        assert_eq!(
            fs::metadata(&socket)
                .expect("read socket permissions")
                .mode()
                & 0o777,
            0o600
        );
        verify_upgrade(&service, platform, &script, &socket);

        if platform == "unraid" {
            fs::remove_file(&service.installed).expect("simulate a volatile system volume");
            let output = Command::new("/bin/sh")
                .arg(&go)
                .output()
                .expect("run the Unraid startup script");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(!String::from_utf8_lossy(&output.stderr).contains("Could not start"));
            online(&service.installed, &socket);
            assert!(is_candidate(&service.installed));
        }

        let purge = platform == "unraid";
        service.success(if purge {
            &["uninstall", "--purge"]
        } else {
            &["uninstall"]
        });
        for path in residue {
            assert!(!path.exists(), "{platform} left {}", path.display());
        }
        assert_eq!(config.is_dir(), !purge);
        if platform == "unraid" {
            assert_eq!(
                fs::read_to_string(go).expect("read the original boot script"),
                "#!/bin/sh\ntrue # preserve this local boot command\n"
            );
        }
    }
}

fn prepare(root: &Path, platform: &str) -> Vec<PathBuf> {
    let mut residue = Vec::new();
    let (definition, manager) = match platform {
        "systemd" => {
            fs::create_dir_all(root.join("run/systemd/system")).expect("declare systemd");
            residue.push(root.join("run/fake-systemd.pid"));
            residue.push(root.join("run/fake-systemd-enabled"));
            (
                "etc/systemd/system/enoki-edge.service",
                Some("usr/bin/systemctl"),
            )
        }
        "openwrt" => {
            write(&root.join("etc/openwrt_release"), "");
            residue.push(root.join("var/run/enoki-edge.pid"));
            residue.push(root.join("run/fake-procd-enabled"));
            ("etc/init.d/enoki-edge", Some("etc/rc.common"))
        }
        _ => {
            write(&root.join("etc/unraid-version"), "");
            write(
                &root.join("boot/config/go"),
                "#!/bin/sh\ntrue # preserve this local boot command\n",
            );
            residue.push(root.join("boot/config/enoki-edge.bin"));
            residue.push(root.join("run/enoki-edge-service"));
            ("boot/config/enoki-edge-init.sh", None)
        }
    };
    if let Some(manager) = manager {
        let path = root.join(manager);
        write(&path, MANAGER);
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))
            .expect("make the controlled manager executable");
    }
    residue.push(root.join(definition));

    residue
}

fn verify_upgrade(service: &Installation, platform: &str, script: &Path, socket: &Path) {
    let root = service.root_directory.path();
    let candidate = root.join("candidate");
    fs::copy(BIN, &candidate).expect("copy the actual edge binary for the upgrade");
    fs::OpenOptions::new()
        .append(true)
        .open(&candidate)
        .and_then(|mut binary| binary.write_all(UPGRADE_MARKER))
        .expect("give the compatible ELF candidate a distinct identity");
    let candidate = candidate.to_str().expect("candidate path is UTF-8");
    let inode = fs::metadata(&service.installed)
        .expect("read installed inode")
        .ino();

    for (invalid, expected) in [
        ("export async function collect( {", "Collector check failed"),
        (
            r#"export async function collect() { return { attributes: { "service.value": Infinity } }; }"#,
            "Collector dry-run sample failed",
        ),
    ] {
        write(script, invalid);
        let rejected = service.service(&["upgrade", "--from", candidate]);
        assert!(!rejected.status.success(), "{platform}");
        let error = String::from_utf8_lossy(&rejected.stderr);
        assert!(error.contains(expected), "{platform}: {error}");
        assert_eq!(
            fs::metadata(&service.installed)
                .expect("read installed inode")
                .ino(),
            inode
        );
        online(&service.installed, socket);
    }

    write(script, GOOD);
    if platform == "systemd" {
        write(&root.join("run/reject-restart"), "");
        let rejected = service.service(&["upgrade", "--from", candidate]);
        assert!(!rejected.status.success());
        assert!(String::from_utf8_lossy(&rejected.stderr).contains("failed with"));
        online(&service.installed, socket);
        assert!(!is_candidate(&service.installed));
    }
    let inode = fs::metadata(&service.installed)
        .expect("read pre-upgrade inode")
        .ino();
    service.success(&["upgrade", "--from", candidate]);
    assert_ne!(
        fs::metadata(&service.installed)
            .expect("read upgraded inode")
            .ino(),
        inode
    );
    online(&service.installed, socket);
    assert!(is_candidate(&service.installed));
}

fn is_candidate(path: &Path) -> bool {
    let mut binary = fs::File::open(path).expect("read the installed edge binary");
    binary
        .seek(SeekFrom::End(
            -i64::try_from(UPGRADE_MARKER.len()).expect("small marker"),
        ))
        .expect("find the candidate marker");
    let mut actual = [0; UPGRADE_MARKER.len()];
    binary
        .read_exact(&mut actual)
        .expect("read the candidate marker");
    actual == UPGRADE_MARKER
}

fn online(binary: &Path, socket: &Path) {
    eventually(|| {
        if !socket.exists() {
            return false;
        }
        Command::new(binary)
            .arg("trigger")
            .arg("sample")
            .arg("--socket-path")
            .arg(socket)
            .output()
            .is_ok_and(|output| output.status.success())
    });
}

fn eventually(ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready() {
        assert!(
            Instant::now() < deadline,
            "Service did not become ready: {}",
            io::ErrorKind::TimedOut
        );
        thread::yield_now();
    }
}

#[test]
fn controlled_install_checks_the_config_location_before_opening_it() {
    let root_directory = tempfile::tempdir().expect("create an isolated service root");
    prepare(root_directory.path(), "systemd");
    let service = Installation {
        installed: root_directory.path().join("usr/local/bin/enoki-edge"),
        root_directory,
    };
    let other = tempfile::tempdir().expect("create a config outside the service root");
    write(&other.path().join("edge.toml"), "not valid TOML");
    let rejected = service.service(&[
        "install",
        "--config-dir",
        other.path().to_str().expect("fixture path is UTF-8"),
    ]);
    assert!(!rejected.status.success());
    let error = String::from_utf8_lossy(&rejected.stderr);
    assert!(error.contains("inside the installation root"), "{error}");
    assert!(!service.installed.exists());
}
