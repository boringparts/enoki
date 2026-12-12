import {
  lensUnits,
  type LensResultResponse,
  type LensResultsCollection,
  type ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/state/api.ts";
import NodeDirectoryView from "../src/views/NodeDirectoryView.vue";
import {
  directoryWithStatus,
  emptyNodeLensResults,
  networkSurface,
} from "./network-surface.ts";
import { overrideBrowserTimeZone, renderSurfaceView } from "./surface-view.ts";

it("places the directory in the shortest columns at each breakpoint and preserves its keyboard order", async () => {
  await page.viewport(639, 900);
  const directory = directoryWithStatus(networkSurface());
  const nodes = directory.nodes.slice(0, 8).map((node, index) => ({
    ...node,
    ...(index === 0
      ? { role: "Remote observability coordinator ".repeat(30) }
      : {}),
  }));
  const router = await renderSurfaceView(
    NodeDirectoryView,
    `/nodes?at=${directory.at}`,
    {
      [`/api/nodes?at=${directory.at}&include=status`]: { ...directory, nodes },
      [`/api/lens-results?scope=node&at=${directory.at}&kinds=meter%2Cstat`]:
        emptyNodeLensResults(directory.at),
    },
  );
  const cards = page.getByRole("article");
  await expect.element(cards.first()).toBeVisible();

  for (const [width, columns] of [
    [639, 1],
    [640, 2],
    [1023, 2],
    [1024, 3],
    [1279, 3],
    [1280, 4],
  ] as const) {
    await page.viewport(width, 900);
    await expect
      .poll(() => {
        const rects = cards
          .elements()
          .map((card) => card.getBoundingClientRect());
        return new Set(rects.map(({ left }) => Math.round(left))).size;
      })
      .toBe(columns);
    const rects = cards.elements().map((card) => card.getBoundingClientRect());
    const firstRow = rects.slice(0, columns);
    const preceding = firstRow[columns === 1 ? 0 : 1]!;
    const next = rects[columns]!;
    expect(firstRow.map(({ left }) => left)).toEqual(
      [...firstRow].map(({ left }) => left).sort((a, b) => a - b),
    );
    expect(
      firstRow.every(({ top }) => Math.abs(top - rects[0]!.top) <= 1),
    ).toBe(true);
    expect(Math.abs(next.left - preceding.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(next.top - preceding.bottom - 16)).toBeLessThanOrEqual(1);
    if (columns > 1) expect(next.top).toBeLessThan(rects[0]!.bottom);
    for (const { right } of rects) expect(right).toBeLessThanOrEqual(width);
  }

  const links = cards.getByRole("link");
  expect(links.elements().map((link) => link.getAttribute("href"))).toEqual(
    nodes.map((node) => `${node.href}?at=${directory.at}`),
  );
  (links.first().element() as HTMLElement).focus();
  for (let index = 1; index < nodes.length; index += 1) {
    await userEvent.keyboard("{Tab}");
    await expect.element(links.nth(index)).toHaveFocus();
  }
  await userEvent.keyboard("{Enter}");
  expect(router.currentRoute.value.fullPath).toBe(
    `${nodes.at(-1)!.href}?at=${directory.at}`,
  );
});

it("keeps existing cards in their columns when data grows and repacks for a changed directory", async () => {
  await page.viewport(800, 900);
  const directory = directoryWithStatus(networkSurface());
  const [first, second, third, fourth, fifth] = directory.nodes;
  const listPath = `/api/nodes?at=${directory.at}&include=status`;
  const lensesPath = `/api/lens-results?scope=node&at=${directory.at}&kinds=meter%2Cstat`;
  const responses = {
    [listPath]: { ...directory, nodes: [first!, second!, third!, fourth!] },
    [lensesPath]: emptyNodeLensResults(directory.at),
  };
  await renderSurfaceView(
    NodeDirectoryView,
    `/nodes?at=${directory.at}`,
    responses,
  );
  const cards = page.getByRole("article");
  await expect.element(cards.first()).toBeVisible();
  const before = cards.elements().map((card) => card.getBoundingClientRect());

  const block = {
    kind: "stat",
    lensId: "details",
    blockId: "details:north-0",
    title: "进程说明",
    value: "Observability data archive coordinator ".repeat(40).trim(),
    stale: false,
  } satisfies ViewBlock;
  responses[lensesPath] = {
    ...emptyNodeLensResults(directory.at),
    items: [
      {
        status: "available",
        lensId: block.lensId,
        blockId: block.blockId,
        scope: "node",
        nodeId: first!.nodeId,
        kind: block.kind,
        title: block.title,
        block,
        inputs: [],
      },
    ],
  };
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(cards.first().getByText(block.title)).toBeVisible();
  await expect
    .poll(() => {
      const [a, , c] = cards
        .elements()
        .map((card) => card.getBoundingClientRect());
      return Math.abs(c!.top - a!.bottom - 16);
    })
    .toBeLessThanOrEqual(1);
  const after = cards.elements().map((card) => card.getBoundingClientRect());
  expect(after.map(({ left }) => left)).toEqual(before.map(({ left }) => left));
  expect(after[2]!.top).toBeGreaterThan(before[2]!.top + 100);
  expect(after[1]!.top).toBe(before[1]!.top);
  expect(after[3]!.top).toBe(before[3]!.top);

  // Moving the tall card to the second column allows both later cards to pack beneath the first.
  responses[listPath] = {
    ...directory,
    nodes: [second!, first!, third!, fourth!],
  };
  document.dispatchEvent(new Event("visibilitychange"));
  await expect
    .poll(() => cards.elements().map((card) => card.getAttribute("aria-label")))
    .toEqual([second!.title, first!.title, third!.title, fourth!.title]);
  const reordered = cards
    .elements()
    .map((card) => card.getBoundingClientRect());
  expect(reordered[2]!.left).toBe(reordered[0]!.left);
  expect(reordered[3]!.left).toBe(reordered[0]!.left);
  expect(reordered[3]!.top).toBeLessThan(reordered[1]!.bottom);

  responses[listPath] = {
    ...directory,
    nodes: [second!, first!, third!, fifth!],
  };
  responses[lensesPath] = emptyNodeLensResults(directory.at);
  document.dispatchEvent(new Event("visibilitychange"));
  await expect
    .element(page.getByRole("article", { name: fifth!.title }))
    .toBeVisible();
  const replaced = cards.elements().map((card) => card.getBoundingClientRect());
  expect(replaced[3]!.left).toBe(replaced[1]!.left);
  expect(
    Math.abs(replaced[3]!.top - replaced[1]!.bottom - 16),
  ).toBeLessThanOrEqual(1);
});

it("shows partial meter readings and decorative empty tracks at the normal height", async () => {
  await page.viewport(800, 900);
  const directory = directoryWithStatus(networkSurface());
  const node = directory.nodes[0]!;
  const gib = 1024 ** 3;
  const unit = lensUnits.bytes;
  const target = { scope: "node", nodeId: node.nodeId, kind: "meter" } as const;
  const items: LensResultsCollection["items"] = [
    { lensId: "used", title: "当月用量", current: 24 * gib, ratio: 0.24 },
    { lensId: "new", title: "新账期", current: 0, ratio: 0 },
  ].map(({ lensId, title, current, ratio }) => {
    const blockId = `${lensId}:${node.nodeId}`;
    return {
      ...target,
      status: "available",
      lensId,
      blockId,
      title,
      block: {
        kind: "meter",
        lensId,
        blockId,
        title,
        current,
        max: 100 * gib,
        ratio,
        unit,
        stale: false,
      },
      inputs: [],
    };
  });
  const missing = [
    {
      title: "容量已知",
      partial: { max: 100 * gib, unit },
      reading: "数据不足 / 100 GiB",
    },
    {
      title: "用量已知",
      partial: { current: 14.89 * gib, unit },
      reading: "14.89 GiB / 数据不足",
    },
    { title: "缺少读数", partial: undefined, reading: "数据不足" },
  ];
  for (const [index, { title, partial }] of missing.entries()) {
    items.push({
      ...target,
      status: "insufficient",
      lensId: `missing-${index}`,
      blockId: `missing-${index}:${node.nodeId}`,
      title,
      ...(partial === undefined ? {} : { partial }),
    });
  }

  await renderSurfaceView(NodeDirectoryView, "/nodes", {
    "/api/nodes?include=status": { ...directory, nodes: [node] },
    "/api/lens-results?scope=node&kinds=meter%2Cstat": {
      ...emptyNodeLensResults(directory.at),
      items,
    },
  });
  const card = page.getByRole("article", { name: node.title });
  const normal = card.getByRole("progressbar", { name: "当月用量" });
  await expect.element(normal).toHaveAttribute("aria-valuemin", "0");
  await expect.element(normal).toHaveAttribute("aria-valuemax", "100");
  await expect.element(normal).toHaveAttribute("aria-valuenow", "24");
  await expect
    .element(normal)
    .toHaveAttribute("aria-valuetext", "24 GiB / 100 GiB");
  const { height, width } = normal.element().getBoundingClientRect();
  expect(
    normal.element().firstElementChild!.getBoundingClientRect().width / width,
  ).toBeCloseTo(0.24);
  const zero = card.getByRole("progressbar", { name: "新账期" });
  await expect.element(zero).toHaveAttribute("aria-valuenow", "0");
  await expect
    .element(card.getByText("0 B / 100 GiB", { exact: true }))
    .toBeVisible();
  expect(zero.element().getBoundingClientRect().height).toBe(height);
  expect(zero.element().firstElementChild!.getBoundingClientRect().width).toBe(
    0,
  );

  for (const { title, reading } of missing) {
    const label = card.getByText(title, { exact: true });
    const item = label.element().closest("li")!;
    const value = page.elementLocator(item).getByText(reading, { exact: true });
    await expect.element(value).toBeVisible();
    expect(
      Math.abs(
        value.element().getBoundingClientRect().top -
          label.element().getBoundingClientRect().top,
      ),
    ).toBeLessThanOrEqual(1);
    const track = item.querySelector(
      '[data-block-content] [aria-hidden="true"]',
    )!;
    expect(track.getBoundingClientRect().height).toBe(height);
    expect(track.childElementCount).toBe(0);
    expect(item.querySelector("[data-block-overlay]")).toBeNull();
    await expect
      .element(card.getByRole("progressbar", { name: title }))
      .not.toBeInTheDocument();
  }
});

it("shows each node state as a labeled dot and pairs compact lens cards in parallel without check counts", async () => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(1280, 900);
  const surface = networkSurface();
  const directory = directoryWithStatus(surface);
  const loadBlock: ViewBlock = {
    kind: "stat",
    lensId: "load",
    blockId: "load:north-0",
    title: "负载",
    value: 0.42,
    stale: false,
  };
  const expiryBlock: ViewBlock = {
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
        blockId: expiryBlock.blockId,
        scope: "node",
        nodeId: "north-0",
        kind: "stat",
        title: expiryBlock.title,
        block: expiryBlock,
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
  const router = await renderSurfaceView(NodeDirectoryView, "/nodes", {
    "/api/nodes?include=status": directory,
    "/api/lens-results?scope=node&kinds=meter%2Cstat": lensResults,
  });
  const cards = page.getByRole("list").getByRole("link");
  await expect.element(cards.first()).toBeVisible();
  expect(cards.elements()).toHaveLength(24);

  const colors = new Set<string>();
  for (const [index, label] of [
    "严重",
    "预警",
    "预期休眠",
    "正常",
    "未纳管",
  ].entries()) {
    const card = page.getByRole("link", {
      name: new RegExp(`\\bnorth-${index}\\b`, "u"),
    });
    const dot = card.getByRole("img", { name: label, exact: true });
    await expect.element(dot).toBeVisible();
    expect(card.element().textContent).not.toContain(label);
    const style = getComputedStyle(dot.element());
    if (label === "未纳管") {
      expect(style.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(style.borderTopStyle).toBe("solid");
    } else {
      expect(style.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      colors.add(style.backgroundColor);
    }
  }
  expect(colors.size).toBe(4);
  const firstCard = page.getByRole("article", { name: /\bnorth-0\b/u });
  await expect.element(firstCard.getByText("0.42")).toBeVisible();
  const expiry = firstCard.getByText("剩余 3 小时 20 分钟", { exact: true });
  await expect.element(expiry).toHaveAttribute("title", "2025-01-01 11:20:00");
  const meterReading = firstCard.getByText("剩余 1 分钟 / 剩余 1 小时", {
    exact: true,
  });
  await expect
    .element(meterReading)
    .toHaveAttribute("title", "2025-01-01 08:01:00 / 2025-01-01 09:00:00.005");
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
    const emptyAt = directory.at + 1;
    const statusPath = `/api/nodes?at=${directory.at}&include=status`;
    const lensesPath = `/api/lens-results?scope=node&at=${directory.at}&kinds=meter%2Cstat`;
    const responses: Record<string, unknown> = {
      [statusPath]: { at: directory.at, nodes: [{ ...node, [field]: value }] },
      [lensesPath]: emptyNodeLensResults(directory.at),
      [`/api/nodes?at=${emptyAt}&include=status`]: { at: emptyAt, nodes: [] },
      [`/api/lens-results?scope=node&at=${emptyAt}&kinds=meter%2Cstat`]:
        emptyNodeLensResults(emptyAt),
    };
    const router = await renderSurfaceView(
      NodeDirectoryView,
      `/nodes?at=${directory.at}`,
      responses,
      {
        invalidResponses: [statusPath],
      },
    );
    const retry = page.getByRole("button", { name: "重试" });
    await expect.element(retry).toBeVisible();
    responses[statusPath] = { at: directory.at, nodes: [node] };
    await retry.click();
    await expect
      .element(page.getByRole("heading", { name: node.title }))
      .toBeVisible();
    await router.push(`/nodes?at=${emptyAt}`);
    const empty = page.getByRole("status").getByText("暂无节点。");
    await expect.element(empty).toBeVisible();
    const bounds = empty.element().getBoundingClientRect();
    expect(bounds.left + bounds.width / 2).toBeCloseTo(
      document.documentElement.clientWidth / 2,
      0,
    );
  },
);

it("retries failed meter and stat compact cards in place using observationAt without navigating away", async ({
  onTestFinished,
}) => {
  await page.viewport(639, 900);
  const surface = networkSurface();
  const directory = directoryWithStatus(surface);
  const node = directory.nodes[0]!;
  const follower = directory.nodes[4]!;
  const nodes = [
    node,
    ...directory.nodes.slice(1, 4).map((entry) => ({
      ...entry,
      role: "Remote observability coordinator ".repeat(30),
    })),
    follower,
  ];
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
    unit: lensUnits.custom({ suffix: "historical archive capacity units" }),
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
  const cores = {
    ...statRecovered,
    lensId: "cores",
    blockId: "cores:north-0",
    title: "逻辑 CPU",
    value: 8,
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
      {
        status: "available",
        lensId: cores.lensId,
        blockId: cores.blockId,
        nodeId: node.nodeId,
        scope: "node",
        kind: cores.kind,
        title: cores.title,
        block: cores,
        inputs: [],
      },
    ],
  };

  const directoryReady = Promise.withResolvers<void>();
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/nodes") {
        return directoryReady.promise.then(() =>
          Response.json({ at: serverAt, nodes }),
        );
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
      { path: "/nodes", component: NodeDirectoryView },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/nodes");
  await render(NodeDirectoryView, { global: { plugins: [router] } });

  const loading = page.getByRole("status", { name: "内容加载中" });
  await expect.element(loading).toBeVisible();
  for (const [width, columns] of [
    [639, 1],
    [640, 2],
    [1024, 3],
    [1280, 4],
  ] as const) {
    await page.viewport(width, 900);
    const cards = loading.element().querySelectorAll("ul > li");
    const lefts = Array.from(cards, (card) =>
      Math.round(card.getBoundingClientRect().left),
    );
    expect(new Set(lefts).size).toBe(columns);
  }
  directoryReady.resolve();

  const card = page.getByRole("article", { name: node.title });
  await expect.element(card).toBeVisible();
  const retryButtons = card.getByRole("button", { name: "重试" });
  expect(retryButtons.elements()).toHaveLength(2);
  for (const button of retryButtons.elements()) {
    expect(button.closest("a")).toBeNull();
  }
  const meter = card
    .getByText("内存", { exact: true })
    .element()
    .closest("li")!;
  const meterContent = meter.querySelector("[data-block-content]")!;
  expect(meter.querySelector("[data-block-overlay]")).toBeNull();
  await expect
    .element(
      page
        .elementLocator(meter)
        .getByRole("status")
        .getByText("计算失败", { exact: true }),
    )
    .toBeVisible();
  const emptyMeterHeight = meterContent.getBoundingClientRect().height;
  const stat = card.getByText("负载", { exact: true }).element().closest("li")!;
  const statContent = stat.querySelector("[data-block-content]")!;
  const statGlass = stat
    .querySelector("[data-block-overlay]")!
    .getBoundingClientRect();
  const covered = statContent.getBoundingClientRect();
  for (const edge of ["top", "right", "bottom", "left"] as const) {
    expect(Math.abs(statGlass[edge] - covered[edge])).toBeLessThanOrEqual(1);
  }
  const adjacentValue = card
    .getByText(cores.title)
    .element()
    .closest("li")!
    .querySelector("[data-block-content]")!
    .getBoundingClientRect();
  expect(adjacentValue.height).toBe(covered.height);
  expect(adjacentValue.top).toBe(covered.top);

  const nextCard = page.getByRole("article", { name: follower.title });
  const nextBeforeRetry = nextCard.element().getBoundingClientRect();
  const cardBeforeRetry = card.element().getBoundingClientRect();
  expect(nextBeforeRetry.left).toBe(cardBeforeRetry.left);
  expect(
    Math.abs(nextBeforeRetry.top - cardBeforeRetry.bottom - 16),
  ).toBeLessThanOrEqual(1);

  const meterRetry = retryButtons.first().element() as HTMLElement;
  const retryRect = meterRetry.getBoundingClientRect();
  expect(
    document.elementFromPoint(
      retryRect.left + retryRect.width / 2,
      retryRect.top + retryRect.height / 2,
    ),
  ).toBe(meterRetry);
  meterRetry.focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(card.getByRole("progressbar", { name: "内存" }))
    .toBeVisible();
  expect(meterContent.getBoundingClientRect().height).toBe(emptyMeterHeight);
  await expect
    .poll(() => nextCard.element().getBoundingClientRect().top)
    .toBeGreaterThan(nextBeforeRetry.top);
  const nextAfterRetry = nextCard.element().getBoundingClientRect();
  const cardAfterRetry = card.element().getBoundingClientRect();
  expect(nextAfterRetry.left).toBe(nextBeforeRetry.left);
  expect(
    Math.abs(nextAfterRetry.top - cardAfterRetry.bottom - 16),
  ).toBeLessThanOrEqual(1);
  expect(router.currentRoute.value.fullPath).toBe("/nodes");
  expect(new URLSearchParams(meterRetryCalls[0] ?? "").toString()).toBe(
    new URLSearchParams({ at: String(serverAt), node: node.nodeId }).toString(),
  );

  await card.getByRole("button", { name: "重试" }).click();
  await expect.element(card.getByText("0.42")).toBeVisible();
  expect(statContent.getBoundingClientRect().height).toBe(covered.height);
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
