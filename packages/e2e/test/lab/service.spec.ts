import { test } from "@playwright/test";

import { withLab } from "../../scripts/lab/lifecycle.ts";
import { verifyServices } from "../../scripts/lab/service.ts";

test("native services reject invalid upgrades, recover the previous release and uninstall cleanly", async () => {
  test.setTimeout(240_000);
  await withLab(verifyServices);
});
