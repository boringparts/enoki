#![expect(
    clippy::future_not_send,
    reason = "QuickJS collectors run on the current-thread edge runtime"
)]

mod exec;
mod fs;
mod host;
mod net;

use std::cell::Cell;
use std::fs::{Metadata, OpenOptions};
use std::future::{Future, poll_fn};
use std::io::{self, Read as _};
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Component, Path, PathBuf};
use std::pin::pin;
use std::rc::Rc;
use std::task::Poll;
use std::time::{Duration, SystemTime};

use ring::digest::{SHA256, digest};
use rquickjs::{
    AsyncContext, AsyncRuntime, CatchResultExt as _, Ctx, Exception, Function, Module, Object,
    Persistent, Promise, Value as JsValue,
};
use serde::Deserialize;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::time::{Instant, sleep};

use crate::collector::{Collection, CollectionContext, Collector};

use self::host::Host;
pub use self::host::Limits;

pub const TYPES: &str = include_str!("types.d.ts");
const MAX_SCRIPT_BYTES: usize = 256 * 1024;
const HEAP_BYTES: usize = 8 * 1024 * 1024;
/// `QuickJS` polls the interrupt handler every 10,000 interpreter counters. Counting poll
/// callbacks rather than wall-clock time keeps a synchronous collector's failure deterministic
/// on slow hosts; asynchronous I/O remains bounded by the collector timeout.
const STEP_INTERRUPT_INTERVAL: u64 = 10_000;
/// Room for bulk computation while still stopping a non-terminating loop within a short slice.
const STEP_BUDGET: u64 = 1_000 * STEP_INTERRUPT_INTERVAL;
const STEP_BUDGET_CALLS: u64 = STEP_BUDGET / STEP_INTERRUPT_INTERVAL;

/// Registers one local JavaScript module and the filesystem and process capabilities it receives.
/// Paths for scripts and read roots are relative to the edge config directory by default.
#[derive(Clone, Eq, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registration {
    pub id: String,
    path: PathBuf,
    #[serde(default = "default_timeout")]
    timeout_ms: u64,
    /// Optional cadence override so a slow collector cannot delay the others.
    #[serde(default)]
    pub interval_ms: Option<u64>,
    #[serde(default)]
    config: serde_json::Map<String, Value>,
    #[serde(default)]
    read_roots: Vec<PathBuf>,
    #[serde(default)]
    allow_exec: Vec<PathBuf>,
    #[serde(skip)]
    directory: PathBuf,
}

impl Registration {
    pub fn resolve(&mut self, directory: &Path) -> Result<(), &'static str> {
        if !valid_id(&self.id) {
            return Err(
                "Expected a collector ID of lower-case letters, digits, '_' or '-' starting with a letter",
            );
        }
        if self
            .path
            .extension()
            .is_none_or(|extension| extension != "js")
            || self
                .path
                .components()
                .any(|component| component == Component::ParentDir)
        {
            return Err("Expected a path to a .js collector file");
        }
        if !(1..=60_000).contains(&self.timeout_ms) {
            return Err("Expected a collector timeout between 1 and 60000 ms");
        }
        if self
            .interval_ms
            .is_some_and(|interval| !(1..=86_400_000).contains(&interval))
        {
            return Err("Expected a collector interval between 1 ms and 24 hours");
        }
        directory.clone_into(&mut self.directory);
        self.path = directory.join(&self.path);
        for root in &mut self.read_roots {
            if root.as_os_str().is_empty()
                || root.components().any(|part| part == Component::ParentDir)
            {
                return Err("Expected read_roots without parent directory components");
            }
            *root = directory.join(&root);
        }
        if self.allow_exec.iter().any(|binary| {
            !binary.is_absolute()
                || binary.file_name().is_none()
                || binary.components().any(|part| part == Component::ParentDir)
        }) {
            return Err("Expected absolute allow_exec paths without parent directory components");
        }
        Ok(())
    }

    /// Collector cadence: its optional override or the edge-wide default.
    pub fn interval(&self, default: Duration) -> Duration {
        self.interval_ms.map_or(default, Duration::from_millis)
    }
}

