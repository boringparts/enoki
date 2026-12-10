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
use tokio::sync::Notify;
use tokio::task::{JoinHandle, LocalSet, spawn_local};
use tokio::time::{Interval, MissedTickBehavior, interval, sleep, timeout};
use uuid::Uuid;

use crate::buffer::{Buffer, Envelope, now};
use crate::builtin;
use crate::collector::{CollectionContext, Collector, normalize};
use crate::config::Config;
use crate::local::runtime;
use crate::observability::{record, record_detail};
use crate::script::{Registration, Script};
use crate::telemetry::TelemetrySink;
use crate::trigger::{self, TriggerSocket};
use crate::uplink::{Uplink, UploadError};

/// Coalesces envelopes produced by collectors scheduled on the same tick.
const MICRO_BATCH_WINDOW: Duration = Duration::from_millis(50);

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
    let telemetry = TelemetrySink::new();
    let observations = Rc::new(Observations {
        observer_id: config.observer_id.clone(),
        telemetry: Rc::clone(&telemetry),
        buffer: RefCell::new(buffer),
        ready: Notify::new(),
    });
    let socket = TriggerSocket::bind(&config.socket_path())
        .map_err(|error| format!("Cannot bind the local trigger socket: {error}"))?;
    let builtins = spawn_builtins(collectors, config, &observations);
    let mut scripts = Scripts {
        entries: BTreeMap::new(),
        observations: Rc::clone(&observations),
        cadence: config.interval(),
    };
    scripts.reload(config.collectors.clone());

    record("daemon_started", "run", started, None);
    tokio::select! {
        result = run_inputs(config_path, &socket, &builtins, &mut scripts, &mut reload, &observations) => result?,
        () = upload_pending(&uplink, config.interval(), &observations) => (),
        () = monitor_network(
            &observations.buffer,
            builtins.get(builtin::NETWORK_COLLECTOR_ID).map(Rc::as_ref),
        ) => (),
        _ = terminate.recv() => (),
        _ = interrupt.recv() => (),
    }
    record("daemon_stopped", "run", started, None);
    Ok(())
}

