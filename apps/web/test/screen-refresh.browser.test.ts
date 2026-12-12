import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";
import { defineComponent, h, nextTick, ref } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";

import { lockSession } from "../src/state/api.ts";
import { formatLocalTimestamp } from "../src/state/local-time.ts";
import { refreshObservationRound } from "../src/state/observation-time.ts";
import { useScreenGroup } from "../src/state/use-surface.ts";
import { clearToasts } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";
import CaseView from "../src/views/CaseView.vue";
import GlobalView from "../src/views/GlobalView.vue";

function setVisibility(state: DocumentVisibilityState) {
  return vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
}

it("coordinates parallel screen reads, atomic commit, foreground polling, visibility refresh and failure fallback", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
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
      const screen = useScreenGroup({ syncLiveClock: true });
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
  await render(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router] },
  });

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
    toFake: ["Date", "setTimeout", "clearTimeout"],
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
      if (url.pathname === "/api/alerts") {
        const at = Number(url.searchParams.get("at"));
        return Promise.resolve(Response.json({ at, alerts: [] }));
      }
      if (url.pathname === "/api/probe-results") {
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
            },
          ],
        }),
      );
    });
  onTestFinished(() => {
    clearToasts();
    transport.mockRestore();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const Harness = defineComponent({
    setup() {
      return () => h("div", [h(GlobalView), h(ToastHost)]);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router] },
  });
  await expect.element(page.getByText("24", { exact: true })).toBeVisible();

  mode = "fail";
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByText("24", { exact: true })).toBeVisible();
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect
    .element(toastRegion.getByText(formatLocalTimestamp(start)))
    .toBeVisible();

  mode = "recovered";
  await toastRegion.getByRole("button", { name: "重试" }).click();
  await expect.element(page.getByText("25", { exact: true })).toBeVisible();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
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
  const processTrigger = page.getByRole("button", { name: "排障过程" });
  await expect
    .element(processTrigger)
    .toHaveAttribute("aria-expanded", "false");
  expect(page.getByText("首次条目", { exact: true }).query()).toBeNull();
  processTrigger.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(processTrigger).toHaveAttribute("aria-expanded", "true");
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

