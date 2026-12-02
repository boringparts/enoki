import { workspacePullSchema } from "@enoki/core";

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

const bypassRules = {
  "lenses/gateway-flash.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    const router = ctx.nodes().find(node => node.title === "Primary router");
    const current = router?.metric("sys.disk_used_bytes");
    const max = router?.metric("sys.disk_total_bytes");
    if (current === undefined || max === undefined) return [];
    return [ctx.meter({ id: "flash", title: "主路由闪存", current, max, unit: "bytes" })];
  },
} satisfies LensDefinition;`,
  "checks/gateway-vip.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "虚拟网关归属",
  source: "Primary client",
  target: { address: "192.168.2.254", scope: "lan" },
  ttlSeconds: 60,
  evaluate(ctx) {
    const owner = ctx.target;
    if (owner?.onlineState !== "up") return ctx.unknown("无法确认虚拟网关归属");
    if (owner.id === ctx.node("Primary router").id) return ctx.up("主路由持有虚拟网关地址");
    if (owner.id === ctx.node("Bypass router").id) return ctx.degraded("旁路由已接管虚拟网关地址");
    return ctx.unknown("虚拟网关归属不明");
  },
} satisfies CheckDefinition;`,
};

function guestOnline(name: string, target: string) {
  return `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: ${JSON.stringify(name)},
  source: "Virtualization host",
  target: { node: ${JSON.stringify(target)} },
  ttlSeconds: 30,
  evaluate(ctx) {
    if (ctx.target?.onlineState !== "up") return ctx.unknown("尚未收到来宾的在线观测");
    return ctx.up("来宾在线");
  },
} satisfies CheckDefinition;`;
}

const virtualizationRules = {
  "checks/host-memory.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "宿主机可用内存",
  source: "Virtualization host",
  ttlSeconds: 30,
  evaluate(ctx) {
    const available = ctx.self.metric("sys.mem_avail_bytes");
    const total = ctx.self.metric("sys.mem_total_bytes");
    if (total <= 0) return ctx.unknown("内存总量无效");
    return available < total * 0.1 ? ctx.degraded("可用内存不足 10%") : ctx.up();
  },
} satisfies CheckDefinition;`,
  "checks/router-guest.ts": guestOnline("软路由来宾在线", "Virtual router"),
  "checks/storage-guest.ts": guestOnline("存储来宾在线", "Virtual NAS"),
  "lenses/guest-resources.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    const rows = ctx.nodes()
      .filter(node => ["Virtualization host", "Virtual router", "Virtual NAS"].includes(node.title))
      .map(node => ({
        node: node.title,
        cpus: node.metric("sys.cpu_count") ?? "未知",
        memoryAvailable: node.metric("sys.mem_avail_bytes") ?? "未知",
      }));
    return [ctx.table({
      id: "resources", title: "宿主与来宾资源", rows,
      columns: [
        { key: "node", label: "节点" },
        { key: "cpus", label: "逻辑 CPU", align: "right" },
        { key: "memoryAvailable", label: "可用内存（字节）", align: "right" },
      ],
    })];
  },
} satisfies LensDefinition;`,
};

/** Install rules and troubleshooting memory once the scenario's baseline nodes have reported. */
export async function loadScenarioContent(
  context: Pick<ScenarioContext, "url" | "adminToken">,
  name: "bypass-gateway" | "all-in-one",
) {
  await pushScenarioRules(
    context,
    name === "bypass-gateway" ? bypassRules : virtualizationRules,
  );
  return loadScenarioKnowledge(context, name);
}