async fn run_inputs(
    config_path: &Path,
    socket: &TriggerSocket,
    builtins: &BTreeMap<String, Rc<Notify>>,
    scripts: &mut Scripts,
    reload: &mut tokio::signal::unix::Signal,
    observations: &Observations,
) -> Result<(), String> {
    loop {
        tokio::select! {
            accepted = socket.listener.accept() => {
                let (mut stream, _) = accepted
                    .map_err(|error| format!("Cannot accept a local trigger: {error}"))?;
                match trigger::request(&mut stream).await {
                    Ok(request) if request == trigger::STATUS_REQUEST => {
                        let status = observations.status();
                        let _ = trigger::reply_status(&mut stream, &status).await;
                    }
                    Ok(id) if id.is_empty() => {
                        for builtin in builtins.values() {
                            builtin.notify_one();
                        }
                        for entry in scripts.entries.values() {
                            entry.trigger.notify_one();
                        }
                        let _ = trigger::reply(&mut stream, true).await;
                    }
                    Ok(id) => {
                        let accepted = builtins.get(&id).is_some_and(|builtin| {
                            builtin.notify_one();
                            true
                        }) || scripts.entries.get(&id).is_some_and(|entry| {
                            entry.trigger.notify_one();
                            true
                        });
                        let _ = trigger::reply(&mut stream, accepted).await;
                    }
                    Err(_) => {
                        let _ = trigger::reply(&mut stream, false).await;
                    }
                }
            }
            _ = reload.recv() => {
                let started = Instant::now();
                match Config::read(config_path) {
                    Ok(config) => {
                        scripts.reload(config.collectors);
                        observations.retain_collectors(
                            builtins
                                .keys()
                                .chain(scripts.entries.keys()),
                        );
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

/// Spawns one independent cadence loop per built-in collector and returns its trigger channel.
fn spawn_builtins(
    collectors: Vec<Box<dyn Collector>>,
    config: &Config,
    observations: &Rc<Observations>,
) -> BTreeMap<String, Rc<Notify>> {
    let cadence = config.interval();
    let limit = config.request_timeout().max(Duration::from_secs(2));
    let mut triggers = BTreeMap::new();
    for collector in collectors {
        let trigger = Rc::new(Notify::new());
        triggers.insert(collector.id().to_owned(), Rc::clone(&trigger));
        // Detached on purpose: the daemon returns when its signal loop ends.
        drop(spawn_local(collect_builtin(
            collector,
            cadence,
            limit,
            Config::lease_ms(cadence),
            Rc::clone(observations),
            trigger,
        )));
    }
    triggers
}

async fn collect_builtin(
    mut collector: Box<dyn Collector>,
    cadence: Duration,
    limit: Duration,
    lease_ms: u64,
    observations: Rc<Observations>,
    trigger: Rc<Notify>,
) {
    let mut timer = timer(cadence);
    loop {
        tokio::select! {
            _ = timer.tick() => (),
            () = trigger.notified() => (),
        }
        let started = Instant::now();
        let context = CollectionContext { observed_at: now() };
        match timeout(limit, collector.collect(&context)).await {
            Ok(Ok(Some(output))) => match normalize(output, context.observed_at) {
                Ok(output) => observations.publish(
                    collector.as_ref(),
                    context.observed_at,
                    output,
                    started,
                    CollectionSummary {
                        lease_ms,
                        steps: None,
                        error: None,
                    },
                ),
                Err(error) => {
                    let detail = error.to_string();
                    observations.record_failure(collector.id(), started, None, &detail);
                    record_detail(
                        "collection",
                        collector.id(),
                        started,
                        Some("invalid_collector_output"),
                        Some(&detail),
                    );
                }
            },
            Ok(Ok(None)) => observations.record_empty(collector.id(), started),
            Ok(Err(error)) => {
                let detail = error.to_string();
                observations.record_failure(collector.id(), started, None, &detail);
                record_detail(
                    "collection",
                    collector.id(),
                    started,
                    Some("collection_failed"),
                    Some(&detail),
                );
            }
            Err(_) => {
                observations.record_failure(collector.id(), started, None, "collection_timeout");
                record_detail(
                    "collection",
                    collector.id(),
                    started,
                    Some("collection_timeout"),
                    None,
                );
            }
        }
    }
}

struct Scripts {
    entries: BTreeMap<String, Entry>,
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
            let cadence = config.interval(self.cadence);
            let worker = spawn_local(collect_script(
                Script::new(config.clone(), self.observations.observer_id.clone()),
                Rc::clone(&trigger),
                Rc::clone(&status),
                Rc::clone(&self.observations),
                cadence,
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
    let lease_ms = Config::lease_ms(cadence);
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
            Ok(Some(output)) => {
                normalize(output, context.observed_at).map_err(|error| error.to_string())
            }
            Ok(None) => {
                observations.record_empty(script.id(), started);
                continue;
            }
            Err(error) => Err(error.to_string()),
        };
        let steps = Some(script.last_steps());
        let (output, error) = match collected {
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
                (output, None)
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
                (
                    json!({ "attributes": { &error_key: detail.as_str() } }),
                    Some(detail),
                )
            }
        };
        observations.publish(
            &script,
            context.observed_at,
            output,
            started,
            CollectionSummary {
                lease_ms,
                steps,
                error: error.as_deref(),
            },
        );
    }
}

struct Observations {
    observer_id: String,
    telemetry: Rc<TelemetrySink>,
    buffer: RefCell<Buffer>,
    ready: Notify,
}

/// Facts attached to one envelope that are not part of the collector output itself.
#[derive(Clone, Copy)]
struct CollectionSummary<'a> {
    lease_ms: u64,
    steps: Option<u64>,
    error: Option<&'a str>,
}

impl Observations {
    fn publish(
        &self,
        collector: &dyn Collector,
        observed_at: i64,
        mut output: Value,
        started: Instant,
        summary: CollectionSummary<'_>,
    ) {
        let duration = started.elapsed();
        self.telemetry
            .record_collection(collector.id(), duration, summary.steps, summary.error);
        let backlog = self.buffer.borrow().stats();
        append_metrics(
            &mut output,
            self.telemetry.metrics(duration, summary.steps, backlog),
        );
        let observation = Envelope {
            observer_id: self.observer_id.clone(),
            id: Uuid::new_v4().to_string(),
            collector_id: collector.id().to_owned(),
            collector_version: collector.version().to_owned(),
            observed_at,
            lease_ms: summary.lease_ms,
            output,
        };
        let result = self.buffer.borrow_mut().push(observation);
        self.telemetry.record_buffer(self.buffer.borrow().stats());
        match result {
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

    fn record_failure(
        &self,
        collector_id: &str,
        started: Instant,
        steps: Option<u64>,
        detail: &str,
    ) {
        self.telemetry
            .record_collection(collector_id, started.elapsed(), steps, Some(detail));
    }

    fn record_empty(&self, collector_id: &str, started: Instant) {
        self.telemetry
            .record_collection(collector_id, started.elapsed(), None, None);
    }

    fn status(&self) -> Value {
        let stats = self.buffer.borrow().stats();
        self.telemetry.snapshot(&self.observer_id, stats)
    }

    fn retain_collectors<'a>(&self, active: impl IntoIterator<Item = &'a String>) {
        self.telemetry.retain_collectors(active);
    }
}

/// Appends edge self-observation gauges after collector normalization, which reserves `edge.*`.
fn append_metrics(output: &mut Value, metrics: Vec<Value>) {
    if let Some(existing) = output.get_mut("metrics").and_then(Value::as_array_mut) {
        existing.extend(metrics);
    } else {
        output["metrics"] = Value::Array(metrics);
    }
}

async fn upload_pending(uplink: &Uplink, cadence: Duration, observations: &Observations) {
    let mut delay = cadence.clamp(Duration::from_millis(100), Duration::from_secs(1));
    let mut coalesce = true;
    loop {
        if !observations.buffer.borrow().has_upload() {
            coalesce = true;
            observations.ready.notified().await;
            continue;
        }
        if coalesce {
            // Re-select after the window so every collector on this tick shares one request.
            sleep(MICRO_BATCH_WINDOW).await;
        }
        let Some(upload) = observations.buffer.borrow().upload() else {
            continue;
        };
        let started = Instant::now();
        match uplink.upload(&upload.payload).await {
            Ok(()) => {
                let rtt = started.elapsed();
                log_buffer_error(observations.buffer.borrow_mut().confirm(&upload), started);
                observations
                    .telemetry
                    .record_buffer(observations.buffer.borrow().stats());
                observations.telemetry.record_upload_success(rtt);
                record("upload", "ingest", started, None);
                delay = cadence.clamp(Duration::from_millis(100), Duration::from_secs(1));
                // Keep draining acknowledged backlog immediately; wait for a window otherwise.
                coalesce = observations.buffer.borrow().stats().count == 0;
            }
            Err(error) => {
                let (reason, retry_after) = match error {
                    UploadError::Serialization => ("upload_serialization_failed", None),
                    UploadError::Request {
                        reason,
                        retry_after,
                    } => {
                        log_buffer_error(
                            observations
                                .buffer
                                .borrow_mut()
                                .record_upload_failure(reason),
                            started,
                        );
                        (reason, retry_after)
                    }
                };
                observations.telemetry.record_upload_failure(reason);
                record("upload", "ingest", started, Some(reason));
                coalesce = true;
                let jitter = Duration::from_millis(u64::from(Uuid::new_v4().as_bytes()[0]) / 5);
                sleep(
                    delay
                        .max(retry_after.unwrap_or_default())
                        .saturating_add(jitter),
                )
                .await;
                delay = delay.saturating_mul(2).min(Duration::from_secs(30));
            }
        }
    }
}

async fn monitor_network(buffer: &RefCell<Buffer>, network: Option<&Notify>) {
    loop {
        let started = Instant::now();
        if let Err(error) = builtin::monitor(|event| {
            buffer.borrow_mut().note_network_change(event);
            if let Some(network) = network {
                network.notify_one();
            }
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
