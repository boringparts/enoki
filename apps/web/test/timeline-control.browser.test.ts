import {
  encodeTimelineCursor,
  encodeTimelineEventRef,
  type TimelineEvent,
  type TimelineEventEntry,
  type TimelineEventListItem,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { nextTick } from "vue";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import ProbeInspector from "../src/probes/ProbeInspector.vue";
import { lockSession } from "../src/state/api.ts";
import { parseLocalDateTimeInput } from "../src/state/local-time.ts";
import { useScreenGroup } from "../src/state/use-surface.ts";
import { clearToasts } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";
import TimelineControl from "../src/views/TimelineControl.vue";

import "../src/style.css";
import { overrideBrowserTimeZone } from "./surface-view.ts";

it("applies a browser-local observation time, jumps to an event and returns to live", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("Asia/Shanghai");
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
  const reads: {
    at: string | null;
    limit: string | null;
    signal: AbortSignal | null | undefined;
  }[] = [];
  const originalFetch = window.fetch.bind(window);
  const timeline = vi
    .spyOn(window, "fetch")
    .mockImplementation(async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/timeline") return originalFetch(input, init);
      reads.push({
        at: url.searchParams.get("at"),
        limit: url.searchParams.get("limit"),
        signal: init?.signal,
      });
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
  const input = dialog.getByLabelText("观察时刻");
  const time = trigger.getByRole("time");

  expect(reads).toHaveLength(0);
  await trigger.click();
  await dialog.getByRole("button", { name: "重试" }).click();
  expect(reads[0]).toMatchObject({ at: null, limit: "20" });
  // 2025-05-12T12:00:00Z -> 2025-05-12T20:00 in Asia/Shanghai (+08:00).
  await expect.element(input).toHaveValue("2025-05-12T20:00");
  await input.fill("10000-05-11T10:30");
  await dialog.getByRole("button", { name: "应用" }).click();
  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("请输入有效的观察时刻。");
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  // Overflow calendar dates and non-T date strings are rejected rather than rolled forward or parsed as UTC.
  expect(parseLocalDateTimeInput("2025-02-31T10:30")).toBeUndefined();
  expect(parseLocalDateTimeInput("2025-05-11 10:30")).toBeUndefined();
  // 2025-05-11T18:30:42.375 in Asia/Shanghai -> 2025-05-11T10:30:42.375Z.
  await input.fill("2025-05-11T18:30:42.375");
  await dialog.getByRole("button", { name: "应用" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(time).toHaveTextContent("2025-05-11 18:30:42.375");
  await expect
    .element(time)
    .toHaveAttribute("datetime", "2025-05-11T10:30:42.375Z");
  await trigger.hover();
  await expect
    .element(page.getByRole("tooltip", { name: "观察时刻" }))
    .toBeVisible();
  expect(router.currentRoute.value.query.at).toBe(
    String(Date.UTC(2025, 4, 11, 10, 30, 42, 375)),
  );

  await trigger.click();
  await expect
    .element(dialog.getByRole("button", { name: /链路恢复（已归档）/u }))
    .toBeVisible();
  expect(reads.at(-1)).toMatchObject({ at: null, limit: "20" });
  await expect.element(input).toHaveValue("2025-05-11T18:30:42.375");
  await dialog.getByRole("button", { name: /链路恢复（已归档）/u }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  // 2025-05-11T08:20:15Z -> 2025-05-11 16:20:15 in Asia/Shanghai (no suffix).
  await expect.element(time).toHaveTextContent("2025-05-11 16:20:15");
  await expect
    .element(time)
    .toHaveAttribute("datetime", "2025-05-11T08:20:15.000Z");
  expect(router.currentRoute.value.query.at).toBe(String(event.observedAt));

  await trigger.click();
  await dialog.getByRole("button", { name: "返回实时" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(time).not.toBeInTheDocument();
  expect(router.currentRoute.value.fullPath).toBe("/nodes");
  expect(reads.every(({ signal }) => signal?.aborted)).toBe(true);
});

it("browses cursor pages across same-millisecond events and reopens at the last page after replay", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("UTC");
  const centerAt = Date.UTC(2025, 4, 12, 12);
  const linkedAt = centerAt - 60_000;
  const tiedAt = centerAt - 20_000;
  const events = Array.from({ length: 43 }, (_, index): TimelineEventEntry => {
    const observedAt = index === 20 ? tiedAt : centerAt - (index + 1) * 1000;
    const event: TimelineEvent = {
      kind: "attributeRevision",
      key:
        index === 19
          ? "sys.name"
          : index === 20
            ? "sys.hostname"
            : `sys.tag.${index + 1}`,
      observedAt,
      nodeId: "router",
      revision: {
        value: `Value ${index + 1}`,
        firstMs: observedAt,
        lastConfirmedMs: observedAt,
        provenance: {
          observerId: "router",
          collectorId: "system",
          collectorVersion: "v1",
          observedAt,
        },
      },
    };
    return { ...event, eventRef: encodeTimelineEventRef(event) };
  });
  const firstBoundary = events[19]!;
  const secondBoundary = events[39]!;
  const firstCursor = encodeTimelineCursor(
    firstBoundary.observedAt,
    firstBoundary.eventRef,
  );
  const secondCursor = encodeTimelineCursor(
    secondBoundary.observedAt,
    secondBoundary.eventRef,
  );
  const pages = new Map([
    [null, { events: events.slice(0, 20), nextCursor: firstCursor }],
    [firstCursor, { events: events.slice(20, 40), nextCursor: secondCursor }],
    [secondCursor, { events: events.slice(40), nextCursor: undefined }],
  ]);
  const reads: {
    at: string | null;
    cursor: string | null;
    limit: string | null;
  }[] = [];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation(async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/timeline") return originalFetch(input, init);
      const at = url.searchParams.get("at");
      const cursor = url.searchParams.get("cursor");
      reads.push({ at, cursor, limit: url.searchParams.get("limit") });
      const result = pages.get(cursor);
      if (result === undefined) return new Response(null, { status: 400 });
      return Response.json({ at: Number(at ?? centerAt), ...result });
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/nodes", component: TimelineControl }],
  });
  await router.push(`/nodes?at=${linkedAt}`);
  await render(TimelineControl, { global: { plugins: [router] } });
  const trigger = page.getByRole("button", { name: "时间线" });
  const dialog = page.getByRole("dialog", { name: "观察时间线" });
  const previous = dialog.getByRole("button", { name: "上一页" });
  const next = dialog.getByRole("button", { name: "下一页" });
  const latest = dialog.getByRole("button", { name: "最新一页" });
  const input = dialog.getByLabelText("观察时刻");

  await trigger.click();
  await expect.element(dialog.getByText("第 1 页")).toBeVisible();
  await expect.element(input).toHaveValue("2025-05-12T11:59");
  await expect.element(previous).toBeDisabled();
  await expect.element(next).toBeEnabled();

  const observedValues: string[] = [];
  const entries = dialog.getByRole("listitem");
  for (const [index, count] of [20, 20, 3].entries()) {
    if (index > 0) await next.click();
    await expect.element(dialog.getByText(`第 ${index + 1} 页`)).toBeVisible();
    await vi.waitFor(() => expect(entries.elements()).toHaveLength(count));
    observedValues.push(
      ...entries
        .elements()
        .map((entry) => entry.textContent?.match(/Value \d+$/u)?.[0] ?? ""),
    );
  }
  expect(observedValues).toEqual(
    Array.from({ length: 43 }, (_, index) => `Value ${index + 1}`),
  );
  expect(reads.slice(0, 3)).toEqual([
    { at: null, cursor: null, limit: "20" },
    { at: String(centerAt), cursor: firstCursor, limit: "20" },
    { at: String(centerAt), cursor: secondCursor, limit: "20" },
  ]);
  await expect.element(next).toBeDisabled();

  await previous.click();
  const hostname = dialog.getByRole("button", { name: /sys\.hostname/u });
  await hostname.click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(router.currentRoute.value.query.at).toBe(String(tiedAt));

  await trigger.click();
  await expect.element(dialog.getByText("第 2 页")).toBeVisible();
  await expect.element(input).toHaveValue("2025-05-12T11:59:40");
  await expect.element(hostname).toBeVisible();
  expect(reads.at(-1)).toEqual({
    at: String(centerAt),
    cursor: firstCursor,
    limit: "20",
  });

  await latest.click();
  await expect.element(dialog.getByText("第 1 页")).toBeVisible();
  await dialog.getByRole("button", { name: /sys\.name/u }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(router.currentRoute.value.query.at).toBe(String(tiedAt));
  expect(reads.at(-1)).toEqual({ at: null, cursor: null, limit: "20" });
});

it("refreshes older pages inside their original bounds and reads new arrivals on the latest page", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("UTC");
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
  const recoveryEvent: TimelineEventListItem = {
    kind: "disconnectionRecord",
    observedAt: baseRecoveryEvent.observedAt,
    observerId: baseRecoveryEvent.observerId,
    startedAt: baseRecoveryEvent.startedAt,
    recoveredAt: baseRecoveryEvent.recoveredAt,
    eventRef: encodeTimelineEventRef(baseRecoveryEvent),
    snapshotSummary: {
      bytes: JSON.stringify(baseRecoveryEvent.frozenSnapshot).length,
      entries: 0,
    },
  };
  function archivedEvent(
    title: string,
    observedAt: number,
  ): TimelineEventEntry {
    const event: TimelineEvent = {
      kind: "caseArchived",
      observedAt,
      caseId: String(observedAt),
      title,
      verdict: "已结案",
      nodeIds: [],
    };
    return { ...event, eventRef: encodeTimelineEventRef(event) };
  }
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    archivedEvent(`近期案卷 ${index + 1}`, start - (index + 1) * 100),
  );
  const olderEvents = [
    recoveryEvent,
    ...Array.from({ length: 18 }, (_, index) =>
      archivedEvent(`较早案卷 ${index + 1}`, start - (index + 11) * 1000),
    ),
  ];
  const boundary = firstPage.at(-1)!;
  const firstCursor = encodeTimelineCursor(
    boundary.observedAt,
    boundary.eventRef,
  );
  const newest = archivedEvent("新到达的事件", start + 29_000);
  // Browser locator retries can advance the fake browser clock.
  let latestPage = { at: start, events: firstPage };
  let failOlder = false;
  const reads: { at: string | null; cursor: string | null }[] = [];
  const detailReads: { at: string | null }[] = [];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === `/api/timeline/${recoveryEvent.eventRef}`) {
        detailReads.push({ at: url.searchParams.get("at") });
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at")),
            eventRef: recoveryEvent.eventRef,
            event: {
              ...baseRecoveryEvent,
              eventRef: recoveryEvent.eventRef,
            },
          }),
        );
      }
      if (url.pathname !== "/api/timeline") return originalFetch(input, init);
      const at = url.searchParams.get("at");
      const cursor = url.searchParams.get("cursor");
      reads.push({ at, cursor });
      if (cursor !== null) {
        return Promise.resolve(
          failOlder
            ? new Response(null, { status: 500 })
            : Response.json({ at: Number(at), events: olderEvents }),
        );
      }
      const last = latestPage.events.at(-1)!;
      return Promise.resolve(
        Response.json({
          ...latestPage,
          nextCursor: encodeTimelineCursor(last.observedAt, last.eventRef),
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
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  vi.setSystemTime(start + 200);
  await router.push("/nodes");
  await render(Harness, { global: { plugins: [router] } });

  await page.getByRole("button", { name: "时间线" }).click();
  const dialog = page.getByRole("dialog", { name: "观察时间线" });
  const latest = dialog.getByRole("button", { name: "最新一页" });
  await dialog.getByRole("button", { name: "下一页" }).click();
  const snapshotToggle = dialog.getByRole("button", { name: /冻存快照/u });
  expect(detailReads).toHaveLength(0);
  expect(dialog.getByText(/link bounced/u).query()).toBeNull();
  await snapshotToggle.click();
  await expect.element(dialog.getByText(/link bounced/u)).toBeVisible();
  expect(detailReads).toEqual([{ at: String(start) }]);
  const eventList = dialog
    .element()
    .querySelector<HTMLElement>(".overflow-y-auto")!;
  expect(getComputedStyle(eventList).contain).toBe("content");
  expect(getComputedStyle(eventList).backgroundColor).not.toBe(
    "rgba(0, 0, 0, 0)",
  );
  await snapshotToggle.click();
  await expect
    .element(dialog.getByText(/link bounced/u))
    .not.toBeInTheDocument();
  await snapshotToggle.click();
  await expect.element(dialog.getByText(/link bounced/u)).toBeVisible();
  expect(detailReads).toHaveLength(1);
  eventList.scrollTop = 160;
  expect(eventList.scrollTop).toBe(160);
  const olderPageQuery = { at: String(start), cursor: firstCursor };
  expect(reads.at(-1)).toEqual(olderPageQuery);

  latestPage = {
    at: start + 30_000,
    events: [newest, ...firstPage.slice(0, 19)],
  };
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reads.at(-1)).toEqual(olderPageQuery);
  failOlder = true;
  await vi.advanceTimersByTimeAsync(30_000);

  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect.element(dialog.getByText(/link bounced/u)).toBeVisible();
  await expect
    .element(toastRegion.getByText("2025-05-12 12:00:00", { exact: true }))
    .toBeVisible();
  expect(reads.at(-1)).toEqual(olderPageQuery);

  failOlder = false;
  olderEvents.push(archivedEvent("迟到补传事件", start - 60_000));
  await toastRegion.getByRole("button", { name: "重试" }).click();
  await expect.element(dialog.getByText(/迟到补传事件/u)).toBeVisible();
  await expect.element(dialog.getByText(/link bounced/u)).toBeVisible();
  await expect.element(dialog.getByText("第 2 页")).toBeVisible();
  await expect
    .element(dialog.getByText(/新到达的事件/u))
    .not.toBeInTheDocument();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
  expect(eventList.scrollTop).toBe(160);
  expect(reads.at(-1)).toEqual(olderPageQuery);

  await latest.click();
  await expect.element(dialog.getByText(/新到达的事件/u)).toBeVisible();
  expect(reads.at(-1)).toEqual({ at: null, cursor: null });

  latestPage = {
    at: start + 60_000,
    events: [
      archivedEvent("定时刷新后出现的事件", start + 58_000),
      ...latestPage.events.slice(0, 19),
    ],
  };
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(dialog.getByText(/定时刷新后出现的事件/u)).toBeVisible();
  expect(reads.at(-1)).toEqual({ at: null, cursor: null });

  latestPage = {
    at: start + 61_000,
    events: [
      archivedEvent("恢复可见后出现的事件", start + 59_000),
      ...latestPage.events.slice(0, 19),
    ],
  };
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await nextTick();
  await expect.element(dialog.getByText(/恢复可见后出现的事件/u)).toBeVisible();
  expect(reads.at(-1)).toEqual({ at: null, cursor: null });
});

it("does not overwrite liveRoundAt or re-fetch active main screen queries when ProbeInspector or TimelineControl retries", async ({
  onTestFinished,
}) => {
  const start = Date.UTC(2025, 4, 12, 13, 0, 0);
  vi.setSystemTime(start);
  const mainAts: number[] = [];
  const probeAts: (string | null)[] = [];
  const timelineAts: (string | null)[] = [];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/probes/ping/definition") {
        probeAts.push(url.searchParams.get("at"));
        if (probeAts.length === 1) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return Promise.resolve(
          Response.json({
            at: start,
            probeId: "ping",
            status: "active",
            revisionId: 1,
            activatedAt: 0,
            header: { name: "PingProbe", source: "n1" },
            sourceId: "n1",
            source: "probe source",
            revisions: [
              { revisionId: 1, activatedAt: 0, source: "probe source" },
            ],
          }),
        );
      }
      if (url.pathname === "/api/timeline") {
        timelineAts.push(url.searchParams.get("at"));
        return Promise.resolve(
          timelineAts.length === 1
            ? new Response(null, { status: 500 })
            : Response.json({ at: Date.now(), events: [] }),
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
          h(ProbeInspector, { probeId: "ping", name: "PingProbe" }),
          h(TimelineControl),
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

  await page.getByRole("button", { name: "PingProbe" }).click();
  const dialog = page.getByRole("dialog", { name: "PingProbe" });
  await dialog.getByRole("button", { name: "重试" }).click();
  await expect.element(dialog.getByText("probe source")).toBeVisible();

  await dialog.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "时间线" }).click();
  const timeline = page.getByRole("dialog", { name: "观察时间线" });
  await timeline.getByRole("button", { name: "重试" }).click();
  await expect.element(timeline.getByText("这个时段暂无事件。")).toBeVisible();

  expect(probeAts).toEqual([String(start), String(start)]);
  expect(timelineAts).toEqual([null, null]);
  expect(mainAts).toEqual([start]);
});

