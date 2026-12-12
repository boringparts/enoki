import { expect, it, onTestFinished, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { defineComponent, h, nextTick } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/state/api.ts";
import { formatLocalTimestamp } from "../src/state/local-time.ts";
import { useScreenQuery } from "../src/state/use-surface.ts";
import AsyncRegion from "../src/ui/AsyncRegion.vue";
import { clearToasts, dismissToast, upsertToast } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";

import "../src/style.css";

it("deduplicates persistent failure toasts per sourceKey, keeps them open across >5s, updates in place, and dismisses on recovery", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  onTestFinished(() => {
    clearToasts();
    vi.useRealTimers();
  });

  const settledAt = Date.UTC(2025, 0, 1, 8, 0, 0);
  const retried: string[] = [];

  const Harness = defineComponent({
    setup() {
      return () =>
        h("div", [
          h("main", { "data-testid": "content", class: "p-4" }, "Main Content"),
          h(ToastHost),
        ]);
    },
  });

  await render(Harness);

  const content = page.getByTestId("content");
  const initialTop = content.element().getBoundingClientRect().top;

  upsertToast({
    sourceKey: "group:global",
    kind: "persistent",
    title: "刷新失败",
    message: "中心服务返回异常，请稍后重试。",
    settledAt,
    onRetry: () => retried.push("round-1"),
  });

  const region = page.getByRole("region", { name: "通知" });
  const items = region.getByRole("listitem");
  await expect.element(items).toBeVisible();
  expect(items.elements()).toHaveLength(1);
  await expect
    .element(region.getByText(formatLocalTimestamp(settledAt)))
    .toBeVisible();
  // Fixed corner overlay must not push page layout downward.
  expect(content.element().getBoundingClientRect().top).toBe(initialTop);

  // Persistent failure toast must not be swallowed by default 5s auto-dismiss timer.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(items.elements()).toHaveLength(1);

  // Repeated failure with same sourceKey updates the single toast in place without stacking.
  upsertToast({
    sourceKey: "group:global",
    kind: "persistent",
    title: "刷新失败",
    message: "中心暂时不可达",
    settledAt,
    onRetry: () => retried.push("round-2"),
  });
  await expect.element(region.getByText("中心暂时不可达")).toBeVisible();
  await expect.element(region.getByText(/已连续失败 2 次/u)).toBeVisible();
  expect(items.elements()).toHaveLength(1);

  // Clicking retry executes latest callback without prematurely closing the persistent toast.
  await region.getByRole("button", { name: "重试" }).click();
  expect(retried).toEqual(["round-2"]);
  expect(items.elements()).toHaveLength(1);

  // Transient toast (for ticket 03 single-card retry failures) updates in place and resets timer.
  upsertToast({
    sourceKey: "lens-retry:node-1:mem",
    kind: "transient",
    title: "单卡重试失败",
    message: "首次重试超时",
    durationMs: 3000,
  });
  await expect.element(region.getByText("首次重试超时")).toBeVisible();
  expect(items.elements()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(2000);
  upsertToast({
    sourceKey: "lens-retry:node-1:mem",
    kind: "transient",
    title: "单卡重试失败",
    message: "再次重试超时",
    durationMs: 3000,
  });
  await expect.element(region.getByText("再次重试超时")).toBeVisible();
  expect(items.elements()).toHaveLength(2);
  // 2s after update (< 3s reset duration) -> still visible.
  await vi.advanceTimersByTimeAsync(2000);
  expect(items.elements()).toHaveLength(2);
  // Past 3s -> transient toast auto-dismisses, persistent toast remains.
  await vi.advanceTimersByTimeAsync(1500);
  await expect
    .element(region.getByText("再次重试超时"))
    .not.toBeInTheDocument();
  expect(items.elements()).toHaveLength(1);

  // Recovery dismisses the persistent toast automatically.
  dismissToast("group:global");
  await expect.element(items).not.toBeInTheDocument();
});

it("drives AsyncRegion through skeleton, centered blocking error, <150ms and >150ms historical time switches, silent 30s polling, and deduplicated toast recovery", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
    shouldAdvanceTime: false,
  });
  const t1 = Date.UTC(2025, 0, 1, 10, 0, 0);
  const t2 = Date.UTC(2025, 0, 1, 9, 0, 0);
  const t3 = Date.UTC(2025, 0, 1, 8, 0, 0);
  vi.setSystemTime(t1);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  onTestFinished(() => {
    clearToasts();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  let pending = Promise.withResolvers<string>();
  let callIndex = 0;

  const Harness = defineComponent({
    setup() {
      const state = useScreenQuery(
        () => "region",
        (_sel, at) => {
          callIndex += 1;
          if (callIndex === 1) {
            return pending.promise;
          }
          if (callIndex === 2) {
            return Promise.resolve(`settled@${at}`);
          }
          if (callIndex === 3) {
            // Fast time switch (<150ms)
            return pending.promise;
          }
          if (callIndex === 4) {
            // Slow time switch (>150ms)
            return pending.promise;
          }
          return pending.promise;
        },
        { sourceKey: "test:async-region" },
      );

      return () =>
        h("div", { class: "flex min-h-dvh flex-col" }, [
          h(
            AsyncRegion,
            { state, errorTitle: "暂时无法读取区块" },
            {
              skeleton: () =>
                h("div", { "data-testid": "region-skeleton" }, "skeleton"),
              default: () =>
                h(
                  "div",
                  { "data-testid": "region-body", class: "h-24 w-64" },
                  state.data.value ?? "",
                ),
            },
          ),
          h(ToastHost),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push(`/?at=${t1}`);
  await render(Harness, { global: { plugins: [router] } });

  // 1. Initial load shows custom skeleton without generic "正在加载…" text or toast.
  await expect.element(page.getByTestId("region-skeleton")).toBeVisible();
  expect(page.getByText("正在加载…").query()).toBeNull();
  expect(
    page.getByRole("region", { name: "通知" }).getByRole("listitem").elements(),
  ).toHaveLength(0);

  // 2. Initial failure shows centered blocking error card with retry button and zero toast.
  pending.reject(new TypeError("Failed to fetch"));
  const alert = page.getByRole("alert");
  await expect.element(alert).toBeVisible();
  await expect.element(alert.getByText("暂时无法读取区块")).toBeVisible();
  expect(
    page.getByRole("region", { name: "通知" }).getByRole("listitem").elements(),
  ).toHaveLength(0);

  // 3. Retry succeeds -> content renders.
  await alert.getByRole("button", { name: "重试" }).click();
  await expect
    .element(page.getByTestId("region-body"))
    .toHaveTextContent(`settled@${t1}`);

  // 4. Fast historical time switch (<150ms): retains body DOM, never triggers slowTimeSwitch.
  pending = Promise.withResolvers<string>();
  await router.push(`/?at=${t2}`);
  await nextTick();
  expect(page.getByTestId("region-skeleton").query()).toBeNull();
  const bodyEl = page.getByTestId("region-body").element();
  const initialBox = bodyEl.getBoundingClientRect();
  await vi.advanceTimersByTimeAsync(100);
  expect(bodyEl.closest("[aria-busy='true']")).toBeNull();
  pending.resolve(`settled@${t2}`);
  await expect
    .element(page.getByTestId("region-body"))
    .toHaveTextContent(`settled@${t2}`);

  // 5. Slow historical time switch (>150ms): retains body DOM, enables lightweight transition after 150ms without box-model shift.
  pending = Promise.withResolvers<string>();
  await router.push(`/?at=${t3}`);
  await nextTick();
  await vi.advanceTimersByTimeAsync(140);
  expect(page.getByTestId("region-skeleton").query()).toBeNull();
  expect(bodyEl.closest("[aria-busy='true']")).toBeNull();
  await vi.advanceTimersByTimeAsync(20);
  expect(bodyEl.closest("[aria-busy='true']")).not.toBeNull();
  expect(bodyEl.getBoundingClientRect().width).toBe(initialBox.width);
  expect(bodyEl.getBoundingClientRect().height).toBe(initialBox.height);
  pending.resolve(`settled@${t3}`);
  await expect
    .element(page.getByTestId("region-body"))
    .toHaveTextContent(`settled@${t3}`);
  expect(bodyEl.closest("[aria-busy='true']")).toBeNull();

  // Historical mode does not schedule automatic 30s background polling.
  await vi.advanceTimersByTimeAsync(35_000);
  expect(callIndex).toBe(4);

  // Return to live mode -> runs initial live load (keeping live anchor t1 since syncLiveClock is false).
  pending = Promise.withResolvers<string>();
  await router.push("/");
  await nextTick();
  pending.resolve(`settled@${t1}`);
  await expect
    .element(page.getByTestId("region-body"))
    .toHaveTextContent(`settled@${t1}`);
  const liveBox = bodyEl.getBoundingClientRect();

  // 6. 30s live poll taking >200ms remains silent (no skeleton, no slowTimeSwitch).
  pending = Promise.withResolvers<string>();
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.advanceTimersByTimeAsync(300);
  expect(page.getByTestId("region-skeleton").query()).toBeNull();
  expect(bodyEl.closest("[aria-busy='true']")).toBeNull();

  // 7. Two consecutive poll failures keep retained body + show 1 deduplicated Toast with t1 timestamp; retry clears it.
  pending.reject(new Error("poll 1 failed"));
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect
    .element(toastRegion.getByText(formatLocalTimestamp(t1)))
    .toBeVisible();
  expect(toastRegion.getByRole("listitem").elements()).toHaveLength(1);

  pending = Promise.withResolvers<string>();
  await vi.advanceTimersByTimeAsync(30_000);
  pending.reject(new Error("poll 2 failed"));
  await expect.element(toastRegion.getByText(/已连续失败 2 次/u)).toBeVisible();
  expect(toastRegion.getByRole("listitem").elements()).toHaveLength(1);
  expect(bodyEl.getBoundingClientRect().top).toBe(liveBox.top);

  pending = Promise.withResolvers<string>();
  await toastRegion.getByRole("button", { name: "重试" }).click();
  pending.resolve(`recovered@${t1}`);
  await expect
    .element(page.getByTestId("region-body"))
    .toHaveTextContent(`recovered@${t1}`);
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
});

it("dismisses persistent query toast automatically when its scope unmounts", async () => {
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
    shouldAdvanceTime: false,
  });
  const t1 = Date.UTC(2025, 0, 1, 10, 0, 0);
  vi.setSystemTime(t1);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  onTestFinished(() => {
    clearToasts();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  let shouldFail = false;
  const Child = defineComponent({
    setup() {
      const state = useScreenQuery(
        () => "scoped",
        async () => {
          if (shouldFail) throw new Error("scoped poll failed");
          return "ok";
        },
        { sourceKey: "test:unmount-toast" },
      );
      return () =>
        h(AsyncRegion, { state }, { default: () => h("p", state.data.value) });
    },
  });
  const Root = defineComponent({
    setup() {
      const showChild = { value: true };
      return () => h("div", [showChild.value ? h(Child) : null, h(ToastHost)]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: Root },
      { path: "/other", component: { render: () => h("p", "other") } },
    ],
  });
  // Mount Child as a route view next to persistent ToastHost so route change unmounts Child.
  const Shell = defineComponent({
    setup() {
      return () =>
        h("div", [
          h({
            setup: () => () =>
              router.currentRoute.value.path === "/"
                ? h(Child)
                : h("p", "other"),
          }),
          h(ToastHost),
        ]);
    },
  });
  await router.push("/");
  await render(Shell, { global: { plugins: [router] } });
  await expect.element(page.getByText("ok")).toBeVisible();

  shouldFail = true;
  await vi.advanceTimersByTimeAsync(30_000);
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect.element(toastRegion.getByRole("listitem")).toBeVisible();

  await router.push("/other");
  await expect.element(page.getByText("other")).toBeVisible();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
});

import App from "../src/App.vue";
import ProbeInspector from "../src/probes/ProbeInspector.vue";
import CaseView from "../src/views/CaseView.vue";
import GlobalView from "../src/views/GlobalView.vue";
import LensInspector from "../src/views/LensInspector.vue";
import NodeDirectoryView from "../src/views/NodeDirectoryView.vue";
import NodeView from "../src/views/NodeView.vue";
import TimelineControl from "../src/views/TimelineControl.vue";
import TopologyView from "../src/views/TopologyView.vue";
import {
  emptyNodeLensResults,
  networkSurface,
  topologyWithStatus,
} from "./network-surface.ts";

function appRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "global", component: GlobalView },
      { path: "/topology", name: "topology", component: TopologyView },
      { path: "/nodes", name: "nodes", component: NodeDirectoryView },
      { path: "/cases", name: "cases", component: CaseView },
      {
        path: "/nodes/:nodeId",
        name: "node",
        component: NodeView,
        props: true,
      },
    ],
  });
}

