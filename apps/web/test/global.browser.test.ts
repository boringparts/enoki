import {
  encodeCheckEvaluationId,
  type CheckResultCollectionItem,
  type CheckResultsCollection,
  type LensCardOutcome,
  type LensResultResponse,
  type LensResultsCollection,
  type SeriesSurface,
  type ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/api.ts";
import GlobalView from "../src/GlobalView.vue";
import { displayObservationTime } from "../src/observation-time.ts";
import { clearToasts } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";

import "../src/style.css";

const dayMs = 86_400_000;

function makeCheckItem(
  at: number,
  checkId: string,
  name: string,
  up: number,
  down: number,
  detail: string,
): CheckResultCollectionItem {
  const from = (Math.floor(at / dayMs) - 89) * dayMs;
  const known = up + down;
  const counts = { up, degraded: 0, down, unknown: 0 };
  const evaluationId = encodeCheckEvaluationId(at, `sweep:${at}`);
  return {
    checkId,
    revisionId: 1,
    name,
    sourceId: "n00000001",
    ownerNodeId: "n00000001",
    status: "evaluated",
    verdict: { state: down > 0 ? "down" : "up", detail },
    recent: {
      hasLegacyGap: false,
      evaluations: [
        {
          evaluationId,
          checkId,
          observedAt: at,
          revisionId: 1,
          outcome: {
            status: "evaluated",
            verdict: { state: down > 0 ? "down" : "up", detail },
          },
        },
      ],
    },
    uptime: {
      from,
      to: at,
      status: "available",
      availability: known === 0 ? null : up / known,
      counts,
      days: Array.from({ length: 90 }, (_entry, idx) => ({
        from: from + idx * dayMs,
        counts:
          idx === 89 ? counts : { up: 0, degraded: 0, down: 0, unknown: 0 },
      })),
      gaps: [],
    },
  };
}

function makeStatOutcome(
  lensId: string,
  title: string,
  value: string,
): LensCardOutcome {
  const blockId = JSON.stringify([`lenses/${lensId}.ts`, null, lensId]);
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
      value,
      stale: false,
    },
    inputs: [],
    presentedMetrics: [],
  };
}

