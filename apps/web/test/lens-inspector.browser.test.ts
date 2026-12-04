import type {
  CheckResultsCollection,
  LensCardOutcome,
  LensDefinitionResponse,
  LensResultsCollection,
  NodeSurface,
  SeriesSurface,
  ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import GlobalView from "../src/GlobalView.vue";
import LensInspector from "../src/LensInspector.vue";
import NodeView from "../src/NodeView.vue";
import TopologyView from "../src/TopologyView.vue";
import {
  emptyNodeLensResults,
  networkSurface,
  topologyWithStatus,
} from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

import "../src/style.css";

function sampleBlocks(): {
  blocks: ViewBlock[];
  series: SeriesSurface[];
  fallbackMetrics: NonNullable<NodeSurface["fallbackMetrics"]>;
} {
  const lineBinding = {
    label: "接收",
    nodeId: "n00000001",
    metricKey: "net.lan0.rx_bytes",
    transform: "cumulative_delta" as const,
  };
  const seriesBlock: ViewBlock = {
    kind: "series",
    lensId: "traffic-chart",
    blockId: '["lenses/traffic-chart.ts",null,"traffic"]',
    title: "灾备代理流量",
    unit: "bytes",
    stale: false,
    lines: [lineBinding],
  };
  const hydratedSeries: SeriesSurface = {
    ...seriesBlock,
    lines: [
      {
        ...lineBinding,
        points: [
          [Date.UTC(2025, 0, 1, 0, 0), 100],
          [Date.UTC(2025, 0, 1, 0, 1), 240],
        ],
      },
    ],
  };
  const blocks: ViewBlock[] = [
    {
      kind: "meter",
      lensId: "router-flash",
      blockId: '["lenses/router-flash.ts",null,"router-flash"]',
      title: "家庭路由器闪存",
      current: 512,
      max: 1024,
      ratio: 0.5,
      unit: "bytes",
      stale: false,
    },
    {
      kind: "stat",
      lensId: "relay-certificate",
      blockId: '["lenses/relay-certificate.ts",null,"certificate-days"]',
      title: "中继证书剩余天数",
      value: "42",
      stale: false,
    },
    seriesBlock,
    {
      kind: "table",
      lensId: "proxy-regions",
      blockId: '["lenses/proxy-regions.ts",null,"proxy-regions"]',
      title: "代理出口地区",
      stale: false,
      columns: [
        { key: "proxy", label: "代理" },
        { key: "v4", label: "IPv4" },
      ],
      rows: [{ proxy: "proxy-1", v4: "JP" }],
    },
  ];
  const fallbackMetrics: NonNullable<NodeSurface["fallbackMetrics"]> = [
    {
      groupId: "fallback-1",
      title: "router · sys",
      series: [
        {
          kind: "series",
          blockId: '["n00000001","sys.cpu_count"]',
          title: "sys.cpu_count",
          unit: "count",
          stale: false,
          lines: [
            {
              label: "sys.cpu_count",
              nodeId: "n00000001",
              metricKey: "sys.cpu_count",
              points: [[Date.UTC(2025, 0, 1, 0, 0), 4]],
            },
          ],
        },
      ],
    },
  ];
  return { blocks, series: [hydratedSeries], fallbackMetrics };
}

function lensDefinition(
  lensId: string,
  title: string,
  kind: LensDefinitionResponse["kind"],
  source: string,
  path = `lenses/${lensId}.ts`,
): LensDefinitionResponse {
  return {
    versionScope: "current",
    lensId,
    path,
    scope: "global",
    kind,
    id: lensId,
    title,
    hash: "a".repeat(64),
    source,
  };
}

it("loads current lens source on demand, retries invalid responses, and aborts when closed", async ({
  onTestFinished,
}) => {
  const lensId = "load/with?#";
  const def = lensDefinition(
    lensId,
    "Router load",
    "stat",
    'export default { scope: "node", kind: "stat", title: "Router load", project: (ctx) => ctx.stat({ value: "1" }) };',
    "lenses/router-load.ts",
  );
  const originalFetch = window.fetch.bind(window);
  const pending = Promise.withResolvers<Response>();
  let pendingSignal: AbortSignal | null | undefined;
  const requests: string[] = [];
  let attempts = 0;
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!url.pathname.startsWith("/api/lenses/"))
        return originalFetch(input, init);
      requests.push(url.pathname + url.search);
      attempts += 1;
      if (attempts === 1)
        return Promise.resolve(Response.json(def, { status: 500 }));
      if (attempts === 2)
        return Promise.resolve(Response.json({ ...def, source: undefined }));
      if (attempts === 3) return Promise.resolve(Response.json(def));
      pendingSignal = init?.signal;
      return pending.promise;
    });
  onTestFinished(() => transport.mockRestore());

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: LensInspector }],
  });
  await router.push("/?at=0");
  await render(LensInspector, {
    props: { lensId, title: "Router load" },
    global: { plugins: [router] },
  });
  expect(requests).toEqual([]);
  await page.getByRole("button", { name: "Router load" }).click();
  const dialog = page.getByRole("dialog", { name: "Router load" });
  const retry = dialog.getByRole("button", { name: "重试" });
  await retry.click();
  await retry.click();
  await expect.element(dialog.getByText("当前透镜")).toBeVisible();
  await expect
    .element(dialog.getByText(/ctx\.stat\(\{ value: "1" \}\)/u))
    .toBeVisible();

  await dialog.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "Router load" }).click();
  await expect
    .element(dialog.getByRole("status", { name: "内容加载中" }))
    .toBeVisible();
  expect(dialog.getByText("正在加载…").query()).toBeNull();
  await dialog.getByRole("button", { name: "关闭" }).click();
  expect(pendingSignal?.aborted).toBe(true);
  pending.resolve(Response.json(def));
  expect(requests).toEqual([
    "/api/lenses/load%2Fwith%3F%23",
    "/api/lenses/load%2Fwith%3F%23",
    "/api/lenses/load%2Fwith%3F%23",
    "/api/lenses/load%2Fwith%3F%23",
  ]);
});

