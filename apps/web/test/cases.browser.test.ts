import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import CaseView from "../src/CaseView.vue";

it("retries a failed case read and keeps the current node and replay time when an older read finishes", async ({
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
        nodeIds: [],
        createdAt: 0,
        updatedAt: 0,
        entries: [],
      },
    ],
    nodes: [],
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
        url.searchParams.get("at") !== "0"
      )
        return Promise.resolve(new Response(null, { status: 400 }));
      attempts++;
      return Promise.resolve(
        Response.json(cases, { status: attempts === 1 ? 201 : 200 }),
      );
    });
  onTestFinished(() => transport.mockRestore());

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/cases", component: CaseView }],
  });
  await router.push("/cases?node=old");
  await render(CaseView, { global: { plugins: [router] } });
  await router.push({ path: "/cases", query: { node: "new/&+", at: "0" } });
  await page.getByRole("button", { name: "重试" }).click();
  const heading = page.getByRole("heading", { name: "链路排查" });
  await expect.element(heading).toBeVisible();
  expect(previousSignal?.aborted).toBe(true);
  previous.resolve(Response.json({ cases: [], nodes: [] }));
  await new Promise(requestAnimationFrame);
  expect(attempts).toBe(2);
  await expect.element(heading).toBeVisible();
});
