import {
  encodeProbeEvaluationId,
  lensUnits,
  recentProbeEvaluationLimit,
  type ProbeResultCollectionItem,
  type RecordedProbeEvaluation,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import {
  formatProbeAvailability,
  type ProbeRowItem,
} from "../src/probes/probe-row.ts";
import ProbeList from "../src/probes/ProbeList.vue";
import { overrideBrowserTimeZone } from "./surface-view.ts";

import "../src/style.css";

const dayMs = 86_400_000;

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: { render: () => null } }],
  });
}

it("formats 90-day probe availability without rounding up across thresholds", () => {
  expect(formatProbeAvailability({ up: 0, down: 0, unknown: 4 })).toBe("—");
  expect(formatProbeAvailability({ up: 1000, down: 1, unknown: 0 })).toBe(
    "99.9%",
  );
  expect(formatProbeAvailability({ up: 99, down: 1, unknown: 0 })).toBe("99%");
  expect(formatProbeAvailability({ up: 9496, down: 504, unknown: 0 })).toBe(
    "94.9%",
  );
  expect(formatProbeAvailability({ up: 2, down: 2, unknown: 0 })).toBe("50%");
});

it("shows probe statuses, readings, 90-day stats and transitions between evaluation tooltips", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(1100, 720);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const localDayStart = Date.UTC(2025, 0, 9, 16, 0, 0); // 2025-01-10 00:00 Asia/Shanghai
  const from = localDayStart - 89 * dayMs;
  const evaluations: RecordedProbeEvaluation[] = [
    {
      evaluationId: encodeProbeEvaluationId(at - 60_000, "e1"),
      probeId: "egress-ai",
      observedAt: at - 60_000,
      revisionId: 1,
      outcome: {
        status: "evaluated",
        verdict: { state: "unknown" },
      },
    },
    {
      evaluationId: encodeProbeEvaluationId(at - 30_000, "e2"),
      probeId: "egress-ai",
      observedAt: at - 30_000,
      revisionId: 1,
      outcome: {
        status: "evaluated",
        verdict: { state: "down", reading: { value: "96.44.133.225" } },
      },
    },
    {
      evaluationId: encodeProbeEvaluationId(at - 15_000, "e4"),
      probeId: "egress-ai",
      observedAt: at - 15_000,
      revisionId: 1,
      outcome: {
        status: "failed",
        errorCode: "probe_evaluation_failed",
        error: "规则执行超时",
      },
    },
    {
      evaluationId: encodeProbeEvaluationId(at, "e3"),
      probeId: "egress-ai",
      observedAt: at,
      revisionId: 1,
      outcome: {
        status: "evaluated",
        verdict: {
          state: "up",
          reading: { value: 184, unit: lensUnits.duration },
        },
      },
    },
  ];
  const probe: ProbeResultCollectionItem = {
    probeId: "egress-ai",
    revisionId: 1,
    name: "AI 分流出口",
    sourceId: "forest",
    targetId: "band-1",
    ownerNodeId: "forest",
    status: "evaluated",
    verdict: { state: "up", reading: { value: 184, unit: lensUnits.duration } },
    recent: { evaluations },
    availability: {
      from,
      to: at,
      status: "partial",
      availability: 9 / 10,
      counts: { up: 9, down: 1, unknown: 2 },
      days: [{ from: localDayStart, counts: { up: 9, down: 1, unknown: 2 } }],
      gaps: [{ from: Date.UTC(2025, 0, 8, 16, 0, 0), to: localDayStart }],
    },
  };

  const router = makeRouter();
  await router.push(`/?at=${at}`);
  await render(
    defineComponent({
      render: () =>
        h("div", { "data-testid": "probe-host" }, [
          h(ProbeList, { probes: [], observationAt: at }),
          h(ProbeList, { probes: [probe], observationAt: at }),
        ]),
    }),
    { global: { plugins: [router] } },
  );

  // Empty ProbeList omits DOM completely; non-empty renders one row cleanly with zero subtitle prose.
  const host = page.getByTestId("probe-host").element();
  expect(host.querySelectorAll("section")).toHaveLength(1);
  const region = page.getByRole("region", { name: "探针" });
  expect(region.getByText("forest").query()).toBeNull();
  expect(region.getByText("band-1").query()).toBeNull();

  // Check 90d availability popover uses local "日期" header, local day labels, local gap range, and omits "降级".
  await region.getByRole("button", { name: "90 天可用率 90%" }).click();
  const summaryDialog = page.getByRole("dialog", {
    name: "AI 分流出口 90 天统计",
  });
  await expect
    .element(summaryDialog.getByText("通过 9，故障 1，未知 2"))
    .toBeVisible();
  await expect
    .element(
      summaryDialog.getByRole("columnheader", { name: "日期", exact: true }),
    )
    .toBeVisible();
  expect(summaryDialog.getByText("UTC 日期").query()).toBeNull();
  await expect
    .element(
      summaryDialog.getByRole("cell", { name: "2025-01-10", exact: true }),
    )
    .toBeVisible();
  await expect
    .element(
      summaryDialog.getByText("2025-01-09 00:00:00 — 2025-01-10 00:00:00"),
    )
    .toBeVisible();
  expect(summaryDialog.getByText("降级").query()).toBeNull();
  await summaryDialog.getByRole("button", { name: "关闭" }).click();

  // Check dot states & click-to-pin popover with formatted reading vs plain verdict without reading.
  const group = region.getByRole("group", { name: "近期求值记录" });
  const pillRect = region
    .getByRole("button", { name: "90 天可用率 90%" })
    .element()
    .getBoundingClientRect();
  const groupRect = group.element().getBoundingClientRect();
  // Unified top-bottom layout: evaluation strip sits below the header row and left-aligned even on wide viewports.
  expect(groupRect.top).toBeGreaterThanOrEqual(pillRect.bottom);
  expect(Math.abs(groupRect.left - pillRect.left)).toBeLessThanOrEqual(2);
  const dots = group.getByRole("button").elements();
  expect(dots).toHaveLength(4);
  expect(dots[0]!.className).toContain("bg-slate-400");
  expect(dots[1]!.className).toContain("bg-rose-700");
  expect(dots[3]!.className).toContain("bg-emerald-600");
  const failedDot = group.getByRole("button", { name: /执行失败$/u });
  await expect.element(failedDot).toBeVisible();
  expect(getComputedStyle(failedDot.element()).backgroundImage).not.toBe(
    getComputedStyle(dots[1]!).backgroundImage,
  );

  const detailRegion = page.getByRole("region", {
    name: "AI 分流出口 求值详情",
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await page.elementLocator(dots[0]!).hover();
  await expect
    .element(detailRegion.getByText("未知", { exact: true }))
    .toBeVisible();
  await page.elementLocator(dots[1]!).hover();
  await expect
    .element(detailRegion.getByText("故障", { exact: true }))
    .toBeVisible();
  await detailRegion.hover();
  await vi.advanceTimersByTimeAsync(160);
  await expect.element(detailRegion.getByText("96.44.133.225")).toBeVisible();
  await region
    .getByRole("button", { name: "AI 分流出口", exact: true })
    .hover();
  await vi.advanceTimersByTimeAsync(160);
  await expect.element(detailRegion).not.toBeInTheDocument();
  vi.useRealTimers();

  await page.elementLocator(dots[0]!).click();
  await expect
    .element(detailRegion.getByText("未知", { exact: true }))
    .toBeVisible();
  // 2025-01-10 11:59:00 UTC -> 2025-01-10 19:59:00 Asia/Shanghai; <time datetime> stays ISO UTC.
  const detailTime = detailRegion.getByRole("time");
  await expect.element(detailTime).toHaveTextContent("2025-01-10 19:59:00");
  await expect
    .element(detailTime)
    .toHaveAttribute("datetime", "2025-01-10T11:59:00.000Z");
  expect(detailRegion.getByText("无补充输出").query()).toBeNull();

  await failedDot.click();
  await expect
    .element(detailRegion.getByText("执行失败", { exact: true }))
    .toBeVisible();
  await expect.element(detailRegion.getByText("规则执行超时")).toBeVisible();

  await page.elementLocator(dots[3]!).click();
  await expect
    .element(detailRegion.getByText("通过", { exact: true }))
    .toBeVisible();
  await expect.element(detailRegion.getByText("184 毫秒")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(detailRegion).not.toBeInTheDocument();
});

it("caps probe dots to at most 180 and shows insufficient underlay overlay", async () => {
  await page.viewport(1400, 720);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const denseEvals: RecordedProbeEvaluation[] = Array.from(
    { length: recentProbeEvaluationLimit + 25 },
    (_, i) => ({
      evaluationId: encodeProbeEvaluationId(
        at - (recentProbeEvaluationLimit + 25 - i) * 1000,
        `s-${i}`,
      ),
      probeId: "dense",
      observedAt: at - (recentProbeEvaluationLimit + 25 - i) * 1000,
      revisionId: 1,
      outcome: { status: "evaluated", verdict: { state: "up" } },
    }),
  );
  const probes: ProbeRowItem[] = [
    {
      probeId: "dense",
      name: "密集探针",
      status: "evaluated",
      recent: { evaluations: denseEvals },
    },
    {
      probeId: "empty-insuff",
      name: "未入库探针",
      status: "insufficient",
      recent: { evaluations: [] },
    },
  ];
  const router = makeRouter();
  await router.push(`/?at=${at}`);
  await render(ProbeList, {
    props: { probes, observationAt: at },
    global: { plugins: [router] },
  });

  const group = page.getByRole("group", { name: "近期求值记录" });
  const dots = group.getByRole("button");
  await expect.element(dots.last()).toBeVisible();
  const wideCount = dots.elements().length;
  expect(wideCount).toBeLessThanOrEqual(recentProbeEvaluationLimit);
  const latest = dots.last().element().getAttribute("aria-label");
  await page.viewport(390, 720);
  await expect.poll(() => dots.elements().length).toBeLessThan(wideCount);
  expect(dots.last().element().getAttribute("aria-label")).toBe(latest);
  await page.viewport(1400, 720);
  await expect.poll(() => dots.elements().length).toBe(wideCount);
  await expect.element(page.getByText("数据不足")).toBeVisible();
});

it("formats historical dot countdown reading relative to the evaluation observedAt instead of page observationAt", async () => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(1100, 720);
  const at = Date.UTC(2025, 0, 10, 12, 0, 0);
  const historicalAt = at - 2 * dayMs;
  const deadline = at + 1 * dayMs;
  const probes: ProbeRowItem[] = [
    {
      probeId: "tls-cert",
      name: "TLS 证书有效期",
      status: "evaluated",
      recent: {
        evaluations: [
          {
            evaluationId: encodeProbeEvaluationId(historicalAt, "hist-1"),
            probeId: "tls-cert",
            observedAt: historicalAt,
            revisionId: 1,
            outcome: {
              status: "evaluated",
              verdict: {
                state: "down",
                reading: { value: deadline, unit: lensUnits.countdown },
              },
            },
          },
        ],
      },
    },
  ];

  const router = makeRouter();
  await router.push(`/?at=${at}`);
  await render(ProbeList, {
    props: { probes, observationAt: at },
    global: { plugins: [router] },
  });

  const dot = page
    .getByRole("group", { name: "近期求值记录" })
    .getByRole("button")
    .first();
  await dot.click();

  const detailRegion = page.getByRole("region", {
    name: "TLS 证书有效期 求值详情",
  });
  await expect
    .element(detailRegion.getByText("剩余 3 天", { exact: true }))
    .toBeVisible();
  expect(detailRegion.getByText("剩余 1 天").query()).toBeNull();
  await expect
    .element(detailRegion.getByText("剩余 3 天", { exact: true }))
    .toHaveAttribute("title", "2025-01-11 20:00:00");
});
