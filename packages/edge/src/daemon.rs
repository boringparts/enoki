#![expect(
    clippy::future_not_send,
    reason = "Collectors and the observation ring share the current-thread runtime"
)]

use std::cell::RefCell;
use std::io;
use std::time::{Duration, Instant};

use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::Notify;
use tokio::time::{MissedTickBehavior, interval, sleep, timeout};
use uuid::Uuid;

use crate::buffer::{Buffer, Envelope, now};
use crate::builtin;
use crate::collector::{CollectionContext, Collector, normalize};
use crate::config::{Config, install_crypto_provider};
use crate::observability::{record, record_detail};
use crate::uplink::Uplink;

pub fn run(config: &Config) -> Result<(), String> {
    install_crypto_provider().map_err(|error| error.to_string())?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "Cannot initialize the edge runtime")?;
    runtime.block_on(run_async(config))
}

async fn run_async(config: &Config) -> Result<(), String> {
    let started = Instant::now();
    let uplink = Uplink::new(config)?;
    let collectors =
        builtin::collectors(config).map_err(|_| "Cannot initialize the built-in collectors")?;
    let mut terminate =
        signal(SignalKind::terminate()).map_err(|_| "Cannot register the termination signal")?;
    let mut interrupt =
        signal(SignalKind::interrupt()).map_err(|_| "Cannot register the interrupt signal")?;
    let buffer = RefCell::new(
        Buffer::open(
            config.buffer_path(),
            &config.observer_id,
            config.buffer_capacity,
        )
        .map_err(|error| format!("Cannot open observation buffer: {error}"))?,
    );
    let ready = Notify::new();
    record("daemon_started", "run", started, None);
    tokio::select! {
        () = collect_periodically(config, collectors, &buffer, &ready) => (),
        () = upload_pending(&uplink, config.interval(), &buffer, &ready) => (),
        () = monitor_network(&buffer, &ready) => (),
        _ = terminate.recv() => (),
        _ = interrupt.recv() => (),
    }
    record("daemon_stopped", "run", started, None);
    Ok(())
}

async fn collect_periodically(
    config: &Config,
    mut collectors: Vec<Box<dyn Collector>>,
    buffer: &RefCell<Buffer>,
    ready: &Notify,
) {
    let mut cadence = interval(config.interval());
    cadence.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let limit = config.request_timeout().max(Duration::from_secs(2));
    loop {
        cadence.tick().await;
        for collector in &mut collectors {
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
            let output = match normalize(output) {
                Ok(output) => output,
                Err(error) => {
                    record_detail(
                        "collection",
                        collector.id(),
                        started,
                        Some("invalid_collector_output"),
                        Some(&error.to_string()),
                    );
                    continue;
                }
            };
            let observation = Envelope {
                observer_id: config.observer_id.clone(),
                id: Uuid::new_v4().to_string(),
                collector_id: collector.id().to_owned(),
                collector_version: collector.version().to_owned(),
                observed_at: context.observed_at,
                lease_ms: output.get("topology").map(|_| config.lease_ms()),
                output,
            };
            match buffer.borrow_mut().push(observation) {
                Ok(0) => record_detail("collection", collector.id(), started, None, None),
                Ok(_) => record_detail(
                    "collection",
                    collector.id(),
                    started,
                    Some("buffer_eviction"),
                    None,
                ),
                Err(error) => {
                    record_detail(
                        "collection",
                        collector.id(),
                        started,
                        Some("buffer_write_failed"),
                        Some(&error.to_string()),
                    );
                }
            }
            ready.notify_one();
        }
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