it("renders layout-matched skeletons without generic loading text and centers unreachable session errors in App", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 820);
  const originalFetch = window.fetch.bind(window);
  let sessionAttempt = 0;
  let sessionDeferred = Promise.withResolvers<Response>();

  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/session") {
        sessionAttempt += 1;
        if (sessionAttempt === 1) return sessionDeferred.promise;
        if (sessionAttempt === 2) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (
        url.pathname === "/api/alerts" ||
        url.pathname === "/api/probe-results" ||
        url.pathname === "/api/lens-results"
      ) {
        return new Promise(() => {});
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    transport.mockRestore();
    lockSession();
  });

  const router = appRouter();
  await router.push("/");
  await render(App, { global: { plugins: [router] } });

  // Initial session check renders quiet aria-busy skeleton with no "正在加载…" text.
  const checkingStatus = page.getByRole("status", { name: "正在检查会话" });
  await expect.element(checkingStatus).toBeVisible();
  expect(checkingStatus.element().getAttribute("aria-busy")).toBe("true");
  expect(page.getByText("正在加载…").query()).toBeNull();

  // Session unavailable renders centered error card in main container.
  sessionDeferred.reject(new TypeError("Failed to fetch"));
  const alert = page.getByRole("alert");
  await expect.element(alert).toBeVisible();
  await expect
    .element(alert.getByText("暂时无法连接中心，请检查网络或服务状态。"))
    .toBeVisible();
  const mainRect = document.querySelector("main")!.getBoundingClientRect();
  const cardRect = alert
    .element()
    .querySelector("div")!
    .getBoundingClientRect();
  expect(cardRect.left + cardRect.width / 2).toBeCloseTo(
    mainRect.left + mainRect.width / 2,
    0,
  );
  expect(cardRect.top + cardRect.height / 2).toBeCloseTo(
    mainRect.top + mainRect.height / 2,
    0,
  );

  // Retry recovers into unlocked GlobalView skeleton (no "正在加载…").
  await alert.getByRole("button", { name: "重试" }).click();
  // Attempt 2 returns 503 -> still unavailable, attempt 3 returns 204.
  await expect
    .element(alert.getByText("中心服务返回异常，请稍后重试。"))
    .toBeVisible();
  await expect
    .element(alert.getByRole("button", { name: "重试" }))
    .toBeVisible();
  await alert.getByRole("button", { name: "重试" }).click();
  await expect
    .element(page.getByRole("status", { name: "内容加载中" }))
    .toBeVisible();
  expect(page.getByText("正在加载…").query()).toBeNull();
});