fn valid_id(value: &str) -> bool {
    value.len() <= 64
        && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

const fn default_timeout() -> u64 {
    5_000
}

pub struct Script {
    registration: Registration,
    observer_id: String,
    version: String,
    cached: Option<(Stamp, Sandbox)>,
    host: Host,
    budget: Rc<ExecutionBudget>,
    /// Timestamp of the last validated observation from this collector.
    pub last_run_at: Option<i64>,
    last_steps: u64,
}

impl Script {
    /// Each script owns its host limits so one collector's slow operations cannot starve another.
    pub fn new(registration: Registration, observer_id: String) -> Self {
        let host = Host::new(&registration, Limits::default());
        Self {
            registration,
            observer_id,
            host,
            budget: ExecutionBudget::new(),
            cached: None,
            version: "unavailable".to_owned(),
            last_run_at: None,
            last_steps: 0,
        }
    }

    /// Cumulative interpreter steps consumed by the last collector invocation.
    pub const fn last_steps(&self) -> u64 {
        self.last_steps
    }

    pub async fn check(&mut self) -> Result<(), String> {
        self.budget.begin(self.timeout());
        let result = self.reload().await;
        self.last_steps = self.budget.steps();
        result
    }

    const fn timeout(&self) -> Duration {
        Duration::from_millis(self.registration.timeout_ms)
    }

    async fn reload(&mut self) -> Result<(), String> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(nix::libc::O_NONBLOCK | nix::libc::O_NOCTTY)
            .open(&self.registration.path)
            .map_err(|error| format!("Cannot open collector script: {:?}", error.kind()))?;
        let stamp = Stamp::read(&file.metadata().map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?;
        if self
            .cached
            .as_ref()
            .is_some_and(|(previous, _)| *previous == stamp)
        {
            return Ok(());
        }
        self.cached = None;
        let mut source = Vec::new();
        file.take(u64::try_from(MAX_SCRIPT_BYTES + 1).unwrap_or(u64::MAX))
            .read_to_end(&mut source)
            .map_err(|error| format!("Cannot read collector script: {:?}", error.kind()))?;
        if source.len() > MAX_SCRIPT_BYTES {
            return Err("Collector script exceeds 256 KiB".to_owned());
        }
        self.version = format!("{:x}", Digest(digest(&SHA256, &source)));
        let sandbox = Sandbox::compile(source, Rc::clone(&self.budget)).await?;
        self.cached = Some((stamp, sandbox));
        Ok(())
    }

    async fn run(&mut self, observed_at: i64) -> Result<Value, String> {
        self.last_steps = 0;
        self.budget.begin(self.timeout());
        let result = self.run_current(observed_at).await;
        // Steps survive compile, collect, and idle failures alike.
        self.last_steps = self.budget.steps();
        result
    }

    async fn run_current(&mut self, observed_at: i64) -> Result<Value, String> {
        let host = self.host.clone();
        self.reload().await?;
        let Some((_, sandbox)) = &mut self.cached else {
            return Err("Collector script is unavailable".to_owned());
        };
        let data = json!({
            "now": timestamp(observed_at)?,
            "meta": {
                "observerId": self.observer_id,
                "collectorId": self.registration.id,
                "collectorVersion": self.version,
                "lastRunAt": self.last_run_at.map(timestamp).transpose()?,
            },
            "config": self.registration.config,
        });
        let output = sandbox.collect(data, host).await;
        if output.is_err() {
            // A timed-out or rejected promise can still own pending jobs in its runtime.
            self.cached = None;
        }
        output
    }
}

impl Collector for Script {
    fn id(&self) -> &str {
        &self.registration.id
    }

    fn version(&self) -> &str {
        &self.version
    }

    fn collect<'a>(&'a mut self, context: &'a CollectionContext) -> Collection<'a> {
        Box::pin(async move {
            self.run(context.observed_at)
                .await
                .map(Some)
                .map_err(Into::into)
        })
    }
}

#[derive(PartialEq)]
struct Stamp {
    modified: SystemTime,
    size: u64,
}

impl Stamp {
    fn read(metadata: &Metadata) -> io::Result<Self> {
        if !metadata.is_file() {
            return Err(io::Error::other("Collector source must be a regular file"));
        }
        Ok(Self {
            modified: metadata.modified()?,
            size: metadata.len(),
        })
    }
}

struct Digest(ring::digest::Digest);

impl std::fmt::LowerHex for Digest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for byte in self.0.as_ref() {
            write!(formatter, "{byte:02x}")?;
        }
        Ok(())
    }
}