it("retries truncated check or lens collections and renders explicitly empty global collections", async ({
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

      if (url.pathname === "/api/check-results") {
        if (attempt === 0) return Promise.resolve(Response.json({ at: 0 }));
        if (attempt === 2) {
          const item = makeCheckItem(0, "c1", "Switch HTTP", 1, 0, "HTTP 200");
          const { uptime: _omitted, ...incomplete } = item;
          return Promise.resolve(Response.json({ at: 0, items: [incomplete] }));
        }
        return Promise.resolve(
          Response.json({ at: 0, items: [] } satisfies CheckResultsCollection),
        );
      }
      if (url.pathname === "/api/lens-results") {
        if (attempt === 1) {
          return Promise.resolve(
            Response.json({
              at: 0,
              scope: "global",
              versionScope: "current",
              items: [],
            }),
          );
        }
        return Promise.resolve(
          Response.json({
            at: 0,
            scope: "global",
            versionScope: "current",
            items: [],
            series: [],
            fallbackMetrics: [],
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

  // Attempt 0: check-results missing `items` -> enters retry state.
  const retry = page.getByRole("button", { name: "重试" });
  await expect.element(retry).toBeVisible();

  // Attempt 1: lens-results missing `series`/`fallbackMetrics` -> stays in retry state.
  attempt = 1;
  await retry.click();
  await expect.element(retry).toBeVisible();

  // Attempt 2: check-results item missing requested `uptime` -> stays in retry state.
  attempt = 2;
  await retry.click();
  await expect.element(retry).toBeVisible();

  // Attempt 3: both return explicit empty collections -> renders cleanly with no status banner.
  attempt = 3;
  await retry.click();
  await expect.element(page.getByRole("status")).not.toBeInTheDocument();
});

it("passes the same observation time to both collections, commits out-of-order arrivals atomically, and retains the previous screen on refresh failure", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    shouldAdvanceTime: false,
  });
  const t1 = Date.UTC(2025, 0, 1, 8, 0, 0);
  vi.setSystemTime(t1);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");

  let checkDeferred = Promise.withResolvers<Response>();
  let lensDeferred = Promise.withResolvers<Response>();
  const checkQueries: URLSearchParams[] = [];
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
      if (url.pathname === "/api/check-results") {
        checkQueries.push(url.searchParams);
        return checkDeferred.promise;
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

  // Round 1: both collections receive identical `at=t1` and required parameters.
  expect(checkQueries).toHaveLength(1);
  expect(lensQueries).toHaveLength(1);
  expect(checkQueries[0]!.get("at")).toBe(String(t1));
  expect(checkQueries[0]!.get("include")).toBe("recent,uptime");
  expect(checkQueries[0]!.get("node")).toBeNull();
  expect(lensQueries[0]!.get("at")).toBe(String(t1));
  expect(lensQueries[0]!.get("scope")).toBe("global");
  expect(lensQueries[0]!.get("include")).toBe("series,fallback");
  expect(lensQueries[0]!.get("node")).toBeNull();

  // Check results arrive first -> screen waits in loading state until lenses also arrive.
  checkDeferred.resolve(
    Response.json({
      at: t1,
      items: [
        makeCheckItem(t1, "switch-http", "交换机管理页", 10, 0, "HTTP 200"),
      ],
    } satisfies CheckResultsCollection),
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
      items: [makeStatOutcome("relay-certificate", "中继证书剩余天数", "42")],
      series: [],
      fallbackMetrics: [],
    } satisfies LensResultsCollection),
  );
  await expect.element(page.getByText("42", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "90 天通过率 100%" }))
    .toBeVisible();

  // Round 2 (30s foreground tick): lens results arrive BEFORE check results -> round 1 remains intact.
  checkDeferred = Promise.withResolvers<Response>();
  lensDeferred = Promise.withResolvers<Response>();
  await vi.advanceTimersByTimeAsync(30_000);
  const t2 = t1 + 30_000;
  expect(checkQueries[1]!.get("at")).toBe(String(t2));
  expect(lensQueries[1]!.get("at")).toBe(String(t2));

  lensDeferred.resolve(
    Response.json({
      at: t2,
      scope: "global",
      versionScope: "current",
      items: [makeStatOutcome("relay-certificate", "中继证书剩余天数", "43")],
      series: [],
      fallbackMetrics: [],
    } satisfies LensResultsCollection),
  );
  await Promise.resolve();
  await expect.element(page.getByText("42", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("43", { exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "90 天通过率 100%" }))
    .toBeVisible();

  checkDeferred.resolve(
    Response.json({
      at: t2,
      items: [
        makeCheckItem(t2, "switch-http", "交换机管理页", 9, 1, "HTTP 502"),
      ],
    } satisfies CheckResultsCollection),
  );
  await expect.element(page.getByText("43", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "90 天通过率 90%" }))
    .toBeVisible();

  // Round 3 (visibility return): one collection fails -> retains round 2 screen with last success UTC time.
  checkDeferred = Promise.withResolvers<Response>();
  lensDeferred = Promise.withResolvers<Response>();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(checkQueries).toHaveLength(3));
  expect(lensQueries).toHaveLength(3);
  expect(checkQueries[2]!.get("at")).toBe(lensQueries[2]!.get("at"));

  checkDeferred.resolve(
    Response.json({
      at: t2,
      items: [
        makeCheckItem(t2, "switch-http", "交换机管理页", 1, 0, "HTTP 200"),
      ],
    } satisfies CheckResultsCollection),
  );
  lensDeferred.resolve(new Response(null, { status: 500 }));
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect
    .element(toastRegion.getByText(displayObservationTime(t2)))
    .toBeVisible();
  await expect.element(page.getByText("43", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "90 天通过率 90%" }))
    .toBeVisible();

  // Retry succeeds with round 4 data and closes the failure toast.
  checkDeferred = Promise.withResolvers<Response>();
  lensDeferred = Promise.withResolvers<Response>();
  await toastRegion.getByRole("button", { name: "重试" }).click();
  expect(checkQueries[3]!.get("at")).toBe(lensQueries[3]!.get("at"));
  checkDeferred.resolve(
    Response.json({
      at: t2,
      items: [
        makeCheckItem(t2, "switch-http", "交换机管理页", 1, 0, "HTTP 200"),
      ],
    } satisfies CheckResultsCollection),
  );
  lensDeferred.resolve(
    Response.json({
      at: t2,
      scope: "global",
      versionScope: "current",
      items: [makeStatOutcome("relay-certificate", "中继证书剩余天数", "44")],
      series: [],
      fallbackMetrics: [],
    } satisfies LensResultsCollection),
  );
  await expect.element(page.getByText("44", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "90 天通过率 100%" }))
    .toBeVisible();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
});

