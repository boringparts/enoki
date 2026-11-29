import {
  workspacePullSchema,
  type CollectorOutput,
  type MetricSample,
} from "@enoki/core";

import {
  loadNetworkScenario,
  type NetworkScenario,
  type NetworkScenarioContext,
} from "./network-scenarios.ts";
import { loadScenarioKnowledge } from "./scenario-knowledge.ts";

type SampledNode = {
  observerId: string;
  title: string;
  diskGiB: number;
  memoryGiB: number;
  latencyMs: readonly [number, ...number[]];
};

const sampledNodes = {
  "standard-home": [
    {
      observerId: "home-router",
      title: "Home router",
      diskGiB: 0.125,
      memoryGiB: 0.5,
      latencyMs: [12, 24, 32, 61, 224, 210],
    },
    {
      observerId: "home-guest",
      title: "Home guest",
      diskGiB: 64,
      memoryGiB: 4,
      latencyMs: [16, 8, 42, 15, 52, 46],
    },
  ],
  "bypass-gateway": [
    {
      observerId: "primary-router",
      title: "Primary router",
      diskGiB: 0.25,
      memoryGiB: 0.5,
      latencyMs: [11, 10, 6, 42, 8, 12],
    },
    {
      observerId: "bypass-router",
      title: "Bypass router",
      diskGiB: 16,
      memoryGiB: 2,
      latencyMs: [9, 12, 16, 83, 12, 11],
    },
  ],
  "all-in-one": [
    {
      observerId: "virtualization-host",
      title: "Virtualization host",
      diskGiB: 512,
      memoryGiB: 48,
      latencyMs: [4, 8, 5],
    },
    {
      observerId: "virtual-nas",
      title: "Virtual NAS",
      diskGiB: 2048,
      memoryGiB: 8,
      latencyMs: [7, 21, 48],
    },
  ],
  "vps-fleet": [
    {
      observerId: "vps-1",
      title: "VPS 1",
      diskGiB: 30,
      memoryGiB: 1,
      latencyMs: [38, 54, 70, 91],
    },
    {
      observerId: "vps-4",
      title: "VPS 4",
      diskGiB: 80,
      memoryGiB: 4,
      latencyMs: [66, 73, 43, 52],
    },
    {
      observerId: "vps-5",
      title: "VPS 5",
      diskGiB: 60,
      memoryGiB: 2,
      latencyMs: [87, 48, 88, 62],
    },
    {
      observerId: "vps-8",
      title: "VPS 8",
      diskGiB: 120,
      memoryGiB: 6,
      latencyMs: [108, 99, 120, 92],
    },
  ],
} satisfies Record<NetworkScenario, readonly SampledNode[]>;

const gib = 1024 ** 3;
const latencyKey = "probe.latency_ms";
const jitterKey = "probe.jitter_ms";
// The fleet counters restart after their second reading.
const fleetTrafficGiB = [4, 10, 2, 5];
const gauge = (
  key: string,
  unit: MetricSample["unit"],
  value: number,
): MetricSample => ({ key, kind: "gauge", unit, value });

function metrics(
  node: SampledNode,
  index: number,
  fleet: boolean,
): MetricSample[] {
  const disk = node.diskGiB * gib;
  const memory = node.memoryGiB * gib;
  const latency =
    node.latencyMs[index] ?? node.latencyMs.at(-1) ?? node.latencyMs[0];
  const traffic = fleet
    ? (fleetTrafficGiB[index] ?? 5) * gib
    : (index + 1) * 1024 ** 2;
  return [
    gauge("sys.disk_total_bytes", "bytes", disk),
    gauge(
      "sys.disk_used_bytes",
      "bytes",
      Math.round(disk * (0.45 + latency / 1000)),
    ),
    gauge(
      "sys.disk_avail_bytes",
      "bytes",
      Math.round(disk * (0.52 - latency / 1000)),
    ),
    gauge("sys.mem_total_bytes", "bytes", memory),
    gauge(
      "sys.mem_avail_bytes",
      "bytes",
      Math.round(memory * (0.68 - latency / 1000)),
    ),
    gauge("sys.load_1m", "count", latency / 40),
    gauge(
      "sys.uptime_seconds",
      "s",
      fleet && index >= 2 ? 35 * (index - 1) : 36_000 + 60 * index,
    ),
    gauge(latencyKey, "ms", latency),
    gauge(jitterKey, "ms", Math.round(latency * 0.15)),
    {
      key: "net.eth0.rx_bytes",
      kind: "counter",
      unit: "bytes",
      value: traffic,
    },
    {
      key: "net.eth0.tx_bytes",
      kind: "counter",
      unit: "bytes",
      value: traffic / 2,
    },
  ];
}

function latencyCheck(
  name: string,
  source: string,
  threshold: number,
  target?: string,
): string {
  const verdict = target === undefined ? "degraded" : "down";
  return `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: ${JSON.stringify(name)}, source: ${JSON.stringify(source)},
  ${target === undefined ? "" : `target: { node: ${JSON.stringify(target)} },`}
  ttlSeconds: 120, debounce: 1,
  evaluate(ctx) {
    const latency = ctx.self.metric("${latencyKey}");
    return latency > ${threshold} ? ctx.${verdict}("响应超过 ${threshold} ms") : ctx.up("响应正常");
  }
} satisfies CheckDefinition;`;
}

const fleetRulePath = "checks/regional-latency.ts";
const fleetCheck = (threshold: number) =>
  latencyCheck("跨区响应", "VPS 4", threshold);