it("associates a rejected key with the input and reports an unavailable center on the form", async ({
  onTestFinished,
}) => {
  let attempts = 0;
  const responses = [401, 401, 503, 404];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/session") return originalFetch(input, init);
      return Promise.resolve(
        new Response(null, { status: responses[attempts++] ?? 204 }),
      );
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
  });
  const router = appRouter();
  await router.push("/");
  await render(App, { global: { plugins: [router] } });
  const dialog = page.getByRole("dialog", { name: /^解锁 /u });
  const key = dialog.getByLabelText("访问密钥");
  const submit = dialog.getByRole("button", { name: "解锁", exact: true });
  await key.fill("wrong-key");
  await submit.click();
  await expect.element(key).toHaveAccessibleDescription("密钥无效，请重试。");
  await expect.element(key).toHaveAttribute("aria-invalid", "true");
  await key.fill("another-key");
  await submit.click();
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("中心服务返回异常，请稍后重试。");
  await expect.element(key).not.toHaveAttribute("aria-invalid");
  await key.fill("last-key");
  await submit.click();
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("中心服务返回异常，请稍后重试。");
});

it.each([
  {
    name: "GlobalView",
    path: "/",
    matcher: (p: string) =>
      p === "/api/alerts" ||
      p === "/api/probe-results" ||
      p === "/api/lens-results",
  },
  {
    name: "NodeDirectoryView",
    path: "/nodes",
    matcher: (p: string) => p === "/api/nodes" || p === "/api/lens-results",
  },
  {
    name: "NodeView",
    path: "/nodes/north-0",
    matcher: (p: string) =>
      p === "/api/nodes/north-0" || p === "/api/probe-results",
  },
  {
    name: "CaseView",
    path: "/cases",
    matcher: (p: string) => p === "/api/cases",
  },
])(
  "keeps the same quiet skeleton through session check and first read for $name",
  async ({ path, matcher }) => {
    const session = Promise.withResolvers<Response>();
    let pending = Promise.withResolvers<Response>();
    const originalFetch = window.fetch.bind(window);
    const transport = vi
      .spyOn(window, "fetch")
      .mockImplementation((input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : input,
          location.href,
        );
        if (url.pathname === "/api/session") return session.promise;
        if (matcher(url.pathname)) return pending.promise;
        return originalFetch(input, init);
      });
    onTestFinished(() => {
      clearToasts();
      transport.mockRestore();
      lockSession();
    });

    const router = appRouter();
    await router.push(path);
    await render(App, { global: { plugins: [router] } });

    const checking = page.getByRole("status", { name: "正在检查会话" });
    const skeleton = page.getByRole("status", { name: "内容加载中" });
    const widths = [390, 1280];
    const shape = (region: Element) =>
      Array.from(region.firstElementChild!.children, (block) => {
        const { width, height } = block.getBoundingClientRect();
        return [width, height];
      });
    await expect.element(checking).toBeVisible();
    const before = [];
    for (const width of widths) {
      await page.viewport(width, 820);
      before.push(shape(checking.element()));
    }
    session.resolve(new Response(null, { status: 204 }));
    await expect.element(skeleton).toBeVisible();
    for (const [index, width] of widths.entries()) {
      await page.viewport(width, 820);
      expect(shape(skeleton.element())).toEqual(before[index]);
    }
    expect(skeleton.element().getAttribute("aria-busy")).toBe("true");
    expect(page.getByText("正在加载…").query()).toBeNull();

    pending.resolve(new Response(null, { status: 500 }));
    const alert = page.getByRole("alert");
    await expect.element(alert).toBeVisible();
    await expect
      .element(alert.getByRole("button", { name: "重试" }))
      .toBeVisible();
  },
);

