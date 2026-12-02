import { expect, it } from "vitest";
import { page } from "vitest/browser";

import GlobalView from "../src/GlobalView.vue";
import { renderSurfaceView } from "./surface-view.ts";

it("retries an incomplete global surface and displays an explicitly empty whiteboard", async () => {
  const responses: Record<string, unknown> = {
    "/api/global?at=0": { at: 0, nodes: [] },
  };
  await renderSurfaceView(GlobalView, "/?at=0", responses);
  const retry = page.getByRole("button", { name: "重试" });
  await expect.element(retry).toBeVisible();
  responses["/api/global?at=0"] = { at: 0, nodes: [], blocks: [] };
  await retry.click();
  await expect.element(page.getByRole("status")).not.toBeInTheDocument();
});
