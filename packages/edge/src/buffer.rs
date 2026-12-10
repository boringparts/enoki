use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::{self, ErrorKind, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt as _};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use nix::fcntl::{Flock, FlockArg};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MAX_QUEUE_BYTES: usize = 8 * 1024 * 1024;
const MAX_SNAPSHOT_ENTRY_BYTES: usize = 16 * 1024;
const MAX_RECENT: usize = 12;

/// A drain request stays small enough for slow links while keeping per-request overhead low.
pub const MAX_UPLOAD_ENVELOPES: usize = 64;
pub const MAX_UPLOAD_BYTES: usize = 256 * 1024;

pub fn lock_path(buffer: &Path) -> PathBuf {
    let mut lock = buffer.as_os_str().to_os_string();
    lock.push(".lock");
    PathBuf::from(lock)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    pub observer_id: String,
    #[serde(rename = "envelopeId")]
    pub id: String,
    pub collector_id: String,
    pub collector_version: String,
    pub observed_at: i64,
    /// Freshness window for this collector run. Required on every envelope, including pure attributes.
    pub lease_ms: u64,
    pub output: Value,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Outage {
    started_at: i64,
    recovered_at: Option<i64>,
    frozen_snapshot: Value,
}

#[derive(Deserialize, Default, Serialize)]
struct StoredBuffer {
    envelopes: VecDeque<Envelope>,
    outage: Option<Outage>,
}

struct QueuedEnvelope {
    sequence: u64,
    bytes: usize,
    observation: Envelope,
}

pub struct Buffer {
    path: PathBuf,
    _lock: Flock<File>,
    on_disk: bool,
    capacity: usize,
    bytes: usize,
    next_sequence: u64,
    pending: VecDeque<QueuedEnvelope>,
    recent: VecDeque<Value>,
    network_event: Option<Value>,
    outage: Option<Outage>,
}

pub struct Upload {
    pub payload: Value,
    through: Option<u64>,
    outage_started_at: Option<i64>,
    includes_recovery: bool,
}

#[derive(Clone, Copy, Default)]
pub struct BufferStats {
    pub count: usize,
    pub bytes: usize,
    pub capacity: usize,
}

impl Buffer {
    pub fn open(path: PathBuf, observer_id: &str, capacity: usize) -> io::Result<Self> {
        let lock_file = open_private(&lock_path(&path), true)?;
        let lock = Flock::lock(lock_file, FlockArg::LockExclusiveNonblock)
            .map_err(|(_, error)| io::Error::from(error))?;

        let (stored, on_disk) = match open_private(&path, false) {
            Ok(file) => {
                let limit = u64::try_from(MAX_QUEUE_BYTES * 2).unwrap_or(u64::MAX);
                let stored: StoredBuffer = serde_json::from_reader(file.take(limit))?;
                if stored
                    .envelopes
                    .iter()
                    .any(|envelope| envelope.observer_id != observer_id)
                {
                    return Err(io::Error::new(
                        ErrorKind::InvalidData,
                        "Observation buffer belongs to a different observer",
                    ));
                }
                (stored, true)
            }
            Err(error) if error.kind() == ErrorKind::NotFound => (StoredBuffer::default(), false),
            Err(error) => return Err(error),
        };
        let mut buffer = Self {
            path,
            _lock: lock,
            on_disk,
            capacity,
            bytes: 0,
            next_sequence: 0,
            pending: VecDeque::new(),
            recent: VecDeque::new(),
            network_event: None,
            outage: stored.outage,
        };
        for observation in stored.envelopes {
            buffer.enqueue(observation)?;
        }
        Ok(buffer)
    }

    /// Enqueues an immutable observation. The ring evicts oldest entries at either size limit.
    pub fn push(&mut self, observation: Envelope) -> io::Result<usize> {
        self.note(json!({
            "observedAt": observation.observed_at,
            "collectorId": observation.collector_id,
            "output": observation.output,
        }));
        let dropped = self.enqueue(observation)?;
        if self.outage.is_some() {
            self.persist()?;
        }
        Ok(dropped)
    }

    fn enqueue(&mut self, observation: Envelope) -> io::Result<usize> {
        let bytes = serde_json::to_vec(&observation)?.len();
        if bytes > MAX_QUEUE_BYTES {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                "Observation exceeds the ring capacity",
            ));
        }
        let mut dropped = 0;
        while self.pending.len() >= self.capacity
            || self.bytes.saturating_add(bytes) > MAX_QUEUE_BYTES
        {
            if let Some(entry) = self.pending.pop_front() {
                self.bytes -= entry.bytes;
                dropped += 1;
            }
        }
        self.next_sequence += 1;
        self.bytes += bytes;
        self.pending.push_back(QueuedEnvelope {
            sequence: self.next_sequence,
            bytes,
            observation,
        });
        Ok(dropped)
    }

    fn note(&mut self, entry: Value) {
        if serde_json::to_vec(&entry).is_ok_and(|bytes| bytes.len() <= MAX_SNAPSHOT_ENTRY_BYTES) {
            if self.recent.len() == MAX_RECENT {
                self.recent.pop_front();
            }
            self.recent.push_back(entry);
        }
    }

    /// Refreshes the local diagnostic context without opening an outage.
    pub fn note_network_change(&mut self, event: Value) {
        self.network_event = Some(event);
    }

    /// Opens an outage on the first failed upload and freezes the local evidence.
    pub fn record_upload_failure(&mut self, reason: &'static str) -> io::Result<()> {
        if self.outage.is_none() {
            self.outage = Some(Outage {
                started_at: now(),
                recovered_at: None,
                frozen_snapshot: json!({
                    "reason": reason,
                    "networkEvent": self.network_event,
                    "recent": self.recent,
                }),
            });
        }
        self.persist()
    }

    /// Selects a bounded head chunk. The cursor advances only after the center acknowledges it.
    pub fn upload(&self) -> Option<Upload> {
        let mut count: usize = 0;
        let mut bytes: usize = 0;
        for entry in &self.pending {
            if count > 0
                && (count >= MAX_UPLOAD_ENVELOPES
                    || bytes.saturating_add(entry.bytes) > MAX_UPLOAD_BYTES)
            {
                break;
            }
            count += 1;
            bytes = bytes.saturating_add(entry.bytes);
        }
        let through = count
            .checked_sub(1)
            .and_then(|index| self.pending.get(index))
            .map(|entry| entry.sequence);
        let drained = through == self.pending.back().map(|entry| entry.sequence);
        // Report recovery only once its buffered history is fully acknowledged, so a chunked
        // drain keeps the persisted outage (and its remaining envelopes) until the tail arrives.
        let recovery = self
            .outage
            .as_ref()
            .filter(|report| report.recovered_at.is_some() && drained);
        if through.is_none() && recovery.is_none() {
            return None;
        }
        let single = self.pending.len() == 1 && self.outage.is_none();
        let payload = if single {
            let entry = self.pending.front()?;
            json!(entry.observation)
        } else {
            let envelopes: Vec<_> = self
                .pending
                .iter()
                .take(count)
                .map(|entry| &entry.observation)
                .collect();
            recovery.map_or_else(
                || json!({ "envelopes": envelopes }),
                |report| json!({ "envelopes": envelopes, "disconnectionRecord": report }),
            )
        };
        Some(Upload {
            payload,
            through,
            includes_recovery: recovery.is_some(),
            outage_started_at: self.outage.as_ref().map(|report| report.started_at),
        })
    }

    /// Cheap readiness probe used before the micro-batch window without serializing a payload.
    pub fn has_upload(&self) -> bool {
        !self.pending.is_empty()
            || self
                .outage
                .as_ref()
                .is_some_and(|report| report.recovered_at.is_some())
    }

    pub fn stats(&self) -> BufferStats {
        BufferStats {
            count: self.pending.len(),
            bytes: self.bytes,
            capacity: self.capacity,
        }
    }

    /// Removes only observations included in the acknowledged request.
    pub fn confirm(&mut self, upload: &Upload) -> io::Result<()> {
        if let Some(through) = upload.through {
            while self
                .pending
                .front()
                .is_some_and(|entry| entry.sequence <= through)
            {
                if let Some(entry) = self.pending.pop_front() {
                    self.bytes -= entry.bytes;
                }
            }
        }
        if upload.includes_recovery {
            self.outage = None;
        } else if let Some(report) = &mut self.outage
            && report.recovered_at.is_none()
            && upload.outage_started_at == Some(report.started_at)
        {
            report.recovered_at = Some(now().max(report.started_at));
        }
        self.persist()
    }

    fn persist(&mut self) -> io::Result<()> {
        if self.outage.is_none() {
            if self.on_disk {
                match std::fs::remove_file(&self.path) {
                    Ok(()) => (),
                    Err(error) if error.kind() == ErrorKind::NotFound => (),
                    Err(error) => return Err(error),
                }
                self.on_disk = false;
            }
            return Ok(());
        }
        let parent = self
            .path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
        let envelopes: Vec<_> = self
            .pending
            .iter()
            .map(|entry| &entry.observation)
            .collect();
        serde_json::to_writer(
            temporary.as_file_mut(),
            &json!({
                "envelopes": envelopes,
                "outage": self.outage,
            }),
        )?;
        temporary.persist(&self.path)?;
        self.on_disk = true;
        Ok(())
    }
}

