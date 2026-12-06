import type { CheckLink } from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";
import { defineComponent, h, nextTick, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import CheckInspector from "../src/checks/CheckInspector.vue";

it("selects revisions with the keyboard and keeps the active source or diff view pressed", async ({
  onTestFinished,
}) => {
  const checkId = "keyboard";
  const revisions = [
    { revisionId: 3, activatedAt: 7_200_000, source: "third revision" },
    { revisionId: 2, activatedAt: 3_600_000, source: "second revision" },
    { revisionId: 1, activatedAt: 0, source: "first revision" },
  ];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!url.pathname.startsWith("/api/checks/"))
        return originalFetch(input, init);
      return Promise.resolve(Response.json({ checkId, revisions }));
    });
  onTestFinished(() => transport.mockRestore());

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: CheckInspector }],
  });
  await router.push("/?at=0");
  await render(CheckInspector, {
    props: { checkId, name: "Keyboard" },
    global: { plugins: [router] },
  });
  await page.getByRole("button", { name: "Keyboard" }).click();
  const dialog = page.getByRole("dialog", { name: "Keyboard" });
  await expect.element(dialog.getByText("third revision")).toBeVisible();
  const closeButton = dialog.getByRole("button", { name: "关闭" });
  expect(closeButton.element().getAttribute("title")).toBeNull();
  await closeButton.hover();
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("关闭");

  const revisionSelect = dialog.getByRole("combobox", { name: "修订" });
  revisionSelect.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("option").first()).toBeVisible();
  await userEvent.keyboard("{ArrowDown}");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog.getByText("second revision")).toBeVisible();
  await expect
    .element(dialog.getByText("third revision"))
    .not.toBeInTheDocument();

  const viewGroup = dialog.getByRole("group", { name: "修订视图" });
  const source = viewGroup.getByRole("button", { name: "源码" });
  const diff = viewGroup.getByRole("button", { name: "修订差异" });
  await expect.element(source).toHaveAttribute("aria-pressed", "true");
  await source.click();
  await expect.element(source).toHaveAttribute("aria-pressed", "true");
  await expect.element(dialog.getByText("second revision")).toBeVisible();
  await diff.click();
  await expect.element(diff).toHaveAttribute("aria-pressed", "true");
  await expect.element(source).toHaveAttribute("aria-pressed", "false");
  await expect.element(dialog.getByText("- first revision")).toBeVisible();
  await diff.click();
  await expect.element(diff).toHaveAttribute("aria-pressed", "true");

  await userEvent.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(source.element());
  await userEvent.keyboard("{Enter}");
  await expect.element(source).toHaveAttribute("aria-pressed", "true");
  await expect.element(dialog.getByText("second revision")).toBeVisible();
});

it("shows the caller's current check outcome under the title when opened externally", async ({
  onTestFinished,
}) => {
  const checkId = "current";
  const revisions = [
    { revisionId: 1, activatedAt: 0, source: "current source" },
  ];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === `/api/checks/${checkId}`)
        return Promise.resolve(Response.json({ checkId, revisions }));
      return originalFetch(input, init);
    });
  onTestFinished(() => transport.mockRestore());

  const outcome = ref<CheckLink>({
    linkId: "check:current",
    checkId,
    name: "Current",
    sourceId: "a",
    targetId: "b",
    status: "evaluated",
    verdict: { state: "down", detail: "probe refused" },
  });
  const Harness = defineComponent({
    setup() {
      return () =>
        h(CheckInspector, {
          checkId,
          name: "Current",
          outcome: outcome.value,
          hideTrigger: true,
          open: true,
        });
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/?at=0");
  await render(Harness, { global: { plugins: [router] } });

  const dialog = page.getByRole("dialog", { name: "Current" });
  await expect.element(dialog.getByText("current source")).toBeVisible();
  await expect.element(dialog.getByText("故障", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("probe refused")).toBeVisible();
  expect(page.getByRole("button", { name: "Current" }).query()).toBeNull();

  outcome.value = {
    ...outcome.value,
    status: "failed",
    errorCode: "check_evaluation_failed",
    error: "execution exploded",
    lastConfirmed: {
      verdict: { state: "up", detail: "healthy" },
      revisionId: 1,
      confirmedAt: 0,
    },
  } as CheckLink;
  await nextTick();
  await expect
    .element(dialog.getByText("检查执行失败", { exact: true }))
    .toBeVisible();
  await expect.element(dialog.getByText("execution exploded")).toBeVisible();
  await expect.element(dialog.getByText(/上次确认：通过/u)).toBeVisible();
});

it("loads check revisions on demand, retries invalid responses and cancels a replay when closed", async ({
  onTestFinished,
}) => {
  const checkId = "load/with?#";
  const revisions = [{ revisionId: 1, activatedAt: 0, source: "original" }];
  const originalFetch = window.fetch.bind(window);
  const pending = Promise.withResolvers<Response>();
  let pendingSignal: AbortSignal | null | undefined;
  const requests: string[] = [];
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!url.pathname.startsWith("/api/checks/"))
        return originalFetch(input, init);
      requests.push(url.pathname + url.search);
      if (url.searchParams.get("at") === "1") {
        pendingSignal = init?.signal;
        return pending.promise;
      }
      if (requests.length === 1)
        return Promise.resolve(
          Response.json({ checkId, revisions }, { status: 201 }),
        );
      if (requests.length === 2)
        return Promise.resolve(
          Response.json({
            checkId,
            revisions: [{ revisionId: 1, activatedAt: 0 }],
          }),
        );
      return Promise.resolve(Response.json({ checkId, revisions }));
    });
  onTestFinished(() => transport.mockRestore());

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: CheckInspector }],
  });
  await router.push("/?at=0");
  await render(CheckInspector, {
    props: { checkId, name: "Load" },
    global: { plugins: [router] },
  });
  expect(requests).toEqual([]);
  await page.getByRole("button", { name: "Load" }).click();
  const dialog = page.getByRole("dialog", { name: "Load" });
  const retry = dialog.getByRole("button", { name: "重试" });
  await retry.click();
  await retry.click();
  await expect.element(dialog.getByText("original")).toBeVisible();
  await router.push("/?at=1");
  await expect.poll(() => pendingSignal !== undefined).toBe(true);
  // Switching time retains existing source content without flashing a generic loading label.
  await expect.element(dialog.getByText("original")).toBeVisible();
  expect(dialog.getByText("正在加载…").query()).toBeNull();
  await dialog.getByRole("button", { name: "关闭" }).click();
  expect(pendingSignal?.aborted).toBe(true);
  pending.resolve(Response.json({ checkId, revisions }));
  expect(requests).toEqual([
    "/api/checks/load%2Fwith%3F%23?at=0",
    "/api/checks/load%2Fwith%3F%23?at=0",
    "/api/checks/load%2Fwith%3F%23?at=0",
    "/api/checks/load%2Fwith%3F%23?at=1",
  ]);
});
