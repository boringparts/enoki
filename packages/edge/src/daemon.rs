#![expect(
    clippy::future_not_send,
    reason = "Collectors and the observation ring share the current-thread runtime"
)]

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::io;
use std::path::Path;
use std::rc::Rc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::{Notify, mpsc};
use tokio::task::{JoinHandle, LocalSet, spawn_local};
use tokio::time::{Interval, MissedTickBehavior, interval, sleep, timeout};
use uuid::Uuid;

use crate::buffer::{Buffer, Envelope, now};
use crate::builtin;
use crate::collector::{CollectionContext, Collector, normalize};
use crate::config::Config;
use crate::local::runtime;
use crate::observability::{record, record_detail};
use crate::script::{Limits, Registration, Script};
use crate::trigger::{self, TriggerSocket};
use crate::uplink::Uplink;

pub fn run(config_path: &Path, config: &Config) -> Result<(), String> {
    let runtime = runtime()?;
    let result = LocalSet::new().block_on(&runtime, run_async(config_path, config));
    runtime.shutdown_background();
    result
}

async fn run_async(config_path: &Path, config: &Config) -> Result<(), String> {
    let started = Instant::now();
    let uplink = Uplink::new(config)?;
    let collectors =
        builtin::collectors(config).map_err(|_| "Cannot initialize the built-in collectors")?;
    let mut terminate =
        signal(SignalKind::terminate()).map_err(|_| "Cannot register the termination signal")?;
    let mut interrupt =
        signal(SignalKind::interrupt()).map_err(|_| "Cannot register the interrupt signal")?;
    let mut reload =
        signal(SignalKind::hangup()).map_err(|_| "Cannot register the reload signal")?;
    let buffer = Buffer::open(
        config.buffer_path(),
        &config.observer_id,
        config.buffer_capacity,
    )
    .map_err(|error| format!("Cannot open observation buffer: {error}"))?;
    let observations = Rc::new(Observations {
        observer_id: config.observer_id.clone(),
        lease_ms: config.lease_ms(),
        buffer: RefCell::new(buffer),
        ready: Notify::new(),
    });
    let socket = TriggerSocket::bind(&config.socket_path())
        .map_err(|error| format!("Cannot bind the local trigger socket: {error}"))?;
    let builtin_ids: Vec<_> = collectors
        .iter()
        .map(|collector| collector.id().to_owned())
        .collect();
    let (request, requests) = mpsc::channel(16);
    let _builtins = spawn_local(collect_builtins(
        config.interval(),
        config.request_timeout().max(Duration::from_secs(2)),
        collectors,
        Rc::clone(&observations),
        requests,
    ));
    let mut scripts = Scripts {
        entries: BTreeMap::new(),
        limits: Limits::default(),
        observations: Rc::clone(&observations),
        cadence: config.interval(),
    };
    scripts.reload(config.collectors.clone());

    record("daemon_started", "run", started, None);
    tokio::select! {
        result = run_inputs(config_path, &socket, &request, &builtin_ids, &mut scripts, &mut reload) => result?,
        () = upload_pending(&uplink, config.interval(), &observations.buffer, &observations.ready) => (),
        () = monitor_network(&observations.buffer, &observations.ready) => (),
        _ = terminate.recv() => (),
        _ = interrupt.recv() => (),
    }
    record("daemon_stopped", "run", started, None);
    Ok(())
}

async fn run_inputs(
    config_path: &Path,
    socket: &TriggerSocket,
    builtins: &mpsc::Sender<Option<String>>,
    builtin_ids: &[String],
    scripts: &mut Scripts,
    reload: &mut tokio::signal::unix::Signal,
) -> Result<(), String> {
    loop {
        tokio::select! {
            accepted = socket.listener.accept() => {
                let (mut stream, _) = accepted
                    .map_err(|error| format!("Cannot accept a local trigger: {error}"))?;
                let accepted = match trigger::request(&mut stream).await {
                    Ok(id) if id.is_empty() => {
                        for entry in scripts.entries.values() {
                            entry.trigger.notify_one();
                        }
                        builtins.try_send(None).is_ok()
                    }
                    Ok(id) if builtin_ids.contains(&id) => builtins.try_send(Some(id)).is_ok(),
                    Ok(id) => scripts.entries.get(&id).is_some_and(|entry| {
                        entry.trigger.notify_one();
                        true
                    }),
                    Err(_) => false,
                };
                let _ = trigger::reply(&mut stream, accepted).await;
            }
            _ = reload.recv() => {
                let started = Instant::now();
                match Config::read(config_path) {
                    Ok(config) => {
                        scripts.reload(config.collectors);
                        record("collector_reload", "run", started, None);
                    }
                    Err(error) => record_detail("collector_reload", "run", started, Some("invalid_config"), Some(&error)),
                }
            }
        }
    }
}

