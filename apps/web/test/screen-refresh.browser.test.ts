import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { defineComponent, h, nextTick, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/api.ts";
import CaseView from "../src/CaseView.vue";
import GlobalView from "../src/GlobalView.vue";
import { displayObservationTime } from "../src/observation-time.ts";
import { useScreenGroup } from "../src/use-surface.ts";

function setVisibility(state: DocumentVisibilityState) {
  return vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
}

it("coordinates parallel screen reads, atomic commit, foreground polling, visibility refresh and failure fallback", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    shouldAdvanceTime: false,
  });
  const baseTime = Date.UTC(2025, 0, 1, 10, 0, 0);
  vi.setSystemTime(baseTime);
  const visibility = setVisibility("visible");
  onTestFinished(() => {
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  type Entry = { at: number; label: string };
  let firstDeferred = Promise.withResolvers<Entry>();
  let secondDeferred = Promise.withResolvers<Entry>();
  const primaryCalls: number[] = [];
  const secondaryCalls: { key: string; at: number; signal: AbortSignal }[] = [];

  const Harness = defineComponent({
    setup() {
      const detailKey = ref<string>("A");
      const screen = useScreenGroup();
      const primary = screen.query(
        () => "main",
        (_sel, at) => {
          primaryCalls.push(at);
          return firstDeferred.promise;
        },
      );
      const secondary = screen.query(
        () => detailKey.value,
        (key, at, signal) => {
          secondaryCalls.push({ key, at, signal });
          return secondDeferred.promise;
        },
      );
      return () =>
        h("div", [
          h("button", { onClick: () => (detailKey.value = "B") }, "switch-b"),
          h("button", { onClick: () => screen.reload() }, "retry-screen"),
          h(
            "p",
            { "data-testid": "primary" },
            primary.data.value
              ? `${primary.data.value.label}@${primary.data.value.at}`
              : primary.loading.value
                ? "loading"
                : "empty",
          ),
          h(
            "p",
            { "data-testid": "secondary" },
            secondary.data.value
              ? `${secondary.data.value.label}@${secondary.data.value.at}`
              : secondary.loading.value
                ? "loading"
                : "empty",
          ),
          h(
            "p",
            { "data-testid": "screen-status" },
            screen.failed.value ? `failed:${screen.lastSuccessAt.value}` : "ok",
          ),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(Harness, { global: { plugins: [router] } });

  // Same round explicit `at` for both requests, out-of-order arrival waits for all.
  expect(primaryCalls).toEqual([baseTime]);
  expect(secondaryCalls.map((c) => c.at)).toEqual([baseTime]);
  firstDeferred.resolve({ at: baseTime, label: "p1" });
  await Promise.resolve();
  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent("loading");

  secondDeferred.resolve({ at: baseTime, label: "sA1" });
  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent(`p1@${baseTime}`);
  await expect
    .element(page.getByTestId("secondary"))
    .toHaveTextContent(`sA1@${baseTime}`);

  // 30s foreground tick advances `at` and stages atomically until all finish.
  firstDeferred = Promise.withResolvers<Entry>();
  secondDeferred = Promise.withResolvers<Entry>();
  await vi.advanceTimersByTimeAsync(30_000);
  const t2 = baseTime + 30_000;
  expect(primaryCalls).toEqual([baseTime, t2]);
  expect(secondaryCalls.map((c) => c.at)).toEqual([baseTime, t2]);

  firstDeferred.resolve({ at: t2, label: "p2" });
  await Promise.resolve();
  // Retained previous values while secondary is still in flight.
  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent(`p1@${baseTime}`);
  await expect
    .element(page.getByTestId("secondary"))
    .toHaveTextContent(`sA1@${baseTime}`);

  // Fail secondary on round 2: neither commits; both retain round 1 data.
  secondDeferred.reject(new Error("round 2 failed"));
  await expect
    .element(page.getByTestId("screen-status"))
    .toHaveTextContent(`failed:${baseTime}`);
  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent(`p1@${baseTime}`);
  await expect
    .element(page.getByTestId("secondary"))
    .toHaveTextContent(`sA1@${baseTime}`);

  // Hide document -> 60s passes without background polling.
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(primaryCalls).toHaveLength(2);

  // Return to visible -> immediate refresh with advanced time.
  firstDeferred = Promise.withResolvers<Entry>();
  secondDeferred = Promise.withResolvers<Entry>();
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await nextTick();
  const t3 = baseTime + 90_000;
  expect(primaryCalls).toEqual([baseTime, t2, t3]);
  expect(secondaryCalls.map((c) => c.at)).toEqual([baseTime, t2, t3]);

  // Mid-round active selection switch A -> B aborts A, shows skeleton only for B, commits primary.
  const staleA = secondDeferred;
  secondDeferred = Promise.withResolvers<Entry>();
  await page.getByRole("button", { name: "switch-b" }).click();
  expect(secondaryCalls[2]!.signal.aborted).toBe(true);
  await expect
    .element(page.getByTestId("secondary"))
    .toHaveTextContent("loading");
  firstDeferred.resolve({ at: t3, label: "p3" });
  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent(`p3@${t3}`);
  // Late response from A must not leak into B.
  staleA.resolve({ at: t3, label: "stale-A" });
  await Promise.resolve();
  await expect
    .element(page.getByTestId("secondary"))
    .toHaveTextContent("loading");
  secondDeferred.resolve({ at: t3, label: "sB3" });
  await expect
    .element(page.getByTestId("secondary"))
    .toHaveTextContent(`sB3@${t3}`);
});

it("retains GlobalView surface with last success timestamp when auto-refresh fails and recovers on retry", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    shouldAdvanceTime: false,
  });
  const start = Date.UTC(2025, 0, 1, 8, 0, 0);
  vi.setSystemTime(start);
  const visibility = setVisibility("visible");
  let mode: "initial" | "fail" | "recovered" = "initial";
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/check-results") {
        const at = Number(url.searchParams.get("at"));
        return Promise.resolve(Response.json({ at, items: [] }));
      }
      if (url.pathname !== "/api/lens-results")
        return originalFetch(input, init);
      const at = Number(url.searchParams.get("at"));
      if (mode === "fail")
        return Promise.resolve(new Response(null, { status: 500 }));
      const block = {
        kind: "stat" as const,
        lensId: "summary",
        blockId: '["lenses/summary.ts",null,"summary"]',
        title: "在线节点",
        value: mode === "initial" ? "24" : "25",
        stale: false,
      };
      return Promise.resolve(
        Response.json({
          at,
          scope: "global",
          versionScope: "current",
          items: [
            {
              status: "available",
              lensId: "summary",
              blockId: block.blockId,
              scope: "global",
              kind: "stat",
              title: block.title,
              block,
              inputs: [],
              presentedMetrics: [],
            },
          ],
          series: [],
          fallbackMetrics: [],
        }),
      );
    });
  onTestFinished(() => {
    transport.mockRestore();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: GlobalView }],
  });
  await router.push("/");
  await render(GlobalView, { global: { plugins: [router] } });
  await expect.element(page.getByText("24", { exact: true })).toBeVisible();

  mode = "fail";
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByText("24", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("status").getByText(displayObservationTime(start)))
    .toBeVisible();

  mode = "recovered";
  await page.getByRole("button", { name: "重试" }).click();
  await expect.element(page.getByText("25", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("status")).not.toBeInTheDocument();
});

