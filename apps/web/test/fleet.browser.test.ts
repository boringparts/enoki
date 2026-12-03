import type { LensResultsCollection, ViewBlock } from "@enoki/core";
import { expect, it } from "vitest";
import { page } from "vitest/browser";

import FleetView from "../src/FleetView.vue";
import {
  directoryWithStatus,
  emptyNodeLensResults,
  networkSurface,
} from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

it("shows each node state as a labeled dot and pairs compact lens cards in parallel without check counts", async () => {
  const surface = networkSurface();
  const directory = directoryWithStatus(surface);
  const statBlock: ViewBlock = {
    kind: "stat",
    lensId: "load",
    blockId: "load:north-0",
    title: "负载",
    value: "0.42",
    stale: false,
  };
  const meterBlock: ViewBlock = {
    kind: "meter",
    lensId: "memory",
    blockId: "memory:north-0",
    title: "内存",
    current: 512,
    max: 1024,
    ratio: 0.5,
    stale: false,
  };
  const lensResults: LensResultsCollection = {
    at: surface.at,
    scope: "node",
    versionScope: "current",
    items: [
      {
        status: "available",
        lensId: "load",
        blockId: statBlock.blockId,
        scope: "node",
        nodeId: "north-0",
        kind: "stat",
        title: statBlock.title,
        block: statBlock,
        inputs: [],
        presentedMetrics: [],
      },
      {
        status: "available",
        lensId: "memory",
        blockId: meterBlock.blockId,
        scope: "node",
        nodeId: "north-0",
        kind: "meter",
        title: meterBlock.title,
        block: meterBlock,
        inputs: [],
        presentedMetrics: [],
      },
    ],
  };
  await renderSurfaceView(FleetView, "/nodes", {
    "/api/nodes?include=status": directory,
    "/api/lens-results?scope=node&kinds=meter%2Cstat": lensResults,
  });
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
    } else {
      expect(style.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      colors.add(style.backgroundColor);
    }
  }
  expect(colors.size).toBe(5);
  const firstCard = page.getByRole("link", { name: /\bnorth-0\b/u });
  await expect.element(firstCard.getByText("0.42")).toBeVisible();
  await expect
    .element(firstCard.getByRole("progressbar", { name: "内存" }))
    .toBeVisible();
});

it.each([
  { field: "topologyConflicts", value: undefined },
  { field: "nodeIndicator", value: undefined },
  { field: "topologyConflicts", value: {} },
])(
  "retries a node directory entry with $field set to $value and accepts empty collections",
  async ({ field, value }) => {
    const surface = networkSurface();
    const directory = directoryWithStatus(surface);
    const node = { ...directory.nodes[0]!, topologyConflicts: [] };
    const statusPath = `/api/nodes?at=${directory.at}&include=status`;
    const lensesPath = `/api/lens-results?scope=node&at=${directory.at}&kinds=meter%2Cstat`;
    const responses: Record<string, unknown> = {
      [statusPath]: { at: directory.at, nodes: [{ ...node, [field]: value }] },
      [lensesPath]: emptyNodeLensResults(directory.at),
    };
    await renderSurfaceView(FleetView, `/nodes?at=${directory.at}`, responses);
    const retry = page.getByRole("button", { name: "重试" });
    await expect.element(retry).toBeVisible();
    responses[statusPath] = { at: directory.at, nodes: [node] };
    await retry.click();
    await expect
      .element(page.getByRole("heading", { name: node.title }))
      .toBeVisible();
  },
);
