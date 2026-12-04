import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import CaseView from "../src/views/CaseView.vue";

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
  await expect.element(page.getByText("暂无案卷")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "重试" }))
    .not.toBeInTheDocument();
});
