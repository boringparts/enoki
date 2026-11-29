import { createHash } from "node:crypto";

import type { CenterDatabase } from "@enoki/db";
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
    "lenses/system.ts": `import type { LensDefinition, ViewBlock } from "@enoki/sdk";

${bytes}
export default {
  scope: "node",
  project(ctx) {
    const { self } = ctx;
    const blocks: ViewBlock[] = [];
    const diskTotal = self.metric("sys.disk_total_bytes");
    const diskUsed = self.metric("sys.disk_used_bytes");
    const diskAvailable = self.metric("sys.disk_avail_bytes");
    if (diskTotal !== undefined && diskUsed !== undefined && diskAvailable !== undefined) {
      // Filesystem blocks reserved for the system are neither used nor available to normal users.
      blocks.push(ctx.meter({
        id: "disk", title: "根分区", current: diskUsed, max: diskTotal, unit: "bytes",
        displayCurrent: bytes(diskUsed) + " 已用 · " + bytes(diskAvailable) + " 可用",
        displayMax: bytes(diskTotal),
      }));
    }
    const memoryTotal = self.metric("sys.mem_total_bytes");
    const memoryAvailable = self.metric("sys.mem_avail_bytes");
    if (memoryTotal !== undefined && memoryAvailable !== undefined) {
      const used = Math.max(0, memoryTotal - memoryAvailable);
      blocks.push(ctx.meter({
        id: "memory", title: "内存", current: used, max: memoryTotal, unit: "bytes",
        displayCurrent: bytes(used), displayMax: bytes(memoryTotal),
      }));
    }
    const load = self.metric("sys.load_1m");
    if (load !== undefined)
      blocks.push(ctx.stat({ id: "load", title: "负载", value: load.toFixed(2), subtitle: "1 分钟" }));
    const uptime = self.metric("sys.uptime_seconds");
    if (uptime !== undefined) {
      const value = uptime >= 86_400 ? Math.floor(uptime / 86_400) + " 天"
        : uptime >= 3600 ? Math.floor(uptime / 3600) + " 小时"
        : Math.floor(uptime / 60) + " 分钟";
      blocks.push(ctx.stat({ id: "uptime", title: "运行时长", value }));
    }
    return blocks;
  },
} satisfies LensDefinition;
`,
    "lenses/network.ts": `import type { LensDefinition } from "@enoki/sdk";

const windowSeconds = 60;

export default {
  scope: "node",
  project(ctx) {
    const interfaces = new Set<string>();
    for (const { key, kind } of ctx.self.listMetrics("net.")) {
      const device = /^net\\.(.+)\\.(?:rx|tx)_bytes$/u.exec(key)?.[1];
      if (kind === "counter" && device !== undefined) interfaces.add(device);
    }
    const rows = [...interfaces].sort().flatMap((device) => {
      const rx = ctx.self.counterDelta("net." + device + ".rx_bytes", { windowSeconds });
      const tx = ctx.self.counterDelta("net." + device + ".tx_bytes", { windowSeconds });
      return rx === undefined || tx === undefined ? [] : [{
        device,
        rx: Math.round(rx * 8 / windowSeconds),
        tx: Math.round(tx * 8 / windowSeconds),
      }];
    });
    return rows.length === 0 ? [] : [ctx.table({
      id: "interfaces", title: "网卡吞吐",
      columns: [
        { key: "device", label: "接口" },
        { key: "rx", label: "接收 (bit/s)", align: "right" },
        { key: "tx", label: "发送 (bit/s)", align: "right" },
      ],
      rows,
    })];
  },
} satisfies LensDefinition;
`,
    "lenses/billing.ts": `import type { LensDefinition, ViewBlock } from "@enoki/sdk";

${bytes}
export default {
  scope: "node",
  project(ctx) {
    const { self } = ctx;
    const blocks: ViewBlock[] = [];
    const quota = self.attr("billing.quota_bytes");
    const reset = self.attr("billing.reset_day");
    if (typeof quota === "number" && quota >= 0 && typeof reset === "number") {
      const keys = new Set(self.listMetrics("net.").filter((metric) => metric.kind === "counter").map(({ key }) => key));
      const interfaces = [...keys].flatMap((key) => {
        const device = /^net\\.(.+)\\.rx_bytes$/u.exec(key)?.[1];
        return device && device !== "lo" && keys.has("net." + device + ".tx_bytes") ? [device] : [];
      });
      // An explicit billing interface prevents counting the same traffic on tunnels and bridges.
      const configured = self.attr("billing.traffic_interface");
      const device = typeof configured === "string" ? configured : interfaces.length === 1 ? interfaces[0] : undefined;
      const prefix = device !== undefined ? "net." + device + "." : keys.has("net.rx_bytes") && keys.has("net.tx_bytes") ? "net." : undefined;
      if (prefix !== undefined) {
        const traffic = self.counterDelta([prefix + "rx_bytes", prefix + "tx_bytes"], { monthlyResetDayAttr: "billing.reset_day" });
        if (traffic !== undefined)
          blocks.push(ctx.meter({
            id: "traffic", title: "月度流量", current: traffic, max: quota, unit: "bytes",
            displayCurrent: bytes(traffic), displayMax: bytes(quota),
          }));
      }
    }
    const days = self.untilDays("billing.expires_at");
    if (days !== undefined)
      blocks.push(ctx.stat({ id: "expiry", title: "实例到期", value: days < 0 ? "已到期" : Math.ceil(days) + " 天" }));
    return blocks;
  },
} satisfies LensDefinition;
`,
  }),
);

let compiled: ReadonlyMap<string, string> | undefined;

/** Installs the defaults once per SQLite file. Their subsequent lifetime belongs to the workspace. */
export function seedDefaultLenses(database: CenterDatabase): void {
  database.transact(() => {
    if (!database.markLensSeed(1)) return;
    if (compiled === undefined) {
      const sdk = createRuleSdk({
        nodeRefs: [],
        metricKeys: [],
        attributes: new Map(),
      });
      const result = compileRuleWorkspace(sdk, sources);
      if (!result.ok)
        throw new Error(
          `Default lens compilation failed: ${JSON.stringify(result.diagnostics)}`,
        );
      compiled = result.javascript;
    }
    for (const [path, source] of sources) {
      const javascript = compiled.get(path)!;
      database.activateLens(path, {
        path,
        source,
        javascript,
        hash: createHash("sha256").update(source).digest("hex"),
        binding: {
          kind: "lens",
          scope: "node",
          refs: {},
        },
      });
    }
  });
}
