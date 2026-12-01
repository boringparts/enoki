import { setTimeout as delay } from "node:timers/promises";

import { allInOne } from "./lab/all-in-one.ts";
import { bypassGateway } from "./lab/bypass.ts";
import { home } from "./lab/home.ts";
import { withLab, phase } from "./lab/lifecycle.ts";
import { LabRun } from "./lab/run.ts";
import { vps } from "./lab/vps.ts";

type Resident = Pick<
  Awaited<ReturnType<typeof home>>,
  "center" | "adminToken" | "roles"
>;
const scenarios = new Map<string, (run: LabRun) => Promise<Resident>>([
  ["standard-home", home],
  ["bypass-gateway", bypassGateway],
  ["all-in-one", allInOne],
  ["vps-fleet", vps],
]);
const [action, scenario, ...extra] = process.argv.slice(2);
const start = scenario && scenarios.get(scenario);
if (action === "clean" && scenario === undefined) {
  await LabRun.clean();
} else if (action === "up" && start && !extra.length) {
  await withLab(async (run, signal) => {
    await phase(run, `Starting resident ${scenario}`);
    const { center, adminToken, roles } = await start(run);
    process.stdout.write(`Center: ${center.url}\nAdmin token: ${adminToken}\n`);
    for (const role of roles)
      process.stdout.write(`${role}: ${run.container(role)}\n`);
    // AbortSignal listeners alone do not keep Node alive when the terminal is detached.
    while (!signal.aborted) {
      try {
        await delay(86_400_000, undefined, { signal });
      } catch (error) {
        if (
          error instanceof Error &&
          error.name === "AbortError" &&
          error.cause === signal.reason
        )
          signal.throwIfAborted();
        throw error;
      }
    }
  });
} else {
  throw new Error(
    `Usage: lab up <${[...scenarios.keys()].join("|")}> | lab clean`,
  );
}
