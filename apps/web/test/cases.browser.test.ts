import {
  BUILTIN_ALERTS_BY_ID,
  type AlertDefinitionResponse,
  type ProbeDefinitionResponse,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import CaseView from "../src/views/CaseView.vue";

import "../src/style.css";

it("requests expanded cases, retries truncated or failed reads, and marks current verdicts on replay", async ({
  onTestFinished,
}) => {
  const originalFetch = window.fetch.bind(window);
  const previous = Promise.withResolvers<Response>();
  let previousSignal: AbortSignal | null | undefined;
  let attempts = 0;
  const cases = {
    cases: [
      {
        caseId: "link",
        title: "链路排查",
        verdict: "已恢复",
        verdictScope: "current" as const,
        nodeIds: ["n00000001"],
        createdAt: 0,
        updatedAt: 0,
        entries: [
          {
            entryId: "entry-1",
            kind: "finding" as const,
            text: "已核实交换机端口状态",
            at: 0,
          },
        ],
      },
    ],
    nodes: [{ nodeId: "n00000001", href: "/nodes/n00000001", title: "nas" }],
  };
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/cases") return originalFetch(input, init);
      if (url.searchParams.get("node") === "old") {
        previousSignal = init?.signal;
        return previous.promise;
      }
      if (
        url.searchParams.get("node") !== "new/&+" ||
        url.searchParams.get("at") !== "0" ||
        url.searchParams.get("include") !== "entries,resolution"
      )
        return Promise.resolve(new Response(null, { status: 400 }));
      attempts++;
      if (attempts === 1) {
        return Promise.resolve(Response.json(cases, { status: 201 }));
      }
      if (attempts === 2) {
        return Promise.resolve(
          Response.json({
            cases: [
              {
                caseId: "link",
                title: "链路排查",
                verdict: "已恢复",
                verdictScope: "current",
                nodeIds: [],
                createdAt: 0,
                updatedAt: 0,
              },
            ],
            nodes: [],
          }),
        );
      }
      return Promise.resolve(Response.json(cases, { status: 200 }));
    });
  onTestFinished(() => transport.mockRestore());

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/cases", component: CaseView },
      { path: "/nodes/:nodeId", component: { template: "<div />" } },
    ],
  });
  await page.viewport(1280, 800);
  await router.push("/cases?node=old");
  await render(CaseView, { global: { plugins: [router] } });
  await router.push({ path: "/cases", query: { node: "new/&+", at: "0" } });
  await page.getByRole("button", { name: "重试" }).click();
  await page.getByRole("button", { name: "重试" }).click();
  const heading = page.getByRole("heading", { name: "链路排查" });
  await expect.element(heading).toBeVisible();
  await expect.element(page.getByText("当前保存结论")).toBeVisible();
  await expect.element(page.getByRole("link", { name: "nas" })).toBeVisible();
  expect(previousSignal?.aborted).toBe(true);
  previous.resolve(Response.json({ cases: [], nodes: [] }));
  await new Promise(requestAnimationFrame);
  expect(attempts).toBe(3);
  await expect.element(heading).toBeVisible();
  const article = heading.element().closest("article")!;
  const container = article.parentElement!.parentElement!.parentElement!;
  expect(container.getBoundingClientRect().width).toBeGreaterThanOrEqual(
    document.documentElement.clientWidth - 32,
  );
});

it("accepts a valid empty case index in live mode without showing the replay verdict badge", async ({
  onTestFinished,
}) => {
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/cases") return originalFetch(input, init);
      expect(url.searchParams.get("include")).toBe("entries,resolution");
      return Promise.resolve(Response.json({ cases: [], nodes: [] }));
    });
  onTestFinished(() => transport.mockRestore());

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/cases", component: CaseView }],
  });
  await router.push("/cases");
  await render(CaseView, { global: { plugins: [router] } });
  const empty = page.getByRole("status").getByText("暂无案卷");
  await expect.element(empty).toBeVisible();
  const { left, width } = empty.element().getBoundingClientRect();
  expect(left + width / 2).toBeCloseTo(
    document.documentElement.clientWidth / 2,
    0,
  );
  await expect
    .element(page.getByRole("button", { name: "重试" }))
    .not.toBeInTheDocument();
});

