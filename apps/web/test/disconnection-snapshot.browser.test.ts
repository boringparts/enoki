import {
  encodeTimelineEventRef,
  type TimelineEvent,
  type TimelineEventEntry,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";

import DisconnectionSnapshot from "../src/ui/DisconnectionSnapshot.vue";

import "../src/style.css";

const at = Date.UTC(2025, 4, 12, 12);
const recovery: TimelineEvent = {
  kind: "disconnectionRecord",
  observedAt: at - 10_000,
  observerId: "router",
  startedAt: at - 70_000,
  recoveredAt: at - 10_000,
  frozenSnapshot: {
    reason: "upload_timeout",
    networkEvent: { kind: "carrier", interface: "lan0", carrierUp: false },
    recent: Array.from({ length: 90 }, (_, index) => ({
      observedAt: at - 70_000 + index * 100,
      collectorId: "builtin:network",
      detail: `diagnostic sample ${index}`,
    })),
  },
};
const eventRef = encodeTimelineEventRef(recovery);
const detail: TimelineEventEntry = { ...recovery, eventRef };

it("fetches a frozen snapshot only when expanded, retries failures, and caps the scrollable body", async ({
  onTestFinished,
}) => {
  const requests: { at: string | null }[] = [];
  let failNext = true;
  let firstRequest:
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
      if (url.pathname !== `/api/timeline/${eventRef}`)
        return originalFetch(input, init);
      requests.push({ at: url.searchParams.get("at") });
      if (failNext) {
        failNext = false;
        firstRequest = Promise.withResolvers<Response>();
        return firstRequest.promise;
      }
      return Promise.resolve(
        Response.json({
          at: Number(url.searchParams.get("at")),
          eventRef,
          event: detail,
        }),
      );
    });
  onTestFinished(() => {
    transport.mockRestore();
  });

  await render(DisconnectionSnapshot, {
    props: {
      eventRef,
      at,
      snapshotSummary: { bytes: 2048, entries: 90 },
    },
  });

  const toggle = page.getByRole("button", { name: /冻存快照/u });
  expect(requests).toHaveLength(0);
  expect(document.querySelector("[data-disconnection-snapshot]")).toBeNull();

  await toggle.click();
  await expect.element(page.getByText("正在加载冻存快照…")).toBeVisible();
  firstRequest!.resolve(new Response(null, { status: 500 }));
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "重试" }))
    .toBeVisible();
  expect(requests).toEqual([{ at: String(at) }]);

  await page.getByRole("button", { name: "重试" }).click();
  const snapshot = page.getByText(/diagnostic sample 89/u);
  await expect.element(snapshot).toBeVisible();
  expect(requests).toEqual([{ at: String(at) }, { at: String(at) }]);
  const pre = document.querySelector<HTMLElement>(
    "[data-disconnection-snapshot]",
  )!;
  expect(pre.clientHeight).toBeGreaterThan(0);
  expect(pre.clientHeight).toBeLessThanOrEqual(320);
  expect(pre.scrollHeight).toBeGreaterThan(pre.clientHeight);
  expect(getComputedStyle(pre).overflowY).toBe("auto");

  await toggle.click();
  await expect.element(snapshot).not.toBeInTheDocument();
  await toggle.click();
  await expect.element(snapshot).toBeVisible();
  // Collapsing unmounts the snapshot and reopening reuses the cached detail.
  expect(requests).toHaveLength(2);
});
