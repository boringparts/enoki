use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;
use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_enoki-edge");

/// Runs a collector command and fails the test instead of hanging forever on a breaker regression.
fn run_limited(mut command: Command, limit: Duration) -> Output {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start the edge command");
    let started = Instant::now();
    loop {
        if child.try_wait().expect("poll the edge command").is_some() {
            return child
                .wait_with_output()
                .expect("read the finished edge command");
        }
        if started.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            panic!("The collector command did not terminate within {limit:?}");
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn fixture(fields: &str) -> (TempDir, PathBuf) {
    let directory = tempfile::tempdir().expect("create a fresh config directory");
    let config = directory.path().join("edge.toml");
    fs::write(
        &config,
        format!(
            "observer_id = \"device\"\nedge_token = \"credentialcredentialcredentialcredentialcre\"\ncenter_url = \"http://127.0.0.1:1\"\n{fields}"
        ),
    )
    .expect("write edge config");
    (directory, config)
}

fn collector(config: &Path, args: &[&str]) -> Output {
    Command::new(BIN)
        .arg("collector")
        .args(args)
        .arg("--config")
        .arg(config)
        .output()
        .expect("run edge command")
}

#[test]
fn dry_run_loads_only_registered_collectors_and_checks_their_output() {
    let (dir, config) = fixture(
        "[[collectors]]\nid = \"sample\"\npath = \"sample.js\"\n[collectors.config]\nanswer = 42",
    );
    let script = dir.path().join("sample.js");
    fs::write(
        &script,
        r#"export async function collect(ctx) {
            return {
                attributes: {
                    "sample.answer": await Promise.resolve(ctx.config.answer),
                    "sample.observer": ctx.meta.observerId,
                    "sample.id": ctx.meta.collectorId,
                    "sample.version": ctx.meta.collectorVersion,
                    "sample.last_run": ctx.meta.lastRunAt,
                    "sample.now": ctx.now,
                },
                topology: { lanInterfaces: [{ interface: "eth0", address: "192.168.1.24", cidr: "192.168.1.24/24" }] },
            };
        }"#,
    )
    .expect("write a registered script");
    fs::write(dir.path().join("sample.js.bak"), "invalid javascript")
        .expect("write an unregistered backup");

    assert!(collector(&config, &["check"]).status.success());
    let run = collector(&config, &["dry-run", "sample"]);
    assert!(
        run.status.success(),
        "{}",
        String::from_utf8_lossy(&run.stderr)
    );
    let output: Value = serde_json::from_slice(&run.stdout).expect("normalized output");
    let attrs = &output["attributes"];
    assert_eq!(attrs["sample.answer"].as_f64(), Some(42.0));
    assert_eq!(attrs["sample.observer"], "device");
    assert_eq!(attrs["sample.id"], "sample");
    assert!(attrs["sample.last_run"].is_null());
    assert!(
        attrs["sample.now"]
            .as_str()
            .is_some_and(|value| value.ends_with('Z'))
    );
    assert_eq!(attrs["sample.version"].as_str().map(str::len), Some(64),);
    assert_eq!(
        output["topology"]["lanInterfaces"][0]["cidr"],
        "192.168.1.0/24"
    );

    fs::write(
        &script,
        r#"export async function collect() { return { attributes: { "sample.bad": Infinity } }; }"#,
    )
    .expect("write a non-finite attribute");
    let rejected = collector(&config, &["dry-run", "sample"]);
    assert!(!rejected.status.success());
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("finite"));
}

