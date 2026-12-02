import { test } from "@playwright/test";

import { withLab } from "../../scripts/lab/lifecycle.ts";
import {
  verifyServices,
  verifyVolatileInit,
} from "../../scripts/lab/service.ts";

test("native services reject invalid upgrades, recover the previous release and uninstall cleanly", async () => {
  test.setTimeout(240_000);
  await withLab(verifyServices);
});

test("volatile init rejects native management and restores supervised reporting after a crash and reboot", async () => {
  test.setTimeout(120_000);
  await withLab(verifyVolatileInit);
});