fn timestamp(milliseconds: i64) -> Result<String, String> {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(milliseconds) * 1_000_000)
        .map_err(|error| error.to_string())?
        .format(&Rfc3339)
        .map_err(|error| error.to_string())
}

struct Sandbox {
    // Persistent JavaScript values must be dropped while their runtime is still alive.
    collect: Persistent<Function<'static>>,
    object_prototype: Persistent<Object<'static>>,
    make_context: Persistent<Function<'static>>,
    context: AsyncContext,
    budget: Rc<ExecutionBudget>,
    runtime: AsyncRuntime,
}

impl Sandbox {
    async fn compile(source: Vec<u8>, budget: Rc<ExecutionBudget>) -> Result<Self, String> {
        let runtime = AsyncRuntime::new().map_err(|error| error.to_string())?;
        runtime.set_memory_limit(HEAP_BYTES).await;
        runtime.set_max_stack_size(256 * 1024).await;
        let interrupt = Rc::clone(&budget);
        runtime
            .set_interrupt_handler(Some(Box::new(move || interrupt.poll())))
            .await;
        let context = AsyncContext::full(&runtime)
            .await
            .map_err(|error| error.to_string())?;

        let compile = context.async_with(async |ctx| {
            let result = async {
                let async_prototype: Object =
                    ctx.eval("Object.getPrototypeOf(async function () {})")?;
                let object_prototype: Object = ctx.eval("Object.prototype")?;
                let make_context: Function = ctx.eval(include_str!("context.js"))?;
                let (module, evaluated) =
                    Module::declare(ctx.clone(), "collector.js", source)?.eval()?;
                evaluated.into_future::<()>().await?;
                let namespace = module.namespace()?;
                let Some(function) = namespace.get::<_, JsValue>("collect")?.into_function() else {
                    return Err(Exception::throw_type(
                        &ctx,
                        "Expected an exported async collect(ctx) function",
                    ));
                };
                if function.get_prototype().as_ref() != Some(&async_prototype) {
                    return Err(Exception::throw_type(
                        &ctx,
                        "Expected an exported async collect(ctx) function",
                    ));
                }
                Ok((
                    Persistent::save(&ctx, function),
                    Persistent::save(&ctx, object_prototype),
                    Persistent::save(&ctx, make_context),
                ))
            }
            .await;
            js_result(&ctx, result)
        });
        let (collect, object_prototype, make_context) = budget
            .run_async(compile)
            .await?
            .map_err(|error| error.to_string())??;
        Ok(Self {
            collect,
            object_prototype,
            make_context,
            context,
            budget,
            runtime,
        })
    }

    async fn collect(&self, data: Value, host: Host) -> Result<Value, String> {
        let collect = self.context.async_with(async |ctx| {
            let result = async {
                let collect = self.collect.clone().restore(&ctx)?;
                let input = ctx.json_parse(data.to_string())?;
                let request = Function::new(
                    ctx.clone(),
                    rquickjs::prelude::Async(move |request: String| {
                        let host = host.clone();
                        async move { host.respond(&request).await }
                    }),
                )?;
                let make_context = self.make_context.clone().restore(&ctx)?;
                let input: Object = make_context.call((request, input))?;
                let promise: Promise = collect.call((input,))?;
                let output: JsValue = promise.into_future().await?;
                let mut budget = 1024 * 1024;
                convert_output(
                    &ctx,
                    &output,
                    &self.object_prototype.clone().restore(&ctx)?,
                    &mut budget,
                    0,
                )
            }
            .await;
            js_result(&ctx, result)
        });
        let output = self
            .budget
            .run_async(collect)
            .await?
            .map_err(|error| error.to_string())??;
        // Drain host jobs within the same cumulative step budget and async timeout.
        self.budget
            .run_async(self.runtime.idle())
            .await?
            .map_err(|error| error.to_string())?;
        Ok(output)
    }
}

