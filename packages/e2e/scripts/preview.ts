import { access } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createTestWorld, type TestWorld } from "@enoki/api/testing";
import {
  loadScenarioHistory,
  networkScenarioNames,
} from "@enoki/test-scenarios";

const webEntry = fileURLToPath(import.meta.resolve("@enoki/web/index.html"));
await access(webEntry);

const worlds: TestWorld[] = [];
const stopped = new AbortController();
const stop = () => stopped.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const errors: unknown[] = [];
try {
  const links: string[] = [];
  for (const name of networkScenarioNames) {
    if (stopped.signal.aborted) break;
    const world = await createTestWorld({ webRoot: dirname(webEntry) });
    worlds.push(world);
    if (stopped.signal.aborted) break;
    try {
      const timeline = await loadScenarioHistory(world, name);
      links.push(
        name,
        `  Current    ${world.url.href}`,
        `  Access key ${world.adminToken}`,
        ...timeline.map(
          (at) =>
            `  ${new Date(at).toISOString()} ${new URL(`/topology?at=${at}`, world.url).href}`,
        ),
        "",
      );
    } catch (error) {
      world.dumpLogs();
      throw new Error(`Could not load the ${name} scenario`, { cause: error });
    }
  }
  if (!stopped.signal.aborted) {
    process.stdout.write(
      `${links.join("\n")}\nPress Ctrl+C to stop the previews.\n`,
    );
    await new Promise<void>((resolve) => {
      stopped.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
} catch (error) {
  errors.push(error);
} finally {
  const results = await Promise.allSettled(
    worlds.map((world) => world.close()),
  );
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  for (const result of results) {
    if (result.status === "rejected") errors.push(result.reason);
  }
}
if (errors.length === 1) throw errors[0];
if (errors.length > 1) throw new AggregateError(errors, "Preview failed");
