import { createHash } from "node:crypto";

import type { LensBlockKind, LensScope } from "@enoki/core";
import type { CenterDatabase, LensActivation } from "@enoki/db";
import { compileRuleWorkspace, createRuleSdk } from "@enoki/engine";

const sources = new Map(
  Object.entries({
    "lenses/system-disk.ts": `import type { LensDefinition } from "@enoki/sdk";

export default {
  scope: "node",
  kind: "meter",
  id: "disk",
  title: "根分区",
  project(ctx) {
    const { self } = ctx;
    const diskTotal = self.metric("sys.disk_total_bytes");
    const diskUsed = self.metric("sys.disk_used_bytes");
    const diskAvailable = self.metric("sys.disk_avail_bytes");
    if (
      diskTotal === undefined ||
      diskUsed === undefined ||
      diskAvailable === undefined
    ) {
      if (self.onlineState === "unmanaged" && self.listMetrics("sys.").length === 0)
        return ctx.notApplicable();
      return ctx.insufficient(
        diskUsed !== undefined && diskTotal !== undefined
          ? { current: diskUsed, max: diskTotal, unit: ctx.units.bytes }
          : undefined,
      );
    }
    // Filesystem blocks reserved for the system are neither used nor available to normal users.
    return ctx.meter({
      current: diskUsed,
      max: diskTotal,
      unit: ctx.units.bytes,
      ...(diskTotal > 0
        ? { detail: Math.round((diskAvailable / diskTotal) * 100) + "% 可用" }
        : {}),
    });
  },
} satisfies LensDefinition;
`,
    "lenses/system-memory.ts": `import type { LensDefinition } from "@enoki/sdk";

export default {
  scope: "node",
  kind: "meter",
  id: "memory",
  title: "内存",
  project(ctx) {
    const { self } = ctx;
    const memoryTotal = self.metric("sys.mem_total_bytes");
    const memoryAvailable = self.metric("sys.mem_avail_bytes");
    if (memoryTotal === undefined || memoryAvailable === undefined) {
      if (self.onlineState === "unmanaged" && self.listMetrics("sys.").length === 0)
        return ctx.notApplicable();
      return ctx.insufficient();
    }
    const used = Math.max(0, memoryTotal - memoryAvailable);
    return ctx.meter({
      current: used,
      max: memoryTotal,
      unit: ctx.units.bytes,
    });
  },
} satisfies LensDefinition;
`,
    "lenses/system-load.ts": `import type { LensDefinition } from "@enoki/sdk";

export default {
  scope: "node",
  kind: "stat",
  id: "load",
  title: "负载",
  project(ctx) {
    const { self } = ctx;
    const load = self.metric("sys.load_1m");
    if (load === undefined) {
      if (self.onlineState === "unmanaged" && self.listMetrics("sys.").length === 0)
        return ctx.notApplicable();
      return ctx.insufficient();
    }
    return ctx.stat({ value: load.toFixed(2), subtitle: "1 分钟" });
  },
} satisfies LensDefinition;
`,
    "lenses/system-uptime.ts": `import type { LensDefinition } from "@enoki/sdk";

export default {
  scope: "node",
  kind: "stat",
  id: "uptime",
  title: "运行时长",
  project(ctx) {
    const { self } = ctx;
    const uptime = self.metric("sys.uptime_seconds");
    if (uptime === undefined) {
      if (self.onlineState === "unmanaged" && self.listMetrics("sys.").length === 0)
        return ctx.notApplicable();
      return ctx.insufficient();
    }
    const value =
      uptime >= 86_400
        ? Math.floor(uptime / 86_400) + " 天"
        : uptime >= 3600
          ? Math.floor(uptime / 3600) + " 小时"
          : Math.floor(uptime / 60) + " 分钟";
    return ctx.stat({ value });
  },
} satisfies LensDefinition;
`,
    "lenses/network.ts": `import type { LensDefinition } from "@enoki/sdk";

export default {
  scope: "node",
  kind: "series",
  id: "interfaces",
  title: "网卡吞吐",
  project(ctx) {
    const keys = new Set<string>();
    const interfaces = new Set<string>();
    for (const { key, kind } of ctx.self.listMetrics("net.")) {
      if (kind !== "counter") continue;
      keys.add(key);
      const device = /^net\\.(.+)\\.(?:rx|tx)_bytes$/u.exec(key)?.[1];
      if (device !== undefined) interfaces.add(device);
    }
    if (interfaces.size === 0) return ctx.notApplicable();
    const nonLoopback = [...interfaces].filter((device) => device !== "lo");
    const selected = (nonLoopback.length > 0 ? nonLoopback : [...interfaces]).sort();
    const lines: Array<{
      label: string;
      node: typeof ctx.self.id;
      metricKey: string;
      transform: "rate";
      scale: number;
      direction: "in" | "out";
    }> = [];
    for (const device of selected) {
      if (keys.has("net." + device + ".rx_bytes")) {
        lines.push({
          label: device + " 接收",
          node: ctx.self.id,
          metricKey: "net." + device + ".rx_bytes",
          transform: "rate",
          scale: 8,
          direction: "in",
        });
      }
      if (keys.has("net." + device + ".tx_bytes")) {
        lines.push({
          label: device + " 发送",
          node: ctx.self.id,
          metricKey: "net." + device + ".tx_bytes",
          transform: "rate",
          scale: 8,
          direction: "out",
        });
      }
    }
    return ctx.series({
      unit: ctx.units.bitsPerSec,
      relation: "bidirectional",
      lines,
    });
  },
} satisfies LensDefinition;
`,
    "lenses/billing-traffic.ts": `import type { LensDefinition } from "@enoki/sdk";

export default {
  scope: "node",
  kind: "meter",
  id: "traffic",
  title: "月度流量",
  project(ctx) {
    const { self } = ctx;
    const quota = self.attr("billing.quota_bytes");
    const reset = self.attr("billing.reset_day");
    if (typeof quota !== "number" || quota < 0 || typeof reset !== "number")
      return ctx.notApplicable();
    const keys = new Set(
      self
        .listMetrics("net.")
        .filter((metric) => metric.kind === "counter")
        .map(({ key }) => key),
    );
    const interfaces = [...keys].flatMap((key) => {
      const device = /^net\\.(.+)\\.rx_bytes$/u.exec(key)?.[1];
      return device && device !== "lo" && keys.has("net." + device + ".tx_bytes")
        ? [device]
        : [];
    });
    // An explicit billing interface prevents counting the same traffic on tunnels and bridges.
    const configured = self.attr("billing.traffic_interface");
    const device =
      typeof configured === "string"
        ? configured
        : interfaces.length === 1
          ? interfaces[0]
          : undefined;
    const prefix =
      device !== undefined
        ? "net." + device + "."
        : keys.has("net.rx_bytes") && keys.has("net.tx_bytes")
          ? "net."
          : undefined;
    if (prefix === undefined)
      return ctx.insufficient({ max: quota, unit: ctx.units.bytes });
    const traffic = self.counterDelta(
      [prefix + "rx_bytes", prefix + "tx_bytes"],
      { monthlyResetDayAttr: "billing.reset_day" },
    );
    if (traffic === undefined)
      return ctx.insufficient({ max: quota, unit: ctx.units.bytes });
    return ctx.meter({
      current: traffic,
      max: quota,
      unit: ctx.units.bytes,
    });
  },
} satisfies LensDefinition;
`,
    "lenses/billing-expiry.ts": `import type { LensDefinition } from "@enoki/sdk";

export default {
  scope: "node",
  kind: "stat",
  id: "expiry",
  title: "实例到期",
  project(ctx) {
    if (ctx.self.attr("billing.expires_at") === undefined)
      return ctx.notApplicable();
    const days = ctx.self.untilDays("billing.expires_at");
    if (days === undefined) return ctx.insufficient();
    return ctx.stat({
      value: days < 0 ? "已到期" : Math.ceil(days) + " 天",
    });
  },
} satisfies LensDefinition;
`,
  }),
);