#[test]
fn collectors_read_only_explicit_roots_and_execute_only_exact_allowlisted_paths() {
    let (dir, config) = fixture(
        "[[collectors]]\nid = \"sample\"\npath = \"sample.js\"\nread_roots = [\"data\"]\nallow_exec = [\"/usr/bin/printf\"]\n[collectors.config]\nroot = \"data\"",
    );
    let data = dir.path().join("data");
    fs::create_dir(&data).expect("create a read root");
    fs::write(data.join("sample.json"), r#"{"count":7}"#).expect("write probe input");
    fs::write(dir.path().join("private"), "private").expect("write a file outside the root");
    std::os::unix::fs::symlink(dir.path().join("private"), data.join("escape"))
        .expect("write a symlink escaping the read root");
    fs::write(
        dir.path().join("sample.js"),
        r#"export async function collect(ctx) {
            const errors = [];
            for (const denied of [
                () => ctx.fs.readText("data/../private"),
                () => ctx.fs.readText("data/escape"),
                () => ctx.fs.readText("data/sample.json", { maxBytes: 1 }),
                () => ctx.exec("/bin/sh", ["-c", "exit 0"]),
            ]) {
                try { await denied(); }
                catch (error) { errors.push(error.message); }
            }
            const data = await ctx.fs.readJson("data/sample.json");
            const stat = await ctx.fs.stat(ctx.config.root);
            const entries = await ctx.fs.readDir(ctx.config.root);
            const command = await ctx.exec("/usr/bin/printf", ["%s", "a; b $(echo BAD)"]);
            return { attributes: {
                "sample.rejections": errors.length,
                "sample.count": data.count,
                "sample.dir": stat.isDir,
                "sample.missing": await ctx.fs.exists("data/missing"),
                "sample.listed": entries.some((item) => item.name === "sample.json" && !item.isDir),
                "sample.stdout": command.stdout,
                "sample.exit": command.exitCode,
            } };
        }"#,
    )
    .expect("write a registered script");
    let run = collector(&config, &["dry-run", "sample"]);
    assert!(
        run.status.success(),
        "{}",
        String::from_utf8_lossy(&run.stderr)
    );
    let output: Value = serde_json::from_slice(&run.stdout).expect("normalized output");
    let attrs = &output["attributes"];
    assert_eq!(attrs["sample.rejections"].as_f64(), Some(4.0));
    assert_eq!(attrs["sample.count"].as_f64(), Some(7.0));
    assert_eq!(attrs["sample.dir"], true);
    assert_eq!(attrs["sample.missing"], false);
    assert_eq!(attrs["sample.listed"], true);
    assert_eq!(attrs["sample.stdout"], "a; b $(echo BAD)");
    assert_eq!(attrs["sample.exit"].as_f64(), Some(0.0));
}

#[test]
fn collectors_use_loopback_tcp_and_http_without_external_tools() {
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Duration;

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind a random loopback port");
    let target = listener.local_addr().expect("loopback address");
    let (dir, config) = fixture(&format!(
        "[[collectors]]\nid = \"sample\"\npath = \"sample.js\"\n[collectors.config]\ntarget = \"{target}\""
    ));
    fs::write(
        dir.path().join("sample.js"),
        r#"export async function collect(ctx) {
            const target = ctx.config.target;
            const probe = await ctx.net.tcpConnect(target, { bindInterface: "lo" });
            const response = await ctx.net.httpRequest("http://" + target + "/metrics", {
                headers: { "x-collector": "custom" },
                maxBodyBytes: 5,
                bindInterface: "lo",
            });
            return { attributes: {
                "sample.connected": probe.ok,
                "sample.status": response.status,
                "sample.body": response.bodyText,
            } };
        }"#,
    )
    .expect("write a registered script");
    let server = thread::spawn(move || {
        listener
            .set_nonblocking(true)
            .expect("make loopback listener nonblocking");
        let bound = std::time::Instant::now() + Duration::from_secs(3);
        let mut accepted = 0;
        while std::time::Instant::now() < bound {
            let mut stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::yield_now();
                    continue;
                }
                Err(error) => panic!("Cannot accept loopback stream: {error}"),
            };
            accepted += 1;
            stream
                .set_read_timeout(Some(Duration::from_secs(1)))
                .expect("bound the loopback read");
            let mut request = [0; 4096];
            let read = stream.read(&mut request).expect("read loopback request");
            if read != 0 {
                let request = String::from_utf8_lossy(&request[..read]).to_lowercase();
                assert!(
                    request.starts_with("get /metrics http/1.1\r\n"),
                    "{request}"
                );
                assert!(request.contains("\r\nx-collector: custom\r\n"), "{request}");
                stream
                    .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 10\r\nConnection: close\r\n\r\n1234567890")
                    .expect("send loopback response");
                return accepted;
            }
        }
        accepted
    });
    let run = collector(&config, &["dry-run", "sample"]);
    let accepted = server.join().expect("join loopback server");
    assert!(
        run.status.success(),
        "{}",
        String::from_utf8_lossy(&run.stderr)
    );
    assert_eq!(accepted, 2);
    let output: Value = serde_json::from_slice(&run.stdout).expect("normalized output");
    assert_eq!(output["attributes"]["sample.connected"], true);
    assert_eq!(output["attributes"]["sample.status"].as_f64(), Some(201.0));
    assert_eq!(output["attributes"]["sample.body"], "12345");
}

