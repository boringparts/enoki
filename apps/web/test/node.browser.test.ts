import {
  encodeTimelineEventRef,
  lensUnits,
  type MetricWindowSurface,
  type NodeMetricsResponse,
  type TimelineEvent,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";
import { defineComponent, h, nextTick } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";

import { lockSession } from "../src/state/api.ts";
import { formatLocalTimestamp } from "../src/state/local-time.ts";
import { clearToasts } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";
import NodeView from "../src/views/NodeView.vue";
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
  };
  const responses: Record<string, unknown> = {
    [`/api${path}`]: { ...node, topologyConflicts: undefined },
    [`/api/probe-results?at=0&node=${encodeURIComponent(nodeId)}&include=recent%2Cavailability&nodeScope=endpoints`]:
      { at: 0, items: [] },
  };
  await renderSurfaceView(() => h(NodeView, { nodeId }), path, responses, {
    invalidResponses: [`/api${path}`],
  });
  const retry = page.getByRole("button", { name: "重试" });
  await expect.element(retry).toBeVisible();
  responses[`/api${path}`] = { ...node, activeAlerts: undefined };
  await retry.click();
  await expect.element(retry).toBeVisible();
  responses[`/api${path}`] = node;
  await retry.click();
  await expect
    .element(page.getByRole("heading", { name: node.title }))
    .toBeVisible();
});

it.each(["alwaysOn", "retired"] as const)(
  "presents online status with highest alert severity, unified builtin alerts, and probes for %s node",
  async (lifecycle) => {
    const errorKey = "edge.collector.temperature.last_error";
    const retiredAt = Date.UTC(2025, 0, 1, 10, 0, 0);
    const snapshotAt = Date.UTC(2025, 0, 1, 9, 30, 0);
    const observedAt = Date.UTC(2025, 0, 1, 9, 15, 0);
    const at = Date.UTC(2025, 0, 1, 11, 0, 0);
    const base = networkSurface().nodes[0]!;
    const activeAlerts =
      lifecycle === "retired"
        ? []
        : [
            {
              alertKey: "builtin:topology-conflict",
              alertId: "builtin:topology-conflict",
              kind: "builtin" as const,
              scope: "node" as const,
              title: "拓扑冲突",
              revisionId: 1,
              severity: "critical" as const,
              subjectNodeId: base.nodeId,
              activeSince: observedAt,
              lastEvaluatedAt: at,
            },
            {
              alertKey: "builtin:collector-error",
              alertId: "builtin:collector-error",
              kind: "builtin" as const,
              scope: "node" as const,
              title: "采集器错误",
              revisionId: 1,
              severity: "warning" as const,
              subjectNodeId: base.nodeId,
              activeSince: observedAt,
              lastEvaluatedAt: at,
            },
          ];
    const node = {
      ...base,
      lifecycle,
      ...(lifecycle === "retired" ? { retiredAt, snapshotAt } : {}),
      addresses: [
        {
          address: "100.75.214.123",
          scope: "global" as const,
          scopeKey: "global",
          addressRole: "owned" as const,
          claimAuthority: "self" as const,
        },
        {
          address: "192.168.2.23",
          scope: "lan" as const,
          scopeKey: "lan:home",
          addressRole: "owned" as const,
          claimAuthority: "self" as const,
        },
        {
          address: "172.17.0.1",
          scope: "host" as const,
          scopeKey: "host:north-0",
          addressRole: "owned" as const,
          claimAuthority: "self" as const,
        },
      ],
      onlineState: "unmanaged" as const,
      nodeIndicator:
        lifecycle === "retired" ? ("healthy" as const) : ("critical" as const),
      activeAlerts,
      ...(lifecycle === "retired"
        ? {}
        : { highestAlertSeverity: "critical" as const }),
      guardrail: { pointer: ["Check serial console"], taboo: [] },
      attributes: { [errorKey]: "Probe timed out" },
      attributeRevisions: {
        [errorKey]: {
          value: "Probe timed out",
          firstMs: observedAt,
          lastConfirmedMs: observedAt,
          claimAuthority: "self" as const,
          provenance: {
            observerId: "north-0",
            collectorId: "builtin:temperature",
            collectorVersion: "1.2.3",
            observedAt,
          },
        },
      },
      topologyConflicts: [
        {
          kind: "parent" as const,
          reason: "multipleHosts" as const,
          nodeIds: ["nas", "vm", "router"],
          mac: "02:00:00:00:00:01",
        },
      ],
      collectorErrors: {
        [errorKey]: "Probe timed out",
      },
    };
    await renderSurfaceView(
      () => h(NodeView, { nodeId: node.nodeId }),
      `${node.href}?at=${at}`,
      {
        [`/api${node.href}?at=${at}`]: node,
        [`/api/probe-results?at=${at}&node=${node.nodeId}&include=recent%2Cavailability&nodeScope=endpoints`]:
          { at, items: [] },
      },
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
      expect(header.textContent).toContain(formatLocalTimestamp(retiredAt));
      expect(header.textContent).toContain(formatLocalTimestamp(snapshotAt));
      expect(header.textContent).toContain("快照截至");
      await expect
        .element(page.getByRole("group", { name: "节点生命周期" }))
        .toBeVisible();
      for (const hidden of ["无代理", "严重", "预警", "拓扑冲突"])
        expect(header.textContent).not.toContain(hidden);
    } else {
      await expect
        .element(page.getByRole("group", { name: "节点在线态" }))
        .toBeVisible();
      expect(header.textContent).toContain("无代理");
      expect(header.textContent).toContain("严重");
      expect(header.textContent).not.toContain("拓扑冲突");
      expect(
        page.getByRole("heading", { name: "拓扑冲突明细" }).query(),
      ).toBeNull();
      expect(
        page.getByRole("heading", { name: "采集器故障" }).query(),
      ).toBeNull();
      const alertsSection = page.getByRole("region", { name: "活跃告警" });
      await expect
        .element(alertsSection.getByRole("button", { name: "拓扑冲突" }))
        .toBeVisible();
      await expect
        .element(alertsSection.getByRole("button", { name: "采集器错误" }))
        .toBeVisible();
      // NodeOverview omits the redundant node link inside its own alerts list.
      expect(
        alertsSection.getByRole("link", { name: node.title }).query(),
      ).toBeNull();
    }
    expect(node.addresses.length).toBeGreaterThan(0);
    for (const entry of node.addresses) {
      expect(header.textContent).not.toContain(entry.address);
    }
    await page.getByRole("tab", { name: "护栏" }).click();
    await expect.element(page.getByText("当前保存护栏").first()).toBeVisible();
  },
);

