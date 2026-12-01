import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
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
