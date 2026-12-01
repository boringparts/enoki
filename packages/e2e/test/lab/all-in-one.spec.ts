import { test } from "@playwright/test";

import { allInOne } from "../../scripts/lab/all-in-one.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";

test("the hypervisor identifies guests on a LAN bridge and macvtap while excluding container bridge ports", async () => {
  test.setTimeout(240_000);
  await withLab(async (run) => {
    await allInOne(run);
  });
});