fn open_private(path: &Path, create: bool) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(create)
        .create(create)
        .mode(0o600)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.uid() != nix::unistd::geteuid().as_raw()
        || metadata.mode() & 0o077 != 0
    {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "Expected a private regular file owned by the agent",
        ));
    }
    Ok(file)
}

pub fn now() -> i64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    i64::try_from(millis).unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_disconnection_ring_preserves_the_newest_envelopes_across_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("buffer.json");
        let mut buffer = Buffer::open(path.clone(), "device", 2).unwrap();
        buffer.record_upload_failure("offline").unwrap();
        for (id, observed_at, evicted) in [("a", 100, 0), ("b", 200, 0), ("c", 300, 1)] {
            assert_eq!(
                buffer
                    .push(Envelope {
                        observer_id: "device".to_owned(),
                        id: id.to_owned(),
                        collector_id: "builtin:system".to_owned(),
                        collector_version: "1".to_owned(),
                        observed_at,
                        lease_ms: 1000,
                        output: json!({}),
                    })
                    .unwrap(),
                evicted
            );
        }
        drop(buffer);
        let buffer = Buffer::open(path, "device", 2).unwrap();
        let payload = buffer.upload().unwrap().payload;
        let retained: Vec<_> = payload["envelopes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|envelope| {
                (
                    envelope["envelopeId"].as_str().unwrap(),
                    envelope["observedAt"].as_i64().unwrap(),
                )
            })
            .collect();
        assert_eq!(retained, [("b", 200), ("c", 300)]);
    }

    #[test]
    fn persisted_observations_preserve_fractional_metric_values() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("buffer.json");
        let mut buffer = Buffer::open(path.clone(), "device", 1).unwrap();
        buffer
            .push(Envelope {
                observer_id: "device".to_owned(),
                id: "pending".to_owned(),
                collector_id: "builtin:system".to_owned(),
                collector_version: "1".to_owned(),
                observed_at: now(),
                lease_ms: 1000,
                output: json!({
                    "metrics": [{
                        "key": "edge.collector.duration_ms",
                        "kind": "gauge",
                        "unit": "ms",
                        "value": 0.465_767_999_999_999_96,
                    }],
                }),
            })
            .unwrap();
        buffer.record_upload_failure("upload_timeout").unwrap();
        let expected = buffer.upload().unwrap().payload;
        drop(buffer);
        let reopened = Buffer::open(path, "device", 1).unwrap();
        assert_eq!(reopened.upload().unwrap().payload, expected);
    }

    #[test]
    fn recovery_uses_the_snapshot_at_the_first_failure_and_follows_the_backlog() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("buffer.json");
        let mut buffer = Buffer::open(path, "device", MAX_UPLOAD_ENVELOPES + 1).unwrap();
        let first_event = json!({ "kind": "carrier", "interface": "eth0", "carrierUp": false });
        buffer.note_network_change(first_event.clone());
        assert!(!buffer.has_upload());
        buffer.record_upload_failure("upload_timeout").unwrap();

        buffer.note_network_change(
            json!({ "kind": "carrier", "interface": "eth0", "carrierUp": true }),
        );
        buffer.record_upload_failure("upload_unreachable").unwrap();
        for id in 0..=MAX_UPLOAD_ENVELOPES {
            buffer
                .push(Envelope {
                    observer_id: "device".to_owned(),
                    id: id.to_string(),
                    collector_id: "sample".to_owned(),
                    collector_version: "1".to_owned(),
                    observed_at: now(),
                    lease_ms: 1000,
                    output: json!({}),
                })
                .unwrap();
        }

        let head = buffer.upload().unwrap();
        assert_eq!(
            head.payload["envelopes"].as_array().unwrap().len(),
            MAX_UPLOAD_ENVELOPES
        );
        assert_eq!(head.payload["disconnectionRecord"], Value::Null);
        buffer.confirm(&head).unwrap();
        let tail = buffer.upload().unwrap();
        let report = &tail.payload["disconnectionRecord"];
        assert_eq!(tail.payload["envelopes"].as_array().unwrap().len(), 1);
        assert_eq!(report["frozenSnapshot"]["reason"], "upload_timeout");
        assert_eq!(report["frozenSnapshot"]["networkEvent"], first_event);
        assert_eq!(
            buffer.upload().unwrap().payload["disconnectionRecord"],
            *report
        );
        buffer.confirm(&tail).unwrap();
        assert!(!buffer.has_upload());
    }

    #[test]
    fn upload_drains_bounded_head_chunks_only_after_confirmation() {
        let directory = tempfile::tempdir().unwrap();
        let mut buffer = Buffer::open(directory.path().join("buffer.json"), "device", 150).unwrap();
        for id in 0..150 {
            buffer
                .push(Envelope {
                    observer_id: "device".to_owned(),
                    id: format!("envelope-{id}"),
                    collector_id: "sample".to_owned(),
                    collector_version: "1".to_owned(),
                    observed_at: i64::from(id),
                    lease_ms: 3000,
                    output: json!({ "attributes": { "sample.body": "x".repeat(5000) } }),
                })
                .unwrap();
        }

        let mut confirmed = 0;
        while let Some(upload) = buffer.upload() {
            let envelopes = upload.payload["envelopes"].as_array().unwrap();
            let bytes: usize = envelopes
                .iter()
                .map(|envelope| serde_json::to_vec(envelope).unwrap().len())
                .sum();
            assert!(envelopes.len() <= MAX_UPLOAD_ENVELOPES);
            assert!(bytes <= MAX_UPLOAD_BYTES);
            // Retrying before the center acknowledges the chunk must repeat the same head.
            assert_eq!(
                buffer.upload().unwrap().payload["envelopes"][0]["envelopeId"],
                envelopes[0]["envelopeId"]
            );
            let remaining = buffer.stats().count;
            confirmed += envelopes.len();
            buffer.confirm(&upload).unwrap();
            assert_eq!(buffer.stats().count, remaining - envelopes.len());
        }
        assert_eq!(confirmed, 150);
        assert_eq!(buffer.stats().count, 0);
    }
}
