import {
  lensUnits,
  type LensResultResponse,
  type LensResultsCollection,
  type ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/state/api.ts";
import FleetView from "../src/views/FleetView.vue";
import {
  directoryWithStatus,
  emptyNodeLensResults,
  networkSurface,
} from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

it("shows each node state as a labeled dot and pairs compact lens cards in parallel without check counts", async () => {
  await page.viewport(1280, 900);
  const surface = networkSurface();
  const directory = directoryWithStatus(surface);
  const loadBlock: ViewBlock = {
    kind: "stat",
    lensId: "load",
    blockId: "load:north-0",
    title: "负载",
    value: 0.42,
    subtitle: "1 分钟",
    stale: false,
  };
  const uptimeBlock: ViewBlock = {
    kind: "stat",
    lensId: "expiry",
    blockId: "expiry:north-0",
    title: "实例到期",
    value: surface.at + 12_000_000,
    unit: lensUnits.countdown,
    stale: true,
  };
  const meterBlock: ViewBlock = {
    kind: "meter",
    lensId: "renewal",
    blockId: "renewal:north-0",
    title: "续期区间",
    current: surface.at + 60_000,
    max: surface.at + 3_600_005,
    ratio: 0.5,
    unit: lensUnits.countdown,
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
        blockId: loadBlock.blockId,
        scope: "node",
        nodeId: "north-0",
        kind: "stat",
        title: loadBlock.title,
        block: loadBlock,
        inputs: [],
      },
      {
        status: "available",
        lensId: "expiry",
        blockId: uptimeBlock.blockId,
        scope: "node",
        nodeId: "north-0",
        kind: "stat",
        title: uptimeBlock.title,
        block: uptimeBlock,
        inputs: [],
      },
      {
        status: "available",
        lensId: "renewal",
        blockId: meterBlock.blockId,
        scope: "node",
        nodeId: "north-0",
        kind: "meter",
        title: meterBlock.title,
        block: meterBlock,
        inputs: [],
      },
    ],
  };
  const router = await renderSurfaceView(FleetView, "/nodes", {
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
  const firstCard = page.getByRole("article", { name: /\bnorth-0\b/u });
  await expect.element(firstCard.getByText("0.42")).toBeVisible();
  const expiry = firstCard.getByText("剩余 3 小时 20 分钟", { exact: true });
  await expect
    .element(expiry)
    .toHaveAttribute("title", "2025-01-01 03:20:00 UTC");
  const meterReading = firstCard.getByText("剩余 1 分钟 / 剩余 1 小时", {
    exact: true,
  });
  await expect
    .element(meterReading)
    .toHaveAttribute(
      "title",
      "2025-01-01 00:01:00 UTC / 2025-01-01 01:00:00.005 UTC",
    );
  const renewal = firstCard.getByRole("progressbar", { name: "续期区间" });
  await expect
    .element(renewal)
    .toHaveAttribute("aria-valuetext", "剩余 1 分钟 / 剩余 1 小时");
  for (const title of ["负载", "实例到期", "续期区间"]) {
    await expect
      .element(firstCard.getByRole("button", { name: title, exact: true }))
      .not.toBeInTheDocument();
  }

  const loadTile = firstCard
    .element()
    .querySelector<HTMLElement>('[data-block-id="load:north-0"]')!;
  const expiryTile = firstCard
    .element()
    .querySelector<HTMLElement>('[data-block-id="expiry:north-0"]')!;
  const loadRect = loadTile.getBoundingClientRect();
  const expiryRect = expiryTile.getBoundingClientRect();
  expect(renewal.element().getBoundingClientRect().bottom).toBeLessThan(
    loadRect.top,
  );
  expect(Math.abs(loadRect.top - expiryRect.top)).toBeLessThanOrEqual(1);
  expect(expiryRect.left).toBeGreaterThanOrEqual(loadRect.right - 1);
  expect(Math.abs(loadRect.width - expiryRect.width)).toBeLessThanOrEqual(1);
  for (const reading of [expiry, meterReading]) {
    const rect = reading.element().getBoundingClientRect();
    expect(
      document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      ),
    ).toBe(reading.element());
  }
  await expiry.click();
  expect(router.currentRoute.value.path).toBe(directory.nodes[0]!.href);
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

it("retries failed meter and stat compact cards in place using observationAt without navigating away", async ({
  onTestFinished,
}) => {
  const surface = networkSurface();
  const directory = directoryWithStatus(surface);
  const node = directory.nodes[0]!;
  const serverAt = surface.at - 12_000;
  const meterRetryCalls: string[] = [];
  const statRetryCalls: string[] = [];
  const meterRecovered: ViewBlock = {
    kind: "meter",
    lensId: "memory",
    blockId: "memory:north-0",
    title: "内存",
    current: 512,
    max: 1024,
    ratio: 0.5,
    stale: false,
  };
  const statRecovered: ViewBlock = {
    kind: "stat",
    lensId: "load",
    blockId: "load:north-0",
    title: "负载",
    value: "0.42",
    stale: false,
  };
  const lensResults: LensResultsCollection = {
    at: serverAt,
    scope: "node",
    versionScope: "current",
    items: [
      {
        status: "failed",
        lensId: "memory",
        blockId: meterRecovered.blockId,
        nodeId: node.nodeId,
        scope: "node",
        kind: "meter",
        title: "内存",
        errorCode: "lens_evaluation_failed",
        error: "timeout",
      },
      {
        status: "failed",
        lensId: "load",
        blockId: statRecovered.blockId,
        nodeId: node.nodeId,
        scope: "node",
        kind: "stat",
        title: "负载",
        errorCode: "lens_evaluation_failed",
        error: "timeout",
      },
    ],
  };

  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/nodes") {
        return Promise.resolve(Response.json({ at: serverAt, nodes: [node] }));
      }
      if (url.pathname === "/api/lens-results") {
        return Promise.resolve(Response.json(lensResults));
      }
      if (url.pathname === "/api/lenses/memory/result") {
        meterRetryCalls.push(url.search);
        return Promise.resolve(
          Response.json({
            at: serverAt,
            versionScope: "current",
            item: {
              status: "available",
              lensId: "memory",
              blockId: meterRecovered.blockId,
              nodeId: node.nodeId,
              scope: "node",
              kind: "meter",
              title: "内存",
              block: meterRecovered,
              inputs: [],
            },
          } satisfies LensResultResponse),
        );
      }
      if (url.pathname === "/api/lenses/load/result") {
        statRetryCalls.push(url.search);
        return Promise.resolve(
          Response.json({
            at: serverAt,
            versionScope: "current",
            item: {
              status: "available",
              lensId: "load",
              blockId: statRecovered.blockId,
              nodeId: node.nodeId,
              scope: "node",
              kind: "stat",
              title: "负载",
              block: statRecovered,
              inputs: [],
            },
          } satisfies LensResultResponse),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/nodes", component: FleetView },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/nodes");
  await render(FleetView, { global: { plugins: [router] } });

  const card = page.getByRole("article", { name: node.title });
  await expect.element(card).toBeVisible();
  const retryButtons = card.getByRole("button", { name: "重试" });
  expect(retryButtons.elements()).toHaveLength(2);
  for (const button of retryButtons.elements()) {
    expect(button.closest("a")).toBeNull();
  }

  await retryButtons.nth(0).click();
  await expect
    .element(card.getByRole("progressbar", { name: "内存" }))
    .toBeVisible();
  expect(router.currentRoute.value.fullPath).toBe("/nodes");
  expect(new URLSearchParams(meterRetryCalls[0] ?? "").toString()).toBe(
    new URLSearchParams({ at: String(serverAt), node: node.nodeId }).toString(),
  );

  await card.getByRole("button", { name: "重试" }).click();
  await expect.element(card.getByText("0.42")).toBeVisible();
  expect(router.currentRoute.value.fullPath).toBe("/nodes");
  expect(new URLSearchParams(statRetryCalls[0] ?? "").toString()).toBe(
    new URLSearchParams({ at: String(serverAt), node: node.nodeId }).toString(),
  );

  // Clicking the lower body / meter area outside the title still navigates via the stretched card link.
  const cardEl = card.element();
  const linkEl = card.getByRole("link").element();
  const cardRect = cardEl.getBoundingClientRect();
  const linkRect = linkEl.getBoundingClientRect();
  const lowerY = Math.min(cardRect.bottom - 10, linkRect.bottom + 24);
  const hitEl = document.elementFromPoint(
    cardRect.left + cardRect.width / 2,
    lowerY,
  );
  expect(hitEl).toBe(linkEl);
  expect(getComputedStyle(linkEl).cursor).toBe("pointer");
  await card.click({
    position: {
      x: Math.round(cardRect.width / 2),
      y: Math.round(lowerY - cardRect.top),
    },
  });
  await expect.poll(() => router.currentRoute.value.fullPath).toBe(node.href);
});
