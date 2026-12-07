import { workspacePullSchema } from "@enoki/core";

import { hybridRules, revisedHybridStandard } from "./hybrid-rules.ts";
import type { NetworkScenario } from "./network-scenarios.ts";
import type { ScenarioContext } from "./scenario-client.ts";
import { loadScenarioKnowledge } from "./scenario-knowledge.ts";

export async function pushScenarioRules(
  { url, adminToken }: Pick<ScenarioContext, "url" | "adminToken">,
  additions: Record<string, string>,
): Promise<void> {
  const headers = {
    Authorization: `Bearer ${adminToken}`,
    "Content-Type": "application/json",
  };
  const pull = await fetch(new URL("/api/workspace/pull", url), { headers });
  if (!pull.ok) {
    await pull.body?.cancel();
    throw new Error(`Workspace pull failed with HTTP ${pull.status}`);
  }
  const { state, files, sdk } = workspacePullSchema.parse(await pull.json());
  const nextFiles = { ...files, ...additions };
  if (nextFiles["notifications.ts"] !== undefined) {
    const sinkMatch = /^  export type SinkName = (.+);$/mu.exec(sdk);
    const sinkDecl = sinkMatch?.[1] ?? "";
    if (!sinkDecl.includes('"smtp"') || !sinkDecl.includes('"webhook"')) {
      delete nextFiles["notifications.ts"];
    }
  }
  const push = await fetch(new URL("/api/workspace/push", url), {
    method: "POST",
    headers,
    body: JSON.stringify({ state, files: nextFiles }),
  });
  if (!push.ok) {
    throw new Error(
      `Workspace push failed with HTTP ${push.status}: ${await push.text()}`,
    );
  }
  await push.body?.cancel();
}

function connectivity(
  name: string,
  source: string,
  key: string,
  target?: string,
  ttlSeconds = 5,
) {
  return `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: ${JSON.stringify(name)}, source: ${JSON.stringify(source)},
  ${target ? `target: { address: ${JSON.stringify(target)} },` : ""}
  ttlSeconds: ${ttlSeconds},
  evaluate(ctx) { return ctx.self.metric(${JSON.stringify(key)}) === 1 ? ctx.up() : ctx.down({ value: "disconnected" }); },
} satisfies ProbeDefinition;`;
}

