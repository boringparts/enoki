import {
  encodeProbeEvaluationId,
  lensUnits,
  type ActiveAlertsResponse,
  type LensBlockOutcome,
  type LensResultResponse,
  type LensResultsCollection,
  type ProbeResultCollectionItem,
  type ProbeResultsCollection,
  type ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/state/api.ts";
import { formatLocalTimestamp } from "../src/state/local-time.ts";
import { clearToasts } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";
import GlobalView from "../src/views/GlobalView.vue";
import { overrideBrowserTimeZone, renderSurfaceView } from "./surface-view.ts";

import "../src/style.css";

const dayMs = 86_400_000;

function makeProbeItem(
  at: number,
  probeId: string,
  name: string,
  up: number,
  down: number,
  readingValue?: string,
): ProbeResultCollectionItem {
  const from = (Math.floor(at / dayMs) - 89) * dayMs;
  const known = up + down;
  const counts = { up, down, unknown: 0 };
  const evaluationId = encodeProbeEvaluationId(at, `sweep:${at}`);
  const verdict =
    down > 0
      ? {
          state: "down" as const,
          ...(readingValue !== undefined
            ? { reading: { value: readingValue } }
            : {}),
        }
      : {
          state: "up" as const,
          ...(readingValue !== undefined
            ? { reading: { value: readingValue } }
            : {}),
        };
  return {
    probeId,
    revisionId: 1,
    name,
    sourceId: "n00000001",
    ownerNodeId: "n00000001",
    status: "evaluated",
    verdict,
    recent: {
      evaluations: [
        {
          evaluationId,
          probeId,
          observedAt: at,
          revisionId: 1,
          outcome: {
            status: "evaluated",
            verdict,
          },
        },
      ],
    },
    availability: {
      from,
      to: at,
      status: "available",
      availability: known === 0 ? null : up / known,
      counts,
      days: Array.from({ length: 90 }, (_entry, idx) => ({
        from: from + idx * dayMs,
        counts: idx === 89 ? counts : { up: 0, down: 0, unknown: 0 },
      })),
      gaps: [],
    },
  };
}

function certificateOutcome(
  at: number,
  daysRemaining: number,
): LensBlockOutcome {
  const lensId = "relay-certificate";
  const title = "中继证书到期";
  const blockId = '["lenses/relay-certificate.ts",null,"certificate-days"]';
  return {
    status: "available",
    lensId,
    blockId,
    scope: "global",
    kind: "stat",
    title,
    block: {
      kind: "stat",
      lensId,
      blockId,
      title,
      value: at + daysRemaining * 86_400_000,
      unit: lensUnits.countdown,
      stale: false,
    },
    inputs: [],
  };
}

it("renders a countdown against each settled replay time and exposes the full local deadline", async () => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  const due = Date.UTC(2025, 0, 2);
  const lensId = "instance-expiry";
  const title = "实例到期";
  const blockId = '["lenses/instance-expiry.ts",null,"instance-expiry"]';
  const meterBlockId = '["lenses/renewal-range.ts",null,"renewal-range"]';
  const times = [
    { at: due - 12_000_000, label: "剩余 3 小时 20 分钟" },
    { at: due - 59_000, label: "即将到期" },
    { at: due + 12_000_000, label: "已过期 3 小时 20 分钟" },
  ];
  const responses: Record<string, unknown> = {};
  for (const { at } of times) {
    responses[`/api/alerts?at=${at}`] = {
      at,
      alerts: [],
    } satisfies ActiveAlertsResponse;
    responses[`/api/probe-results?at=${at}&include=recent%2Cavailability`] = {
      at,
      items: [],
    } satisfies ProbeResultsCollection;
    responses[`/api/lens-results?scope=global&at=${at}`] = {
      at,
      scope: "global",
      versionScope: "current",
      items: [
        {
          status: "available",
          lensId: "renewal-range",
          blockId: meterBlockId,
          scope: "global",
          kind: "meter",
          title: "续期区间",
          block: {
            kind: "meter",
            lensId: "renewal-range",
            blockId: meterBlockId,
            title: "续期区间",
            current: due,
            max: due + 3_600_000,
            ratio: 0.5,
            unit: lensUnits.countdown,
            stale: false,
          },
          inputs: [],
        },
        {
          status: "available",
          lensId,
          blockId,
          scope: "global",
          kind: "stat",
          title,
          block: {
            kind: "stat",
            lensId,
            blockId,
            title,
            value: due,
            unit: lensUnits.countdown,
            stale: false,
          },
          inputs: [],
        },
      ],
    } satisfies LensResultsCollection;
  }

  const router = await renderSurfaceView(
    GlobalView,
    `/?at=${times[0]!.at}`,
    responses,
  );
  const meterReading = page.getByText(
    "剩余 3 小时 20 分钟 / 剩余 4 小时 20 分钟",
    { exact: true },
  );
  await expect
    .element(meterReading)
    .toHaveAttribute("title", "2025-01-02 08:00:00 / 2025-01-02 09:00:00");
  for (const { at, label } of times) {
    await router.push(`/?at=${at}`);
    const reading = page.getByText(label, { exact: true });
    await expect.element(reading).toBeVisible();
    await expect
      .element(reading)
      .toHaveAttribute("title", "2025-01-02 08:00:00");
  }
});

