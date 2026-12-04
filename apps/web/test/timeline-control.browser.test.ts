import {
  encodeTimelineEventRef,
  type TimelineEvent,
  type TimelineEventEntry,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { nextTick } from "vue";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import CheckInspector from "../src/checks/CheckInspector.vue";
import { lockSession } from "../src/state/api.ts";
import { displayObservationTime } from "../src/state/observation-time.ts";
import { useScreenGroup } from "../src/state/use-surface.ts";
import { clearToasts } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";
import TimelineControl from "../src/views/TimelineControl.vue";

import "../src/style.css";

it("applies a UTC observation time, jumps to an event and returns to live", async ({
  onTestFinished,
}) => {
  const liveAt = Date.UTC(2025, 4, 12, 12);
  vi.setSystemTime(liveAt);
  const baseEvent: TimelineEvent = {
    kind: "caseArchived",
    observedAt: Date.UTC(2025, 4, 11, 8, 20, 15),
    caseId: "link-recovery",
    title: "链路恢复",
    verdict: "已恢复",
    nodeIds: [],
  };
  const event: TimelineEventEntry = {
    ...baseEvent,
    eventRef: encodeTimelineEventRef(baseEvent),
  };
  const reads: { at: string | null; signal: AbortSignal | null | undefined }[] =
    [];
  const originalFetch = window.fetch.bind(window);
  const timeline = vi
    .spyOn(window, "fetch")
    .mockImplementation(async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/timeline") return originalFetch(input, init);
      reads.push({ at: url.searchParams.get("at"), signal: init?.signal });
      return Response.json(
        {
          at: Number(url.searchParams.get("at") ?? liveAt),
          events: [event],
        },
        { status: reads.length === 1 ? 201 : 200 },
      );
    });
  onTestFinished(() => {
    timeline.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/nodes", component: TimelineControl }],
  });
  await router.push("/nodes");
  await render(TimelineControl, { global: { plugins: [router] } });
  const trigger = page.getByRole("button", { name: "时间线" });
  const dialog = page.getByRole("dialog", { name: "观察时间线" });
  const input = dialog.getByLabelText("观察时刻（UTC）");
  const time = trigger.getByRole("time");

  expect(reads).toHaveLength(0);
  await trigger.click();
  await dialog.getByRole("button", { name: "重试" }).click();
  expect(reads[0]?.at).toBe(String(liveAt));
  await expect.element(input).toHaveValue("2025-05-12T12:00");
  await input.fill("2025-05-11T10:30:42.375");
  await dialog.getByRole("button", { name: "应用" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(time).toHaveTextContent("2025-05-11 10:30:42.375Z");
  expect(router.currentRoute.value.query.at).toBe(
    String(Date.UTC(2025, 4, 11, 10, 30, 42, 375)),
  );

  await trigger.click();
  await expect
    .element(dialog.getByRole("button", { name: /链路恢复 · 已归档/u }))
    .toBeVisible();
  expect(reads.at(-1)?.at).toBe(String(Date.UTC(2025, 4, 11, 10, 30, 42, 375)));
  await dialog.getByRole("button", { name: /链路恢复 · 已归档/u }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(time).toHaveTextContent("2025-05-11 08:20:15Z");
  expect(router.currentRoute.value.query.at).toBe(String(event.observedAt));

  await trigger.click();
  await dialog.getByRole("button", { name: "返回实时" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(time).not.toBeInTheDocument();
  expect(router.currentRoute.value.fullPath).toBe("/nodes");
  expect(reads.every(({ signal }) => signal?.aborted)).toBe(true);
});

it("refreshes open timeline on 30s and visibility return while retaining events and expanded details on failure", async ({
  onTestFinished,
}) => {
  const start = Date.UTC(2025, 4, 12, 12, 0, 0);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const baseRecoveryEvent: TimelineEvent = {
    kind: "disconnectionRecord",
    observedAt: start - 10_000,
    observerId: "router",
    startedAt: start - 20_000,
    recoveredAt: start - 10_000,
    frozenSnapshot: { attributes: {}, metrics: [], logs: ["link bounced"] },
  };
  const recoveryEvent: TimelineEventEntry = {
    ...baseRecoveryEvent,
    eventRef: encodeTimelineEventRef(baseRecoveryEvent),
  };
  const baseBackfilledEvent: TimelineEvent = {
    kind: "caseArchived",
    observedAt: start - 5_000,
    caseId: "backfill",
    title: "迟到补传事件",
    verdict: "已归档",
    nodeIds: [],
  };
  const backfilledEvent: TimelineEventEntry = {
    ...baseBackfilledEvent,
    eventRef: encodeTimelineEventRef(baseBackfilledEvent),
  };
  let phase: "initial" | "fail" | "backfill" = "initial";
  const ats: (string | null)[] = [];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/timeline") return originalFetch(input, init);
      ats.push(url.searchParams.get("at"));
      if (phase === "fail") {
        return Promise.resolve(new Response(null, { status: 500 }));
      }
      return Promise.resolve(
        Response.json({
          at: Number(url.searchParams.get("at") ?? start),
          events:
            phase === "backfill"
              ? [backfilledEvent, recoveryEvent]
              : [recoveryEvent],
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
      return () => h("div", [h(TimelineControl), h(ToastHost)]);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/nodes", component: Harness }],
  });
  await router.push("/nodes");
  await render(Harness, { global: { plugins: [router] } });

  vi.setSystemTime(start);
  await page.getByRole("button", { name: "时间线" }).click();
  const dialog = page.getByRole("dialog", { name: "观察时间线" });
  await dialog.getByText("冻存快照", { exact: true }).click();
  await expect.element(dialog.getByText(/link bounced/u)).toBeVisible();
  const firstAt = Number(ats[0]);
  expect(Number.isInteger(firstAt)).toBe(true);

  // Switch to fake timers to trigger 30s refresh failure without losing expanded details.
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    shouldAdvanceTime: false,
  });
  vi.setSystemTime(firstAt);
  // Re-open dialog or ensure foreground timer fires via visibility return + 30s tick.
  phase = "fail";
  vi.setSystemTime(firstAt + 30_000);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await nextTick();

  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect.element(dialog.getByText(/link bounced/u)).toBeVisible();
  await expect
    .element(toastRegion.getByText(displayObservationTime(firstAt)))
    .toBeVisible();
  expect(ats[1]).toBe(String(firstAt + 30_000));

  // Retry from the global toast succeeds and absorbs new event while keeping snapshot expanded without mutating shared live clock.
  phase = "backfill";
  vi.useRealTimers();
  vi.setSystemTime(firstAt + 40_000);
  await toastRegion.getByRole("button", { name: "重试" }).click();
  await expect.element(dialog.getByText(/迟到补传事件/u)).toBeVisible();
  await expect.element(dialog.getByText(/link bounced/u)).toBeVisible();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
  expect(ats[2]).toBe(String(firstAt + 30_000));
});

it("does not overwrite liveRoundAt or re-fetch active main screen queries when CheckInspector or TimelineControl retries", async ({
  onTestFinished,
}) => {
  const start = Date.UTC(2025, 4, 12, 13, 0, 0);
  vi.setSystemTime(start);
  const mainAts: number[] = [];
  const checkAts: (string | null)[] = [];
  let checkCalls = 0;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/checks/ping") {
        checkCalls += 1;
        checkAts.push(url.searchParams.get("at"));
        if (checkCalls === 1) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return Promise.resolve(
          Response.json({
            checkId: "ping",
            revisions: [
              { revisionId: 1, activatedAt: 0, source: "check source" },
            ],
          }),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const CombinedView = defineComponent({
    setup() {
      const screen = useScreenGroup({ syncLiveClock: true });
      const main = screen.query(
        () => true,
        async (_sel, at) => {
          mainAts.push(at);
          return at;
        },
      );
      return () =>
        h("div", [
          h("p", { "data-testid": "main-at" }, String(main.data.value ?? "")),
          h(CheckInspector, { checkId: "ping", name: "PingCheck" }),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: CombinedView }],
  });
  await router.push("/");
  await render(CombinedView, { global: { plugins: [router] } });

  await expect
    .element(page.getByTestId("main-at"))
    .toHaveTextContent(String(start));
  vi.setSystemTime(start + 25_000);

  await page.getByRole("button", { name: "PingCheck" }).click();
  const dialog = page.getByRole("dialog", { name: "PingCheck" });
  await dialog.getByRole("button", { name: "重试" }).click();
  await expect.element(dialog.getByText("check source")).toBeVisible();

  expect(checkAts).toEqual([String(start), String(start)]);
  expect(mainAts).toEqual([start]);
});