fn js_result<T>(ctx: &Ctx<'_>, result: rquickjs::Result<T>) -> Result<T, String> {
    result.catch(ctx).map_err(|error| error.to_string())
}

struct ExecutionBudget {
    /// Remaining interrupt callbacks; `QuickJS` invokes the handler after its counter expires.
    remaining: Cell<u64>,
    exhausted: Cell<bool>,
    /// Cumulative asynchronous wait budget shared across reload/compile, collect, and idle.
    remaining_wait: Cell<Duration>,
}

impl ExecutionBudget {
    fn new() -> Rc<Self> {
        Rc::new(Self {
            remaining: Cell::new(STEP_BUDGET_CALLS),
            exhausted: Cell::new(false),
            remaining_wait: Cell::new(Duration::ZERO),
        })
    }

    fn poll(&self) -> bool {
        if self.exhausted.get() {
            return true;
        }
        let remaining = self.remaining.get();
        if remaining == 0 {
            self.exhausted.set(true);
            return true;
        }
        self.remaining.set(remaining - 1);
        false
    }

    fn begin(&self, timeout: Duration) {
        self.remaining.set(STEP_BUDGET_CALLS);
        self.exhausted.set(false);
        self.remaining_wait.set(timeout);
    }

    const fn steps(&self) -> u64 {
        (STEP_BUDGET_CALLS - self.remaining.get()) * STEP_INTERRUPT_INTERVAL
    }

    /// Runs one phase of a collector invocation against the shared `remaining_wait` budget.
    /// Elapsed wall time is deducted only across `Poll::Pending` yields so pure synchronous
    /// work within the step budget is never killed by `timeout_ms`.
    async fn run_async<T>(&self, future: impl Future<Output = T>) -> Result<T, String> {
        let mut future = pin!(future);
        let mut timer = pin!(sleep(Duration::ZERO));
        let mut pending_since: Option<Instant> = None;
        let result = poll_fn(|context| {
            if let Some(since) = pending_since.take() {
                self.remaining_wait
                    .set(self.remaining_wait.get().saturating_sub(since.elapsed()));
            }
            match future.as_mut().poll(context) {
                // A Ready poll may represent long synchronous work; never fail it for wall time.
                Poll::Ready(value) => Poll::Ready(Ok(value)),
                Poll::Pending => {
                    let remaining = self.remaining_wait.get();
                    if remaining.is_zero() {
                        return Poll::Ready(Err("Collector timed out".to_owned()));
                    }
                    let now = Instant::now();
                    pending_since = Some(now);
                    timer.as_mut().reset(now + remaining);
                    match timer.as_mut().poll(context) {
                        Poll::Ready(()) => {
                            self.remaining_wait.set(Duration::ZERO);
                            Poll::Ready(Err("Collector timed out".to_owned()))
                        }
                        Poll::Pending => Poll::Pending,
                    }
                }
            }
        })
        .await;
        if self.exhausted.get() {
            return Err("Collector exceeded its execution step budget".to_owned());
        }
        result
    }
}