it("retries truncated probe or lens collections and renders explicitly empty global collections", async ({
  onTestFinished,
}) => {
  const originalFetch = window.fetch.bind(window);
  let attempt = 0;
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!url.pathname.startsWith("/api/")) return originalFetch(input, init);

      if (url.pathname === "/api/alerts") {
        return Promise.resolve(
          Response.json({
            at: 0,
            alerts: [],
          } satisfies ActiveAlertsResponse),
        );
      }
      if (url.pathname === "/api/probe-results") {
        if (attempt === 0) return Promise.resolve(Response.json({ at: 0 }));
        if (attempt === 2) {
          const item = makeProbeItem(0, "p1", "Switch HTTP", 1, 0, "HTTP 200");
          const { availability: _omitted, ...incomplete } = item;
          return Promise.resolve(Response.json({ at: 0, items: [incomplete] }));
        }
        return Promise.resolve(
          Response.json({ at: 0, items: [] } satisfies ProbeResultsCollection),
        );
      }
      if (url.pathname === "/api/lens-results") {
        if (attempt === 1) {
          return Promise.resolve(
            Response.json({
              at: 0,
              scope: "global",
              versionScope: "current",
            }),
          );
        }
        return Promise.resolve(
          Response.json({
            at: 0,
            scope: "global",
            versionScope: "current",
            items: [],
          } satisfies LensResultsCollection),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: GlobalView }],
  });
  await router.push("/?at=0");
  await render(GlobalView, { global: { plugins: [router] } });

  // Attempt 0: probe-results missing `items` -> enters retry state.
  const retry = page.getByRole("button", { name: "重试" });
  await expect.element(retry).toBeVisible();

  // Attempt 1: lens-results missing `items` -> stays in retry state.
  attempt = 1;
  await retry.click();
  await expect.element(retry).toBeVisible();

  // Attempt 2: probe-results item missing requested `availability` -> stays in retry state.
  attempt = 2;
  await retry.click();
  await expect.element(retry).toBeVisible();

  // Attempt 3: the successful empty screen has one page-level state.
  attempt = 3;
  await retry.click();
  await expect
    .element(page.getByRole("status").getByText("暂无概览内容"))
    .toBeVisible();
  expect(page.getByRole("region", { name: "活跃告警" }).query()).toBeNull();
  expect(page.getByRole("region", { name: "探针" }).query()).toBeNull();
  expect(document.querySelectorAll("canvas")).toHaveLength(0);
  expect(document.querySelectorAll("figure")).toHaveLength(0);
});

