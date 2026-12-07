import {
  BUILTIN_ALERTS_BY_ID,
  lensUnits,
  type ActiveAlert,
  type AlertDefinitionResponse,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import AlertList from "../src/alerts/AlertList.vue";
import { lockSession } from "../src/state/api.ts";

import "../src/style.css";

const dayMs = 86_400_000;

it("renders empty AlertList as zero DOM and opens pure-code custom and static builtin AlertInspectors", async ({
  onTestFinished,
}) => {
  await page.viewport(1100, 720);
  const at = Date.UTC(2025, 0, 1, 12, 0, 0);
  const alerts: ActiveAlert[] = [
    {
      alertKey: "builtin:node-offline",
      alertId: "builtin:node-offline",
      kind: "builtin",
      scope: "node",
      title: "节点失联",
      description: BUILTIN_ALERTS_BY_ID.get("builtin:node-offline")
        ?.description,
      revisionId: 1,
      severity: "critical",
      subjectNodeId: "nas",
      subjectTitle: "NAS",
      reading: { value: "offline" },
      activeSince: at - 170_000,
      lastEvaluatedAt: at,
    },
    {
      alertKey: "alerts/disk-usage.ts",
      alertId: "disk-usage",
      kind: "custom",
      scope: "node",
      title: "根分区水位",
      revisionId: 2,
      severity: "warning",
      subjectNodeId: "forest",
      subjectTitle: "forest",
      reading: { value: 89.6, unit: lensUnits.percent },
      activeSince: at - 6_360_000,
      lastEvaluatedAt: at,
    },
  ];

  const defs = new Map<string, AlertDefinitionResponse>([
    [
      "/api/alerts/builtin%3Anode-offline/definition",
      {
        at,
        alertKey: "builtin:node-offline",
        alertId: "builtin:node-offline",
        kind: "builtin",
        status: "builtin",
        scope: "node",
        title: "节点失联",
        description: BUILTIN_ALERTS_BY_ID.get("builtin:node-offline")!
          .description,
      },
    ],
    [
      "/api/alerts/disk-usage/definition",
      {
        at,
        alertKey: "alerts/disk-usage.ts",
        alertId: "disk-usage",
        kind: "custom",
        status: "active",
        revisionId: 2,
        activatedAt: at - 3_600_000,
        header: {
          scope: "node",
          title: "根分区水位",
          description: "根分区占用超过 85% 触发预警，超过 95% 触发严重告警。",
        },
        subjectNodeId: "forest",
        source: "export default alert({ threshold: 85 });",
        revisions: [
          {
            revisionId: 2,
            activatedAt: at - 3_600_000,
            source: "export default alert({ threshold: 85 });",
          },
          {
            revisionId: 1,
            activatedAt: at - dayMs,
            endedAt: at - 3_600_000,
            source: "export default alert({ threshold: 90 });",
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
      const body = defs.get(url.pathname);
      if (body !== undefined) return Promise.resolve(Response.json(body));
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/",
        component: defineComponent({
          render: () =>
            h("div", { "data-testid": "host" }, [
              h(AlertList, {
                alerts: [],
                observationAt: at,
                showNode: true,
              }),
              h(AlertList, {
                alerts,
                observationAt: at,
                showNode: true,
              }),
            ]),
        }),
      },
      { path: "/nodes/:nodeId", component: { render: () => h("div", "node") } },
    ],
  });
  await router.push(`/?at=${at}`);
  await render(router.currentRoute.value.matched[0]!.components!.default, {
    global: { plugins: [router] },
  });

  // Only one section renders (empty AlertList adds zero DOM).
  const hostEl = page.getByTestId("host").element();
  expect(hostEl.querySelectorAll("section")).toHaveLength(1);
  const region = page.getByRole("region", { name: "活跃告警" });
  await expect.element(region.getByText("严重")).toBeVisible();
  await expect.element(region.getByText("预警")).toBeVisible();
  await expect
    .element(region.getByRole("link", { name: "NAS" }))
    .toHaveAttribute("href", `/nodes/nas?at=${at}`);
  await expect.element(region.getByText("89.6%")).toBeVisible();
  await expect.element(region.getByText("1 小时 46 分钟")).toBeVisible();

  // Clicking builtin alert opens static description inspector without code box or verdict tables.
  await region.getByRole("button", { name: "节点失联" }).click();
  let dialog = page.getByRole("dialog", { name: "节点失联" });
  await expect
    .element(
      dialog.getByText(
        BUILTIN_ALERTS_BY_ID.get("builtin:node-offline")!.description,
      ),
    )
    .toBeVisible();
  await expect.element(dialog.getByText("builtin:node-offline")).toBeVisible();
  expect(dialog.element().querySelectorAll("pre")).toHaveLength(0);
  expect(dialog.element().querySelectorAll("table")).toHaveLength(0);
  await dialog.getByRole("button", { name: "关闭" }).click();

  // Clicking custom alert opens pure code inspector with revision selector and diff toggle.
  await region.getByRole("button", { name: "根分区水位" }).click();
  dialog = page.getByRole("dialog", { name: "根分区水位" });
  await expect.element(dialog.getByText("alerts/disk-usage.ts")).toBeVisible();
  await expect
    .element(dialog.getByText("export default alert({ threshold: 85 });"))
    .toBeVisible();
  expect(dialog.element().querySelectorAll("table")).toHaveLength(0);
  expect(dialog.getByText("89.6%").query()).toBeNull();

  await dialog
    .getByRole("group", { name: "修订视图" })
    .getByRole("button", { name: "修订差异" })
    .click();
  await expect
    .element(dialog.getByText("- export default alert({ threshold: 90 });"))
    .toBeVisible();
  await expect
    .element(dialog.getByText("+ export default alert({ threshold: 85 });"))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});