#[test]
fn breaks_synchronous_loops_by_deterministic_steps_not_wall_clock_time() {
    let (dir, config) = fixture(
        "[[collectors]]\nid = \"finite\"\npath = \"finite.js\"\ntimeout_ms = 50\n\n[[collectors]]\nid = \"loop\"\npath = \"loop.js\"\ntimeout_ms = 50",
    );
    fs::write(
        dir.path().join("finite.js"),
        r#"export async function collect() {
            let sum = 0;
            for (let index = 0; index < 3_000_000; index += 1) sum += index;
            return { attributes: { "loop.sum": sum } };
        }"#,
    )
    .expect("write a finite bulk computation");
    fs::write(
        dir.path().join("loop.js"),
        "export async function collect() { for (;;) {} }",
    )
    .expect("write a non-terminating loop");

    let mut finite = Command::new(BIN);
    finite
        .args(["collector", "dry-run", "finite", "--config"])
        .arg(&config);
    let started = Instant::now();
    let finite = run_limited(finite, Duration::from_secs(10));
    let elapsed = started.elapsed();
    assert!(
        finite.status.success(),
        "{}",
        String::from_utf8_lossy(&finite.stderr)
    );
    // The synchronous loop takes longer than timeout_ms but stays well inside its step budget.
    assert!(
        elapsed > Duration::from_millis(80),
        "The finite loop finished too quickly to prove timeout exclusion: {elapsed:?}"
    );
    let output: Value = serde_json::from_slice(&finite.stdout).expect("normalized output");
    assert_eq!(output["attributes"]["loop.sum"], 4_499_998_500_000.0);

    let mut looping = Command::new(BIN);
    looping
        .args(["collector", "dry-run", "loop", "--config"])
        .arg(&config);
    let started = Instant::now();
    let looping = run_limited(looping, Duration::from_secs(10));
    assert!(!looping.status.success());
    assert!(
        String::from_utf8_lossy(&looping.stderr).contains("execution step budget"),
        "{}",
        String::from_utf8_lossy(&looping.stderr)
    );
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn times_out_unresolved_promises_and_terminates_allowlisted_subprocess_groups() {
    use std::os::unix::fs::PermissionsExt as _;
    use std::time::{Duration, Instant};

    let (dir, config) =
        fixture("[[collectors]]\nid = \"pending\"\npath = \"pending.js\"\ntimeout_ms = 70");
    fs::write(
        dir.path().join("pending.js"),
        "export async function collect() { await new Promise(() => {}); }",
    )
    .expect("write a permanently pending collector");
    let pending = collector(&config, &["dry-run", "pending"]);
    assert!(!pending.status.success());
    assert!(String::from_utf8_lossy(&pending.stderr).contains("Collector timed out"));

    let tool = dir.path().join("helper");
    let child_pid = dir.path().join("descendant");
    fs::write(
        &tool,
        "#!/bin/sh\nsleep 2 &\nprintf '%s' \"$!\" > \"$1\"\nwait\n",
    )
    .expect("write an executable probe with a descendant");
    fs::set_permissions(&tool, fs::Permissions::from_mode(0o755))
        .expect("make the probe executable");
    fs::OpenOptions::new()
        .append(true)
        .open(&config)
        .and_then(|mut file| {
            use std::io::Write as _;
            write!(file, "\n[[collectors]]\nid = \"process\"\npath = \"process.js\"\nallow_exec = [{tool:?}]\n[collectors.config]\ntool = {tool:?}\nchild_pid = {child_pid:?}\n")
        })
        .expect("register the subprocess collector");
    fs::write(
        dir.path().join("process.js"),
        r#"export async function collect(ctx) {
            try {
                await ctx.exec(ctx.config.tool, [ctx.config.child_pid], {timeoutMs: 100});
                return { attributes: { "process.timeout": false } };
            } catch (error) {
                return { attributes: { "process.timeout": error.message === "Subprocess timed out" } };
            }
        }"#,
    )
    .expect("write the process-group probe");
    let process = collector(&config, &["dry-run", "process"]);
    assert!(
        process.status.success(),
        "{}",
        String::from_utf8_lossy(&process.stderr)
    );
    let output: Value =
        serde_json::from_slice(&process.stdout).expect("read the subprocess result");
    assert_eq!(output["attributes"]["process.timeout"], true);
    let pid: u32 = fs::read_to_string(child_pid)
        .expect("read the created descendant PID")
        .parse()
        .expect("parse descendant PID");
    let stop_by = Instant::now() + Duration::from_millis(350);
    while fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
        stat.rsplit_once(") ")
            .is_some_and(|(_, fields)| !fields.starts_with("Z "))
    }) {
        assert!(
            Instant::now() < stop_by,
            "The allowlisted process left a live descendant"
        );
        std::thread::yield_now();
    }
}