it("shows the overview empty state when a retry removes its last visible block", async () => {
  const at = 1000;
  const lens = {
    lensId: "conditional",
    blockId: '["lenses/conditional.ts",null,"conditional"]',
    scope: "global",
    kind: "stat",
    title: "条件指标",
  } as const;
  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/alerts?at=${at}`]: { at, alerts: [] } satisfies ActiveAlertsResponse,
    [`/api/probe-results?at=${at}&include=recent%2Cavailability`]: {
      at,
      items: [],
    } satisfies ProbeResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items: [
        {
          ...lens,
          status: "failed",
          errorCode: "lens_evaluation_failed",
          error: "Projection failed",
        },
      ],
    } satisfies LensResultsCollection,
    [`/api/lenses/conditional/result?at=${at}`]: {
      at,
      versionScope: "current",
      item: { ...lens, status: "not_applicable" },
    } satisfies LensResultResponse,
  });
  await page.getByRole("button", { name: "重试" }).click();
  await expect
    .element(page.getByRole("status").getByText("暂无概览内容"))
    .toBeVisible();
});

it("passes the same observation time to alerts, probes and lenses, commits out-of-order arrivals atomically, and retains the previous screen on refresh failure", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const t1 = Date.UTC(2025, 0, 1, 8, 0, 0);
  vi.setSystemTime(t1);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");

  let alertDeferred = Promise.withResolvers<Response>();
  let probeDeferred = Promise.withResolvers<Response>();
  let lensDeferred = Promise.withResolvers<Response>();
  const alertQueries: URLSearchParams[] = [];
  const probeQueries: URLSearchParams[] = [];
  const lensQueries: URLSearchParams[] = [];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!url.pathname.startsWith("/api/")) return originalFetch(input, init);
      if (url.pathname === "/api/alerts") {
        alertQueries.push(url.searchParams);
        return alertDeferred.promise;
      }
      if (url.pathname === "/api/probe-results") {
        probeQueries.push(url.searchParams);
        return probeDeferred.promise;
      }
      if (url.pathname === "/api/lens-results") {
        lensQueries.push(url.searchParams);
        return lensDeferred.promise;
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
  onTestFinished(() => {
    clearToasts();
    transport.mockRestore();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const Harness = defineComponent({
    setup() {
      return () => h("div", [h(GlobalView), h(ToastHost)]);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(Harness, { global: { plugins: [router] } });

  // Round 1: all three collections receive identical `at=t1` and required parameters.
  expect(alertQueries).toHaveLength(1);
  expect(probeQueries).toHaveLength(1);
  expect(lensQueries).toHaveLength(1);
  expect(alertQueries[0]!.get("at")).toBe(String(t1));
  expect(probeQueries[0]!.get("at")).toBe(String(t1));
  expect(probeQueries[0]!.get("include")).toBe("recent,availability");
  expect(probeQueries[0]!.get("tz")).toBe("Asia/Shanghai");
  expect(probeQueries[0]!.get("node")).toBeNull();
  expect(lensQueries[0]!.get("at")).toBe(String(t1));
  expect(lensQueries[0]!.get("scope")).toBe("global");
  expect(lensQueries[0]!.get("include")).toBeNull();
  expect(lensQueries[0]!.get("node")).toBeNull();

  // Alerts and probes arrive first -> screen waits in loading state until lenses also arrive.
  alertDeferred.resolve(
    Response.json({ at: t1, alerts: [] } satisfies ActiveAlertsResponse),
  );
  probeDeferred.resolve(
    Response.json({
      at: t1,
      items: [
        makeProbeItem(t1, "switch-http", "交换机管理页", 10, 0, "HTTP 200"),
      ],
    } satisfies ProbeResultsCollection),
  );
  await Promise.resolve();
  await expect
    .element(page.getByRole("status", { name: "内容加载中" }))
    .toBeVisible();
  expect(page.getByText("正在加载…").query()).toBeNull();
  await expect
    .element(page.getByRole("button", { name: "交换机管理页" }))
    .not.toBeInTheDocument();

  lensDeferred.resolve(
    Response.json({
      at: t1,
      scope: "global",
      versionScope: "current",
      items: [certificateOutcome(t1, 42)],
    } satisfies LensResultsCollection),
  );
  await expect
    .element(page.getByText("剩余 42 天", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "90 天可用率 100%" }))
    .toBeVisible();

  // Round 2 (30s foreground tick): lens results arrive BEFORE probe results -> round 1 remains intact.
  alertDeferred = Promise.withResolvers<Response>();
  probeDeferred = Promise.withResolvers<Response>();
  lensDeferred = Promise.withResolvers<Response>();
  await vi.advanceTimersByTimeAsync(30_000);
  const t2 = t1 + 30_000;
  expect(alertQueries[1]!.get("at")).toBe(String(t2));
  expect(probeQueries[1]!.get("at")).toBe(String(t2));
  expect(lensQueries[1]!.get("at")).toBe(String(t2));

  alertDeferred.resolve(
    Response.json({ at: t2, alerts: [] } satisfies ActiveAlertsResponse),
  );
  lensDeferred.resolve(
    Response.json({
      at: t2,
      scope: "global",
      versionScope: "current",
      items: [certificateOutcome(t2, 43)],
    } satisfies LensResultsCollection),
  );
  await Promise.resolve();
  await expect
    .element(page.getByText("剩余 42 天", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByText("剩余 43 天", { exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "90 天可用率 100%" }))
    .toBeVisible();

  probeDeferred.resolve(
    Response.json({
      at: t2,
      items: [
        makeProbeItem(t2, "switch-http", "交换机管理页", 9, 1, "HTTP 502"),
      ],
    } satisfies ProbeResultsCollection),
  );
  await expect
    .element(page.getByText("剩余 43 天", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "90 天可用率 90%" }))
    .toBeVisible();

  // Round 3 (visibility return): one collection fails -> retains round 2 screen with last success UTC time.
  alertDeferred = Promise.withResolvers<Response>();
  probeDeferred = Promise.withResolvers<Response>();
  lensDeferred = Promise.withResolvers<Response>();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(probeQueries).toHaveLength(3));
  expect(alertQueries).toHaveLength(3);
  expect(lensQueries).toHaveLength(3);
  expect(probeQueries[2]!.get("at")).toBe(lensQueries[2]!.get("at"));
  expect(alertQueries[2]!.get("at")).toBe(lensQueries[2]!.get("at"));

  alertDeferred.resolve(
    Response.json({ at: t2, alerts: [] } satisfies ActiveAlertsResponse),
  );
  probeDeferred.resolve(
    Response.json({
      at: t2,
      items: [
        makeProbeItem(t2, "switch-http", "交换机管理页", 1, 0, "HTTP 200"),
      ],
    } satisfies ProbeResultsCollection),
  );
  lensDeferred.resolve(new Response(null, { status: 500 }));
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect
    .element(toastRegion.getByText(formatLocalTimestamp(t2)))
    .toBeVisible();
  await expect
    .element(page.getByText("剩余 43 天", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "90 天可用率 90%" }))
    .toBeVisible();

  // Retry succeeds with round 4 data and closes the failure toast.
  alertDeferred = Promise.withResolvers<Response>();
  probeDeferred = Promise.withResolvers<Response>();
  lensDeferred = Promise.withResolvers<Response>();
  await toastRegion.getByRole("button", { name: "重试" }).click();
  expect(probeQueries[3]!.get("at")).toBe(lensQueries[3]!.get("at"));
  alertDeferred.resolve(
    Response.json({ at: t2, alerts: [] } satisfies ActiveAlertsResponse),
  );
  probeDeferred.resolve(
    Response.json({
      at: t2,
      items: [
        makeProbeItem(t2, "switch-http", "交换机管理页", 1, 0, "HTTP 200"),
      ],
    } satisfies ProbeResultsCollection),
  );
  lensDeferred.resolve(
    Response.json({
      at: t2,
      scope: "global",
      versionScope: "current",
      items: [certificateOutcome(t2, 44)],
    } satisfies LensResultsCollection),
  );
  await expect
    .element(page.getByText("剩余 44 天", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "90 天可用率 100%" }))
    .toBeVisible();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
});

it("isolates a single failed global card and recovers it in place while keeping alerts and probe rows visible", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(1280, 900);
  const at = Date.UTC(2025, 0, 1, 0, 1);
  const chartBlockId = '["lenses/proxy-traffic.ts",null,"proxy-traffic"]';
  const rxLine = {
    label: "接收",
    nodeId: "n00000002",
    metricKey: "net.lan0.rx_bytes",
    transform: "cumulative_delta" as const,
  };
  const txLine = {
    label: "发送",
    nodeId: "n00000002",
    metricKey: "net.lan0.tx_bytes",
    transform: "cumulative_delta" as const,
  };
  const alertsCollection: ActiveAlertsResponse = {
    at,
    alerts: [
      {
        alertKey: "alerts/billing-expiry.ts",
        alertId: "billing-expiry",
        kind: "custom",
        scope: "node",
        title: "实例到期",
        revisionId: 1,
        severity: "warning",
        subjectNodeId: "aws-1",
        subjectTitle: "aws-1",
        reading: {
          value: at + 28 * dayMs,
          unit: lensUnits.countdown,
        },
        activeSince: at - 3_600_000,
        lastEvaluatedAt: at,
      },
    ],
  };
  const probeCollection: ProbeResultsCollection = {
    at,
    items: [makeProbeItem(at, "switch-http", "交换机管理页", 1, 0, "HTTP 200")],
  };
  const lensCollection: LensResultsCollection = {
    at,
    scope: "global",
    versionScope: "current",
    items: [
      certificateOutcome(at, 42),
      {
        status: "insufficient",
        lensId: "router-flash",
        blockId: '["lenses/router-flash.ts",null,"router-flash"]',
        scope: "global",
        kind: "meter",
        title: "家庭路由器闪存",
        stale: false,
        inputs: [],
      },
      {
        status: "failed",
        lensId: "proxy-traffic",
        blockId: chartBlockId,
        scope: "global",
        kind: "series",
        title: "灾备代理流量",
        errorCode: "lens_evaluation_failed",
        error: "上游流量数据格式错误",
      },
    ],
  };
  const block: ViewBlock = {
    kind: "series",
    lensId: "proxy-traffic",
    blockId: chartBlockId,
    title: "灾备代理流量",
    unit: lensUnits.bytes,
    stale: false,
    from: at - 60_000,
    to: at,
    lines: [
      {
        ...rxLine,
        status: "available",
        points: [
          [at - 60_000, 100],
          [at, 220],
        ],
      },
      {
        ...txLine,
        status: "available",
        points: [
          [at - 60_000, 50],
          [at, 120],
        ],
      },
    ],
  };
  const recovered: LensResultResponse = {
    at,
    versionScope: "current",
    item: {
      status: "available",
      lensId: "proxy-traffic",
      blockId: chartBlockId,
      scope: "global",
      kind: "series",
      title: "灾备代理流量",
      block,
      inputs: [],
    },
  };
  const retryResponse = Promise.withResolvers<Response>();
  let retryRequests = 0;

  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!url.pathname.startsWith("/api/")) return originalFetch(input, init);
      const key = url.pathname + url.search;
      if (key === `/api/alerts?at=${at}`) {
        return Promise.resolve(Response.json(alertsCollection));
      }
      if (
        key ===
        `/api/probe-results?at=${at}&include=recent%2Cavailability&tz=${encodeURIComponent("Asia/Shanghai")}`
      ) {
        return Promise.resolve(Response.json(probeCollection));
      }
      if (key === `/api/lens-results?scope=global&at=${at}`) {
        return Promise.resolve(Response.json(lensCollection));
      }
      if (key === `/api/lenses/proxy-traffic/result?at=${at}`) {
        if (++retryRequests === 1)
          return Promise.resolve(
            Response.json({ ...recovered, item: lensCollection.items[2] }),
          );
        return retryResponse.promise;
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
  onTestFinished(() => {
    clearToasts();
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: GlobalView }],
  });
  await router.push(`/?at=${at}`);
  const Screen = defineComponent({
    render: () => [h(GlobalView), h(ToastHost)],
  });
  await render(Screen, { global: { plugins: [router] } });

  await expect
    .element(page.getByText("剩余 42 天", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("数据不足")).toBeVisible();
  const alertsRegion = page.getByRole("region", { name: "活跃告警" });
  await expect.element(alertsRegion.getByText("预警")).toBeVisible();
  await expect
    .element(alertsRegion.getByRole("link", { name: "aws-1" }))
    .toBeVisible();
  await expect
    .element(alertsRegion.getByRole("button", { name: "实例到期" }))
    .toBeVisible();
  await expect
    .element(alertsRegion.getByText("剩余 28 天", { exact: true }))
    .toHaveAttribute("title", "2025-01-29 08:01:00");
  await expect
    .element(alertsRegion.getByText("1 小时", { exact: true }))
    .toBeVisible();
  const probesRegion = page.getByRole("region", { name: "探针" });
  await expect
    .element(probesRegion.getByRole("button", { name: "交换机管理页" }))
    .toBeVisible();
  const statTitle = page.getByRole("button", { name: "中继证书到期" });
  expect(alertsRegion.element().getBoundingClientRect().bottom).toBeLessThan(
    probesRegion.element().getBoundingClientRect().top,
  );
  expect(probesRegion.element().getBoundingClientRect().bottom).toBeLessThan(
    statTitle.element().getBoundingClientRect().top,
  );

  const chartFigure = page.getByRole("figure", { name: "灾备代理流量" });
  await expect
    .poll(() => chartFigure.element().getAttribute("data-block-id"))
    .toBe(chartBlockId);
  await page.viewport(390, 844);
  await chartFigure.getByRole("button", { name: "计算失败" }).click();
  const failure = page.getByRole("dialog", { name: "计算失败" });
  await expect.element(failure.getByText("上游流量数据格式错误")).toBeVisible();
  const retry = chartFigure.getByRole("button", { name: "重试" });
  await retry.click();
  await expect.element(failure).not.toBeInTheDocument();
  const toast = page
    .getByRole("region", { name: "通知" })
    .getByRole("listitem");
  await expect.element(toast.getByText("灾备代理流量重试失败")).toBeVisible();
  await expect.element(toast.getByText("上游流量数据格式错误")).toBeVisible();
  await expect.element(chartFigure.getByText("计算失败")).toBeVisible();
  const toastRetry = toast.getByRole("button", { name: "重试" });
  await toastRetry.click();
  await expect.element(retry).toBeDisabled();
  await toastRetry.click();
  expect(retryRequests).toBe(2);
  retryResponse.resolve(Response.json(recovered));
  await expect
    .element(chartFigure.element().querySelector("canvas")!)
    .toBeVisible();
  await expect
    .element(chartFigure.getByText("接收", { exact: true }))
    .toBeVisible();
  await expect
    .element(chartFigure.getByText("发送", { exact: true }))
    .toBeVisible();
  await expect.element(toast).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "交换机管理页" }))
    .toBeVisible();
});
