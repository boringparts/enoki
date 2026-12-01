import { once } from "node:events";

import { home } from "./lab/home.ts";
import { withLab, phase } from "./lab/lifecycle.ts";
import { LabRun } from "./lab/run.ts";

const args = process.argv.slice(2);
if (args.join(" ") === "clean") {
  await LabRun.clean();
} else if (args.join(" ") === "up standard-home") {
  await withLab(async (run, signal) => {
    await phase(run, "Starting resident standard-home");
    const { center, adminToken } = await home(run);
    process.stdout.write(`Center: ${center.url}\nAdmin token: ${adminToken}\n`);
    for (const role of ["router", "nas", "guest", "terminal"])
      process.stdout.write(`${role}: ${run.container(role)}\n`);
    signal.throwIfAborted();
    await once(signal, "abort");
  });
} else {
  throw new Error("Usage: lab up standard-home | lab clean");
}
