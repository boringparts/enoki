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

it.each(["alwaysOn", "retired"] as const)(
  "presents independent status and diagnostics for a %s node",
  async (lifecycle) => {
    const node = {
      ...networkSurface().nodes[0]!,
      lifecycle,
      onlineState: "unmanaged" as const,
      nodeCheckState: "up" as const,
      topologyConflicts: [
        {
          kind: "parent" as const,
          reason: "multipleHosts" as const,
          nodeIds: ["nas", "vm", "router"],
          mac: "02:00:00:00:00:01",
        },
      ],
      collectorErrors: {
        "edge.collector.temperature.last_error": "Probe timed out",
      },
    };
    await renderSurfaceView(
      () => h(NodeView, { nodeId: node.nodeId }),
      node.href,
      { [`/api${node.href}`]: node },
    );
    await expect
      .element(page.getByRole("heading", { name: node.title }))
      .toBeVisible();
    const header = page
      .getByRole("heading", { name: node.title })
      .element()
      .closest("header")!;
    if (lifecycle === "retired") {
      expect(header.textContent).toContain("已退役");
      for (const hidden of ["无代理", "全部通过", "拓扑冲突"])
        expect(header.textContent).not.toContain(hidden);
    } else {
      for (const pill of ["无代理", "全部通过", "拓扑冲突"])
        expect(header.textContent).toContain(pill);
      await expect
        .element(page.getByText(/多个宿主机.*02:00:00:00:00:01/u))
        .toBeVisible();
      await expect
        .element(page.getByText(/temperature.*Probe timed out/u))
        .toBeVisible();
    }
  },
);