it("displays suppressedReason and alert revision attribution on alert transition events", async ({
  onTestFinished,
}) => {
  const at = Date.UTC(2025, 4, 12, 14, 0, 0);
  const event: Extract<
    TimelineEvent,
    { kind: "transitionEvent"; alertKey: string }
  > = {
    kind: "transitionEvent",
    eventId: "alert-transition-1",
    alertKey: "alerts/disk-usage.ts",
    alertId: "disk-usage",
    alertKind: "custom",
    scope: "node",
    title: "根分区水位",
    previousRevisionId: 1,
    revisionId: 2,
    subjectNodeId: "forest",
    observedAt: at,
    fromState: "ok",
    toState: "warning",
    cause: "standardChange",
    suppressedReason: "静默窗口内跳过通知",
  };
  const item: TimelineEventListItem = {
    ...event,
    eventRef: encodeTimelineEventRef(event),
  };
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/timeline") {
        return Promise.resolve(Response.json({ at, events: [item] }));
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: TimelineControl }],
  });
  await router.push(`/?at=${at}`);
  await render(TimelineControl, { global: { plugins: [router] } });

  await page.getByRole("button", { name: "时间线" }).click();
  const dialog = page.getByRole("dialog", { name: "观察时间线" });
  await expect.element(dialog.getByText("根分区水位")).toBeVisible();
  await expect
    .element(dialog.getByText("恢复正常 → 预警（告警修订）"))
    .toBeVisible();
  await expect
    .element(dialog.getByText("通知已抑制：静默窗口内跳过通知"))
    .toBeVisible();
});

