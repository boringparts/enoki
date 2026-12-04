import {
  lensUnits,
  type CheckResultsCollection,
  type LensCardOutcome,
  type LensDefinitionResponse,
  type LensResultsCollection,
  type NodeSurface,
  type ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import GlobalView from "../src/views/GlobalView.vue";
import LensInspector from "../src/views/LensInspector.vue";
import NodeView from "../src/views/NodeView.vue";
import TopologyView from "../src/views/TopologyView.vue";
import {
  emptyNodeLensResults,
  networkSurface,
  topologyWithStatus,
} from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

import "../src/style.css";

function sampleOutcomes(
  scope: "global" | "node" = "global",
  nodeId?: string,
): LensCardOutcome[] {
  const blocks: ViewBlock[] = [
    {
      kind: "meter",
      lensId: "router-flash",
      blockId: '["lenses/router-flash.ts",null,"router-flash"]',
      title: "家庭路由器闪存",
      current: 512,
      max: 1024,
      ratio: 0.5,
      unit: lensUnits.bytes,
      stale: false,
    },
    {
      kind: "stat",
      lensId: "relay-certificate",
      blockId: '["lenses/relay-certificate.ts",null,"certificate-days"]',
      title: "中继证书到期",
      value: Date.UTC(2025, 0, 2),
      unit: lensUnits.countdown,
      stale: false,
    },
    {
      kind: "series",
      lensId: "traffic-chart",
      blockId: '["lenses/traffic-chart.ts",null,"traffic"]',
      title: "灾备代理流量",
      unit: lensUnits.bytes,
      stale: false,
      from: Date.UTC(2025, 0, 1, 0, 0),
      to: Date.UTC(2025, 0, 1, 0, 1),
      lines: [
        {
          label: "接收",
          nodeId: "n00000001",
          metricKey: "net.lan0.rx_bytes",
          transform: "cumulative_delta",
          status: "available",
          points: [
            [Date.UTC(2025, 0, 1, 0, 0), 100],
            [Date.UTC(2025, 0, 1, 0, 1), 240],
          ],
        },
      ],
    },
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
    {
      kind: "comparison",
      lensId: "cpu-ranking",
      blockId: '["lenses/cpu-ranking.ts",null,"cpu-ranking"]',
      title: "节点 CPU 排行",
      unit: lensUnits.percent,
      stale: false,
      composition: "independent",
      items: [{ label: "路由器", value: 25 }],
    },
  ];
  return blocks.map((block) => ({
    status: "available",
    lensId: block.lensId!,
    blockId: block.blockId,
    scope,
    ...(nodeId === undefined ? {} : { nodeId }),
    kind: block.kind,
    title: block.title,
    block,
    inputs: [],
  }));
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
  const def = {
    ...lensDefinition(
      lensId,
      "Router load",
      "stat",
      'export default { scope: "node", kind: "stat", title: "Router load", project: (ctx) => ctx.stat({ value: "1" }) };',
      "lenses/router-load.ts",
    ),
    description: "过去 1 分钟平均系统负载",
  };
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
  await expect.element(dialog).toHaveAccessibleDescription(def.description);
  const heading = dialog.getByRole("heading", { name: "Router load" });
  const headerHeight = heading
    .element()
    .parentElement!.parentElement!.getBoundingClientRect().height;

  await dialog.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "Router load" }).click();
  await expect
    .element(dialog.getByRole("status", { name: "内容加载中" }))
    .toBeVisible();
  expect(
    heading.element().parentElement!.parentElement!.getBoundingClientRect()
      .height,
  ).toBe(headerHeight);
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

