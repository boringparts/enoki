import type { ProbeDefinitionResponse } from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import ProbeInspector from "../src/probes/ProbeInspector.vue";
import { lockSession } from "../src/state/api.ts";

import "../src/style.css";

function createInspectorRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: { render: () => null } }],
  });
}

it("switches revisions, toggles source/diff cleanly, and keeps ProbeInspector strictly pure code", async ({
  onTestFinished,
}) => {
  const at = Date.UTC(2025, 0, 1, 10, 0, 0);
  const definition: ProbeDefinitionResponse = {
    at,
    probeId: "egress-ai",
    status: "active",
    revisionId: 2,
    activatedAt: at - 60_000,
    header: {
      name: "AI 分流出口",
      source: "forest",
      target: { node: "band-1" },
      ttlSeconds: 600,
    },
    sourceId: "forest",
    targetId: "band-1",
    source: [
      "export default probe((ctx) => {",
      "  const ip = ctx.self.attr('egress.ip');",
      "  return ip === '174.137.58.162' ? ctx.up() : ctx.down();",
      "});",
    ].join("\n"),
    revisions: [
      {
        revisionId: 2,
        activatedAt: at - 60_000,
        source: [
          "export default probe((ctx) => {",
          "  const ip = ctx.self.attr('egress.ip');",
          "  return ip === '174.137.58.162' ? ctx.up() : ctx.down();",
          "});",
        ].join("\n"),
      },
      {
        revisionId: 1,
        activatedAt: at - 3_600_000,
        endedAt: at - 60_000,
        source: [
          "export default probe((ctx) => {",
          "  const ip = ctx.self.attr('egress.ip');",
          "  return ip ? ctx.up() : ctx.down();",
          "});",
        ].join("\n"),
      },
    ],
  };

  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/probes/egress-ai/definition") {
        return Promise.resolve(Response.json(definition));
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
  });

  const router = createInspectorRouter();
  await router.push(`/?at=${at}`);
  await render(ProbeInspector, {
    props: { probeId: "egress-ai", name: "AI 分流出口", revisionId: 2 },
    global: { plugins: [router] },
  });

  await page.getByRole("button", { name: "AI 分流出口" }).click();
  const dialog = page.getByRole("dialog", { name: "AI 分流出口" });
  await expect.element(dialog.getByText("probes/egress-ai.ts")).toBeVisible();
  await expect.element(dialog.getByText(/174\.137\.58\.162/u)).toBeVisible();
  expect(dialog.element().querySelectorAll("table")).toHaveLength(0);
  expect(dialog.getByText("最近求值").query()).toBeNull();
  expect(dialog.getByText("通过率").query()).toBeNull();
  expect(dialog.getByText("可用率").query()).toBeNull();

  await dialog
    .getByRole("group", { name: "修订视图" })
    .getByRole("button", { name: "修订差异" })
    .click();
  await expect
    .element(dialog.getByText("-   return ip ? ctx.up() : ctx.down();"))
    .toBeVisible();
  await expect
    .element(
      dialog.getByText(
        "+   return ip === '174.137.58.162' ? ctx.up() : ctx.down();",
      ),
    )
    .toBeVisible();

  await dialog.getByRole("combobox", { name: "修订" }).click();
  await page.getByRole("option", { name: /09:00:00Z/u }).click();
  await expect
    .element(dialog.getByText(/return ip \? ctx\.up\(\) : ctx\.down\(\);/u))
    .toBeVisible();
  expect(
    dialog
      .getByRole("group", { name: "修订视图" })
      .getByRole("button", { name: "修订差异" })
      .query(),
  ).toBeNull();

  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});