it("rereads fixed historical at on visibility return to absorb backfills while keeping details open", async ({
  onTestFinished,
}) => {
  const historicalAt = Date.UTC(2025, 0, 1, 6, 0, 0);
  const visibility = setVisibility("hidden");
  let round = 0;
  const requestedAts: (string | null)[] = [];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/cases") return originalFetch(input, init);
      requestedAts.push(url.searchParams.get("at"));
      round += 1;
      return Promise.resolve(
        Response.json({
          cases: [
            {
              caseId: "c1",
              title: "网关排查",
              verdict: "待定位",
              verdictScope: "current",
              nodeIds: [],
              createdAt: historicalAt - 1000,
              updatedAt: historicalAt,
              entries:
                round === 1
                  ? [
                      {
                        entryId: "entry-1",
                        kind: "finding",
                        text: "首次条目",
                        at: historicalAt - 500,
                      },
                    ]
                  : [
                      {
                        entryId: "entry-1",
                        kind: "finding",
                        text: "首次条目",
                        at: historicalAt - 500,
                      },
                      {
                        entryId: "entry-2",
                        kind: "decision",
                        text: "迟到补传条目",
                        at: historicalAt - 100,
                      },
                    ],
            },
          ],
          nodes: [],
        }),
      );
    });
  onTestFinished(() => {
    transport.mockRestore();
    visibility.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/cases", component: CaseView }],
  });
  await router.push(`/cases?at=${historicalAt}`);
  await render(CaseView, { global: { plugins: [router] } });
  await page.getByText("排障过程", { exact: true }).click();
  await expect
    .element(page.getByText("首次条目", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByText("迟到补传条目", { exact: true }))
    .not.toBeInTheDocument();

  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await expect
    .element(page.getByText("迟到补传条目", { exact: true }))
    .toBeVisible();
  // Details remained open without needing to click again, and `at` stayed fixed.
  await expect
    .element(page.getByText("首次条目", { exact: true }))
    .toBeVisible();
  expect(requestedAts).toEqual([String(historicalAt), String(historicalAt)]);
});