it("uses full available width, cancels stale node switches and preserves tab, details and scroll across refreshes", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 720);
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const t0 = Date.UTC(2025, 0, 1, 9, 0, 0);
  vi.setSystemTime(t0);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");

  const base = networkSurface().nodes[0]!;
  const nodeA = {
    ...base,
    nodeId: "node-a",
    href: "/nodes/node-a",
    title: "Node Alpha",
    attributes: Object.fromEntries(
      Array.from({ length: 18 }, (_, index) => [
        `sys.attr_${index}`,
        `val-${index}`,
      ]),
    ),
    attributeRevisions: {
      "sys.attr_0": {
        value: "val-0",
        firstMs: t0 - 60_000,
        lastConfirmedMs: t0,
        provenance: {
          observerId: "alpha",
          collectorId: "builtin:system",
          collectorVersion: "1.0.0",
          observedAt: t0,
        },
      },
    },
    attributeHistory: {
      "sys.attr_0": [
        {
          previousValue: "stale-history-value",
          value: "val-0",
          firstMs: t0 - 60_000,
          lastConfirmedMs: t0,
          provenance: {
            observerId: "alpha",
            collectorId: "builtin:system",
            collectorVersion: "1.0.0",
            observedAt: t0,
          },
        },
      ],
    },
  };
  const nodeB = {
    ...base,
    nodeId: "node-b",
    href: "/nodes/node-b",
    title: "Node Beta",
  };

  let pendingA: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  let pendingASignal: AbortSignal | null | undefined;
  let failARefresh = false;
  let bAttempts = 0;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/probe-results") {
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at") ?? t0),
            items: [],
          }),
        );
      }
      if (url.pathname === "/api/nodes/node-a") {
        if (pendingA !== undefined) {
          pendingASignal = init?.signal;
          return pendingA.promise;
        }
        if (failARefresh) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return Promise.resolve(
          Response.json({
            ...nodeA,
            role:
              url.searchParams.get("at") === String(t0)
                ? "Initial role"
                : "Updated role",
          }),
        );
      }
      if (url.pathname === "/api/nodes/node-b") {
        bAttempts += 1;
        if (bAttempts === 1) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return Promise.resolve(Response.json(nodeB));
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    transport.mockRestore();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/nodes", component: { render: () => null } },
      {
        path: "/nodes/:nodeId",
        component: NodeView,
        props: true,
      },
    ],
  });
  await router.push("/nodes/node-a");
  await render(
    {
      render: () =>
        h("div", [
          h("main", { class: "mx-auto w-full max-w-7xl px-8 py-6" }, [
            h(RouterView),
          ]),
          h(ToastHost),
        ]),
    },
    { global: { plugins: [router] } },
  );

  // Full width check: NodeOverview fills the main container beyond max-w-5xl (1024px).
  const headingA = page.getByRole("heading", { name: "Node Alpha" });
  await expect.element(headingA).toBeVisible();
  const mainEl = document.querySelector("main")!;
  const articleEl = document.querySelector("article")!;
  expect(articleEl.getBoundingClientRect().width).toBeCloseTo(
    mainEl.clientWidth - 64,
    0,
  );
  expect(articleEl.getBoundingClientRect().width).toBeGreaterThan(1024);

  // Switch to collection tab and expand the collapsed history with the keyboard.
  await page.getByRole("tab", { name: "采集" }).click();
  const historyTrigger = page.getByRole("button", { name: "历史修订" });
  await expect
    .element(historyTrigger)
    .toHaveAttribute("aria-expanded", "false");
  expect(page.getByText(/stale-history-value/u).query()).toBeNull();
  historyTrigger.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(historyTrigger).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText(/stale-history-value/u)).toBeVisible();
  window.scrollTo(0, 240);
  const savedScrollY = window.scrollY;
  expect(savedScrollY).toBeGreaterThan(0);

  // Successful 30s foreground refresh updates content and preserves tab, details and exact scrollY.
  await vi.advanceTimersByTimeAsync(30_000);
  const round2At = t0 + 30_000;
  await expect.element(page.getByText("Updated role")).toBeVisible();
  expect(
    page
      .getByRole("tab", { name: "采集" })
      .element()
      .getAttribute("data-state"),
  ).toBe("active");
  await expect.element(page.getByText(/builtin:system/u).last()).toBeVisible();
  expect(window.scrollY).toBe(savedScrollY);

  // Refresh fails: keeps Node Alpha, active collection tab, expanded details, scroll position, and shows local time in deduplicated toast.
  failARefresh = true;
  await vi.advanceTimersByTimeAsync(30_000);
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect
    .element(toastRegion.getByText(formatLocalTimestamp(round2At)))
    .toBeVisible();
  expect(
    page
      .getByRole("tab", { name: "采集" })
      .element()
      .getAttribute("data-state"),
  ).toBe("active");
  await expect.element(page.getByText(/builtin:system/u).last()).toBeVisible();
  expect(window.scrollY).toBeGreaterThanOrEqual(savedScrollY);

  // Visibility-triggered recovery preserves exact scrollY and auto-dismisses the toast.
  failARefresh = false;
  vi.setSystemTime(t0 + 45_000);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
  expect(
    page
      .getByRole("tab", { name: "采集" })
      .element()
      .getAttribute("data-state"),
  ).toBe("active");
  await expect.element(page.getByText(/builtin:system/u).last()).toBeVisible();
  expect(window.scrollY).toBe(savedScrollY);

  // Also verify manual retry button recovers when refresh fails again.
  failARefresh = true;
  await vi.advanceTimersByTimeAsync(30_000);
  await expect
    .element(toastRegion.getByRole("button", { name: "重试" }))
    .toBeVisible();
  failARefresh = false;
  await toastRegion.getByRole("button", { name: "重试" }).click();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();

  // Slow pending request on A followed by switching to B: shows skeleton, aborts A, retries B, ignores late A.
  pendingA = Promise.withResolvers<Response>();
  vi.setSystemTime(t0 + 60_000);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await nextTick();

  await router.push("/nodes/node-b");
  const alert = page.getByRole("alert");
  await expect.element(alert.getByText("暂时无法加载")).toBeVisible();
  expect(pendingASignal?.aborted).toBe(true);
  pendingA.resolve(Response.json(nodeA));
  await Promise.resolve();
  // Late A must not replace B's retry UI.
  await expect.element(alert.getByText("暂时无法加载")).toBeVisible();
  await alert.getByRole("button", { name: "重试" }).click();
  await expect
    .element(page.getByRole("heading", { name: "Node Beta" }))
    .toBeVisible();
});

