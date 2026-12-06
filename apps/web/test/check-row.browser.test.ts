import {
  encodeCheckEvaluationId,
  recentCheckEvaluationLimit,
  type CheckCounts,
  type CheckResultCollectionItem,
  type CheckResultsCollection,
  type CheckUptime,
  type CheckUptimeSummary,
  type LensResultsCollection,
  type NodeSurface,
  type RecordedCheckEvaluation,
} from "@enoki/core";
import { expect, it } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { h } from "vue";

import GlobalView from "../src/views/GlobalView.vue";
import NodeView from "../src/views/NodeView.vue";
import TopologyView from "../src/views/TopologyView.vue";
import {
  emptyNodeLensResults,
  networkSurface,
  topologyWithStatus,
} from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

const dayMs = 86_400_000;

function makeDays(
  at: number,
  todayCounts: CheckCounts,
): CheckUptimeSummary["days"] {
  const from = (Math.floor(at / dayMs) - 89) * dayMs;
  return Array.from({ length: 90 }, (_entry, index) => ({
    from: from + index * dayMs,
    counts:
      index === 89 ? todayCounts : { up: 0, degraded: 0, down: 0, unknown: 0 },
  }));
}

function makeUptimeSummary(
  at: number,
  counts: CheckCounts,
  overrides: Partial<CheckUptimeSummary> = {},
): CheckUptimeSummary {
  const from = (Math.floor(at / dayMs) - 89) * dayMs;
  const known = counts.up + counts.degraded + counts.down;
  return {
    from,
    to: at,
    status: "available",
    availability: known === 0 ? null : counts.up / known,
    counts,
    days: makeDays(at, counts),
    gaps: [],
    ...overrides,
  };
}

function makeEval(
  checkId: string,
  observedAt: number,
  outcome: RecordedCheckEvaluation["outcome"],
  trigger = `sweep:${observedAt}`,
  revisionId = 1,
): RecordedCheckEvaluation {
  return {
    evaluationId: encodeCheckEvaluationId(observedAt, trigger),
    checkId,
    observedAt,
    revisionId,
    outcome,
  };
}

function makeCheckRow(
  at: number,
  checkId: string,
  name: string,
  counts: CheckCounts,
  evaluations: RecordedCheckEvaluation[],
  options: {
    revisionId?: number;
    hasLegacyGap?: boolean;
    outOfRetention?: boolean;
    uptimeOverrides?: Partial<CheckUptimeSummary>;
  } = {},
): CheckUptime {
  const uptime = makeUptimeSummary(at, counts, options.uptimeOverrides);
  const lastOutcome = evaluations.at(-1)?.outcome;
  const surfaceFields =
    lastOutcome?.status === "failed"
      ? {
          status: "failed" as const,
          errorCode: "check_evaluation_failed" as const,
          error: lastOutcome.error,
          ...(lastOutcome.lastConfirmed === undefined
            ? {}
            : {
                lastConfirmed: {
                  ...lastOutcome.lastConfirmed,
                  revisionId: options.revisionId ?? 1,
                },
              }),
        }
      : {
          status: "evaluated" as const,
          verdict: lastOutcome?.verdict ?? {
            state: "unknown" as const,
            detail: "Pending evaluation",
          },
        };
  return {
    checkId,
    revisionId: options.revisionId ?? 1,
    name,
    sourceId: "n00000001",
    ...surfaceFields,
    counts: uptime.counts,
    days: uptime.days,
    recent: {
      evaluations,
      hasLegacyGap: options.hasLegacyGap ?? false,
      ...(options.outOfRetention === undefined
        ? {}
        : { outOfRetention: options.outOfRetention }),
    },
    uptime,
  };
}

function expectMatchingStripLayout(overlay: Element, populatedStrip: Element) {
  const overlayRect = overlay.getBoundingClientRect();
  const stripRect = populatedStrip.getBoundingClientRect();
  const slots = overlay.parentElement!.querySelectorAll(
    "[data-check-underlay-slot]",
  );
  const dots = populatedStrip.querySelectorAll("button");
  expect(slots).toHaveLength(dots.length);
  expect(overlayRect.left).toBeCloseTo(stripRect.left, 0);
  expect(overlayRect.width).toBeCloseTo(stripRect.width, 0);
  expect(overlayRect.height).toBeCloseTo(stripRect.height, 0);
  for (const [index, dot] of dots.entries()) {
    const dotRect = dot.getBoundingClientRect();
    const slotRect = slots[index]!.getBoundingClientRect();
    expect(slotRect.width).toBeCloseTo(dotRect.width, 0);
    expect(slotRect.height).toBeCloseTo(dotRect.height, 0);
    expect(slotRect.left - overlayRect.left).toBeCloseTo(
      dotRect.left - stripRect.left,
      0,
    );
    expect(slotRect.top - overlayRect.top).toBeCloseTo(
      dotRect.top - stripRect.top,
      0,
    );
  }
}

