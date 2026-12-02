import { expect, it } from "vitest";
import { page } from "vitest/browser";

import FleetView from "../src/FleetView.vue";
import { networkSurface } from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

it("shows each node state as a labeled dot and keeps the check count visible when present", async () => {
  const { at, nodes } = networkSurface();
  await renderSurfaceView(FleetView, "/nodes", { "/api/nodes": { at, nodes } });
  const cards = page.getByRole("list").getByRole("link");
  await expect.element(cards.first()).toBeVisible();
  expect(cards.elements()).toHaveLength(24);

  const colors = new Set<string>();
  for (const [index, label] of [
    "故障",
    "降级",
    "预期休眠",
    "状态未知",
    "全部通过",
    "未设检查",
  ].entries()) {
    const card = page.getByRole("link", {
      name: new RegExp(`\\bnorth-${index}\\b`, "u"),
    });
    const dot = card.getByRole("img", { name: label, exact: true });
    await expect.element(dot).toBeVisible();
    expect(card.element().textContent).not.toContain(label);
    const style = getComputedStyle(dot.element());
    if (label === "未设检查") {
      expect(style.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(style.borderTopStyle).toBe("solid");
      expect(card.element().textContent).not.toContain("项检查");
    } else {
      expect(style.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      colors.add(style.backgroundColor);
      await expect.element(card.getByText("1 项检查")).toBeVisible();
    }
  }
  expect(colors.size).toBe(5);
});

it.each([
  { field: "blocks", value: undefined },
  { field: "checks", value: undefined },
  { field: "checks", value: {} },
])(
  "retries a node card with $field set to $value and accepts empty collections",
  async ({ field, value }) => {
    const { at, nodes } = networkSurface();
    const node = { ...nodes[0]!, blocks: [], checks: [] };
    const path = `/api/nodes?at=${at}`;
    const responses = { [path]: { at, nodes: [{ ...node, [field]: value }] } };
    await renderSurfaceView(FleetView, `/nodes?at=${at}`, responses);
    const retry = page.getByRole("button", { name: "重试" });
    await expect.element(retry).toBeVisible();
    responses[path] = { at, nodes: [node] };
    await retry.click();
    await expect
      .element(page.getByRole("heading", { name: node.title }))
      .toBeVisible();
  },
);