fn timer(cadence: Duration) -> Interval {
    let mut timer = interval(cadence);
    timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
    timer
}

async fn collect_builtins(
    cadence: Duration,
    limit: Duration,
    mut collectors: Vec<Box<dyn Collector>>,
    observations: Rc<Observations>,
    mut requests: mpsc::Receiver<Option<String>>,
) {
    let mut timer = timer(cadence);
    loop {
        let requested = tokio::select! {
            _ = timer.tick() => None,
            request = requests.recv() => {
                let Some(request) = request else {
                    return;
                };
                request
            }
        };
        for collector in &mut collectors {
            if requested.as_deref().is_some_and(|id| id != collector.id()) {
                continue;
            }
            let started = Instant::now();
            let context = CollectionContext { observed_at: now() };
            let output = match timeout(limit, collector.collect(&context)).await {
                Ok(Ok(Some(output))) => output,
                Ok(Ok(None)) => continue,
                Ok(Err(error)) => {
                    record_detail(
                        "collection",
                        collector.id(),
                        started,
                        Some("collection_failed"),
                        Some(&error.to_string()),
                    );
                    continue;
                }
                Err(_) => {
                    record_detail(
                        "collection",
                        collector.id(),
                        started,
                        Some("collection_timeout"),
                        None,
                    );
                    continue;
                }
            };
            match normalize(output) {
                Ok(output) => {
                    observations.publish(collector.as_ref(), context.observed_at, output, started);
                }
                Err(error) => record_detail(
                    "collection",
                    collector.id(),
                    started,
                    Some("invalid_collector_output"),
                    Some(&error.to_string()),
                ),
            }
        }
    }
}

struct Scripts {
    entries: BTreeMap<String, Entry>,
    limits: Limits,
    observations: Rc<Observations>,
    cadence: Duration,
}

struct Entry {
    config: Registration,
    status: Rc<Cell<ScriptStatus>>,
    trigger: Rc<Notify>,
    worker: JoinHandle<()>,
}