it("formats winter and summer historical timestamps using each instant's own DST offset", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("America/New_York");
  const winterAt = Date.UTC(2025, 0, 15, 12, 0, 0); // EST (-05:00) -> 07:00:00
  const summerAt = Date.UTC(2025, 6, 15, 12, 0, 0); // EDT (-04:00) -> 08:00:00
  const winterBase: TimelineEvent = {
    kind: "disconnectionRecord",
    observedAt: winterAt,
    startedAt: Date.UTC(2025, 0, 15, 11, 30, 0), // EST -> 06:30:00
    recoveredAt: winterAt,
    observerId: "ny-edge",
    frozenSnapshot: { attributes: {}, metrics: [], logs: [] },
  };
  const winterEvent: TimelineEventListItem = {
    kind: "disconnectionRecord",
    observedAt: winterBase.observedAt,
    startedAt: winterBase.startedAt,
    recoveredAt: winterBase.recoveredAt,
    observerId: winterBase.observerId,
    eventRef: encodeTimelineEventRef(winterBase),
    snapshotSummary: { bytes: 42, entries: 0 },
  };
  const summerEvent: TimelineEvent = {
    kind: "caseArchived",
    observedAt: summerAt,
    caseId: "summer-case",
    title: "夏季演练",
    verdict: "正常",
    nodeIds: [],
  };
  const events: TimelineEventListItem[] = [
    { ...summerEvent, eventRef: encodeTimelineEventRef(summerEvent) },
    winterEvent,
  ];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/timeline") {
        return Promise.resolve(Response.json({ at: summerAt, events }));
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: TimelineControl }],
  });
  await router.push(`/?at=${summerAt}`);
  await render(TimelineControl, { global: { plugins: [router] } });

  const trigger = page.getByRole("button", { name: "时间线" });
  await expect
    .element(trigger.getByRole("time"))
    .toHaveTextContent("2025-07-15 08:00:00");
  await trigger.click();

  const dialog = page.getByRole("dialog", { name: "观察时间线" });
  await expect
    .element(dialog.getByLabelText("观察时刻"))
    .toHaveValue("2025-07-15T08:00");
  await expect.element(dialog.getByText("2025-07-15 08:00:00")).toBeVisible();
  await expect.element(dialog.getByText("2025-01-15 07:00:00")).toBeVisible();
  await expect
    .element(dialog.getByText("ny-edge，2025-01-15 06:30:00 起"))
    .toBeVisible();
  // Nonexistent spring-forward DST wall time (2025-03-09 02:30 in America/New_York) is rejected.
  expect(parseLocalDateTimeInput("2025-03-09T02:30")).toBeUndefined();
});