const checks = {
  "standard-home": {
    "checks/router-latency.ts": latencyCheck("网关响应", "Home router", 50),
    "checks/guest-latency.ts": latencyCheck(
      "虚拟机访问",
      "Home router",
      180,
      "Home guest",
    ),
    "checks/storage-role.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "存储节点角色", source: "Home NAS", ttlSeconds: 120,
  evaluate(ctx) {
    return ctx.self.attr("sys.role") === "Storage" ? ctx.up() : ctx.down("存储角色改变");
  }
} satisfies CheckDefinition;`,
  },
  "bypass-gateway": {
    "checks/bypass-latency.ts": latencyCheck(
      "经旁路由访问",
      "Bypass router",
      70,
      "Bypass client",
    ),
  },
  "all-in-one": {
    "checks/virtual-storage.ts": latencyCheck(
      "虚拟网关响应",
      "Virtual NAS",
      30,
      "Virtual router",
    ),
  },
  "vps-fleet": {
    [fleetRulePath]: fleetCheck(100),
    "checks/inter-region.ts": latencyCheck("异地互访", "VPS 4", 80, "VPS 8"),
  },
} satisfies Record<NetworkScenario, Record<string, string>>;

function globalLatencyLens(nodes: readonly SampledNode[]): string {
  const lines = nodes.map(({ title }) => ({
    node: title,
    label: title,
    metricKey: latencyKey,
  }));
  return `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    const lines = ${JSON.stringify(lines)} as const;
    const online = ctx.nodes().filter(node => node.healthState === "up");
    const readings = lines.flatMap(({ node: title }) => {
      const latency = online.find(node => node.title === title)?.metric("${latencyKey}");
      return latency === undefined ? [] : [{ node: title, latency }];
    });
    return [
      ctx.stat({ id: "online", title: "在线节点", value: String(online.length) }),
      ctx.series({ id: "latency", title: "链路响应时延", unit: "ms", lines: [...lines] }),
      ctx.table({ id: "readings", title: "最近采样", columns: [
        { key: "node", label: "节点" }, { key: "latency", label: "时延 (ms)", align: "right" },
      ], rows: readings }),
    ];
  }
} satisfies LensDefinition;`;
}

const nodeLatencyLens = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  project(ctx) {
    if (!ctx.self.listMetrics("probe.").some(({ key }) => key === "${latencyKey}")) return [];
    return [ctx.series({ id: "latency", title: "响应时延", unit: "ms", lines: [
      { label: "时延", node: ctx.self.id, metricKey: "${latencyKey}" },
      { label: "抖动", node: ctx.self.id, metricKey: "${jitterKey}" },
    ] })];
  }
} satisfies LensDefinition;`;

async function pushRules(
  { url, adminToken }: NetworkScenarioContext,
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
  const { state, files } = workspacePullSchema.parse(await pull.json());
  const push = await fetch(new URL("/api/workspace/push", url), {
    method: "POST",
    headers,
    body: JSON.stringify({ state, files: { ...files, ...additions } }),
  });
  if (!push.ok) {
    throw new Error(
      `Workspace push failed with HTTP ${push.status}: ${await push.text()}`,
    );
  }
  await push.body?.cancel();
}

/** Loads a complete standard scenario through the public HTTP API and returns its replay times in order. */
export async function loadScenarioHistory(
  context: NetworkScenarioContext,
  name: NetworkScenario,
): Promise<readonly number[]> {
  const scenario = await loadNetworkScenario(context, name);
  const measured = sampledNodes[name];
  const timeline: number[] = [];

  async function record(at: number, outageStartedAt?: number): Promise<void> {
    const index = timeline.length;
    for (const node of measured) {
      const attributes: NonNullable<CollectorOutput["attributes"]> =
        name === "vps-fleet"
          ? {
              "billing.quota_bytes": 24 * gib,
              "billing.reset_day": 1,
              "billing.expires_at": new Date(
                scenario.baselineAt + 32 * 86_400_000,
              ).toISOString(),
            }
          : {};
      const isVirtualizationHost = node.observerId === "virtualization-host";
      if (isVirtualizationHost) {
        attributes["platform.release"] = index === 0 ? "8.2" : "8.3";
      }
      await scenario.ingest(
        {
          observerId: node.observerId,
          envelopeId: `preview-${index}`,
          collectorId: "fixture:preview",
          collectorVersion: "fixture-v1",
          observedAt: at,
          output: {
            attributes,
            metrics: metrics(node, index, name === "vps-fleet"),
          },
        },
        isVirtualizationHost && outageStartedAt !== undefined
          ? {
              startedAt: outageStartedAt,
              recoveredAt: at,
              frozenSnapshot: { interface: "br-lan", carrier: false },
            }
          : undefined,
      );
    }
    timeline.push(at);
  }

  await record(scenario.baselineAt);
  await pushRules(context, {
    ...checks[name],
    "lenses/fleet-latency.ts": globalLatencyLens(measured),
    "lenses/node-latency.ts": nodeLatencyLens,
  });
  // Add a sample before the first scripted topology change so charts have pre-change readings.
  await record(context.clock.advance(5_000));
  for (
    let at = await scenario.advance();
    at !== undefined;
    at = await scenario.advance()
  ) {
    await record(at);
  }
  const lastSampleAt = context.clock.now();
  await record(
    context.clock.advance(30_000),
    name === "all-in-one" ? lastSampleAt : undefined,
  );
  if (name === "vps-fleet") {
    // Revise the same sample's threshold to show a standardChange without new observations.
    timeline.push(context.clock.advance(1_000));
    await pushRules(context, { [fleetRulePath]: fleetCheck(45) });
  }
  await loadScenarioKnowledge(context, name);
  return timeline;
}