#[test]
fn times_out_cumulative_async_waits_across_segments_and_phases() {
    let (dir, config) = fixture(
        "[[collectors]]\nid = \"sequential\"\npath = \"sequential.js\"\ntimeout_ms = 100\nallow_exec = [\"/bin/sleep\"]\n\n[[collectors]]\nid = \"idle\"\npath = \"idle.js\"\ntimeout_ms = 200\nallow_exec = [\"/bin/sleep\"]",
    );
    fs::write(
        dir.path().join("sequential.js"),
        r#"export async function collect(ctx) {
            for (let i = 0; i < 20; i += 1) {
                await ctx.exec("/bin/sleep", ["0.04"], { timeoutMs: 1000 });
            }
            return { attributes: { "wait.completed": true } };
        }"#,
    )
    .expect("write sequential async wait probe");
    fs::write(
        dir.path().join("idle.js"),
        r#"export async function collect(ctx) {
            await ctx.exec("/bin/sleep", ["0.13"], { timeoutMs: 1000 });
            ctx.exec("/bin/sleep", ["0.13"], { timeoutMs: 1000 });
            return { attributes: { "wait.completed": true } };
        }"#,
    )
    .expect("write cross-phase async wait probe");

    let mut sequential = Command::new(BIN);
    sequential
        .args(["collector", "dry-run", "sequential", "--config"])
        .arg(&config);
    let sequential = run_limited(sequential, Duration::from_secs(10));
    assert!(
        !sequential.status.success(),
        "sequential short waits exceeded timeout_ms without failing"
    );
    assert!(
        String::from_utf8_lossy(&sequential.stderr).contains("Collector timed out"),
        "{}",
        String::from_utf8_lossy(&sequential.stderr)
    );

    let mut idle = Command::new(BIN);
    idle.args(["collector", "dry-run", "idle", "--config"])
        .arg(&config);
    let idle = run_limited(idle, Duration::from_secs(10));
    assert!(
        !idle.status.success(),
        "collect + idle waits exceeded timeout_ms without failing"
    );
    assert!(
        String::from_utf8_lossy(&idle.stderr).contains("Collector timed out"),
        "{}",
        String::from_utf8_lossy(&idle.stderr)
    );
}

mod protocols {
    use super::{BIN, Value, fixture, fs};
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;