let compiledDefaults: ReadonlyMap<string, LensActivation> | undefined;

const defaultMeta: Record<
  string,
  { scope: LensScope; blockKind: LensBlockKind; id: string; title: string }
> = {
  "lenses/system-disk.ts": {
    scope: "node",
    blockKind: "meter",
    id: "disk",
    title: "根分区",
  },
  "lenses/system-memory.ts": {
    scope: "node",
    blockKind: "meter",
    id: "memory",
    title: "内存",
  },
  "lenses/system-load.ts": {
    scope: "node",
    blockKind: "stat",
    id: "load",
    title: "负载",
  },
  "lenses/system-uptime.ts": {
    scope: "node",
    blockKind: "stat",
    id: "uptime",
    title: "运行时长",
  },
  "lenses/network.ts": {
    scope: "node",
    blockKind: "series",
    id: "interfaces",
    title: "网卡吞吐",
  },
  "lenses/billing-traffic.ts": {
    scope: "node",
    blockKind: "meter",
    id: "traffic",
    title: "月度流量",
  },
  "lenses/billing-expiry.ts": {
    scope: "node",
    blockKind: "stat",
    id: "expiry",
    title: "实例到期",
  },
};

function buildDefaultActivations(): ReadonlyMap<string, LensActivation> {
  if (compiledDefaults !== undefined) return compiledDefaults;
  const sdk = createRuleSdk({
    nodeRefs: [],
    metricKeys: [],
    attributes: new Map(),
  });
  const result = compileRuleWorkspace(sdk, sources);
  if (!result.ok) {
    throw new Error(
      `Default lens compilation failed: ${JSON.stringify(result.diagnostics)}`,
    );
  }
  const entries = new Map<string, LensActivation>();
  for (const [path, source] of sources) {
    const javascript = result.javascript.get(path)!;
    const meta = defaultMeta[path]!;
    entries.set(path, {
      path,
      source,
      javascript,
      hash: createHash("sha256").update(source).digest("hex"),
      binding: {
        kind: "lens",
        scope: meta.scope,
        blockKind: meta.blockKind,
        id: meta.id,
        title: meta.title,
        refs: {},
      },
    });
  }
  compiledDefaults = entries;
  return entries;
}

/** Installs the defaults once per empty SQLite file. Their subsequent lifetime belongs to the workspace. */
export function seedDefaultLenses(database: CenterDatabase): void {
  database.transact(() => {
    if (!database.markLensSeed(1)) return;
    if (database.readLenses().length > 0) return;
    const defaults = buildDefaultActivations();
    for (const [path, activation] of defaults) {
      database.activateLens(path, activation);
    }
  });
}
