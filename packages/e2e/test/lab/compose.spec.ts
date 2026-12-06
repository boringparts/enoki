import { test } from "@playwright/test";

import { verifyComposeDeployment } from "../../scripts/lab/compose.ts";

test.use({ trace: "off" });
test("the root compose deployment keeps observations and knowledge across a restart and tears down cleanly", async () => {
  test.setTimeout(300_000);
  await verifyComposeDeployment();
});