it("opens current lens source from stat, meter, table, and series titles on the global view", async () => {
  await page.viewport(1280, 820);
  const { blocks, series, fallbackMetrics } = sampleBlocks();
  const defs: Record<string, LensDefinitionResponse> = {
    "/api/lenses/router-flash": lensDefinition(
      "router-flash",
      "家庭路由器闪存",
      "meter",
      "// source for router-flash",
    ),
    "/api/lenses/relay-certificate": lensDefinition(
      "relay-certificate",
      "中继证书剩余天数",
      "stat",
      "// source for relay-certificate",
    ),
    "/api/lenses/proxy-regions": lensDefinition(
      "proxy-regions",
      "代理出口地区",
      "table",
      "// source for proxy-regions",
    ),
    "/api/lenses/traffic-chart": lensDefinition(
      "traffic-chart",
      "灾备代理流量",
      "series",
      "// source for traffic-chart",
    ),
  };

  const items: LensCardOutcome[] = blocks.map((block) => ({
    status: "available",
    lensId: block.lensId!,
    blockId: block.blockId,
    scope: "global",
    kind: block.kind,
    title: block.title,
    block,
    inputs: [],
    presentedMetrics: [],
  }));
  await renderSurfaceView(GlobalView, "/?at=1000", {
    "/api/check-results?at=1000&include=recent%2Cuptime": {
      at: 1000,
      items: [],
    } satisfies CheckResultsCollection,
    "/api/lens-results?scope=global&at=1000&include=series%2Cfallback": {
      at: 1000,
      scope: "global",
      versionScope: "current",
      items,
      series,
      fallbackMetrics,
    } satisfies LensResultsCollection,
    ...defs,
  });
  for (const [title, sourceMarker] of [
    ["家庭路由器闪存", "// source for router-flash"],
    ["中继证书剩余天数", "// source for relay-certificate"],
    ["代理出口地区", "// source for proxy-regions"],
    ["灾备代理流量", "// source for traffic-chart"],
  ] as const) {
    await page.getByRole("button", { name: title, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: title });
    await expect.element(dialog.getByText("当前透镜")).toBeVisible();
    await expect.element(dialog.getByText(sourceMarker)).toBeVisible();
    await dialog.getByRole("button", { name: "关闭" }).click();
  }
  await expect
    .element(page.getByRole("button", { name: "sys.cpu_count" }))
    .not.toBeInTheDocument();
});

