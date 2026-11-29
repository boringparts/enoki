use std::fs;
use std::io::{self, ErrorKind};
use std::path::Path;

use nix::sys::statvfs::statvfs;

pub(super) struct SystemSample {
    pub hostname: String,
    pub cpu: CpuSample,
    pub cpu_count: usize,
    /// Unnormalized system load averages over 1, 5 and 15 minutes.
    pub load_average: [f64; 3],
    pub memory_total_bytes: u64,
    pub memory_available_bytes: u64,
    pub uptime_seconds: f64,
    pub disk: DiskSample,
}

/// Filesystem capacity in bytes.
pub(super) struct DiskSample {
    pub total: u64,
    pub used: u64,
    /// Space available to an unprivileged process.
    pub available: u64,
}

#[derive(Clone, Copy)]
pub(super) struct CpuSample {
    busy_ticks: u64,
    total_ticks: u64,
}

impl CpuSample {
    /// Returns aggregate CPU use since the previous sample when the counters yield a valid interval.
    #[expect(
        clippy::cast_precision_loss,
        reason = "The resulting percentage is a gauge"
    )]
    pub(super) fn usage_percent_since(self, previous: Self) -> Option<f64> {
        let busy = self.busy_ticks.checked_sub(previous.busy_ticks)?;
        let total = self.total_ticks.checked_sub(previous.total_ticks)?;
        (total > 0 && busy <= total).then(|| 100.0 * busy as f64 / total as f64)
    }
}

/// Samples the running system and the filesystem containing `filesystem_path`.
pub(super) fn sample(filesystem_path: &Path) -> io::Result<SystemSample> {
    let (cpu, cpu_count) = read_cpu()?;
    let [memory_total_bytes, memory_available_bytes] = read_memory()?;
    Ok(SystemSample {
        hostname: read_proc("/proc/sys/kernel/hostname")?
            .trim_end_matches('\n')
            .to_owned(),
        cpu,
        cpu_count,
        load_average: read_floats("/proc/loadavg")?,
        memory_total_bytes,
        memory_available_bytes,
        uptime_seconds: read_floats::<1>("/proc/uptime")?[0],
        disk: read_disk(filesystem_path)?,
    })
}

fn read_cpu() -> io::Result<(CpuSample, usize)> {
    let data = read_proc("/proc/stat")?;
    let invalid = || invalid_proc("/proc/stat", "aggregate CPU counters");
    let mut lines = data.lines();
    let mut fields = lines.next().ok_or_else(invalid)?.split_ascii_whitespace();
    if fields.next() != Some("cpu") {
        return Err(invalid());
    }

    // Guest and guest-nice time are already included in user and nice time.
    let ticks: Vec<u64> = fields
        .take(8)
        .map(str::parse)
        .collect::<Result<_, _>>()
        .map_err(|_| invalid())?;
    let [_, _, _, idle, iowait, ..] = ticks.as_slice() else {
        return Err(invalid());
    };
    let total_ticks = ticks
        .iter()
        .copied()
        .try_fold(0_u64, u64::checked_add)
        .ok_or_else(invalid)?;
    let busy_ticks = total_ticks - idle - iowait;
    let cpu_count = lines.take_while(|line| line.starts_with("cpu")).count();
    Ok((
        CpuSample {
            busy_ticks,
            total_ticks,
        },
        cpu_count,
    ))
}

fn read_memory() -> io::Result<[u64; 2]> {
    const PATH: &str = "/proc/meminfo";
    let data = read_proc(PATH)?;
    let bytes = |key| {
        data.lines()
            .find_map(|line| line.strip_prefix(key))
            .and_then(|value| value.trim().strip_suffix(" kB"))
            .and_then(|kilobytes| kilobytes.parse::<u64>().ok())
            .and_then(|kilobytes| kilobytes.checked_mul(1024))
            .ok_or_else(|| invalid_proc(PATH, key))
    };
    Ok([bytes("MemTotal:")?, bytes("MemAvailable:")?])
}

fn read_disk(path: &Path) -> io::Result<DiskSample> {
    let stats = statvfs(path).map_err(io::Error::from)?;
    let overflow = || io::Error::new(ErrorKind::InvalidData, "Invalid statvfs capacity");
    // Widen before multiplication so the byte count can exceed the kernel's block-count type.
    let bytes = |blocks| {
        u64::try_from(u128::from(stats.fragment_size()) * u128::from(blocks))
            .map_err(|_| overflow())
    };
    let total_blocks = stats.blocks();
    let used_blocks = total_blocks
        .checked_sub(stats.blocks_free())
        .ok_or_else(overflow)?;
    Ok(DiskSample {
        total: bytes(total_blocks)?,
        used: bytes(used_blocks)?,
        available: bytes(stats.blocks_available())?,
    })
}

fn read_floats<const N: usize>(path: &str) -> io::Result<[f64; N]> {
    let data = read_proc(path)?;
    let mut fields = data.split_ascii_whitespace();
    let mut values = [0.0; N];
    for value in &mut values {
        *value = fields
            .next()
            .and_then(|field| field.parse::<f64>().ok())
            .filter(|field| field.is_finite() && *field >= 0.0)
            .ok_or_else(|| invalid_proc(path, "numeric counters"))?;
    }
    Ok(values)
}

fn read_proc(path: &str) -> io::Result<String> {
    fs::read_to_string(path)
        .map_err(|error| io::Error::new(error.kind(), format!("{path}: {error}")))
}

fn invalid_proc(path: &str, field: &str) -> io::Error {
    io::Error::new(ErrorKind::InvalidData, format!("Invalid {field} in {path}"))
}