it("expands a disconnection frozen snapshot on demand under the collection tab", async () => {
  const t0 = Date.UTC(2025, 0, 1, 12, 0, 0);
  const base = networkSurface().nodes[0]!;
  const recovery: TimelineEvent = {
    kind: "disconnectionRecord",
    observedAt: t0 - 10_000,
    observerId: "edge-recovery",
    startedAt: t0 - 30_000,
    recoveredAt: t0 - 10_000,
    frozenSnapshot: {
      reason: "upload_timeout",
      recent: [
        {
          collectorId: "builtin:network",
          observedAt: t0 - 30_000,
          detail: "carrier dropped",
        },
      ],
    },
  };
  const eventRef = encodeTimelineEventRef(recovery);
  const node = {
    ...base,
    nodeId: "edge-recovery",
    href: "/nodes/edge-recovery",
    title: "Recovery Node",
    at: t0,
    guardrail: undefined,
    attributes: {},
    attributeRevisions: {},
    attributeHistory: {},
    disconnectionRecords: [
      {
        kind: "disconnectionRecord" as const,
        observedAt: recovery.observedAt,
        observerId: recovery.observerId,
        nodeId: "edge-recovery",
        startedAt: recovery.startedAt,
        recoveredAt: recovery.recoveredAt,
        eventRef,
        snapshotSummary: { bytes: 128, entries: 1 },
      },
    ],
    lensOutcomes: [],
    metrics: undefined,
  };
  await renderSurfaceView(
    () => h(NodeView, { nodeId: node.nodeId }),
    `${node.href}?at=${t0}`,
    {
      [`/api${node.href}?at=${t0}`]: node,
      [`/api/probe-results?at=${t0}&node=${node.nodeId}&include=recent%2Cavailability&nodeScope=endpoints`]:
        { at: t0, items: [] },
      [`/api/timeline/${eventRef}?at=${t0}`]: {
        at: t0,
        eventRef,
        event: { ...recovery, eventRef },
      },
    },
  );

  await expect
    .element(page.getByRole("heading", { name: "Recovery Node" }))
    .toBeVisible();
  await page.getByRole("tab", { name: "采集" }).click();
  await expect
    .element(page.getByRole("heading", { name: "断联恢复" }))
    .toBeVisible();
  expect(page.getByText(/carrier dropped/u).query()).toBeNull();

  await page.getByRole("button", { name: /冻存快照/u }).click();
  await expect.element(page.getByText(/carrier dropped/u)).toBeVisible();
});