it("opens source from all five whiteboard cards and reflows scalar cards with the available width", async () => {
  await page.viewport(1280, 820);
  const items = sampleOutcomes("global");
  const defs: Record<string, LensDefinitionResponse> = {
    "/api/lenses/router-flash": {
      ...lensDefinition(
        "router-flash",
        "家庭路由器闪存",
        "meter",
        "// source for router-flash",
      ),
      description: "根分区的已用和总容量",
    },
    "/api/lenses/relay-certificate": lensDefinition(
      "relay-certificate",
      "中继证书到期",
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
    "/api/lenses/cpu-ranking": lensDefinition(
      "cpu-ranking",
      "节点 CPU 排行",
      "comparison",
      "// source for cpu-ranking",
    ),
  };

  await renderSurfaceView(GlobalView, "/?at=1000", {
    "/api/check-results?at=1000&include=recent%2Cuptime": {
      at: 1000,
      items: [],
    } satisfies CheckResultsCollection,
    "/api/lens-results?scope=global&at=1000": {
      at: 1000,
      scope: "global",
      versionScope: "current",
      items,
    } satisfies LensResultsCollection,
    ...defs,
  });
  const meterTitle = page.getByRole("button", { name: "家庭路由器闪存" });
  const statTitle = page.getByRole("button", { name: "中继证书到期" });
  await expect.element(meterTitle).toBeVisible();
  await expect.element(statTitle).toBeVisible();

  const meterCard = meterTitle.element().closest("header")!.parentElement!;
  const statCard = statTitle.element().closest("header")!.parentElement!;
  expect(getComputedStyle(meterCard.parentElement!).display).toBe("grid");
  expect(meterCard.getBoundingClientRect().top).toBe(
    statCard.getBoundingClientRect().top,
  );
  expect(meterCard.getBoundingClientRect().width).toBe(
    statCard.getBoundingClientRect().width,
  );
  await page.viewport(360, 820);
  await expect
    .poll(() => statCard.getBoundingClientRect().top)
    .toBeGreaterThan(meterCard.getBoundingClientRect().top);
  await page.viewport(1280, 820);
  for (const [title, sourceMarker] of [
    ["家庭路由器闪存", "// source for router-flash"],
    ["中继证书到期", "// source for relay-certificate"],
    ["代理出口地区", "// source for proxy-regions"],
    ["灾备代理流量", "// source for traffic-chart"],
    ["节点 CPU 排行", "// source for cpu-ranking"],
  ] as const) {
    const trigger = page.getByRole("button", { name: title, exact: true });
    const card = trigger
      .element()
      .closest("header, figcaption")!.parentElement!;
    expect(getComputedStyle(card).borderTopWidth).toBe("1px");
    expect(getComputedStyle(card).borderTopLeftRadius).toBe(
      getComputedStyle(meterCard).borderTopLeftRadius,
    );
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: title });
    await expect.element(dialog.getByText("当前透镜")).toBeVisible();
    await expect.element(dialog.getByText(sourceMarker)).toBeVisible();
    const heading = dialog.getByRole("heading", { name: title }).element();
    const header = heading.parentElement!.parentElement!;
    if (title === "家庭路由器闪存") {
      const description = dialog.getByText("根分区的已用和总容量");
      await expect.element(description).toBeVisible();
      expect(heading.parentElement!.nextElementSibling).toBe(
        description.element(),
      );
    } else {
      expect(header.querySelectorAll("p")).toHaveLength(1);
    }
    await dialog.getByRole("button", { name: "关闭" }).click();
  }
});

