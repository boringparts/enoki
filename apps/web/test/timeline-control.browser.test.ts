import {
  encodeTimelineEventRef,
  type TimelineEvent,
  type TimelineEventEntry,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import TimelineControl from "../src/TimelineControl.vue";

it("applies a UTC observation time, jumps to an event and returns to live", async ({
  onTestFinished,
}) => {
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
  const liveAt = Date.UTC(2025, 4, 12, 12);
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
  onTestFinished(() => timeline.mockRestore());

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