impl Drop for Entry {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

#[derive(Clone, Copy, Default)]
struct ScriptStatus {
    cursor: Option<i64>,
    failed: bool,
}

impl Scripts {
    fn reload(&mut self, registrations: Vec<Registration>) {
        let mut previous = std::mem::take(&mut self.entries);
        for config in registrations {
            let old = previous.remove(&config.id);
            let old = match old {
                Some(entry) if entry.config == config => {
                    self.entries.insert(config.id, entry);
                    continue;
                }
                old => old,
            };
            let status = old
                .as_ref()
                .map_or_else(Rc::default, |entry| Rc::clone(&entry.status));
            // The old task can no longer publish under this registration after replacement.
            drop(old);
            let trigger = Rc::new(Notify::new());
            let worker = spawn_local(collect_script(
                Script::new(
                    config.clone(),
                    self.observations.observer_id.clone(),
                    self.limits.clone(),
                ),
                Rc::clone(&trigger),
                Rc::clone(&status),
                Rc::clone(&self.observations),
                self.cadence,
            ));
            self.entries.insert(
                config.id.clone(),
                Entry {
                    config,
                    status,
                    trigger,
                    worker,
                },
            );
        }
    }
}

async fn collect_script(
    mut script: Script,
    trigger: Rc<Notify>,
    status: Rc<Cell<ScriptStatus>>,
    observations: Rc<Observations>,
    cadence: Duration,
) {
    let mut timer = timer(cadence);
    let error_key = format!("edge.collector.{}.last_error", script.id());
    loop {
        tokio::select! {
            _ = timer.tick() => (),
            () = trigger.notified() => (),
        }
        let started = Instant::now();
        let context = CollectionContext { observed_at: now() };
        let previous = status.get();
        script.last_run_at = previous.cursor;
        let collected = match script.collect(&context).await {
            Ok(Some(output)) => normalize(output).map_err(|error| error.to_string()),
            Ok(None) => continue,
            Err(error) => Err(error.to_string()),
        };
        let output = match collected {
            Ok(mut output) => {
                if previous.failed {
                    if let Some(attributes) = output.get_mut("attributes") {
                        attributes[&error_key] = Value::Null;
                    } else {
                        output["attributes"] = json!({ &error_key: null });
                    }
                }
                status.set(ScriptStatus {
                    cursor: Some(context.observed_at),
                    failed: false,
                });
                output
            }
            Err(error) => {
                let detail: String = error.chars().take(1024).collect();
                record_detail(
                    "collection",
                    script.id(),
                    started,
                    Some("collection_failed"),
                    Some(&detail),
                );
                status.set(ScriptStatus {
                    failed: true,
                    ..previous
                });
                json!({ "attributes": { &error_key: detail } })
            }
        };
        observations.publish(&script, context.observed_at, output, started);
    }
}

struct Observations {
    observer_id: String,
    lease_ms: u64,
    buffer: RefCell<Buffer>,
    ready: Notify,
}

impl Observations {
    fn publish(
        &self,
        collector: &dyn Collector,
        observed_at: i64,
        output: Value,
        started: Instant,
    ) {
        let observation = Envelope {
            observer_id: self.observer_id.clone(),
            id: Uuid::new_v4().to_string(),
            collector_id: collector.id().to_owned(),
            collector_version: collector.version().to_owned(),
            observed_at,
            lease_ms: output.get("topology").map(|_| self.lease_ms),
            output,
        };
        match self.buffer.borrow_mut().push(observation) {
            Ok(0) => record_detail("collection", collector.id(), started, None, None),
            Ok(_) => record_detail(
                "collection",
                collector.id(),
                started,
                Some("buffer_eviction"),
                None,
            ),
            Err(error) => record_detail(
                "collection",
                collector.id(),
                started,
                Some("buffer_write_failed"),
                Some(&error.to_string()),
            ),
        }
        self.ready.notify_one();
    }
}

async fn upload_pending(
    uplink: &Uplink,
    cadence: Duration,
    buffer: &RefCell<Buffer>,
    ready: &Notify,
) {
    let mut delay = cadence.clamp(Duration::from_millis(100), Duration::from_secs(1));
    loop {
        let upload = buffer.borrow().upload();
        let Some(upload) = upload else {
            ready.notified().await;
            continue;
        };
        let started = Instant::now();
        match uplink.upload(&upload.payload).await {
            Ok(()) => {
                log_buffer_error(buffer.borrow_mut().confirm(&upload), started);
                record("upload", "ingest", started, None);
                delay = cadence.clamp(Duration::from_millis(100), Duration::from_secs(1));
            }
            Err(reason) => {
                log_buffer_error(buffer.borrow_mut().freeze(reason, None), started);
                record("upload", "ingest", started, Some(reason));
                sleep(delay).await;
                delay = delay.saturating_mul(2).min(Duration::from_secs(30));
            }
        }
    }
}

async fn monitor_network(buffer: &RefCell<Buffer>, ready: &Notify) {
    loop {
        let started = Instant::now();
        if let Err(error) = builtin::monitor(|event| {
            let detected = Instant::now();
            log_buffer_error(
                buffer.borrow_mut().freeze("network_change", Some(&event)),
                detected,
            );
            ready.notify_one();
        })
        .await
        {
            record_detail(
                "network_monitor",
                "rtnetlink",
                started,
                Some("monitor_failed"),
                Some(&error.to_string()),
            );
        }
        sleep(Duration::from_secs(1)).await;
    }
}

fn log_buffer_error(result: io::Result<()>, started: Instant) {
    if let Err(error) = result {
        record_detail(
            "observation_buffer",
            "persist",
            started,
            Some("buffer_write_failed"),
            Some(&error.to_string()),
        );
    }
}