const bypassRules = {
  "probes/carrier.ts": connectivity(
    "分流客户端载波",
    "Bypass client",
    "lan.stable_carrier",
  ),
  "probes/upstream.ts": connectivity(
    "分流客户端上游通路",
    "Bypass client",
    "lan.upstream_connected",
    "10.77.0.3",
  ),
  "lenses/client-routes.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "table",
  id: "routes",
  title: "客户端默认网关",
  project(ctx) {
    const clients = ctx
      .nodes()
      .filter(
        (n) => n.title === "Primary client" || n.title === "Bypass client",
      );
    const split = clients.find((n) => n.title === "Bypass client");
    const columns = [
      { key: "client" as const, label: "客户端" },
      { key: "gateway" as const, label: "下一跳" },
    ];
    if (!split) return ctx.insufficient({ columns });
    return ctx.table({
      columns,
      rows: clients.map((n) => ({
        client: n.title,
        gateway: n.attr<string>("lan.default_gateway") || null,
      })),
    });
  },
} satisfies LensDefinition;`,
  "lenses/split-gateway.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "split-gateway",
  title: "分流客户端下一跳",
  project(ctx) {
    const split = ctx.nodes().find((n) => n.title === "Bypass client");
    if (!split) return ctx.insufficient();
    const gateway = split.attr<string>("lan.default_gateway");
    return gateway ? ctx.stat({ value: gateway }) : ctx.insufficient();
  },
} satisfies LensDefinition;`,
  "lenses/client-connectivity.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "connectivity",
  title: "分流客户端连通性",
  project(ctx) {
    const split = ctx.nodes().find((n) => n.title === "Bypass client");
    if (!split) return ctx.insufficient();
    return ctx.series({
      lines: [
        { node: split.id, label: "载波", metricKey: "lan.stable_carrier" },
        {
          node: split.id,
          label: "上游 TCP",
          metricKey: "lan.upstream_connected",
        },
      ],
    });
  },
} satisfies LensDefinition;`,
  "lenses/gateway-flash.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "meter",
  id: "flash",
  title: "主路由闪存",
  project(ctx) {
    const router = ctx.nodes().find((node) => node.title === "Primary router");
    const current = router?.metric("sys.disk_used_bytes");
    const max = router?.metric("sys.disk_total_bytes");
    if (current === undefined || max === undefined) return ctx.insufficient();
    return ctx.meter({ current, max, unit: ctx.units.bytes });
  },
} satisfies LensDefinition;`,
  "lenses/gateway-packet-rates.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  title: "主旁网关收发包速率",
  description: "过去 30 秒的累计包数增量按秒换算",
  project(ctx) {
    const gateways = ctx.nodes().filter((node) =>
      node.title === "Primary router" || node.title === "Bypass router",
    );
    const windowSeconds = 30;
    const fields = [
      { key: "rx", label: "接收", direction: "in" as const },
      { key: "tx", label: "发送", direction: "out" as const },
    ];
    const items = [];
    for (const gateway of gateways) {
      const rx = gateway.counterDelta("net.lan0.rx_packets", { windowSeconds });
      const tx = gateway.counterDelta("net.lan0.tx_packets", { windowSeconds });
      items.push({ label: gateway.title, values: {
        rx: rx === undefined ? null : rx / windowSeconds,
        tx: tx === undefined ? null : tx / windowSeconds,
      } });
    }
    const spec = { composition: "independent" as const, unit: ctx.units.custom({ suffix: "包/秒" }), fields };
    const complete = items.flatMap(({ label, values: { rx, tx } }) =>
      rx === null || tx === null ? [] : [{ label, values: { rx, tx } }],
    );
    if (complete.length !== 2) return ctx.insufficient({ ...spec, items });
    return ctx.comparison({ ...spec, items: complete });
  },
} satisfies LensDefinition;`,
  "probes/gateway-vip.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "虚拟网关归属",
  source: "Primary client",
  target: { address: "192.168.2.254", scope: "lan" },
  ttlSeconds: 60,
  evaluate(ctx) {
    const owner = ctx.target;
    if (owner?.onlineState !== "up") return ctx.unknown();
    if (owner.id === ctx.node("Primary router").id)
      return ctx.up({ value: "primary" });
    if (owner.id === ctx.node("Bypass router").id)
      return ctx.down({ value: "bypass" });
    return ctx.unknown();
  },
} satisfies ProbeDefinition;`,
  "alerts/gateway-vip.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  subject: "Primary router",
  title: "虚拟网关归属",
  debounce: 1,
  ttlSeconds: 60,
  evaluate(ctx) {
    const vip = ctx.probe("gateway-vip");
    if (vip.status !== "evaluated" || vip.state === "unknown") return ctx.unknown();
    if (vip.state === "down") {
      return ctx.critical(vip.reading ?? { value: "bypass" });
    }
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
  "alerts/carrier-link.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "链路载波",
  debounce: 1,
  ttlSeconds: 30,
  evaluate(ctx) {
    if (ctx.self.onlineState !== "up" || !ctx.self.isFresh("lan.stable_carrier")) {
      return ctx.notApplicable();
    }
    return ctx.self.metric("lan.stable_carrier") === 1
      ? ctx.ok()
      : ctx.critical({ value: "disconnected" });
  },
} satisfies AlertDefinition;`,
  "alerts/disk-usage.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "根分区磁盘空间",
  debounce: 1,
  ttlSeconds: 120,
  evaluate(ctx) {
    if (
      ctx.self.onlineState !== "up" ||
      !ctx.self.isFresh("sys.disk_used_bytes") ||
      !ctx.self.isFresh("sys.disk_total_bytes")
    ) {
      return ctx.notApplicable();
    }
    const used = ctx.self.metric("sys.disk_used_bytes");
    const total = ctx.self.metric("sys.disk_total_bytes");
    if (total <= 0) return ctx.unknown();
    const usedPct = (used / total) * 100;
    const reading = { value: usedPct, unit: ctx.units.percent };
    if (usedPct >= 99) return ctx.critical(reading);
    if (usedPct >= 97) return ctx.warning(reading);
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
};

function guestOnline(name: string, target: string) {
  return `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: ${JSON.stringify(name)},
  source: "Virtualization host",
  target: { node: ${JSON.stringify(target)} },
  ttlSeconds: 30,
  evaluate(ctx) {
    if (ctx.target?.onlineState !== "up") return ctx.unknown();
    return ctx.up();
  },
} satisfies ProbeDefinition;`;
}

const virtualizationRules = {
  "probes/host-upstream.ts": connectivity(
    "宿主机上游通路",
    "Virtualization host",
    "lan.upstream_connected",
    "10.77.0.3",
    30,
  ),
  "lenses/host-cpus.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "cpus",
  title: "宿主机逻辑 CPU",
  project(ctx) {
    if (ctx.self.title !== "Virtualization host") return ctx.notApplicable();
    const cpus = ctx.self.metric("sys.cpu_count");
    if (cpus === undefined) return ctx.insufficient();
    return ctx.stat({ value: cpus });
  },
} satisfies LensDefinition;`,
  "lenses/host-memory.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "meter",
  id: "memory",
  title: "宿主机内存占用",
  project(ctx) {
    if (ctx.self.title !== "Virtualization host") return ctx.notApplicable();
    const available = ctx.self.metric("sys.mem_avail_bytes");
    const total = ctx.self.metric("sys.mem_total_bytes");
    if (available === undefined || total === undefined) return ctx.insufficient();
    return ctx.meter({
      current: total - available,
      max: total,
      unit: ctx.units.bytes,
    });
  },
} satisfies LensDefinition;`,
  "probes/host-memory.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "宿主机可用内存",
  source: "Virtualization host",
  ttlSeconds: 30,
  evaluate(ctx) {
    const available = ctx.self.metric("sys.mem_avail_bytes");
    const total = ctx.self.metric("sys.mem_total_bytes");
    if (total <= 0) return ctx.unknown();
    return available < total * 0.1
      ? ctx.down({ value: available, unit: ctx.units.bytes })
      : ctx.up();
  },
} satisfies ProbeDefinition;`,
  "probes/router-guest.ts": guestOnline("软路由来宾在线", "Virtual router"),
  "probes/storage-guest.ts": guestOnline("存储来宾在线", "Virtual NAS"),
  "lenses/guest-resources.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "table",
  id: "resources",
  title: "宿主与来宾资源",
  project(ctx) {
    const members = ctx
      .nodes()
      .filter((node) =>
        ["Virtualization host", "Virtual router", "Virtual NAS"].includes(
          node.title,
        ),
      );
    const columns = [
      { key: "node" as const, label: "节点" },
      { key: "cpus" as const, label: "逻辑 CPU" },
      { key: "cpuUsage" as const, label: "CPU 使用率", unit: ctx.units.percent },
      {
        key: "memoryAvailable" as const,
        label: "可用内存",
        unit: ctx.units.bytes,
      },
    ];
    if (members.length === 0) return ctx.insufficient({ columns });
    const rows = members.map((node) => ({
      node: node.title,
      cpus: node.metric("sys.cpu_count") ?? null,
      cpuUsage: node.metric("sys.cpu_usage_pct") ?? null,
      memoryAvailable: node.metric("sys.mem_avail_bytes") ?? null,
    }));
    return ctx.table({ columns, rows });
  },
} satisfies LensDefinition;`,
  "lenses/guest-memory-series.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "memory-series",
  title: "宿主与来宾可用内存",
  project(ctx) {
    const members = ctx
      .nodes()
      .filter((node) =>
        ["Virtualization host", "Virtual router", "Virtual NAS"].includes(
          node.title,
        ),
      );
    if (members.length === 0) return ctx.insufficient();
    return ctx.series({
      unit: ctx.units.bytes,
      lines: members.map((n) => ({
        node: n.id,
        label: n.title,
        metricKey: "sys.mem_avail_bytes",
      })),
    });
  },
} satisfies LensDefinition;`,
  "lenses/guest-memory-used.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  title: "宿主与来宾已用内存",
  project(ctx) {
    const nodes = ctx.nodes();
    const host = nodes.find((node) => node.title === "Virtualization host");
    const capacity = host?.metric("sys.mem_total_bytes");
    if (capacity === undefined) return ctx.insufficient();
    const members = nodes.filter((node) =>
      ["Virtualization host", "Virtual router", "Virtual NAS"].includes(node.title),
    );
    return ctx.series({
      unit: ctx.units.bytes,
      relation: "parts",
      capacity,
      windowSeconds: 120,
      // The three collectors sample independently, so stack on shared intervals.
      bucketSeconds: 10,
      lines: members.map((node) => ({
        node: node.id,
        label: node.title,
        metricKey: "lab.memory_used_bytes",
      })),
    });
  },
} satisfies LensDefinition;`,
  "alerts/host-memory.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  subject: "Virtualization host",
  title: "宿主机可用内存",
  debounce: 1,
  ttlSeconds: 30,
  evaluate(ctx) {
    const probe = ctx.probe("host-memory");
    if (probe.status !== "evaluated" || probe.state === "unknown") return ctx.unknown();
    if (probe.state === "down") {
      return ctx.critical(probe.reading ?? { value: "low" });
    }
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
  "alerts/node-memory.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "节点内存压力",
  debounce: 1,
  ttlSeconds: 30,
  evaluate(ctx) {
    if (
      ctx.self.onlineState !== "up" ||
      !ctx.self.isFresh("sys.mem_avail_bytes") ||
      !ctx.self.isFresh("sys.mem_total_bytes")
    ) {
      return ctx.notApplicable();
    }
    const avail = ctx.self.metric("sys.mem_avail_bytes");
    const total = ctx.self.metric("sys.mem_total_bytes");
    if (total <= 0) return ctx.unknown();
    const availPct = (avail / total) * 100;
    const reading = { value: availPct, unit: ctx.units.percent };
    if (availPct < 5) return ctx.critical(reading);
    if (availPct < 10) return ctx.warning(reading);
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
  "alerts/disk-usage.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "根分区磁盘空间",
  debounce: 1,
  ttlSeconds: 120,
  evaluate(ctx) {
    if (
      ctx.self.onlineState !== "up" ||
      !ctx.self.isFresh("sys.disk_used_bytes") ||
      !ctx.self.isFresh("sys.disk_total_bytes")
    ) {
      return ctx.notApplicable();
    }
    const used = ctx.self.metric("sys.disk_used_bytes");
    const total = ctx.self.metric("sys.disk_total_bytes");
    if (total <= 0) return ctx.unknown();
    const usedPct = (used / total) * 100;
    const reading = { value: usedPct, unit: ctx.units.percent };
    if (usedPct >= 99) return ctx.critical(reading);
    if (usedPct >= 97) return ctx.warning(reading);
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
};

/** Install rules and troubleshooting memory once the scenario's baseline nodes have reported. */
export async function loadScenarioContent(
  context: Pick<ScenarioContext, "url" | "adminToken">,
  name: NetworkScenario,
) {
  const rules = {
    "hybrid-home": hybridRules,
    "bypass-gateway": bypassRules,
    "all-in-one": virtualizationRules,
  };
  await pushScenarioRules(context, rules[name]);
  return loadScenarioKnowledge(context, name);
}

/** Accept the primary proxy's CN exit after its observed region drift. */
export async function reviseHybridStandard(
  context: Pick<ScenarioContext, "url" | "adminToken">,
) {
  await pushScenarioRules(context, revisedHybridStandard);
}