it("isolates a single failed global card and recovers it in place while keeping sibling cards and check rows visible", async ({
  onTestFinished,
}) => {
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
  const checkCollection: CheckResultsCollection = {
    at,
    items: [makeCheckItem(at, "switch-http", "交换机管理页", 1, 0, "HTTP 200")],
  };
  const lensCollection: LensResultsCollection = {
    at,
    scope: "global",
    versionScope: "current",
    items: [
      makeStatOutcome("relay-certificate", "中继证书剩余天数", "42"),
      {
        status: "insufficient",
        lensId: "router-flash",
        blockId: '["lenses/router-flash.ts",null,"router-flash"]',
        scope: "global",
        kind: "meter",
        title: "家庭路由器闪存",
        stale: false,
        inputs: [],
        presentedMetrics: [],
      },
      {
        status: "failed",
        lensId: "proxy-traffic",
        blockId: chartBlockId,
        scope: "global",
        kind: "series",
        title: "灾备代理流量",
        errorCode: "lens_evaluation_failed",
        error: "Series projection crashed",
      },
    ],
    series: [],
    fallbackMetrics: [],
  };
  const recoveredSeries: SeriesSurface = {
    kind: "series",
    lensId: "proxy-traffic",
    blockId: chartBlockId,
    title: "灾备代理流量",
    unit: "bytes",
    stale: false,
    lines: [
      {
        ...rxLine,
        points: [
          [at - 60_000, 100],
          [at, 220],
        ],
      },
      {
        ...txLine,
        points: [
          [at - 60_000, 50],
          [at, 120],
        ],
      },
    ],
  };
  const block: ViewBlock = {
    kind: "series",
    lensId: "proxy-traffic",
    blockId: chartBlockId,
    title: "灾备代理流量",
    unit: "bytes",
    stale: false,
    lines: [rxLine, txLine],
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
      presentedMetrics: [
        { nodeId: "n00000002", key: "net.lan0.rx_bytes" },
        { nodeId: "n00000002", key: "net.lan0.tx_bytes" },
      ],
    },
    series: recoveredSeries,
  };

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
      if (key === `/api/check-results?at=${at}&include=recent%2Cuptime`) {
        return Promise.resolve(Response.json(checkCollection));
      }
      if (
        key ===
        `/api/lens-results?scope=global&at=${at}&include=series%2Cfallback`
      ) {
        return Promise.resolve(Response.json(lensCollection));
      }
      if (key === `/api/lenses/proxy-traffic/result?at=${at}&include=series`) {
        return Promise.resolve(Response.json(recovered));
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
  await router.push(`/?at=${at}`);
  await render(GlobalView, { global: { plugins: [router] } });

  await expect.element(page.getByText("42", { exact: true })).toBeVisible();
  await expect.element(page.getByText("数据不足")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "交换机管理页" }))
    .toBeVisible();

  const chartFigure = page.getByRole("figure", { name: "灾备代理流量" });
  await expect
    .poll(() => chartFigure.element().getAttribute("data-block-id"))
    .toBe(chartBlockId);
  await chartFigure.getByRole("button", { name: "重试" }).click();
  await expect
    .element(chartFigure.element().querySelector("canvas")!)
    .toBeVisible();
  await expect
    .element(chartFigure.getByText("接收", { exact: true }))
    .toBeVisible();
  await expect
    .element(chartFigure.getByText("发送", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "交换机管理页" }))
    .toBeVisible();
});