it("shows the renamed current title with historical readings and opens current source on standalone node view", async () => {
  await page.viewport(1280, 820);
  const topology = networkSurface();
  const baseNode = topology.nodes[0]!;
  const at = Date.UTC(2025, 0, 1);
  const outcomes = sampleOutcomes("node", baseNode.nodeId).map((outcome) =>
    outcome.lensId === "relay-certificate" && outcome.status === "available"
      ? {
          ...outcome,
          title: "中继 TLS 证书到期（新标题）",
          block: { ...outcome.block, title: "中继 TLS 证书到期（新标题）" },
        }
      : outcome,
  );
  const node: NodeSurface = {
    ...baseNode,
    at,
    lensOutcomes: outcomes,
  };
  await renderSurfaceView(
    { render: () => h(NodeView, { nodeId: node.nodeId }) },
    `${node.href}?at=${at}`,
    {
      [`/api${node.href}?at=${at}`]: node,
      "/api/lenses/relay-certificate": lensDefinition(
        "relay-certificate",
        "中继 TLS 证书到期（新标题）",
        "stat",
        "// renamed source for relay-certificate",
      ),
    },
  );
  await expect
    .element(page.getByText("剩余 1 天", { exact: true }))
    .toBeVisible();
  await page
    .getByRole("button", { name: "中继 TLS 证书到期（新标题）", exact: true })
    .click();
  const renamedDialog = page.getByRole("dialog", {
    name: "中继 TLS 证书到期（新标题）",
  });
  await expect.element(renamedDialog.getByText("当前透镜")).toBeVisible();
  await expect
    .element(renamedDialog.getByText("// renamed source for relay-certificate"))
    .toBeVisible();
  await renamedDialog.getByRole("button", { name: "关闭" }).click();
});

it("opens current lens source from a block title inside the topology drawer without closing the drawer", async () => {
  await page.viewport(1280, 820);
  const topology = networkSurface();
  const baseNode = topology.nodes[0]!;
  const deadline = Date.UTC(2025, 0, 1, 3, 20);
  const outcomes = sampleOutcomes("node", baseNode.nodeId).map((outcome) =>
    outcome.status === "available" && outcome.block.kind === "stat"
      ? {
          ...outcome,
          block: { ...outcome.block, value: deadline },
        }
      : outcome,
  );
  const node: NodeSurface = {
    ...baseNode,
    at: topology.at,
    lensOutcomes: outcomes,
  };
  const at = topology.at;
  await renderSurfaceView(TopologyView, `/topology?at=${at}`, {
    [`/api/topology?at=${at}&include=status%2CcheckLinks`]:
      topologyWithStatus(topology),
    [`/api/lens-results?scope=node&at=${at}&kinds=meter%2Cstat`]: {
      ...emptyNodeLensResults(at),
      items: outcomes.filter(
        (outcome) => outcome.kind === "stat" || outcome.kind === "meter",
      ),
    } satisfies LensResultsCollection,
    [`/api${node.href}?at=${at}`]: node,
    "/api/lenses/proxy-regions": lensDefinition(
      "proxy-regions",
      "代理出口地区",
      "table",
      "// source for proxy-regions",
    ),
  });
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const tile = canvas.getByRole("link", { name: node.title, exact: true });
  await expect
    .element(tile.getByText("剩余 3 小时 20 分钟"))
    .toHaveAttribute("title", "2025-01-01 03:20:00 UTC");
  await tile.click();
  const drawer = page.getByRole("dialog", { name: node.title });
  await expect
    .element(drawer.getByRole("heading", { name: node.title }))
    .toBeVisible();
  const meterTitle = drawer.getByRole("button", { name: "家庭路由器闪存" });
  const statTitle = drawer.getByRole("button", { name: "中继证书到期" });
  await expect.element(meterTitle).toBeVisible();
  await expect.element(statTitle).toBeVisible();
  await expect
    .element(drawer.getByText("剩余 3 小时 20 分钟"))
    .toHaveAttribute("title", "2025-01-01 03:20:00 UTC");
  const meterCard = meterTitle.element().closest("header")!.parentElement!;
  const statCard = statTitle.element().closest("header")!.parentElement!;
  expect(meterCard.getBoundingClientRect().top).toBe(
    statCard.getBoundingClientRect().top,
  );
  await page.viewport(820, 820);
  await expect
    .poll(() => statCard.getBoundingClientRect().top)
    .toBeGreaterThan(meterCard.getBoundingClientRect().top);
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