/// Convert the returned value without JSON.stringify's coercion of non-finite numbers to null,
/// or calls to script-defined toJSON methods which could hide invalid fields.
fn convert_output<'js>(
    ctx: &Ctx<'js>,
    value: &JsValue<'js>,
    prototype: &Object<'js>,
    budget: &mut usize,
    depth: usize,
) -> rquickjs::Result<Value> {
    if depth > 32 {
        return Err(Exception::throw_type(
            ctx,
            "Collector output is too deeply nested",
        ));
    }
    consume_output(ctx, budget, 1)?;
    if value.is_null() {
        return Ok(Value::Null);
    }
    if let Some(number) = value.as_int() {
        return Ok(Value::from(number));
    }
    if let Some(number) = value.as_number() {
        return serde_json::Number::from_f64(number)
            .map(Value::Number)
            .ok_or_else(|| Exception::throw_type(ctx, "Collector output numbers must be finite"));
    }
    if let Some(text) = value.as_string() {
        let text = text.to_string()?;
        consume_output(ctx, budget, text.len())?;
        return Ok(Value::String(text));
    }
    if let Some(boolean) = value.as_bool() {
        return Ok(Value::Bool(boolean));
    }
    if let Some(array) = value.as_array() {
        let entries = array
            .iter::<JsValue>()
            .map(|item| convert_output(ctx, &item?, prototype, budget, depth + 1))
            .collect::<rquickjs::Result<_>>()?;
        return Ok(Value::Array(entries));
    }
    if let Some(object) = value.as_object()
        && object
            .get_prototype()
            .is_none_or(|actual| actual == *prototype)
    {
        let mut entries = serde_json::Map::new();
        for item in object.props::<String, JsValue>() {
            let (key, item) = item?;
            if !item.is_undefined() {
                consume_output(ctx, budget, key.len())?;
                entries.insert(
                    key,
                    convert_output(ctx, &item, prototype, budget, depth + 1)?,
                );
            }
        }
        return Ok(Value::Object(entries));
    }
    Err(Exception::throw_type(
        ctx,
        "Expected a JSON collector output",
    ))
}

fn consume_output(ctx: &Ctx<'_>, budget: &mut usize, bytes: usize) -> rquickjs::Result<()> {
    *budget = budget
        .checked_sub(bytes)
        .ok_or_else(|| Exception::throw_type(ctx, "Collector output is too large"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::future::poll_fn;
    use std::task::Poll;
    use std::time::Duration;

    use tokio::time::sleep;

    use super::ExecutionBudget;

    #[tokio::test(flavor = "current_thread")]
    async fn execution_budget_shares_async_wait_across_phases_and_ignores_sync_work() {
        let budget = ExecutionBudget::new();
        budget.begin(Duration::from_millis(80));

        let first = budget
            .run_async(async {
                sleep(Duration::from_millis(55)).await;
                1_u8
            })
            .await;
        assert_eq!(first, Ok(1));

        let sync_only = budget
            .run_async(poll_fn(|_| {
                std::thread::sleep(Duration::from_millis(120));
                Poll::Ready(2_u8)
            }))
            .await;
        assert_eq!(sync_only, Ok(2));

        let third = budget
            .run_async(sleep(Duration::from_millis(55)))
            .await
            .expect_err("remaining wait budget should be exhausted across phases");
        assert_eq!(third, "Collector timed out");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn execution_budget_times_out_across_multiple_short_async_waits() {
        let budget = ExecutionBudget::new();
        budget.begin(Duration::from_millis(60));

        let error = budget
            .run_async(async {
                for _ in 0..6 {
                    sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .expect_err("cumulative short async waits should time out");
        assert_eq!(error, "Collector timed out");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn execution_budget_times_out_when_pending_resume_crosses_budget() {
        let budget = ExecutionBudget::new();
        budget.begin(Duration::from_millis(25));

        let mut step = 0_u8;
        let error = budget
            .run_async(poll_fn(|_| -> Poll<()> {
                if step == 0 {
                    step = 1;
                    return Poll::Pending;
                }
                // Advancing the step counter inside a callback must not clear an expired wait.
                let _ = budget.poll();
                Poll::Pending
            }))
            .await
            .expect_err("pending return after budget exhaustion must time out");
        assert_eq!(error, "Collector timed out");
    }
}
