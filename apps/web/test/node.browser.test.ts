import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { h } from "vue";

import NodeView from "../src/NodeView.vue";
import { networkSurface } from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

it("retries incomplete node detail at the same encoded path and observation time", async () => {
  const nodeId = "gateway/edge?#+%";
  const href = "/nodes/gateway%2Fedge%3F%23%2B%25";
  const path = `${href}?at=0`;
  const node = {
    ...networkSurface().nodes[0]!,
    nodeId,
    href,
    blocks: [],
    checks: [],
  };
  const responses: Record<string, unknown> = {
    [`/api${path}`]: { ...node, blocks: undefined },
  };
  await renderSurfaceView(() => h(NodeView, { nodeId }), path, responses);
  const retry = page.getByRole("button", { name: "重试" });
  await expect.element(retry).toBeVisible();
  responses[`/api${path}`] = node;
  await retry.click();
  await expect
    .element(page.getByRole("heading", { name: node.title }))
    .toBeVisible();
});
