import { createHash } from "node:crypto";

import type { LensBlockKind, LensScope } from "@enoki/core";
import type { CenterDatabase, LensActivation } from "@enoki/db";
import { compileRuleWorkspace, createRuleSdk } from "@enoki/engine";

const bytes = `function bytes(value: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index++;
  }
  return size.toFixed(index === 0 ? 0 : 1) + " " + units[index];
}
`;

const sources = new Map(
  Object.entries({
    "lenses/system-disk.ts": `import type { LensDefinition } from "@enoki/sdk";

${bytes}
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
          ? { current: diskUsed, max: diskTotal, unit: "bytes", displayMax: bytes(diskTotal) }
          : undefined,
      );
    }
    // Filesystem blocks reserved for the system are neither used nor available to normal users.
    return ctx.meter({
      current: diskUsed,
      max: diskTotal,
      unit: "bytes",
      displayCurrent: bytes(diskUsed) + " 已用 · " + bytes(diskAvailable) + " 可用",
      displayMax: bytes(diskTotal),
    });
  },
} satisfies LensDefinition;
`,
    "lenses/system-memory.ts": `import type { LensDefinition } from "@enoki/sdk";

${bytes}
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
      unit: "bytes",
      displayCurrent: bytes(used),
      displayMax: bytes(memoryTotal),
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

const windowSeconds = 60;

export default {
  scope: "node",
  kind: "table",
  id: "interfaces",
  title: "网卡吞吐",
  project(ctx) {
    const interfaces = new Set<string>();
    for (const { key, kind } of ctx.self.listMetrics("net.")) {
      const device = /^net\\.(.+)\\.(?:rx|tx)_bytes$/u.exec(key)?.[1];
      if (kind === "counter" && device !== undefined) interfaces.add(device);
    }
    if (interfaces.size === 0) return ctx.notApplicable();
    const columns = [
      { key: "device" as const, label: "接口" },
      { key: "rx" as const, label: "接收 (bit/s)", align: "right" as const },
      { key: "tx" as const, label: "发送 (bit/s)", align: "right" as const },
    ];
    const rows = [...interfaces].sort().flatMap((device) => {
      const rx = ctx.self.counterDelta("net." + device + ".rx_bytes", { windowSeconds });
      const tx = ctx.self.counterDelta("net." + device + ".tx_bytes", { windowSeconds });
      return rx === undefined || tx === undefined
        ? []
        : [{
            device,
            rx: Math.round((rx * 8) / windowSeconds),
            tx: Math.round((tx * 8) / windowSeconds),
          }];
    });
    if (rows.length === 0) return ctx.insufficient({ columns });
    return ctx.table({ columns, rows });
  },
} satisfies LensDefinition;
`,
    "lenses/billing-traffic.ts": `import type { LensDefinition } from "@enoki/sdk";

${bytes}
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
      return ctx.insufficient({ max: quota, unit: "bytes", displayMax: bytes(quota) });
    const traffic = self.counterDelta(
      [prefix + "rx_bytes", prefix + "tx_bytes"],
      { monthlyResetDayAttr: "billing.reset_day" },
    );
    if (traffic === undefined)
      return ctx.insufficient({ max: quota, unit: "bytes", displayMax: bytes(quota) });
    return ctx.meter({
      current: traffic,
      max: quota,
      unit: "bytes",
      displayCurrent: bytes(traffic),
      displayMax: bytes(quota),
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

// SHA-256 digests of the v1 multi-card defaults so unmodified defaults upgrade smoothly
// without restoring lenses that a user intentionally edited or deleted.
const v1Migrations = [
  {
    legacyPath: "lenses/system.ts",
    legacyHash:
      "485621e6ca967f0f7540c2c3a60e385687241818552be9f55b6819b2d4fa364e",
    replacements: [
      "lenses/system-disk.ts",
      "lenses/system-memory.ts",
      "lenses/system-load.ts",
      "lenses/system-uptime.ts",
    ],
  },
  {
    legacyPath: "lenses/network.ts",
    legacyHash:
      "cdebf737d2208f53f88716dc58fd353acaeded6d8e9067bf74cb4d6639258b91",
    replacements: ["lenses/network.ts"],
  },
  {
    legacyPath: "lenses/billing.ts",
    legacyHash:
      "d9febb6454fb99590c0a0e7f3cd1a76ff382764ea58a3a15d612b4b05af7379a",
    replacements: ["lenses/billing-traffic.ts", "lenses/billing-expiry.ts"],
  },
] as const;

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
    blockKind: "table",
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

/** Installs the defaults once per SQLite file. Their subsequent lifetime belongs to the workspace. */
export function seedDefaultLenses(database: CenterDatabase): void {
  database.transact(() => {
    const fresh = database.markLensSeed(1);
    if (!database.markLensSeed(2)) return;
    const defaults = buildDefaultActivations();
    if (fresh) {
      for (const [path, activation] of defaults) {
        database.activateLens(path, activation);
      }
      return;
    }

    const existing = new Map(
      database.readLenses().map((entry) => [entry.path, entry]),
    );
    for (const { legacyPath, legacyHash, replacements } of v1Migrations) {
      if (existing.get(legacyPath)?.hash !== legacyHash) continue;
      if (!replacements.includes(legacyPath as never)) {
        database.activateLens(legacyPath, undefined);
      }
      for (const nextPath of replacements) {
        if (nextPath === legacyPath || !existing.has(nextPath)) {
          database.activateLens(nextPath, defaults.get(nextPath));
        }
      }
    }
  });
}