it("renders exact pill threshold colors without rounding up, removes persistent heading, and opens period and daily counts", async () => {
  await page.viewport(1280, 820);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const rows: CheckUptime[] = [
    makeCheckRow(
      at,
      "exact-99",
      "Boundary 99",
      { up: 99, degraded: 1, down: 0, unknown: 40 },
      [
        makeEval("exact-99", at, {
          status: "evaluated",
          verdict: { state: "up", detail: "ok-99" },
        }),
      ],
    ),
    makeCheckRow(
      at,
      "below-99",
      "Boundary 98.9",
      { up: 9899, degraded: 101, down: 0, unknown: 0 },
      [
        makeEval("below-99", at, {
          status: "evaluated",
          verdict: { state: "degraded", detail: "slow-9899" },
        }),
      ],
    ),
    makeCheckRow(
      at,
      "exact-95",
      "Boundary 95",
      { up: 95, degraded: 0, down: 5, unknown: 0 },
      [
        makeEval("exact-95", at, {
          status: "evaluated",
          verdict: { state: "up", detail: "ok-95" },
        }),
      ],
    ),
    makeCheckRow(
      at,
      "below-95",
      "Boundary 94.9",
      { up: 949, degraded: 0, down: 51, unknown: 0 },
      [
        makeEval("below-95", at, {
          status: "evaluated",
          verdict: { state: "down", detail: "err-949" },
        }),
      ],
    ),
    makeCheckRow(
      at,
      "unknown-only",
      "Unknown only",
      { up: 0, degraded: 0, down: 0, unknown: 12 },
      [
        makeEval("unknown-only", at, {
          status: "evaluated",
          verdict: { state: "unknown", detail: "no data" },
        }),
      ],
    ),
    makeCheckRow(
      at,
      "fail-after-up",
      "Passes then fails",
      { up: 10, degraded: 0, down: 0, unknown: 0 },
      [
        makeEval("fail-after-up", at - 30_000, {
          status: "evaluated",
          verdict: { state: "up", detail: "prior-ok" },
        }),
        makeEval("fail-after-up", at, {
          status: "failed",
          errorCode: "check_evaluation_failed",
          error: "ReferenceError: probe is not defined",
          lastConfirmed: {
            verdict: { state: "up", detail: "prior-ok" },
            confirmedAt: at - 30_000,
          },
        }),
      ],
    ),
  ];

  const checkItems: CheckResultCollectionItem[] = rows.map(
    ({ counts: _c, days: _d, ...rest }) => ({
      ...rest,
      ownerNodeId: rest.sourceId,
    }),
  );

  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/check-results?at=${at}&include=recent%2Cuptime`]: {
      at,
      items: checkItems,
    } satisfies CheckResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items: [],
    } satisfies LensResultsCollection,
  });

  await expect
    .element(page.getByRole("button", { name: "90 天通过率 99%" }))
    .toBeVisible();

  const pillColor = (label: string) => {
    const el = page.getByRole("button", { name: label }).element();
    return getComputedStyle(el).backgroundColor;
  };
  const green99 = pillColor("90 天通过率 99%");
  const yellow989 = pillColor("90 天通过率 98.9%");
  const yellow95 = pillColor("90 天通过率 95%");
  const red949 = pillColor("90 天通过率 94.9%");
  const grayUnknown = pillColor("90 天通过率 —");
  const green100 = pillColor("90 天通过率 100%");

  expect(green99).toBe(green100);
  expect(yellow989).toBe(yellow95);
  expect(green99).not.toBe(yellow989);
  expect(yellow95).not.toBe(red949);
  expect(red949).not.toBe(grayUnknown);
  expect(green99).not.toBe(grayUnknown);

  // Opening the 99% pill displays UTC statistical period and daily counts.
  await page.getByRole("button", { name: "90 天通过率 99%" }).click();
  const statsDialog = page.getByRole("dialog", {
    name: "Boundary 99 90 天统计",
  });
  await expect.element(statsDialog).toBeVisible();
  await expect
    .element(statsDialog.getByText(/2025-01-10 12:00:00Z/u))
    .toBeVisible();
  await expect.element(statsDialog.getByText("2025-01-10")).toBeVisible();
  await expect.element(statsDialog.getByText(/通过 99/u)).toBeVisible();
  await expect.element(statsDialog.getByText(/未知 40/u)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(statsDialog).not.toBeInTheDocument();
});

it("lists each check once on NodeView, inspects >60 dots by hover, focus, and tap, and opens active revision source", async () => {
  await page.viewport(1280, 820);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const evals = Array.from({ length: 65 }, (_entry, idx) => {
    const time = at - (64 - idx) * 30_000;
    if (idx === 64) {
      return makeEval("busy", time, {
        status: "failed",
        errorCode: "check_evaluation_failed",
        error: "Timeout after 50ms",
        lastConfirmed: {
          verdict: { state: "up", detail: "eval-63" },
          confirmedAt: at - 30_000,
        },
      });
    }
    return makeEval("busy", time, {
      status: "evaluated",
      verdict: {
        state: idx === 62 ? "degraded" : "up",
        detail: `eval-${idx}`,
      },
    });
  });
  const row = makeCheckRow(
    at,
    "busy",
    "Busy check",
    { up: 63, degraded: 1, down: 0, unknown: 0 },
    evals.slice(-60),
    { revisionId: 2 },
  );
  const onboardedRow = makeCheckRow(
    at,
    "onboarded",
    "Freshly onboarded",
    { up: 1, degraded: 0, down: 0, unknown: 0 },
    [
      makeEval("onboarded", at, {
        status: "evaluated",
        verdict: { state: "up", detail: "first-check-pass" },
      }),
    ],
  );
  const base = networkSurface().nodes[0]!;
  const node: NodeSurface = {
    ...base,
    nodeId: "n00000001",
    href: "/nodes/n00000001",
    title: "Gateway",
    checks: [
      {
        checkId: "busy",
        revisionId: 2,
        name: "Busy check",
        sourceId: "n00000001",
        status: "failed",
        errorCode: "check_evaluation_failed",
        error: "Latest timeout",
        lastConfirmed: {
          verdict: { state: "up", detail: "eval-62" },
          revisionId: 2,
          confirmedAt: at - 60_000,
        },
      },
      {
        checkId: "onboarded",
        revisionId: 1,
        name: "Freshly onboarded",
        sourceId: "n00000001",
        status: "evaluated",
        verdict: { state: "up", detail: "first-check-pass" },
      },
    ],
    uptime: [row, onboardedRow],
  };

  await renderSurfaceView(
    { render: () => h(NodeView, { nodeId: node.nodeId }) },
    `${node.href}?at=${at}`,
    {
      [`/api${node.href}?at=${at}`]: node,
      [`/api/checks/busy?at=${at}`]: {
        checkId: "busy",
        revisions: [
          {
            revisionId: 2,
            activatedAt: at - 1_800_000,
            source: 'export default { name: "Busy check", ttlSeconds: 60 };',
          },
          {
            revisionId: 1,
            activatedAt: at - 3_600_000,
            endedAt: at - 1_800_000,
            source: 'export default { name: "Busy check", ttlSeconds: 30 };',
          },
        ],
      },
    },
  );

  const busyButton = page.getByRole("button", {
    name: "Busy check",
    exact: true,
  });
  await expect.element(busyButton).toBeVisible();
  expect(busyButton.elements()).toHaveLength(1);
  expect(
    page
      .getByRole("button", { name: "Freshly onboarded", exact: true })
      .elements(),
  ).toHaveLength(1);

  const busyRow = busyButton.element().closest("li")!;
  const strip = page
    .elementLocator(busyRow)
    .getByRole("group", { name: "近期求值记录" });
  await expect.element(strip).toBeVisible();
  const dots = strip.getByRole("button").elements();
  expect(dots).toHaveLength(60);

  // Oldest shown is eval-5 (65 - 60 = 5); newest on the right is failed eval-64.
  expect(dots[0]!.getAttribute("aria-label")).toContain("2025-01-10 11:30:30Z");
  const lastDot = dots[59]!;
  expect(lastDot.getAttribute("aria-label")).toContain("2025-01-10 12:00:00Z");
  expect(lastDot.getAttribute("aria-label")).toContain("执行失败");
  const lastStyle = getComputedStyle(lastDot);
  expect(lastStyle.backgroundImage).toContain("linear-gradient");

  // Layout order on desktop: always two left-aligned rows (pill + name, then strip below).
  const pillRect = page
    .elementLocator(busyRow)
    .getByRole("button", { name: /90 天通过率/u })
    .element()
    .getBoundingClientRect();
  const nameRect = busyButton.element().getBoundingClientRect();
  const stripRect = strip.element().getBoundingClientRect();
  expect(pillRect.right).toBeLessThanOrEqual(nameRect.left + 1);
  expect(Math.abs(pillRect.top - nameRect.top)).toBeLessThan(12);
  expect(stripRect.top).toBeGreaterThanOrEqual(
    Math.max(pillRect.bottom, nameRect.bottom) - 1,
  );
  expect(Math.abs(stripRect.left - pillRect.left)).toBeLessThanOrEqual(2);

  // Hover shows eval-62 output + UTC timestamp in a floating popover without shifting sibling rows.
  const nextRow = page
    .getByRole("button", { name: "Freshly onboarded", exact: true })
    .element()
    .closest("li")!;
  const nextRowTopBefore = nextRow.getBoundingClientRect().top;
  await page.elementLocator(dots[57]!).hover();
  const detailRegion = page.getByRole("region", {
    name: "Busy check 求值详情",
  });
  await expect.element(detailRegion.getByText("eval-62")).toBeVisible();
  await expect
    .element(detailRegion.getByText("2025-01-10 11:59:00Z"))
    .toBeVisible();
  expect(busyRow.contains(detailRegion.element())).toBe(false);
  expect(
    Math.abs(nextRow.getBoundingClientRect().top - nextRowTopBefore),
  ).toBeLessThan(1);
  const popoverRect = detailRegion.element().getBoundingClientRect();
  expect(popoverRect.left).toBeGreaterThanOrEqual(0);
  expect(popoverRect.right).toBeLessThanOrEqual(window.innerWidth);

  // Keyboard focus moves inspection to eval-63.
  (dots[58] as HTMLElement).focus();
  await expect.element(detailRegion.getByText("eval-63")).toBeVisible();

  // Click/tap pins failed dot with purple pill, original error, and lastConfirmed.
  await page.elementLocator(lastDot).click();
  await expect.element(detailRegion.getByText("执行失败")).toBeVisible();
  await expect
    .element(detailRegion.getByText("Timeout after 50ms"))
    .toBeVisible();
  await expect
    .element(
      detailRegion.getByText(/上次确认：通过.*2025-01-10 11:59:30Z.*eval-63/u),
    )
    .toBeVisible();

  // Clicking again unpins/closes detail.
  await page.elementLocator(lastDot).click();
  await expect.element(detailRegion).not.toBeInTheDocument();

  // Clicking check name opens CheckInspector with active revision source at `at`.
  await busyButton.click();
  const inspector = page.getByRole("dialog", { name: "Busy check" });
  await expect
    .element(inspector.getByText(/Busy check.*ttlSeconds: 60/u))
    .toBeVisible();
});

it("stacks into two left-aligned rows and scales visible dots to container width from mobile to desktop and drawers", async () => {
  await page.viewport(375, 700);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const evals = Array.from(
    { length: recentCheckEvaluationLimit },
    (_entry, idx) =>
      makeEval("mobile", at - (recentCheckEvaluationLimit - 1 - idx) * 30_000, {
        status: "evaluated",
        verdict: { state: "up", detail: `m-${idx}` },
      }),
  );
  const row = makeCheckRow(
    at,
    "mobile",
    "Very long check name visible without truncation",
    { up: recentCheckEvaluationLimit, degraded: 0, down: 0, unknown: 0 },
    evals,
  );
  const expired = makeCheckRow(
    at,
    "expired-mobile",
    "Expired mobile check",
    { up: 0, degraded: 0, down: 0, unknown: 0 },
    [],
    { outOfRetention: true },
  );
  const base = networkSurface().nodes[0]!;
  const node: NodeSurface = {
    ...base,
    nodeId: "n00000001",
    href: "/nodes/n00000001",
    title: "Gateway",
    checks: [],
    uptime: [row, expired],
  };

  await renderSurfaceView(
    { render: () => h(NodeView, { nodeId: node.nodeId }) },
    `${node.href}?at=${at}`,
    {
      [`/api${node.href}?at=${at}`]: node,
    },
  );

  const strip = page.getByRole("group", { name: "近期求值记录" });
  await expect.element(strip).toBeVisible();
  const status = page.getByRole("status").filter({ hasText: "数据不足" });
  await expect.element(status).toBeVisible();
  const visibleDots = strip.getByRole("button").elements();
  expect(visibleDots.length).toBeGreaterThan(0);
  expect(visibleDots.length).toBeLessThan(60);
  expect(visibleDots[0]!.getBoundingClientRect().width).toBeCloseTo(6, 0);
  expect(visibleDots.at(-1)!.getAttribute("aria-label")).toContain(
    "2025-01-10 12:00:00Z",
  );

  const pillRect = page
    .getByRole("button", { name: "90 天通过率 100%" })
    .element()
    .getBoundingClientRect();
  const nameRect = page
    .getByRole("button", {
      name: "Very long check name visible without truncation",
      exact: true,
    })
    .element()
    .getBoundingClientRect();
  const stripRect = strip.element().getBoundingClientRect();
  expect(stripRect.top).toBeGreaterThanOrEqual(nameRect.bottom - 1);
  expect(Math.abs(stripRect.left - pillRect.left)).toBeLessThanOrEqual(2);
  expectMatchingStripLayout(status.element(), strip.element());

  await page.viewport(900, 820);
  await expect
    .poll(() => strip.getByRole("button").elements().length)
    .toBeGreaterThan(60);
  const mediumCount = strip.getByRole("button").elements().length;
  expect(mediumCount).toBeLessThan(recentCheckEvaluationLimit);
  expectMatchingStripLayout(status.element(), strip.element());

  await page.viewport(1280, 820);
  await expect
    .poll(() => strip.getByRole("button").elements().length)
    .toBeGreaterThan(mediumCount);
  const wideDots = strip.getByRole("button").elements();
  expect(wideDots.length).toBeLessThanOrEqual(recentCheckEvaluationLimit);
  expect(wideDots[0]!.getBoundingClientRect().width).toBeCloseTo(6, 0);
  const widePillRect = page
    .getByRole("button", { name: "90 天通过率 100%" })
    .element()
    .getBoundingClientRect();
  expect(
    Math.abs(strip.element().getBoundingClientRect().left - widePillRect.left),
  ).toBeLessThanOrEqual(2);
  expectMatchingStripLayout(status.element(), strip.element());

  // The drawer constrains the strip independently of viewport width.
  const topology = networkSurface();
  const target = topology.nodes[0]!;
  await renderSurfaceView(TopologyView, `/topology?at=${at}`, {
    [`/api/topology?at=${at}&include=status%2CcheckLinks`]: {
      ...topologyWithStatus(topology),
      at,
    },
    [`/api/lens-results?scope=node&at=${at}&kinds=meter%2Cstat`]:
      emptyNodeLensResults(at),
    [`/api${target.href}?at=${at}`]: {
      ...target,
      uptime: [row, expired],
      checks: [],
    },
  });
  await page
    .getByRole("group", { name: "网络拓扑" })
    .getByRole("link", { name: target.title, exact: true })
    .click();
  const drawer = page.getByRole("dialog", { name: target.title });
  const drawerStrip = drawer.getByRole("group", { name: "近期求值记录" });
  await expect.element(drawerStrip).toBeVisible();
  const drawerStatus = drawer
    .getByRole("status")
    .filter({ hasText: "数据不足" });
  await expect.element(drawerStatus).toBeVisible();
  expect(drawerStrip.getByRole("button").elements().length).toBeLessThan(60);
  expectMatchingStripLayout(drawerStatus.element(), drawerStrip.element());
  const drawerPill = drawer
    .getByRole("button", { name: "90 天通过率 100%" })
    .element()
    .getBoundingClientRect();
  const drawerStripRect = drawerStrip.element().getBoundingClientRect();
  expect(drawerStripRect.top).toBeGreaterThan(drawerPill.bottom - 1);
  expect(Math.abs(drawerStripRect.left - drawerPill.left)).toBeLessThanOrEqual(
    2,
  );
});

it("displays an explicit legacy summary notice and coverage gap when per-evaluation details are absent", async () => {
  await page.viewport(1024, 768);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const row = makeCheckRow(
    at,
    "legacy",
    "Legacy check",
    { up: 4, degraded: 0, down: 1, unknown: 0 },
    [],
    {
      hasLegacyGap: true,
      uptimeOverrides: {
        status: "partial",
        gaps: [{ from: at - 89 * dayMs, to: at - 60 * dayMs }],
      },
    },
  );
  const base = networkSurface().nodes[0]!;
  const node: NodeSurface = {
    ...base,
    nodeId: "n00000001",
    href: "/nodes/n00000001",
    title: "Gateway",
    checks: [],
    uptime: [row],
  };
  await renderSurfaceView(
    { render: () => h(NodeView, { nodeId: node.nodeId }) },
    `${node.href}?at=${at}`,
    {
      [`/api${node.href}?at=${at}`]: node,
    },
  );
  const pill = page.getByRole("button", { name: "90 天通过率 80%" });
  await expect.element(pill).toBeVisible();
  await expect.element(page.getByText(/早期汇总.*逐次/u)).toBeVisible();

  await pill.click();
  const dialog = page.getByRole("dialog", { name: "Legacy check 90 天统计" });
  await expect.element(dialog.getByText(/部分覆盖/u)).toBeVisible();
  await expect
    .element(dialog.getByText(/早期小时汇总.*缺少逐次求值记录/u))
    .toBeVisible();
  expect(dialog.element().textContent).not.toContain("旧库");
  expect(dialog.element().textContent).not.toContain("四态");
});

it("distinguishes out-of-retention and insufficient check gaps from empty evaluation history without internal storage wording", async () => {
  await page.viewport(1024, 768);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const expiredRow = makeCheckRow(
    at,
    "expired",
    "Expired check",
    { up: 0, degraded: 0, down: 0, unknown: 0 },
    [],
    {
      outOfRetention: true,
      uptimeOverrides: {
        status: "insufficient",
        gaps: [{ from: at - 89 * dayMs, to: at }],
      },
    },
  );
  const historyInsufficientRow = makeCheckRow(
    at,
    "history-gap",
    "Insufficient history check",
    { up: 0, degraded: 0, down: 0, unknown: 0 },
    [],
    {
      uptimeOverrides: {
        status: "insufficient",
        gaps: [{ from: at - 89 * dayMs, to: at }],
      },
    },
  );
  const pendingRow = makeCheckRow(
    at,
    "pending-new",
    "Pending new check",
    { up: 0, degraded: 0, down: 0, unknown: 0 },
    [],
  );
  const populatedRow = makeCheckRow(
    at,
    "populated",
    "Populated check",
    { up: 1, degraded: 0, down: 0, unknown: 0 },
    Array.from({ length: recentCheckEvaluationLimit }, (_entry, idx) =>
      makeEval(
        "populated",
        at - (recentCheckEvaluationLimit - 1 - idx) * 30_000,
        {
          status: "evaluated",
          verdict: { state: "up", detail: `ok-${idx}` },
        },
      ),
    ),
  );
  const items: CheckResultCollectionItem[] = [
    expiredRow,
    historyInsufficientRow,
    pendingRow,
    populatedRow,
  ].map(({ counts: _c, days: _d, ...rest }) => ({
    ...rest,
    ownerNodeId: rest.sourceId,
  }));
  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/check-results?at=${at}&include=recent%2Cuptime`]: {
      at,
      items,
    } satisfies CheckResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items: [],
    } satisfies LensResultsCollection,
    [`/api/checks/expired?at=${at}`]: {
      checkId: "expired",
      revisions: [
        {
          revisionId: 1,
          activatedAt: at - dayMs,
          source: 'export default { name: "Expired check", ttlSeconds: 30 };',
        },
      ],
    },
  });

  const expiredItem = page
    .getByRole("listitem")
    .filter({ hasText: "Expired check" });
  const expiredStatus = expiredItem.getByRole("status");
  const expiredLabel = expiredStatus.getByText("数据不足");
  await expect.element(expiredLabel).toBeVisible();
  await expect
    .element(expiredItem.getByText("暂无求值记录"))
    .not.toBeInTheDocument();
  const expiredOverlay = expiredStatus.element();
  expect(getComputedStyle(expiredOverlay).backdropFilter).toContain("blur");
  expect(getComputedStyle(expiredOverlay).backgroundImage).toContain(
    "linear-gradient",
  );
  const populatedStrip = page
    .getByRole("listitem")
    .filter({ hasText: "Populated check" })
    .getByRole("group", { name: "近期求值记录" })
    .element();
  const populatedCount = populatedStrip.querySelectorAll("button").length;
  expect(populatedCount).toBeGreaterThan(60);
  expect(populatedCount).toBeLessThanOrEqual(recentCheckEvaluationLimit);
  expectMatchingStripLayout(expiredOverlay, populatedStrip);
  const glassRect = expiredOverlay.getBoundingClientRect();
  const labelRect = expiredLabel.element().getBoundingClientRect();
  expect(labelRect.left + labelRect.width / 2).toBeCloseTo(
    glassRect.left + glassRect.width / 2,
    0,
  );
  expect(labelRect.top + labelRect.height / 2).toBeCloseTo(
    glassRect.top + glassRect.height / 2,
    0,
  );
  expect(expiredItem.getByRole("button").elements()).toHaveLength(2);

  const insufficientItem = page
    .getByRole("listitem")
    .filter({ hasText: "Insufficient history check" });
  await expect
    .element(insufficientItem.getByRole("status").getByText("数据不足"))
    .toBeVisible();

  const pendingItem = page
    .getByRole("listitem")
    .filter({ hasText: "Pending new check" });
  await expect.element(pendingItem.getByText("暂无求值记录")).toBeVisible();
  await expect.element(pendingItem.getByRole("status")).not.toBeInTheDocument();
  expect(
    pendingItem.element().querySelectorAll("[data-check-underlay-slot]").length,
  ).toBe(0);

  await expiredItem.getByRole("button", { name: "Expired check" }).click();
  const inspector = page.getByRole("dialog", { name: "Expired check" });
  await expect.element(inspector.getByText(/ttlSeconds: 30/u)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(inspector).not.toBeInTheDocument();

  await expiredItem.getByRole("button", { name: "90 天通过率 —" }).click();
  await expect
    .element(page.getByRole("dialog", { name: "Expired check 90 天统计" }))
    .toBeVisible();
});