it("stops watching refresh triggers and route updates after the component unmounts", async ({
  onTestFinished,
}) => {
  let loadCalls = 0;
  let selectCalls = 0;
  const Harness = defineComponent({
    setup() {
      const screen = useScreenGroup();
      const main = screen.query(
        () => {
          selectCalls += 1;
          return true;
        },
        async () => {
          loadCalls += 1;
          return "ok";
        },
      );
      return () => h("p", main.data.value ?? "loading");
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  const mounted = await render(Harness, { global: { plugins: [router] } });
  onTestFinished(() => lockSession());

  await expect.poll(() => loadCalls).toBe(1);
  await mounted.unmount();

  selectCalls = 0;
  loadCalls = 0;
  refreshObservationRound();
  await router.push("/?at=123456");
  await nextTick();
  await Promise.resolve();
  expect(selectCalls).toBe(0);
  expect(loadCalls).toBe(0);
});

it("isolates initially failed detail slots from 30s round refresh and clears residual failure when closed", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const baseTime = Date.UTC(2025, 0, 1, 12, 0, 0);
  vi.setSystemTime(baseTime);
  const visibility = setVisibility("visible");
  onTestFinished(() => {
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const detailShouldFail = ref(true);
  const selectedId = ref<string | undefined>();
  const Harness = defineComponent({
    setup() {
      const screen = useScreenGroup();
      const primary = screen.query(
        () => true,
        async (_sel, at) => ({ label: "topo", at }),
      );
      const detail = screen.query(
        () => selectedId.value,
        async (id, at) => {
          if (detailShouldFail.value) throw new Error("detail unavailable");
          return { id, at };
        },
        { role: "detail" },
      );
      return () =>
        h("div", [
          h(
            "button",
            { onClick: () => (selectedId.value = "west-0") },
            "open-detail",
          ),
          h(
            "button",
            { onClick: () => (selectedId.value = undefined) },
            "close-detail",
          ),
          h(
            "p",
            { "data-testid": "primary" },
            primary.data.value ? `${primary.data.value.at}` : "loading",
          ),
          h(
            "p",
            { "data-testid": "detail" },
            detail.failed.value
              ? "detail-failed"
              : detail.data.value
                ? `${detail.data.value.id}@${detail.data.value.at}`
                : "detail-empty",
          ),
          h(
            "p",
            { "data-testid": "group-failed" },
            screen.failed.value ? "yes" : "no",
          ),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router] },
  });

  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent(String(baseTime));

  // Initial detail open fails without prior data.
  await page.getByRole("button", { name: "open-detail" }).click();
  await expect
    .element(page.getByTestId("detail"))
    .toHaveTextContent("detail-failed");
  expect(page.getByTestId("group-failed").element().textContent).toBe("no");
  const settledClock = Date.now();

  // 30s tick refreshes healthy primary while failing initial detail stays isolated in drawer.
  await vi.advanceTimersByTimeAsync(30_000);
  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent(String(settledClock + 30_000));
  expect(page.getByTestId("group-failed").element().textContent).toBe("no");
  await expect
    .element(page.getByTestId("detail"))
    .toHaveTextContent("detail-failed");

  // Closing failed detail leaves zero residual group failure.
  await page.getByRole("button", { name: "close-detail" }).click();
  await expect
    .element(page.getByTestId("detail"))
    .toHaveTextContent("detail-empty");
  expect(page.getByTestId("group-failed").element().textContent).toBe("no");
});

it("commits open detail together with primary atomically when switching timeline timestamp", async ({
  onTestFinished,
}) => {
  onTestFinished(() => lockSession());
  let primaryResolve: ((value: { at: number }) => void) | undefined;
  let detailResolve: ((value: { id: string; at: number }) => void) | undefined;
  const Harness = defineComponent({
    setup() {
      const selectedId = ref<string>("west-0");
      const screen = useScreenGroup();
      const primary = screen.query(
        () => true,
        (_sel, at) => {
          if (at === 1000) return Promise.resolve({ at });
          return new Promise<{ at: number }>((resolve) => {
            primaryResolve = resolve;
          });
        },
      );
      const detail = screen.query(
        () => selectedId.value,
        (id, at) => {
          if (at === 1000) return Promise.resolve({ id, at });
          return new Promise<{ id: string; at: number }>((resolve) => {
            detailResolve = resolve;
          });
        },
        { role: "detail" },
      );
      return () =>
        h("div", [
          h(
            "p",
            { "data-testid": "primary" },
            primary.data.value ? String(primary.data.value.at) : "loading",
          ),
          h(
            "p",
            { "data-testid": "detail" },
            detail.data.value ? String(detail.data.value.at) : "loading",
          ),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/?at=1000");
  await render(Harness, { global: { plugins: [router] } });

  await expect.element(page.getByTestId("primary")).toHaveTextContent("1000");
  await expect.element(page.getByTestId("detail")).toHaveTextContent("1000");

  await router.push("/?at=2000");
  await expect.poll(() => primaryResolve !== undefined).toBe(true);
  await expect.poll(() => detailResolve !== undefined).toBe(true);

  // Resolve primary first while detail is still pending: neither should commit T2 prematurely.
  primaryResolve!({ at: 2000 });
  await Promise.resolve();
  await nextTick();
  expect(page.getByTestId("primary").element().textContent).not.toBe("2000");

  detailResolve!({ id: "west-0", at: 2000 });
  await expect.element(page.getByTestId("primary")).toHaveTextContent("2000");
  await expect.element(page.getByTestId("detail")).toHaveTextContent("2000");
});

it("clears stale round and primary failure immediately when switching away from a detail slot that caused a refresh-round failure", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const baseTime = Date.UTC(2025, 0, 1, 13, 0, 0);
  vi.setSystemTime(baseTime);
  const visibility = setVisibility("visible");
  onTestFinished(() => {
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const selectedId = ref<string>("A");
  let failA = false;
  let bDeferred = Promise.withResolvers<{ id: string; at: number }>();

  const Harness = defineComponent({
    setup() {
      const screen = useScreenGroup();
      const primary = screen.query(
        () => true,
        async (_sel, at) => ({ label: "topo", at }),
      );
      const detail = screen.query(
        () => selectedId.value,
        (id, at) => {
          if (id === "A" && failA) {
            return Promise.reject(new Error("detail A refresh failed"));
          }
          if (id === "B") return bDeferred.promise;
          return Promise.resolve({ id, at });
        },
        { role: "detail" },
      );
      return () =>
        h("div", [
          h(
            "button",
            { onClick: () => (selectedId.value = "B") },
            "switch-to-b",
          ),
          h(
            "p",
            { "data-testid": "primary" },
            primary.data.value ? `${primary.data.value.at}` : "loading",
          ),
          h(
            "p",
            { "data-testid": "primary-failed" },
            primary.failed.value ? "yes" : "no",
          ),
          h(
            "p",
            { "data-testid": "group-failed" },
            screen.failed.value ? "yes" : "no",
          ),
          h(
            "p",
            { "data-testid": "detail" },
            detail.loading.value
              ? "detail-loading"
              : detail.failed.value
                ? "detail-failed"
                : detail.data.value
                  ? `${detail.data.value.id}@${detail.data.value.at}`
                  : "detail-empty",
          ),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router] },
  });

  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent(String(baseTime));
  await expect
    .element(page.getByTestId("detail"))
    .toHaveTextContent(`A@${baseTime}`);

  // 30s refresh fails on detail A, setting group and primary failure while retaining baseTime data.
  failA = true;
  await vi.advanceTimersByTimeAsync(30_000);
  await expect
    .element(page.getByTestId("group-failed"))
    .toHaveTextContent("yes");
  await expect
    .element(page.getByTestId("primary-failed"))
    .toHaveTextContent("yes");
  await expect
    .element(page.getByTestId("primary"))
    .toHaveTextContent(String(baseTime));
  await expect
    .element(page.getByTestId("detail"))
    .toHaveTextContent("detail-failed");

  // Switching detail selection A -> B immediately reconciles stale failure state on primary and screen.
  bDeferred = Promise.withResolvers<{ id: string; at: number }>();
  await page.getByRole("button", { name: "switch-to-b" }).click();
  await expect
    .element(page.getByTestId("detail"))
    .toHaveTextContent("detail-loading");
  await expect
    .element(page.getByTestId("group-failed"))
    .toHaveTextContent("no");
  await expect
    .element(page.getByTestId("primary-failed"))
    .toHaveTextContent("no");

  bDeferred.resolve({ id: "B", at: baseTime + 30_000 });
  await expect
    .element(page.getByTestId("detail"))
    .toHaveTextContent(`B@${baseTime + 30_000}`);
});

it("keeps failed state on an initially failing primary slot with no loaded data when another failure source is cleared", async ({
  onTestFinished,
}) => {
  onTestFinished(() => lockSession());
  const secondaryKey = ref<string | undefined>("S");
  const primaryDeferred = Promise.withResolvers<{ at: number }>();

  const Harness = defineComponent({
    setup() {
      const screen = useScreenGroup();
      const primary = screen.query(
        () => true,
        () => primaryDeferred.promise,
      );
      screen.query(
        () => secondaryKey.value,
        () => Promise.reject(new Error("secondary initial load failed")),
      );
      return () =>
        h("div", [
          h(
            "button",
            { onClick: () => (secondaryKey.value = undefined) },
            "clear-secondary",
          ),
          h(
            "p",
            { "data-testid": "primary-failed" },
            primary.failed.value ? "yes" : "no",
          ),
          h(
            "p",
            { "data-testid": "primary-data" },
            primary.data.value ? "loaded" : "empty",
          ),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router] },
  });

  await expect
    .element(page.getByTestId("primary-failed"))
    .toHaveTextContent("yes");
  await expect
    .element(page.getByTestId("primary-data"))
    .toHaveTextContent("empty");

  await page.getByRole("button", { name: "clear-secondary" }).click();
  await expect
    .element(page.getByTestId("primary-data"))
    .toHaveTextContent("empty");
  await expect
    .element(page.getByTestId("primary-failed"))
    .toHaveTextContent("yes");
});

it("waits for all slow active queries to settle before arming a single-shot 30s live timer", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const baseTime = Date.UTC(2025, 0, 1, 12, 0, 0);
  vi.setSystemTime(baseTime);
  const visibility = setVisibility("visible");
  onTestFinished(() => {
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const roundDeferreds: Array<{
    a: ReturnType<typeof Promise.withResolvers<string>>;
    b: ReturnType<typeof Promise.withResolvers<string>>;
  }> = [];

  const Harness = defineComponent({
    setup() {
      const screen = useScreenGroup({ syncLiveClock: true });
      const first = screen.query(
        () => "a",
        () => {
          const pair = {
            a: Promise.withResolvers<string>(),
            b: Promise.withResolvers<string>(),
          };
          roundDeferreds.push(pair);
          return pair.a.promise;
        },
      );
      const second = screen.query(
        () => "b",
        () => roundDeferreds.at(-1)!.b.promise,
      );
      return () =>
        h("div", [
          h("span", { "data-testid": "val-a" }, first.data.value ?? "none"),
          h("span", { "data-testid": "val-b" }, second.data.value ?? "none"),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router] },
  });
  expect(roundDeferreds).toHaveLength(1);

  // Even past 30s while slow round 1 is still in-flight, no second request starts.
  await vi.advanceTimersByTimeAsync(40_000);
  expect(roundDeferreds).toHaveLength(1);

  // Query A settles at 40s, but B is still pending past +30s more: still no round 2.
  roundDeferreds[0]!.a.resolve("a1");
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(35_000);
  expect(roundDeferreds).toHaveLength(1);

  // B fails at 75s -> the whole round settles (failed) -> 30s countdown starts now.
  roundDeferreds[0]!.b.reject(new Error("boom"));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(roundDeferreds).toHaveLength(1);

  // At 30,000ms post-settle, round 2 fires cleanly once.
  await vi.advanceTimersByTimeAsync(1);
  await nextTick();
  expect(roundDeferreds).toHaveLength(2);
  roundDeferreds[1]!.a.resolve("a2");
  roundDeferreds[1]!.b.resolve("b2");
  await expect.element(page.getByTestId("val-a")).toHaveTextContent("a2");
  await expect.element(page.getByTestId("val-b")).toHaveTextContent("b2");
});

it("cancels pending timer and aborts in-flight live work on ?at= navigation, visibility hidden, and manual reload", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const baseTime = Date.UTC(2025, 0, 1, 13, 0, 0);
  vi.setSystemTime(baseTime);
  const visibility = setVisibility("visible");
  onTestFinished(() => {
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const requests: Array<{
    at: number;
    signal: AbortSignal;
    resolve: (v: string) => void;
  }> = [];
  let manualReload!: () => void;

  const Harness = defineComponent({
    setup() {
      const screen = useScreenGroup({ syncLiveClock: true });
      manualReload = () => screen.reload();
      const q = screen.query(
        () => "primary",
        (_sel, at, signal) => {
          const deferred = Promise.withResolvers<string>();
          requests.push({ at, signal, resolve: deferred.resolve });
          return deferred.promise;
        },
      );
      return () =>
        h("span", { "data-testid": "settled" }, q.data.value ?? "empty");
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: Harness },
      {
        path: "/other",
        component: defineComponent({ render: () => h("div", "other") }),
      },
    ],
  });
  await router.push("/");
  await render(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router] },
  });
  expect(requests).toHaveLength(1);
  requests[0]!.resolve("v1");
  await expect.element(page.getByTestId("settled")).toHaveTextContent("v1");

  // 20s later, manual reload resets the 30s countdown and settles cleanly.
  await vi.advanceTimersByTimeAsync(20_000);
  expect(requests).toHaveLength(1);
  manualReload();
  await Promise.resolve();
  expect(requests).toHaveLength(2);
  // Previous 30s deadline at +10s must NOT trigger an overlapping round 3 while round 2 is pending.
  await vi.advanceTimersByTimeAsync(15_000);
  expect(requests).toHaveLength(2);

  // Switch to historical ?at= while round 2 is STILL in flight -> aborts round 2, starts historical request.
  const histAt = baseTime - 600_000;
  await router.push(`/?at=${histAt}`);
  expect(requests).toHaveLength(3);
  expect(requests[1]!.signal.aborted).toBe(true);
  expect(requests[2]!.at).toBe(histAt);
  requests[2]!.resolve("hist");
  await expect.element(page.getByTestId("settled")).toHaveTextContent("hist");

  // Historical mode never schedules automatic 30s timers.
  await vi.advanceTimersByTimeAsync(90_000);
  expect(requests).toHaveLength(3);

  // Return to live mode -> runs a fresh live round and starts 30s timer once settled.
  await router.push("/");
  expect(requests).toHaveLength(4);
  requests[3]!.resolve("live2");
  await expect.element(page.getByTestId("settled")).toHaveTextContent("live2");

  // Advance 25s, then hide tab -> pending timer is cancelled before 30s.
  await vi.advanceTimersByTimeAsync(25_000);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(35_000);
  expect(requests).toHaveLength(4);

  // Returning to visible triggers one fresh round without duplicate timers; route leave cleans up.
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await Promise.resolve();
  expect(requests).toHaveLength(5);
  requests[4]!.resolve("visible-resumed");
  await expect
    .element(page.getByTestId("settled"))
    .toHaveTextContent("visible-resumed");

  await router.push("/other");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(requests).toHaveLength(5);
});