it("shows the renamed current title with historical readings and opens current source on standalone node view", async () => {
  await page.viewport(1280, 820);
  const { blocks, series, fallbackMetrics } = sampleBlocks();
  const topology = networkSurface();
  const renamedBlocks: ViewBlock[] = blocks.map((block) =>
    block.lensId === "relay-certificate"
      ? { ...block, title: "中继证书有效天数（新标题）" }
      : block,
  );
  const node: NodeSurface = {
    ...topology.nodes[0]!,
    blocks: renamedBlocks,
    series,
    fallbackMetrics,
  };
  await renderSurfaceView(
    { render: () => h(NodeView, { nodeId: node.nodeId }) },
    `${node.href}?at=1000`,
    {
      [`/api${node.href}?at=1000`]: node,
      "/api/lenses/relay-certificate": lensDefinition(
        "relay-certificate",
        "中继证书有效天数（新标题）",
        "stat",
        "// renamed source for relay-certificate",
      ),
    },
  );
  await expect.element(page.getByText("42")).toBeVisible();
  await page
    .getByRole("button", { name: "中继证书有效天数（新标题）", exact: true })
    .click();
  const renamedDialog = page.getByRole("dialog", {
    name: "中继证书有效天数（新标题）",
  });
  await expect.element(renamedDialog.getByText("当前透镜")).toBeVisible();
  await expect
    .element(renamedDialog.getByText("// renamed source for relay-certificate"))
    .toBeVisible();
  await renamedDialog.getByRole("button", { name: "关闭" }).click();
});

it("opens current lens source from a block title inside the topology drawer without closing the drawer", async () => {
  await page.viewport(1280, 820);
  const { blocks, series, fallbackMetrics } = sampleBlocks();
  const topology = networkSurface();
  const node: NodeSurface = {
    ...topology.nodes[0]!,
    blocks,
    series,
    fallbackMetrics,
  };
  await renderSurfaceView(TopologyView, "/topology?at=1000", {
    "/api/topology?at=1000&include=status%2CcheckLinks":
      topologyWithStatus(topology),
    "/api/lens-results?scope=node&at=1000&kinds=meter%2Cstat":
      emptyNodeLensResults(1000),
    [`/api${node.href}?at=1000`]: node,
    "/api/lenses/proxy-regions": lensDefinition(
      "proxy-regions",
      "代理出口地区",
      "table",
      "// source for proxy-regions",
    ),
  });
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  await canvas.getByRole("link", { name: node.title, exact: true }).click();
  const drawer = page.getByRole("dialog", { name: node.title });
  await expect
    .element(drawer.getByRole("heading", { name: node.title }))
    .toBeVisible();
  await drawer
    .getByRole("button", { name: "代理出口地区", exact: true })
    .click();
  const drawerLensDialog = page.getByRole("dialog", { name: "代理出口地区" });
  await expect.element(drawerLensDialog.getByText("当前透镜")).toBeVisible();
  await expect
    .element(drawerLensDialog.getByText("// source for proxy-regions"))
    .toBeVisible();
  await drawerLensDialog.getByRole("button", { name: "关闭" }).click();
  await expect
    .element(drawer.getByRole("heading", { name: node.title }))
    .toBeVisible();
});