it("expands and collapses check evaluation details via real touch tap events", async () => {
  await page.viewport(375, 700);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const evaluations = [
    makeEval("touch-check", at - 60_000, {
      status: "evaluated",
      verdict: { state: "up", detail: "touch-eval-1" },
    }),
    makeEval("touch-check", at, {
      status: "evaluated",
      verdict: { state: "degraded", detail: "touch-eval-2" },
    }),
  ];
  const row = makeCheckRow(
    at,
    "touch-check",
    "Touch probe",
    { up: 1, degraded: 1, down: 0, unknown: 0 },
    evaluations,
    { hasLegacyGap: true },
  );
  const base = networkSurface().nodes[0]!;
  const node: NodeSurface = {
    ...base,
    nodeId: "n00000001",
    href: "/nodes/n00000001",
    title: "Gateway",
    checks: [],
    uptime: [row],
  };
  await renderSurfaceView(
    { render: () => h(NodeView, { nodeId: node.nodeId }) },
    `${node.href}?at=${at}`,
    {
      [`/api${node.href}?at=${at}`]: node,
    },
  );

  const session = cdp();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const dots = page
    .getByRole("group", { name: "近期求值记录" })
    .getByRole("button");
  await expect.element(dots.first()).toBeVisible();
  await expect.element(page.getByText(/更早区间为早期汇总/u)).toBeVisible();
  const targetDot = dots.last().element();
  const rect = targetDot.getBoundingClientRect();
  const tapX = rect.left + rect.width / 2;
  const tapY = rect.top + rect.height / 2;
  const tapAt = async (x: number, y: number) => {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  };
  const tap = () => tapAt(tapX, tapY);

  await tap();
  const detailRegion = page.getByRole("region", {
    name: "Touch probe 求值详情",
  });
  await expect.element(detailRegion.getByText("touch-eval-2")).toBeVisible();
  const touchRect = detailRegion.element().getBoundingClientRect();
  expect(touchRect.left).toBeGreaterThanOrEqual(0);
  expect(touchRect.right).toBeLessThanOrEqual(window.innerWidth);

  // Tapping outside dismisses the floating popover on touch devices.
  await tapAt(10, 680);
  await expect.element(detailRegion).not.toBeInTheDocument();

  // Tapping the same dot again toggles open and closed cleanly.
  await tap();
  await expect.element(detailRegion.getByText("touch-eval-2")).toBeVisible();
  await tap();
  await expect.element(detailRegion).not.toBeInTheDocument();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
});