    use hickory_resolver::proto::op::{Message, OpCode};
    use hickory_resolver::proto::rr::{RData, Record, RecordType, rdata};
    use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
    use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};
    use tokio::net::{TcpListener, UdpSocket, UnixListener};

    #[tokio::test]
    async fn collectors_query_dns_tls_icmp_unix_sockets_and_both_proxy_transports() {
        let dns = UdpSocket::bind("127.0.0.1:0")
            .await
            .expect("bind DNS loopback");
        let tls = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind TLS loopback");
        let http_proxy = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind HTTP proxy loopback");
        let socks_proxy = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind SOCKS proxy loopback");
        let reserved = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("reserve a SOCKS target");
        let target = reserved
            .local_addr()
            .expect("read the reserved SOCKS target");
        let (dir, config) = fixture(&format!(
            "[[collectors]]\nid = \"protocols\"\npath = \"protocols.js\"\n[collectors.config]\ndns = \"{}\"\ntls = \"{}\"\nhttp_proxy = \"http://{}\"\nsocks_proxy = \"socks5://{}\"\nsocks_target = \"{target}\"",
            dns.local_addr().expect("read DNS loopback"),
            tls.local_addr().expect("read TLS loopback"),
            http_proxy.local_addr().expect("read HTTP proxy loopback"),
            socks_proxy.local_addr().expect("read SOCKS proxy loopback"),
        ));
        let local_socket = dir.path().join("probe.sock");
        let unix = UnixListener::bind(&local_socket).expect("bind Unix HTTP");
        fs::OpenOptions::new()
            .append(true)
            .open(&config)
            .and_then(|mut file| {
                use std::io::Write as _;
                write!(file, "\nsocket = {local_socket:?}\n")
            })
            .expect("add the Unix socket address");

        let roots = dir.path().join("roots.pem");
        let acceptor = tls_identity(&roots);
        fs::write(dir.path().join("protocols.js"), PROBES)
            .expect("register the protocol collector");

        let mut command = tokio::process::Command::new(BIN);
        command
            .kill_on_drop(true)
            .env("SSL_CERT_FILE", roots)
            .args(["collector", "dry-run", "protocols", "--config"])
            .arg(&config);
        let (result, (), (), (), (), ()) = tokio::time::timeout(Duration::from_secs(6), async {
            tokio::join!(
                command.output(),
                serve_dns(dns),
                serve_tls(tls, acceptor),
                serve_unix(unix),
                serve_http_proxy(http_proxy),
                serve_socks_proxy(socks_proxy, target.port()),
            )
        })
        .await
        .expect("finish the loopback probes");
        let run = result.expect("run the edge collector");
        assert!(
            run.status.success(),
            "{}",
            String::from_utf8_lossy(&run.stderr)
        );
        let output: Value =
            serde_json::from_slice(&run.stdout).expect("normalize the probe output");
        let attrs = &output["attributes"];
        assert_eq!(attrs["probe.a"], "192.0.2.42");
        assert_eq!(attrs["probe.aaaa"], "2001:db8::42");
        assert_eq!(attrs["probe.txt"], "two parts");
        assert_eq!(attrs["probe.cname"], "alias.example.");
        assert_eq!(attrs["probe.tls"], true);
        assert!(
            attrs["probe.expiry"]
                .as_str()
                .is_some_and(|value| value.ends_with('Z'))
        );
        assert_eq!(attrs["probe.icmp"].as_f64(), Some(2.0));
        assert_eq!(attrs["probe.unix"], "unix");
        assert_eq!(attrs["probe.http"], "http");
        assert_eq!(attrs["probe.socks"], "socks");
    }

    const PROBES: &str = r#"export async function collect(ctx) {
            const config = ctx.config;
            const dnsOpts = (recordType) => ({ server: config.dns, recordType });
            const [a, aaaa, txt, cname, tls, icmp, unix, web, socks] = await Promise.all([
                ctx.net.dnsLookup("probe.example.", dnsOpts("A")),
                ctx.net.dnsLookup("probe.example.", dnsOpts("AAAA")),
                ctx.net.dnsLookup("probe.example.", dnsOpts("TXT")),
                ctx.net.dnsLookup("probe.example.", dnsOpts("CNAME")),
                ctx.net.tlsInspect(config.tls, { serverName: "localhost" }),
                ctx.net.icmpPing("127.0.0.1", { count: 2, timeoutMs: 300 }),
                ctx.net.unixSocketHttp(config.socket, "/status?name=probe"),
                ctx.net.httpRequest("http://probe.invalid/check", { proxy: config.http_proxy, bindInterface: "lo" }),
                ctx.net.httpRequest("http://" + config.socks_target + "/check", { proxy: config.socks_proxy, bindInterface: "lo" }),
            ]);
            return { attributes: {
                "probe.a": a[0], "probe.aaaa": aaaa[0], "probe.txt": txt[0], "probe.cname": cname[0],
                "probe.tls": tls.ok, "probe.expiry": tls.notAfter, "probe.icmp": icmp.received,
                "probe.unix": unix.bodyText, "probe.http": web.bodyText, "probe.socks": socks.bodyText,
            } };
        }"#;

    async fn request_line(connection: &mut (impl AsyncRead + Unpin)) -> String {
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            assert!(request.len() < 4096);
            request.push(connection.read_u8().await.expect("read HTTP headers"));
        }
        String::from_utf8(request).expect("receive UTF-8 fixture request")
    }

    async fn respond(mut stream: impl AsyncWrite + Unpin, body: &str) {
        stream
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .expect("write a local HTTP response");
    }

    fn tls_identity(roots: &Path) -> tokio_rustls::TlsAcceptor {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()])
            .expect("generate a temporary TLS identity");
        fs::write(roots, cert.cert.pem()).expect("trust only the test certificate");
        let tls_config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("select a TLS version")
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.cert.der().clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der())),
        )
        .expect("configure the TLS loopback server");
        tokio_rustls::TlsAcceptor::from(Arc::new(tls_config))
    }

    async fn serve_dns(dns: UdpSocket) {
        for _ in 0..4 {
            let mut bytes = [0; 1024];
            let (len, peer) = dns
                .recv_from(&mut bytes)
                .await
                .expect("receive a DNS query");
            let request = Message::from_vec(&bytes[..len]).expect("parse the DNS query");
            let query = request.queries[0].clone();
            assert_eq!(query.name().to_string(), "probe.example.");
            let result = match query.query_type() {
                RecordType::A => RData::A(rdata::A("192.0.2.42".parse().expect("fixture IPv4"))),
                RecordType::AAAA => {
                    RData::AAAA(rdata::AAAA("2001:db8::42".parse().expect("fixture IPv6")))
                }
                RecordType::TXT => RData::TXT(
                    rdata::TXT::try_new([&b"two"[..], &b" parts"[..]].into_iter())
                        .expect("fixture TXT"),
                ),
                RecordType::CNAME => RData::CNAME(rdata::CNAME(
                    "alias.example.".parse().expect("fixture CNAME"),
                )),
                other => panic!("Unexpected DNS record type {other}"),
            };
            let mut response = Message::response(request.metadata.id, OpCode::Query);
            response.metadata.recursion_available = true;
            response
                .add_answer(Record::from_rdata(query.name().clone(), 60, result))
                .add_query(query);
            dns.send_to(&response.to_vec().expect("encode the DNS response"), peer)
                .await
                .expect("send the DNS response");
        }
    }

    async fn serve_tls(tls: TcpListener, acceptor: tokio_rustls::TlsAcceptor) {
        let (stream, _) = tls.accept().await.expect("accept TLS");
        let _connection = acceptor
            .accept(stream)
            .await
            .expect("perform a local TLS handshake");
    }

    async fn serve_unix(unix: UnixListener) {
        let (mut stream, _) = unix.accept().await.expect("accept Unix HTTP");
        assert!(
            request_line(&mut stream)
                .await
                .starts_with("GET /status?name=probe HTTP/1.1\r\n")
        );
        respond(stream, "unix").await;
    }

    async fn serve_http_proxy(http_proxy: TcpListener) {
        let (mut stream, _) = http_proxy
            .accept()
            .await
            .expect("accept an HTTP proxy connection");
        assert!(
            request_line(&mut stream)
                .await
                .starts_with("GET http://probe.invalid/check HTTP/1.1\r\n")
        );
        respond(stream, "http").await;
    }

    async fn serve_socks_proxy(socks_proxy: TcpListener, target_port: u16) {
        let (mut stream, _) = socks_proxy
            .accept()
            .await
            .expect("accept a SOCKS proxy connection");
        let mut greeting = [0; 3];
        stream
            .read_exact(&mut greeting)
            .await
            .expect("read the SOCKS handshake");
        assert_eq!(greeting, [5, 1, 0]);
        stream
            .write_all(&[5, 0])
            .await
            .expect("choose no SOCKS authentication");
        let mut command = [0; 10];
        stream
            .read_exact(&mut command)
            .await
            .expect("read the SOCKS CONNECT request");
        assert_eq!(command[..8], [5, 1, 0, 1, 127, 0, 0, 1]);
        assert_eq!(&command[8..], &target_port.to_be_bytes());
        stream
            .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0])
            .await
            .expect("accept SOCKS CONNECT");
        assert!(
            request_line(&mut stream)
                .await
                .starts_with("GET /check HTTP/1.1\r\n")
        );
        respond(stream, "socks").await;
    }
}