it("opens matching AlertInspector, ProbeInspector, or bare GuardRuleInspector for guarding rules without 404 errors", async ({
  onTestFinished,
}) => {
  const at = Date.UTC(2025, 0, 2, 12, 0, 0);

  const requests: string[] = [];
  const builtinDef: AlertDefinitionResponse = {
    at,
    alertKey: "builtin:node-offline",
    alertId: "builtin:node-offline",
    kind: "builtin",
    status: "builtin",
    scope: "node",
    title: "节点失联",
    description: BUILTIN_ALERTS_BY_ID.get("builtin:node-offline")!.description,
  };
  const customAlerts = new Map<string, AlertDefinitionResponse>([
    [
      "disk-usage",
      {
        at,
        alertKey: "alerts/disk-usage.ts",
        alertId: "disk-usage",
        kind: "custom",
        status: "active",
        revisionId: 1,
        activatedAt: at - 3_600_000,
        header: { scope: "node", title: "根分区水位" },
        source: "export default alert({ threshold: 85 });",
        revisions: [
          {
            revisionId: 1,
            activatedAt: at - 3_600_000,
            source: "export default alert({ threshold: 85 });",
          },
        ],
      },
    ],
    [
      "bare-alert",
      {
        at,
        alertKey: "alerts/bare-alert.ts",
        alertId: "bare-alert",
        kind: "custom",
        status: "active",
        revisionId: 1,
        activatedAt: at - 3_600_000,
        header: { scope: "global", title: "裸告警规则" },
        source: "export default alert({ id: 'bare-alert' });",
        revisions: [
          {
            revisionId: 1,
            activatedAt: at - 3_600_000,
            source: "export default alert({ id: 'bare-alert' });",
          },
        ],
      },
    ],
    [
      "resolver-route",
      {
        at,
        alertKey: "alerts/resolver-route.ts",
        alertId: "resolver-route",
        kind: "custom",
        status: "active",
        revisionId: 1,
        activatedAt: at - 3_600_000,
        header: { scope: "global", title: "无扩展名告警规则" },
        source: "export default alert({ id: 'resolver-route' });",
        revisions: [
          {
            revisionId: 1,
            activatedAt: at - 3_600_000,
            source: "export default alert({ id: 'resolver-route' });",
          },
        ],
      },
    ],
  ]);
  const probeDefs = new Map<string, ProbeDefinitionResponse>([
    [
      "lan-dns-vip",
      {
        at,
        probeId: "lan-dns-vip",
        status: "active",
        revisionId: 1,
        activatedAt: at - 3_600_000,
        header: {
          name: "LAN DNS VIP",
          source: "forest",
          target: { node: "dns" },
          ttlSeconds: 300,
        },
        sourceId: "forest",
        targetId: "dns",
        source: "export default probe({ vip: '10.0.0.53' });",
        revisions: [
          {
            revisionId: 1,
            activatedAt: at - 3_600_000,
            source: "export default probe({ vip: '10.0.0.53' });",
          },
        ],
      },
    ],
    [
      "bare-probe",
      {
        at,
        probeId: "bare-probe",
        status: "active",
        revisionId: 1,
        activatedAt: at - 3_600_000,
        header: {
          name: "裸探针规则",
          source: "forest",
          target: { node: "nas" },
          ttlSeconds: 300,
        },
        sourceId: "forest",
        targetId: "nas",
        source: "export default probe({ id: 'bare-probe' });",
        revisions: [
          {
            revisionId: 1,
            activatedAt: at - 3_600_000,
            source: "export default probe({ id: 'bare-probe' });",
          },
        ],
      },
    ],
  ]);

  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/cases") {
        return Promise.resolve(
          Response.json({
            cases: [
              {
                caseId: "guard-all",
                title: "守护规则分流验证",
                verdict: "已加守护规则",
                verdictScope: "current",
                nodeIds: ["forest"],
                createdAt: at,
                updatedAt: at,
                entries: [],
                resolution: {
                  ruleIds: [
                    "builtin:node-offline",
                    "alerts/disk-usage.ts",
                    "alerts/resolver-route",
                    "probes/lan-dns-vip.ts",
                    "bare-alert",
                    "bare-probe",
                  ],
                },
              },
            ],
            nodes: [
              { nodeId: "forest", href: "/nodes/forest", title: "forest" },
            ],
          }),
        );
      }
      if (url.pathname.startsWith("/api/")) {
        requests.push(url.pathname);
      }
      const alertMatch = /^\/api\/alerts\/([^/]+)\/definition$/.exec(
        url.pathname,
      );
      if (alertMatch) {
        const alertId = decodeURIComponent(alertMatch[1]!);
        if (alertId === "builtin:node-offline") {
          return Promise.resolve(Response.json(builtinDef));
        }
        const custom = customAlerts.get(alertId);
        if (custom) return Promise.resolve(Response.json(custom));
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      const probeMatch = /^\/api\/probes\/([^/]+)\/definition$/.exec(
        url.pathname,
      );
      if (probeMatch) {
        const probeId = decodeURIComponent(probeMatch[1]!);
        const probe = probeDefs.get(probeId);
        if (probe) return Promise.resolve(Response.json(probe));
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/cases", component: CaseView },
      { path: "/nodes/:nodeId", component: { template: "<div />" } },
    ],
  });
  await router.push(`/cases?at=${at}`);
  await render(CaseView, { global: { plugins: [router] } });

  await page.getByRole("button", { name: "builtin:node-offline" }).click();
  let dialog = page.getByRole("dialog", { name: "节点失联" });
  await expect.element(dialog.getByText(builtinDef.description)).toBeVisible();
  expect(dialog.getByRole("button", { name: "重试" }).query()).toBeNull();
  await dialog.getByRole("button", { name: "关闭" }).click();

  await page.getByRole("button", { name: "alerts/disk-usage.ts" }).click();
  dialog = page.getByRole("dialog", { name: "根分区水位" });
  await expect
    .element(dialog.getByText("export default alert({ threshold: 85 });"))
    .toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();

  await page.getByRole("button", { name: "alerts/resolver-route" }).click();
  dialog = page.getByRole("dialog", { name: "无扩展名告警规则" });
  await expect
    .element(
      dialog.getByText("export default alert({ id: 'resolver-route' });"),
    )
    .toBeVisible();
  await expect
    .element(dialog.getByText("alerts/resolver-route.ts"))
    .toBeVisible();
  expect(dialog.getByRole("button", { name: "重试" }).query()).toBeNull();
  await dialog.getByRole("button", { name: "关闭" }).click();

  await page.getByRole("button", { name: "probes/lan-dns-vip.ts" }).click();
  dialog = page.getByRole("dialog", { name: "LAN DNS VIP" });
  await expect
    .element(dialog.getByText("export default probe({ vip: '10.0.0.53' });"))
    .toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();

  await page.getByRole("button", { name: "bare-alert" }).click();
  dialog = page.getByRole("dialog", { name: "裸告警规则" });
  await expect
    .element(dialog.getByText("export default alert({ id: 'bare-alert' });"))
    .toBeVisible();
  await expect.element(dialog.getByText("alerts/bare-alert.ts")).toBeVisible();
  expect(dialog.getByRole("button", { name: "重试" }).query()).toBeNull();
  await dialog.getByRole("button", { name: "关闭" }).click();

  await page.getByRole("button", { name: "bare-probe" }).click();
  dialog = page.getByRole("dialog", { name: "裸探针规则" });
  await expect
    .element(dialog.getByText("export default probe({ id: 'bare-probe' });"))
    .toBeVisible();
  await expect.element(dialog.getByText("probes/bare-probe.ts")).toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();

  expect(requests).toEqual([
    "/api/alerts/builtin%3Anode-offline/definition",
    "/api/alerts/disk-usage/definition",
    "/api/alerts/resolver-route/definition",
    "/api/probes/lan-dns-vip/definition",
    "/api/probes/bare-alert/definition",
    "/api/alerts/bare-alert/definition",
    "/api/probes/bare-probe/definition",
  ]);
});
