import {
  loadNetworkScenario,
  type NetworkScenario,
  type NetworkScenarioContext,
} from "./network-scenarios.ts";
import { loadScenarioContent } from "./scenario-content.ts";

/** Populate history from accepted uploads. Workspace revisions and knowledge use ordinary administrator writes. */
export async function loadScenarioHistory(
  context: NetworkScenarioContext,
  name: NetworkScenario,
): Promise<readonly number[]> {
  const scenario = await loadNetworkScenario(context, name);
  const timeline = [scenario.baselineAt];
  await loadScenarioContent(context, name);
  for (
    let at = await scenario.advance();
    at !== undefined;
    at = await scenario.advance()
  )
    timeline.push(at);
  return timeline;
}
