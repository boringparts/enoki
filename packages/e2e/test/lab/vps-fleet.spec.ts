import { test } from "@playwright/test";

import { phase, withLab } from "../../scripts/lab/lifecycle.ts";
import { vps } from "../../scripts/lab/vps.ts";

test("four cloud hosts expose shared gateways and probe isolated private services", async () => {
  test.setTimeout(240_000);
  await withLab(async (run) => {
    await phase(run, "Starting the four-node VPS fleet");
    await vps(run);
  });
});
