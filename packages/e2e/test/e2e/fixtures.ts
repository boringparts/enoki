import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createTestWorld, type TestWorld } from "@enoki/api/testing";
import { test as base } from "@playwright/test";

const webRoot = dirname(
  fileURLToPath(import.meta.resolve("@enoki/web/index.html")),
);

export const test = base.extend<{ readonly world: TestWorld }>({
  world: async ({ browserName: _browserName }, use, testInfo) => {
    const logs: string[] = [];
    const world = await createTestWorld({
      webRoot,
      writeFailureLog: (event) => logs.push(JSON.stringify(event)),
    });
    try {
      await use(world);
    } finally {
      try {
        if (testInfo.status !== testInfo.expectedStatus) {
          world.dumpLogs();
          const body = `${logs.join("\n")}\n`;
          process.stderr.write(body);
          await testInfo.attach("center-logs", {
            body,
            contentType: "application/x-ndjson",
          });
        }
      } finally {
        await world.close();
      }
    }
  },
});

export { expect } from "@playwright/test";
