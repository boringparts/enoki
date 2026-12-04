import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import CheckInspector from "../src/checks/CheckInspector.vue";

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