it("renders quiet skeletons and centered error cards inside TimelineControl, ProbeInspector, and LensInspector dialogs", async ({
  onTestFinished,
}) => {
  const originalFetch = window.fetch.bind(window);
  let timelinePending = Promise.withResolvers<Response>();
  let probePending = Promise.withResolvers<Response>();
  let lensPending = Promise.withResolvers<Response>();
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/timeline") return timelinePending.promise;
      if (url.pathname.startsWith("/api/probes/")) return probePending.promise;
      if (url.pathname.startsWith("/api/lenses/")) return lensPending.promise;
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    transport.mockRestore();
    lockSession();
  });

  const Harness = defineComponent({
    setup() {
      return () =>
        h("div", [
          h(TimelineControl),
          h(ProbeInspector, { probeId: "p1", name: "探针源码" }),
          h(LensInspector, { lensId: "l1", title: "透镜源码" }),
          h(ToastHost),
        ]);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(Harness, { global: { plugins: [router] } });

  // TimelineControl skeleton -> blocking error -> close
  await page.getByRole("button", { name: "时间线" }).click();
  let dialog = page.getByRole("dialog", { name: "观察时间线" });
  await expect
    .element(dialog.getByRole("status", { name: "内容加载中" }))
    .toBeVisible();
  expect(dialog.getByText("正在加载…").query()).toBeNull();
  timelinePending.resolve(new Response(null, { status: 500 }));
  await expect
    .element(dialog.getByRole("alert").getByRole("button", { name: "重试" }))
    .toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();

  // ProbeInspector skeleton -> blocking error -> close
  await page.getByRole("button", { name: "探针源码" }).click();
  dialog = page.getByRole("dialog", { name: "探针源码" });
  await expect
    .element(dialog.getByRole("status", { name: "内容加载中" }))
    .toBeVisible();
  expect(dialog.getByText("正在加载…").query()).toBeNull();
  probePending.resolve(new Response(null, { status: 500 }));
  await expect
    .element(dialog.getByRole("alert").getByRole("button", { name: "重试" }))
    .toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();

  // LensInspector skeleton -> blocking error -> close
  await page.getByRole("button", { name: "透镜源码" }).click();
  dialog = page.getByRole("dialog", { name: "透镜源码" });
  await expect
    .element(dialog.getByRole("status", { name: "内容加载中" }))
    .toBeVisible();
  expect(dialog.getByText("正在加载…").query()).toBeNull();
  lensPending.resolve(new Response(null, { status: 500 }));
  await expect
    .element(dialog.getByRole("alert").getByRole("button", { name: "重试" }))
    .toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();
});

function installHeldWorkers() {
  const OriginalWorker = window.Worker;
  const controls: { release: () => void }[] = [];
  let hold = true;
  let failNext = false;

  class HeldWorker {
    #inner: Worker | undefined;
    #buffered: MessageEvent[] = [];
    #released = false;
    onerror: ((this: AbstractWorker, ev: ErrorEvent) => unknown) | null = null;
    onmessage: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
    onmessageerror: ((this: Worker, ev: MessageEvent) => unknown) | null = null;

    constructor(url: string | URL, options?: WorkerOptions) {
      if (failNext) {
        failNext = false;
        controls.push({ release: () => {} });
        queueMicrotask(() =>
          this.onerror?.call(
            this as unknown as Worker,
            new ErrorEvent("error", { message: "Worker script failed" }),
          ),
        );
        return;
      }
      const inner = new OriginalWorker(url, options);
      this.#inner = inner;
      controls.push({
        release: () => {
          this.#released = true;
          for (const ev of this.#buffered.splice(0)) {
            this.onmessage?.call(this as unknown as Worker, ev);
          }
        },
      });
      inner.onmessage = (ev) => {
        if (hold && !this.#released) this.#buffered.push(ev);
        else this.onmessage?.call(this as unknown as Worker, ev);
      };
      inner.onerror = (ev) => this.onerror?.call(this as unknown as Worker, ev);
      inner.onmessageerror = (ev) =>
        this.onmessageerror?.call(this as unknown as Worker, ev);
    }

    postMessage(message: unknown, transfer?: Transferable[]) {
      this.#inner?.postMessage(message, transfer ?? []);
    }
    terminate() {
      this.#inner?.terminate();
    }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() {
      return false;
    }
  }

  const spy = vi
    .spyOn(window, "Worker")
    .mockImplementation(
      class extends HeldWorker {} as unknown as typeof Worker,
    );
  return {
    controls,
    setHold(next: boolean) {
      hold = next;
    },
    failNextCreation() {
      failNext = true;
    },
    restore() {
      spy.mockRestore();
    },
  };
}

it("merges network wait and elkjs layout into one steady centered card on TopologyView and renders compact skeleton in right drawer", async () => {
  await page.viewport(1200, 820);
  const workers = installHeldWorkers();
  const baseSurface = networkSurface();
  const surface = topologyWithStatus(baseSurface);
  const west0 = baseSurface.nodes.find((n) => n.nodeId === "west-0")!;
  const session = Promise.withResolvers<Response>();
  let topoDeferred = Promise.withResolvers<Response>();
  let lensesDeferred = Promise.withResolvers<Response>();
  let nodeDeferred = Promise.withResolvers<Response>();
  let requestedTopology = false;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/session") return session.promise;
      if (url.pathname === "/api/topology") {
        requestedTopology = true;
        return topoDeferred.promise;
      }
      if (url.pathname === "/api/lens-results") {
        return lensesDeferred.promise;
      }
      if (url.pathname === "/api/probe-results") {
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at") ?? 1000),
            items: [],
          }),
        );
      }
      if (url.pathname === "/api/nodes/west-0") {
        return nodeDeferred.promise;
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    workers.restore();
    transport.mockRestore();
    lockSession();
  });

  const router = appRouter();
  await router.push("/topology?at=1000");
  await render(App, { global: { plugins: [router] } });

  const sessionCard = page.getByRole("status").filter({
    hasText: "正在准备拓扑…",
  });
  await expect.element(sessionCard).toBeVisible();
  const sessionBounds = sessionCard.element().getBoundingClientRect();
  session.resolve(new Response(null, { status: 204 }));
  await expect.poll(() => requestedTopology).toBe(true);

  // 1. Frame 0 during network wait: canvas mounted immediately, single centered waiting card, no "正在加载…".
  expect(page.getByText("正在加载…").query()).toBeNull();
  const overlay = document.querySelector("[data-topology-status-overlay]")!;
  expect(overlay).not.toBeNull();
  const waitingCard = page.getByRole("status").element();
  const initialText = waitingCard.textContent?.trim();
  const canvasRect = document
    .querySelector("[data-topology-canvas]")!
    .getBoundingClientRect();
  const initialCardRect = waitingCard.getBoundingClientRect();
  expect(initialCardRect.toJSON()).toEqual(sessionBounds.toJSON());
  expect(initialCardRect.left + initialCardRect.width / 2).toBeCloseTo(
    canvasRect.left + canvasRect.width / 2,
    0,
  );
  expect(initialCardRect.top + initialCardRect.height / 2).toBeCloseTo(
    canvasRect.top + canvasRect.height / 2,
    0,
  );

  // 2. Network error on initial load renders centered role="alert" card in canvas with retry button.
  topoDeferred.resolve(new Response(null, { status: 503 }));
  lensesDeferred.resolve(Response.json(emptyNodeLensResults(1000)));
  const alert = page.getByRole("alert");
  await expect.element(alert).toBeVisible();
  const alertRect = alert.element().getBoundingClientRect();
  expect(alertRect.left + alertRect.width / 2).toBeCloseTo(
    canvasRect.left + canvasRect.width / 2,
    0,
  );

  // 3. Retry: returns to single waiting card during network wait, then stays the exact same card while elkjs runs.
  topoDeferred = Promise.withResolvers<Response>();
  lensesDeferred = Promise.withResolvers<Response>();
  await alert.getByRole("button", { name: "重试" }).click();
  const retryWaitingCard = page.getByRole("status").element();
  expect(retryWaitingCard.textContent?.trim()).toBe(initialText);

  topoDeferred.resolve(Response.json({ ...surface, at: 1000 }));
  lensesDeferred.resolve(Response.json(emptyNodeLensResults(1000)));
  await expect.poll(() => workers.controls.length).toBe(1);

  // Same single status element and exact same copy & center position across network -> elkjs layout transition.
  const layoutWaitingCard = page.getByRole("status").element();
  expect(layoutWaitingCard).toBe(retryWaitingCard);
  expect(layoutWaitingCard.textContent?.trim()).toBe(initialText);
  const duringLayoutRect = layoutWaitingCard.getBoundingClientRect();
  expect(duringLayoutRect.left + duringLayoutRect.width / 2).toBeCloseTo(
    canvasRect.left + canvasRect.width / 2,
    0,
  );

  // 4. Release layout -> click west-0 -> right drawer shows compact NodeSkeleton (zero "正在加载…", no address chip row).
  workers.controls[0]!.release();
  const westTile = page.getByRole("link", { name: "west-0", exact: true });
  await expect.element(westTile).toBeVisible();
  await westTile.click();
  const drawer = page.getByRole("dialog", { name: "west-0" });
  const drawerLoading = drawer.getByRole("status", { name: "内容加载中" });
  await expect.element(drawerLoading).toBeVisible();
  expect(drawer.getByText("正在加载…").query()).toBeNull();
  const skeletonHeader = drawerLoading
    .element()
    .querySelector('[aria-hidden="true"]')?.firstElementChild;
  expect(skeletonHeader?.children).toHaveLength(3);

  // 5. While drawer is open, time switch preserves existing layout (no blocking overlay flash).
  workers.setHold(true);
  topoDeferred = Promise.withResolvers<Response>();
  lensesDeferred = Promise.withResolvers<Response>();
  nodeDeferred.resolve(Response.json({ ...west0, role: "Edge gateway" }));
  await expect.element(drawer.getByText("Edge gateway")).toBeVisible();

  nodeDeferred = Promise.withResolvers<Response>();
  await router.push("/topology?at=2000");
  nodeDeferred.resolve(Response.json({ ...west0, role: "Edge gateway 2" }));
  topoDeferred.resolve(Response.json({ ...surface, at: 2000 }));
  lensesDeferred.resolve(Response.json(emptyNodeLensResults(2000)));
  await expect.poll(() => workers.controls.length).toBe(2);
  expect(document.querySelector("[data-topology-status-overlay]")).toBeNull();
  workers.controls[1]!.release();
  await expect.element(drawer.getByText("Edge gateway 2")).toBeVisible();

  // 6. Aspect-ratio resize while drawer is open triggers re-layout centered in exposed canvas left of drawer.
  await page.viewport(960, 820);
  await expect.poll(() => workers.controls.length).toBe(3);
  const waitingInExposed = page
    .getByRole("status")
    .filter({ hasText: "正在准备拓扑…" });
  await expect.element(waitingInExposed).toBeVisible();

  const exposedCanvasRect = document
    .querySelector("[data-topology-canvas]")!
    .getBoundingClientRect();
  const drawerEl = drawer.element() as HTMLElement;
  await expect
    .poll(() =>
      Math.abs(drawerEl.getBoundingClientRect().left - drawerEl.offsetLeft),
    )
    .toBeLessThan(1);
  const exposedCardRect = waitingInExposed.element().getBoundingClientRect();
  const exposedCenterX =
    exposedCanvasRect.left + (drawerEl.offsetLeft - exposedCanvasRect.left) / 2;
  expect(exposedCardRect.left + exposedCardRect.width / 2).toBeCloseTo(
    exposedCenterX,
    0,
  );

  // Closing the drawer re-centers the waiting card across the full canvas.
  await drawer.getByRole("button", { name: "关闭" }).click();
  await expect.element(drawer).not.toBeInTheDocument();
  const recenteredRect = waitingInExposed.element().getBoundingClientRect();
  expect(recenteredRect.left + recenteredRect.width / 2).toBeCloseTo(
    exposedCanvasRect.left + exposedCanvasRect.width / 2,
    0,
  );

  workers.controls[2]!.release();
  await expect.element(waitingInExposed).not.toBeInTheDocument();
});