it("lists raw metrics on demand under the collection tab, expands inline ECharts windows with AsyncRegion/insufficient feedback, and keeps expanded items across polling", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 900);
  const drawChartText = vi.spyOn(
    CanvasRenderingContext2D.prototype,
    "fillText",
  );
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const t0 = Date.UTC(2025, 0, 1, 10, 0, 0);
  vi.setSystemTime(t0);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");

  const base = networkSurface().nodes[0]!;
  const nodeId = "edge-raw";
  const metricDescriptors = [
    { key: "sys.cpu_temp", kind: "gauge" as const, unit: "celsius" as const },
    {
      key: "net.lan0.tx_bytes",
      kind: "counter" as const,
      unit: "bytes" as const,
    },
  ];
  const nodeWithMetricsOnly = {
    ...base,
    nodeId,
    href: `/nodes/${nodeId}`,
    title: "Raw Metrics Node",
    guardrail: undefined,
    disconnectionRecords: [],
    attributes: {},
    attributeRevisions: {},
    attributeHistory: {},
    lensOutcomes: [],
    metrics: metricDescriptors,
  };
  const emptyHistoryNode = {
    ...nodeWithMetricsOnly,
    at: t0 - 3_600_000,
    metrics: undefined,
  };

  let catalogPending:
    | ReturnType<typeof Promise.withResolvers<Response>>
    | undefined;
  let windowFail = false;
  let tempWindowFailOnce = true;
  let latestTemp = 48.5;
  const catalogCalls: string[] = [];
  const windowCalls: string[] = [];

  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/probe-results") {
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at") ?? t0),
            items: [],
          }),
        );
      }
      if (url.pathname === `/api/nodes/${nodeId}`) {
        const at = Number(url.searchParams.get("at") ?? t0);
        return Promise.resolve(
          Response.json(
            at < t0
              ? emptyHistoryNode
              : {
                  ...nodeWithMetricsOnly,
                  at,
                },
          ),
        );
      }
      if (url.pathname === `/api/nodes/${nodeId}/metrics`) {
        catalogCalls.push(url.pathname + url.search);
        if (catalogPending !== undefined) {
          const next = catalogPending;
          catalogPending = undefined;
          return next.promise;
        }
        const at = Number(url.searchParams.get("at") ?? t0);
        const body: NodeMetricsResponse = {
          at,
          nodeId,
          billingAvailable: false,
          metrics: [
            {
              key: "sys.cpu_temp",
              kind: "gauge",
              unit: "celsius",
              latest: {
                value: latestTemp,
                observedAt: t0 - 10_000,
                provenance: {
                  observerId: "obs-edge",
                  collectorId: "builtin:thermal",
                  collectorVersion: "2.1.0",
                  observedAt: t0 - 10_000,
                },
              },
            },
            {
              key: "net.lan0.tx_bytes",
              kind: "counter",
              unit: "bytes",
            },
          ],
        };
        return Promise.resolve(Response.json(body));
      }
      if (url.pathname === `/api/nodes/${nodeId}/metrics/sys.cpu_temp`) {
        windowCalls.push(url.pathname + url.search);
        if (tempWindowFailOnce) {
          tempWindowFailOnce = false;
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        if (windowFail) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        const at = Number(url.searchParams.get("at") ?? t0);
        const surface: MetricWindowSurface = {
          key: "sys.cpu_temp",
          kind: "gauge",
          unit: "celsius",
          from: at - 86_400_000,
          to: at,
          status: "insufficient",
          latestAt: at - 10_000,
          segments: [],
          gaps: [{ from: at - 86_400_000, to: at - 120_000 }],
          series: {
            kind: "series",
            blockId: JSON.stringify([nodeId, "sys.cpu_temp", "window"]),
            title: "sys.cpu_temp",
            unit: lensUnits.celsius,
            stale: at - (t0 - 10_000) > 300_000,
            lines: [
              {
                label: "sys.cpu_temp",
                nodeId,
                metricKey: "sys.cpu_temp",
                transform: "raw",
                points: [
                  [at - 120_000, 46.2],
                  [at - 10_000, latestTemp],
                ],
              },
            ],
          },
        };
        return Promise.resolve(Response.json(surface));
      }
      if (url.pathname === `/api/nodes/${nodeId}/metrics/net.lan0.tx_bytes`) {
        windowCalls.push(url.pathname + url.search);
        const at = Number(url.searchParams.get("at") ?? t0);
        const insufficient: MetricWindowSurface = {
          key: "net.lan0.tx_bytes",
          kind: "counter",
          unit: "bytes",
          from: at - 86_400_000,
          to: at,
          status: "insufficient",
          segments: [],
          gaps: [{ from: at - 86_400_000, to: at }],
          series: {
            kind: "series",
            blockId: JSON.stringify([nodeId, "net.lan0.tx_bytes", "window"]),
            title: "net.lan0.tx_bytes",
            unit: lensUnits.bytes,
            stale: false,
            lines: [
              {
                label: "net.lan0.tx_bytes",
                nodeId,
                metricKey: "net.lan0.tx_bytes",
                transform: "cumulative_delta",
                points: [[at, null]],
              },
            ],
          },
        };
        return Promise.resolve(Response.json(insufficient));
      }
      return originalFetch(input, init);
    });

  onTestFinished(() => {
    drawChartText.mockRestore();
    clearToasts();
    transport.mockRestore();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const Harness = defineComponent({
    setup() {
      return () => h("div", [h(RouterView), h(ToastHost)]);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/nodes", component: { render: () => null } },
      {
        path: "/nodes/:nodeId",
        component: () => h(NodeView, { nodeId }),
        props: true,
      },
    ],
  });
  await router.push(`/nodes/${nodeId}`);
  await render(Harness, { global: { plugins: [router] } });

  // Overview stays clean with zero fallback charts and does NOT eager-load /metrics before tab switch.
  const collectionTab = page.getByRole("tab", { name: "采集" });
  await expect.element(collectionTab).toBeVisible();
  expect(document.querySelectorAll("figure")).toHaveLength(0);
  expect(document.querySelectorAll("canvas")).toHaveLength(0);
  expect(catalogCalls).toHaveLength(0);
  expect(windowCalls).toHaveLength(0);

  // Clicking the collection tab shows loading skeleton while catalog is pending, then initial error + retry.
  const catalogDeferred = Promise.withResolvers<Response>();
  catalogPending = catalogDeferred;
  await collectionTab.click();
  await expect
    .element(page.getByRole("status", { name: "内容加载中" }))
    .toBeVisible();
  expect(page.getByText("正在加载…").query()).toBeNull();
  catalogDeferred.resolve(new Response(null, { status: 500 }));
  await expect
    .element(page.getByRole("button", { name: "重试" }))
    .toBeVisible();

  await page.getByRole("button", { name: "重试" }).click();
  await expect.element(page.getByText("sys.cpu_temp")).toBeVisible();
  await expect.element(page.getByText("瞬时值", { exact: true })).toBeVisible();
  await expect.element(page.getByText("°C", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText(/obs-edge，builtin:thermal 2\.1\.0/u))
    .toBeVisible();
  await expect.element(page.getByText(/48\.5 °C/u)).toBeVisible();
  await expect.element(page.getByText("net.lan0.tx_bytes")).toBeVisible();
  await expect.element(page.getByText("累计值", { exact: true })).toBeVisible();
  await expect.element(page.getByText("B", { exact: true })).toBeVisible();
  await expect.element(page.getByText("暂无近期读数")).toBeVisible();
  expect(windowCalls).toHaveLength(0);

  // The expanded window reports its load failure and retries in place.
  const tempToggle = page.getByRole("button", { name: /sys\.cpu_temp/u });
  await tempToggle.click();
  expect(
    windowCalls.some(
      (u) => u.includes("/sys.cpu_temp") && u.includes("view=chart"),
    ),
  ).toBe(true);
  await expect
    .element(page.getByRole("button", { name: "重试" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("alert").getByText("加载失败", { exact: true }))
    .toBeVisible();
  const tempFigure = page.getByRole("figure", { name: "sys.cpu_temp" });
  await expect
    .poll(() => tempFigure.element().querySelector("canvas")?.clientHeight ?? 0)
    .toBeGreaterThan(0);
  const failedCanvas = tempFigure.element().querySelector("canvas")!;
  const failedHeight = failedCanvas.clientHeight;
  const failedWidth = failedCanvas.clientWidth;
  await tempFigure.getByRole("button", { name: "重试" }).click();

  await expect
    .element(tempFigure.getByText("加载失败"))
    .not.toBeInTheDocument();
  await expect.element(tempFigure.getByText("数据不足")).toBeVisible();
  expect(tempFigure.element().querySelector("[data-block-overlay]")).toBeNull();
  await expect
    .poll(() => tempFigure.element().querySelector("canvas")?.clientHeight ?? 0)
    .toBe(failedHeight);
  expect(tempFigure.element().querySelector("canvas")?.clientWidth).toBe(
    failedWidth,
  );
  expect(
    page.getByText("sys.cpu_temp", { exact: true }).elements(),
  ).toHaveLength(1);
  expect(tempToggle.element().getAttribute("aria-expanded")).toBe("true");

  // Expanding net.lan0.tx_bytes renders frosted insufficient overlay when no samples exist.
  const txToggle = page.getByRole("button", { name: /net\.lan0\.tx_bytes/u });
  await txToggle.click();
  const txFigure = page.getByRole("figure", { name: "net.lan0.tx_bytes" });
  await expect.element(txFigure.getByText("数据不足")).toBeVisible();
  expect(
    page.getByText("net.lan0.tx_bytes", { exact: true }).elements(),
  ).toHaveLength(1);
  await expect
    .poll(() => txFigure.element().querySelector("canvas")?.clientHeight ?? 0)
    .toBe(failedHeight);
  const txCanvas = txFigure.element().querySelector("canvas")!;
  await expect
    .poll(() =>
      drawChartText.mock.calls.some(
        ([text], index) =>
          drawChartText.mock.contexts[index] === txCanvas.getContext("2d") &&
          /^\d{2}:\d{2}$/u.test(text),
      ),
    )
    .toBe(true);

  // Foreground 30s poll keeps expanded items open and surfaces deduplicated toast on chart refresh failure.
  latestTemp = 52.0;
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByText(/52 °C/u)).toBeVisible();
  await expect
    .element(tempFigure.element().querySelector("canvas")!)
    .toBeVisible();
  expect(tempToggle.element().getAttribute("aria-expanded")).toBe("true");

  windowFail = true;
  await vi.advanceTimersByTimeAsync(30_000);
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect.element(toastRegion.getByRole("listitem")).toBeVisible();
  await expect
    .element(tempFigure.element().querySelector("canvas")!)
    .toBeVisible();

  // Collapsing unmounts the expanded figure; the trigger reopens it from the keyboard.
  await tempToggle.click();
  expect(tempFigure.query()).toBeNull();
  expect(tempToggle.element().getAttribute("aria-expanded")).toBe("false");
  tempToggle.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(tempToggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(tempFigure).toBeVisible();
  await tempToggle.click();
  expect(tempFigure.query()).toBeNull();

  await router.push(`/nodes/${nodeId}?at=${t0 - 3_600_000}`);
  await expect.element(collectionTab).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("heading", { name: "Raw Metrics Node" }))
    .toBeVisible();
  expect(page.getByRole("tabpanel").element().getAttribute("data-state")).toBe(
    "active",
  );
  expect(document.querySelectorAll("figure")).toHaveLength(0);
});

it("splits secondary content into auto-hiding overview, network, collection, and guardrail tabs with clean header, collapsed host addresses, lazy metrics, and fallback to overview", async ({
  onTestFinished,
}) => {
  const tLive = Date.UTC(2025, 0, 2, 10, 0, 0);
  const tEmptyNetwork = tLive - 3_600_000;
  const base = networkSurface().nodes[0]!;
  const richNode = {
    ...base,
    at: tLive,
    nodeId: "nas",
    href: "/nodes/nas",
    title: "nas",
    role: "Storage host",
    addresses: [
      {
        address: "172.17.0.1",
        scope: "host" as const,
        scopeKey: "host:nas",
        addressRole: "owned" as const,
        claimAuthority: "self" as const,
      },
      {
        address: "192.168.2.23",
        scope: "lan" as const,
        scopeKey: "lan:home",
        addressRole: "owned" as const,
        claimAuthority: "self" as const,
      },
      {
        address: "100.75.214.123",
        scope: "global" as const,
        scopeKey: "global",
        addressRole: "owned" as const,
        claimAuthority: "self" as const,
      },
      {
        address: "203.0.113.10",
        scope: "global" as const,
        scopeKey: "global",
        addressRole: "egress" as const,
        claimAuthority: "self" as const,
      },
      {
        address: "172.18.0.1",
        scope: "host" as const,
        scopeKey: "host:nas",
        addressRole: "owned" as const,
        claimAuthority: "self" as const,
      },
    ],
    guardrail: {
      pointer: ["SSH on 2222"],
      taboo: ["Do not reboot during scrub"],
    },
    attributes: { "sys.hostname": "nas" },
    attributeRevisions: {},
    attributeHistory: {},
    disconnectionRecords: [],
    metrics: [
      { key: "sys.load_1m", kind: "gauge" as const, unit: "count" as const },
    ],
    lensOutcomes: [],
  };
  const noAddressHistoryNode = {
    ...richNode,
    at: tEmptyNetwork,
    addresses: [],
  };
  const hostOnlyNode = {
    ...base,
    at: tLive,
    nodeId: "docker-only",
    href: "/nodes/docker-only",
    title: "docker-only",
    addresses: [
      {
        address: "172.19.0.1",
        scope: "host" as const,
        scopeKey: "host:docker-only",
        addressRole: "owned" as const,
        claimAuthority: "self" as const,
      },
    ],
    guardrail: undefined,
    attributes: {},
    attributeRevisions: {},
    attributeHistory: {},
    disconnectionRecords: [],
    metrics: undefined,
    lensOutcomes: [],
  };
  const minimalNode = {
    ...hostOnlyNode,
    nodeId: "minimal",
    href: "/nodes/minimal",
    title: "minimal",
    addresses: [],
  };

  let metricsRequests = 0;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/session") {
        return Promise.resolve(Response.json({ authenticated: true }));
      }
      if (url.pathname === "/api/nodes/nas") {
        const at = Number(url.searchParams.get("at") ?? tLive);
        return Promise.resolve(
          Response.json(at === tEmptyNetwork ? noAddressHistoryNode : richNode),
        );
      }
      if (url.pathname === "/api/nodes/docker-only") {
        return Promise.resolve(Response.json(hostOnlyNode));
      }
      if (url.pathname === "/api/nodes/minimal") {
        return Promise.resolve(Response.json(minimalNode));
      }
      if (url.pathname === "/api/probe-results") {
        const at = Number(url.searchParams.get("at") ?? tLive);
        return Promise.resolve(Response.json({ at, items: [] }));
      }
      if (url.pathname === "/api/nodes/nas/metrics") {
        metricsRequests += 1;
        return Promise.resolve(
          Response.json({
            at: tLive,
            nodeId: "nas",
            billingAvailable: false,
            metrics: [],
          } satisfies NodeMetricsResponse),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/nodes/:nodeId",
        component: NodeView,
        props: true,
      },
    ],
  });
  await router.push(`/nodes/nas?at=${tLive}`);
  await render(defineComponent({ setup: () => () => h(RouterView) }), {
    global: { plugins: [router] },
  });

  // Header shows identity and role without any address chips.
  const heading = page.getByRole("heading", { name: "nas" });
  await expect.element(heading).toBeVisible();
  const header = heading.element().closest("header")!;
  expect(header.textContent).toContain("Storage host");
  for (const ip of [
    "100.75.214.123",
    "203.0.113.10",
    "192.168.2.23",
    "172.17.0.1",
  ]) {
    expect(header.textContent).not.toContain(ip);
  }

  // Exact tab order: overview -> network -> collection -> guardrail.
  const tabs = page
    .getByRole("tab")
    .elements()
    .map((el) => el.textContent?.trim());
  expect(tabs).toEqual(["概览", "网络", "采集", "护栏"]);

  // Opening network and guardrail tabs must not trigger raw metrics catalog requests.
  await page.getByRole("tab", { name: "网络" }).click();
  expect(metricsRequests).toBe(0);
  const globalHeading = page.getByRole("heading", {
    name: "全局",
    exact: true,
  });
  const lanHeading = page.getByRole("heading", { name: "局域网", exact: true });
  await expect.element(globalHeading).toBeVisible();
  await expect.element(lanHeading).toBeVisible();
  await expect.element(page.getByText("100.75.214.123")).toBeVisible();
  await expect.element(page.getByText("203.0.113.10")).toBeVisible();
  await expect
    .element(page.getByText("全局出口", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("192.168.2.23")).toBeVisible();

  const hostToggle = page.getByRole("button", { name: "本机内部（2）" });
  await expect.element(hostToggle).toHaveAttribute("aria-expanded", "false");
  expect(page.getByText("172.17.0.1").query()).toBeNull();
  expect(globalHeading.element().getBoundingClientRect().top).toBeLessThan(
    lanHeading.element().getBoundingClientRect().top,
  );
  expect(lanHeading.element().getBoundingClientRect().top).toBeLessThan(
    hostToggle.element().getBoundingClientRect().top,
  );

  hostToggle.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(hostToggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("172.17.0.1")).toBeVisible();
  await expect.element(page.getByText("172.18.0.1")).toBeVisible();

  // Switching to an observation time with no addresses hides the network tab and falls back to overview.
  await router.push(`/nodes/nas?at=${tEmptyNetwork}`);
  await expect
    .element(page.getByRole("tab", { name: "网络" }))
    .not.toBeInTheDocument();
  expect(
    page
      .getByRole("tab", { name: "概览" })
      .element()
      .getAttribute("data-state"),
  ).toBe("active");

  // Switching back and opening guardrail still skips /metrics; opening collection fetches /metrics and uses updated observation-time copy.
  await router.push(`/nodes/nas?at=${tLive}`);
  await page.getByRole("tab", { name: "护栏" }).click();
  await expect.element(page.getByText("SSH on 2222")).toBeVisible();
  await expect
    .element(page.getByText("Do not reboot during scrub"))
    .toBeVisible();
  expect(metricsRequests).toBe(0);

  await page.getByRole("tab", { name: "采集" }).click();
  await expect
    .element(page.getByText("当前观察时刻暂无原始连续指标。"))
    .toBeVisible();
  expect(metricsRequests).toBe(1);

  // Switch from an active network tab to another node that also has a network tab: active tab resets to overview,
  // empty global/lan groups are omitted, and the sole host group remains collapsed by default.
  await page.getByRole("tab", { name: "网络" }).click();
  expect(
    page
      .getByRole("tab", { name: "网络" })
      .element()
      .getAttribute("data-state"),
  ).toBe("active");
  await router.push(`/nodes/docker-only?at=${tLive}`);
  await expect
    .element(page.getByRole("heading", { name: "docker-only" }))
    .toBeVisible();
  expect(
    page
      .getByRole("tab")
      .elements()
      .map((el) => el.textContent?.trim()),
  ).toEqual(["概览", "网络"]);
  expect(
    page
      .getByRole("tab", { name: "概览" })
      .element()
      .getAttribute("data-state"),
  ).toBe("active");
  await page.getByRole("tab", { name: "网络" }).click();
  expect(
    page.getByRole("heading", { name: "全局", exact: true }).query(),
  ).toBeNull();
  expect(
    page.getByRole("heading", { name: "局域网", exact: true }).query(),
  ).toBeNull();
  const singleHostToggle = page.getByRole("button", { name: "本机内部（1）" });
  await expect
    .element(singleHostToggle)
    .toHaveAttribute("aria-expanded", "false");
  expect(page.getByText("172.19.0.1").query()).toBeNull();
  await singleHostToggle.click();
  await expect.element(page.getByText("172.19.0.1")).toBeVisible();

  // Minimal node with no secondary content hides the entire tab bar.
  await router.push(`/nodes/minimal?at=${tLive}`);
  await expect
    .element(page.getByRole("heading", { name: "minimal" }))
    .toBeVisible();
  expect(page.getByRole("tablist").query()).toBeNull();
});
