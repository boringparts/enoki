import type { DisconnectionReport } from "@enoki/core";

import {
  moveBatch,
  readScenarioArchive,
  type NetworkScenario,
} from "./archive.ts";
import {
  createScenarioClient,
  scenarioRequest,
  type ScenarioContext,
  type ScenarioObservation,
} from "./scenario-client.ts";

export { networkScenarioNames, type NetworkScenario } from "./archive.ts";
export type NetworkScenarioContext = ScenarioContext & {
  readonly clock: ScenarioContext["clock"] & {
    advance(milliseconds: number): number;
  };
  readonly waitForCatchupIdle?: () => Promise<void>;
};

/** Replay the first phase before returning. Each advance uploads one further phase
 * in arrival order, preserving its original batch boundaries and observation ages. */
export async function loadNetworkScenario(
  context: NetworkScenarioContext,
  name: NetworkScenario,
) {
  const archive = readScenarioArchive(name);
  const startAt = context.clock.now();
  const offset = startAt - archive.phases[0]!.batches[0]!.receivedAt;
  const client = createScenarioClient(context);
  const tokens = new Map<string, string>();
  async function tokenFor(observerId: string) {
    let token = tokens.get(observerId);
    if (token === undefined) {
      token = (await client.issueEdgeToken(observerId)).edgeToken;
      tokens.set(observerId, token);
    }
    return token;
  }
  let next = 0;
  async function advance() {
    const phase = archive.phases[next];
    if (!phase) return undefined;
    for (const original of phase.batches) {
      const { observerId, receivedAt, body } = moveBatch(original, offset);
      const delta = receivedAt - context.clock.now();
      if (delta > 0) context.clock.advance(delta);
      const reply = await scenarioRequest(
        context.url,
        "POST",
        "ingest",
        await tokenFor(observerId),
        body,
      );
      await reply.body?.cancel();
    }
    await context.waitForCatchupIdle?.();
    next++;
    return context.clock.now();
  }
  await advance();
  return {
    startAt,
    baselineAt: context.clock.now(),
    get phase() {
      return archive.phases[next - 1]!.name;
    },
    advance,
    async ingest(
      envelope: ScenarioObservation,
      recovery?: DisconnectionReport,
    ) {
      await client.ingest(
        await tokenFor(envelope.observerId),
        envelope,
        recovery,
      );
    },
  };
}
