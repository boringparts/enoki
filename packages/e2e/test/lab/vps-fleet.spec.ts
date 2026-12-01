import { test } from "@playwright/test";

import { phase, withLab } from "../../scripts/lab/lifecycle.ts";
import { vps } from "../../scripts/lab/vps.ts";
import { verifyArchive } from "./archive.ts";

test("four cloud hosts expose shared gateways and probe isolated private services", async () => {
  test.setTimeout(240_000);
  await withLab(async (run) => {
    await phase(run, "Starting the four-node VPS fleet");
    const lab = await vps(run);
    await verifyArchive("vps-fleet", await lab.capture());
  });
});
