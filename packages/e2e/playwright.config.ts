import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  // Each lab worker boots several real services alongside Chromium. Bound
  // concurrency so scheduling delays do not consume the production rule timeout.
  workers: 3,
  projects: [
    { name: "existing-journeys", testDir: "./test/e2e" },
    { name: "production-lab", testDir: "./test/lab" },
  ],
  outputDir: "./test-results/playwright",
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
  },
});
