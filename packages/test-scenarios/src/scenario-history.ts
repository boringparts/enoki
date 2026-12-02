import { fleetSurfaceSchema } from "@enoki/core";

import { readScenarioSamples } from "./archive.ts";
import {
  loadNetworkScenario,
  type NetworkScenario,
  type NetworkScenarioContext,
} from "./network-scenarios.ts";
import { scenarioRequest } from "./scenario-client.ts";
import { pushScenarioRules } from "./scenario-content.ts";
import { loadScenarioKnowledge } from "./scenario-knowledge.ts";

/** Populate history from accepted uploads. Workspace revisions and knowledge use ordinary administrator writes. */
export async function loadScenarioHistory(
  context: NetworkScenarioContext,
  name: NetworkScenario,
): Promise<readonly number[]> {
  const scenario = await loadNetworkScenario(context, name);
  const timeline = [scenario.baselineAt];
  const samples = readScenarioSamples(name, { collectorId: "builtin:system" });
  const fleet = fleetSurfaceSchema.parse(
    await (
      await scenarioRequest(context.url, "GET", "nodes", context.adminToken)
    ).json(),
  );
  const titles = fleet.nodes
    .filter((node) => node.claimAuthority === "self")
    .map((node) => node.title);
  const source = titles[0];
  if (!source) throw new Error("Missing recorded system title");
  const key = "sys.load_1m";
  const lines = titles.map((title) => ({
    node: title,
    label: title,
    metricKey: key,
  }));
  const check = (
    threshold: number,
  ) => `import type { CheckDefinition } from "@enoki/sdk";
export default {name:"系统负载",source:${JSON.stringify(source)},ttlSeconds:120,debounce:1,evaluate(ctx) {
  return ctx.self.metric("sys.load_1m") > ${threshold} ? ctx.degraded("负载超过阈值") : ctx.up("负载在阈值内");
}} satisfies CheckDefinition;`;
  const peak = Math.max(
    ...samples.flatMap((e) =>
      (e.output.metrics ?? []).filter((m) => m.key === key).map((m) => m.value),
    ),
  );
  await pushScenarioRules(context, {
    "checks/system-load.ts": check(peak + 1),
    "lenses/fleet-load.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {scope:"global",project(ctx) {return [ctx.series({id:"load",title:"一分钟负载",unit:"count",lines:${JSON.stringify(lines)}})];}} satisfies LensDefinition;`,
    "lenses/node-load.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {scope:"node",project(ctx) {if (!ctx.self.listMetrics("sys.").some(m => m.key === "sys.load_1m")) return []; return [ctx.series({id:"load",title:"一分钟负载",unit:"count",lines:[{label:"负载",node:ctx.self.id,metricKey:"sys.load_1m"}]})];}} satisfies LensDefinition;`,
  });
  for (
    let at = await scenario.advance();
    at !== undefined;
    at = await scenario.advance()
  )
    timeline.push(at);
  if (name === "vps-fleet") {
    timeline.push(context.clock.advance(1));
    await pushScenarioRules(context, { "checks/system-load.ts": check(-1) });
  }
  await loadScenarioKnowledge(context, name);
  return timeline;
}
