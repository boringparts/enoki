import {
  loadNetworkScenario,
  type NetworkScenario,
  type NetworkScenarioContext,
} from "./network-scenarios.ts";
import {
  loadScenarioContent,
  reviseHybridStandard,
} from "./scenario-content.ts";

/** Populate history from accepted uploads. Workspace revisions and knowledge use ordinary administrator writes. */
export async function loadScenarioHistory(
  context: NetworkScenarioContext,
  name: NetworkScenario,
): Promise<readonly number[]> {
  const scenario = await loadNetworkScenario(context, name);
  const timeline = [];
  do {
    timeline.push(context.clock.now());
    if (
      name === "hybrid-home"
        ? scenario.phase === "baseline"
        : timeline.length === 1
    )
      await loadScenarioContent(context, name);

    if (name === "hybrid-home" && scenario.phase === "region-drift") {
      // Keep the degraded checkpoint queryable at its original millisecond.
      context.clock.advance(1);
      await reviseHybridStandard(context);
    }
  } while ((await scenario.advance()) !== undefined);
  return timeline;
}