it("keeps the current topology on refresh failure and clears it when switching to an unavailable time", async () => {
  await page.viewport(1200, 820);
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
    shouldAdvanceTime: false,
  });
  vi.setSystemTime(1000);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const workers = installHeldWorkers();
  workers.setHold(false);
  workers.failNextCreation();
  const baseSurface = networkSurface();
  const surface = topologyWithStatus(baseSurface);
  let topoDeferred:
    | ReturnType<typeof Promise.withResolvers<Response>>
    | undefined;
  let lensesDeferred:
    | ReturnType<typeof Promise.withResolvers<Response>>
    | undefined;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/topology") {
        if (topoDeferred) return topoDeferred.promise;
        return Promise.resolve(
          Response.json({
            ...surface,
            at: Number(url.searchParams.get("at") ?? 1000),
          }),
        );
      }
      if (url.pathname === "/api/lens-results") {
        if (lensesDeferred) return lensesDeferred.promise;
        return Promise.resolve(
          Response.json(
            emptyNodeLensResults(Number(url.searchParams.get("at") ?? 1000)),
          ),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    visibility.mockRestore();
    workers.restore();
    transport.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/topology", component: TopologyView },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/topology");
  const Screen = defineComponent({
    render: () => [h(TopologyView), h(ToastHost)],
  });
  await render(Screen, { global: { plugins: [router] } });

  // Initial layout failure shows centered role="alert" card inside canvas.
  const alert = page.getByRole("alert").filter({
    hasText: /暂时无法(?:绘制|加载)拓扑/u,
  });
  await expect.element(alert.getByText("暂时无法绘制拓扑")).toBeVisible();
  const canvasRect = document
    .querySelector("[data-topology-canvas]")!
    .getBoundingClientRect();
  const alertRect = alert.element().getBoundingClientRect();
  expect(alertRect.left + alertRect.width / 2).toBeCloseTo(
    canvasRect.left + canvasRect.width / 2,
    0,
  );

  // Retry succeeds into rendered topology.
  await alert.getByRole("button", { name: "重试" }).click();
  const svg = page.getByRole("group", { name: "网络拓扑" });
  await expect
    .element(svg.getByRole("link", { name: "west-0", exact: true }))
    .toBeVisible();

  const viewBox = svg.element().getAttribute("viewBox");
  workers.failNextCreation();
  await vi.advanceTimersByTimeAsync(30_000);
  const toast = page
    .getByRole("region", { name: "通知" })
    .getByRole("listitem");
  await expect.element(toast.getByText("拓扑刷新失败")).toBeVisible();
  await expect
    .element(toast.getByText(formatLocalTimestamp(1000)))
    .toBeVisible();
  await expect.element(alert).not.toBeInTheDocument();
  expect(svg.element().getAttribute("viewBox")).toBe(viewBox);
  await expect
    .element(svg.getByRole("link", { name: "west-0", exact: true }))
    .toBeVisible();
  topoDeferred = Promise.withResolvers<Response>();
  await vi.advanceTimersByTimeAsync(30_000);
  topoDeferred.resolve(new Response(null, { status: 503 }));
  const requestToast = toast.filter({ hasText: "中心服务返回异常" });
  await expect
    .element(requestToast.getByText(formatLocalTimestamp(1000)))
    .toBeVisible();
  topoDeferred = undefined;
  await requestToast.getByRole("button", { name: "重试" }).click();
  await expect.element(toast).not.toBeInTheDocument();

  const node = svg.getByRole("link", { name: "west-0", exact: true });
  await expect.element(node).toHaveAttribute("href", "/nodes/west-0");
  workers.failNextCreation();
  await router.push("/topology?at=1500");
  await expect.element(alert.getByText("暂时无法绘制拓扑")).toBeVisible();
  expect(svg.element().querySelector('a[aria-label="west-0"]')).toBeNull();
  await expect.element(toast).not.toBeInTheDocument();
  await alert.getByRole("button", { name: "重试" }).click();
  await expect.element(node).toHaveAttribute("href", "/nodes/west-0?at=1500");

  // Historical switch taking >150ms keeps rendered SVG visible without blocking overlay and applies aria-busy.
  topoDeferred = Promise.withResolvers<Response>();
  lensesDeferred = Promise.withResolvers<Response>();
  await router.push("/topology?at=2000");
  await vi.advanceTimersByTimeAsync(160);
  expect(document.querySelector("[data-topology-status-overlay]")).toBeNull();
  expect(svg.element().getAttribute("aria-busy")).toBe("true");
  await expect.element(svg.getByText("west-0", { exact: true })).toBeVisible();
  await expect.element(node).not.toBeInTheDocument();
  await page.viewport(1100, 820);
  await expect
    .poll(() => svg.element().getBoundingClientRect().width)
    .toBeLessThan(1200);
  await expect.element(svg.getByText("west-0", { exact: true })).toBeVisible();
  await expect.element(node).not.toBeInTheDocument();

  const superseded = topoDeferred;
  topoDeferred = Promise.withResolvers<Response>();
  document.dispatchEvent(new Event("visibilitychange"));
  await nextTick();
  topoDeferred.resolve(new Response(null, { status: 503 }));
  await expect.element(alert.getByText("暂时无法加载拓扑")).toBeVisible();
  await expect.element(node).not.toBeInTheDocument();
  await expect.element(toast).not.toBeInTheDocument();
  superseded.resolve(Response.json({ ...surface, at: 2000 }));
  topoDeferred = undefined;
  lensesDeferred = undefined;
  await alert.getByRole("button", { name: "重试" }).click();
  await expect.element(node).toHaveAttribute("href", "/nodes/west-0?at=2000");
  await expect.element(alert).not.toBeInTheDocument();
});
