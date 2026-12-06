import {
  lensUnits,
  type CheckResultsCollection,
  type LensBlockOutcome,
  type LensDefinitionResponse,
  type LensResultResponse,
  type LensResultsCollection,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/state/api.ts";
import { clearToasts } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";
import GlobalView from "../src/views/GlobalView.vue";
import NodeDirectoryView from "../src/views/NodeDirectoryView.vue";
import NodeView from "../src/views/NodeView.vue";
import TopologyView from "../src/views/TopologyView.vue";
import {
  directoryWithStatus,
  networkSurface,
  topologyWithStatus,
} from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

it("formats UnitFormat columns in tables with automatic right alignment, tabular numerals, true zero, stale grayscale, and exposed source trigger", async () => {
  await page.viewport(1280, 900);
  const at = Date.UTC(2025, 0, 1, 12, 0);
  const tableOutcomes: LensBlockOutcome[] = [
    {
      status: "available",
      lensId: "unit-metrics-table",
      blockId: '["lenses/unit-metrics-table.ts",null,"unit-metrics"]',
      scope: "global",
      kind: "table",
      title: "量纲指标表",
      block: {
        kind: "table",
        lensId: "unit-metrics-table",
        blockId: '["lenses/unit-metrics-table.ts",null,"unit-metrics"]',
        title: "量纲指标表",
        stale: true,
        columns: [
          { key: "service", label: "服务" },
          {
            key: "qps",
            label: "吞吐",
            unit: lensUnits.custom({ suffix: "req/s" }),
          },
          { key: "traffic", label: "流量", unit: lensUnits.bytes },
          { key: "uptime", label: "时长", unit: lensUnits.duration },
          { key: "packets", label: "报文" },
          { key: "loss", label: "丢包", unit: lensUnits.percent },
          { key: "received", label: "接收", unit: lensUnits.bytesPerSec },
          { key: "link", label: "带宽", unit: lensUnits.bitsPerSec },
          { key: "recorded", label: "记录时间", unit: lensUnits.timestamp },
          { key: "expiry", label: "截止时间", unit: lensUnits.countdown },
          { key: "temperature", label: "温度", unit: lensUnits.celsius },
          { key: "power", label: "功率", unit: lensUnits.watts },
          { key: "voltage", label: "电压", unit: lensUnits.volts },
          { key: "backupVoltage", label: "备用电压", unit: lensUnits.volts },
        ],
        rows: [
          {
            service: "edge-zero",
            qps: 0,
            traffic: 0,
            uptime: 0,
            packets: 0,
            loss: 0,
            received: null,
            link: null,
            recorded: Date.UTC(2025, 0, 1),
            expiry: null,
            temperature: null,
            power: null,
            voltage: null,
            backupVoltage: null,
          },
          {
            service: "edge-busy",
            qps: 12.345,
            traffic: 1536,
            uptime: 90_000,
            packets: 12,
            loss: 2.5,
            received: 2048,
            link: 2_500_000,
            recorded: at,
            expiry: at + 12_000_000,
            temperature: 23.5,
            power: 1250,
            voltage: 12,
            backupVoltage: null,
          },
        ],
      },
      inputs: [],
    },
    {
      status: "available",
      lensId: "empty-table",
      blockId: '["lenses/empty-table.ts",null,"empty-table"]',
      scope: "global",
      kind: "table",
      title: "空记录表",
      block: {
        kind: "table",
        lensId: "empty-table",
        blockId: '["lenses/empty-table.ts",null,"empty-table"]',
        title: "空记录表",
        stale: false,
        columns: [
          { key: "node", label: "节点" },
          { key: "bytes", label: "字节", unit: lensUnits.bytes },
        ],
        rows: [],
      },
      inputs: [],
    },
  ];

  const lensDef: LensDefinitionResponse = {
    versionScope: "current",
    lensId: "unit-metrics-table",
    path: "lenses/unit-metrics-table.ts",
    scope: "global",
    kind: "table",
    id: "unit-metrics-table",
    title: "量纲指标表",
    hash: "a".repeat(64),
    source: "// unit-metrics-table source",
  };

  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/check-results?at=${at}&include=recent%2Cavailability`]: {
      at,
      items: [],
    } satisfies CheckResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items: tableOutcomes,
    } satisfies LensResultsCollection,
    "/api/lenses/unit-metrics-table": lensDef,
  });

  const table = page.getByRole("table", { name: "量纲指标表" });
  await expect.element(table).toBeVisible();

  for (const name of ["吞吐", "报文", "丢包", "备用电压"]) {
    const header = table
      .getByRole("columnheader", { name, exact: true })
      .element();
    expect(getComputedStyle(header).textAlign).toBe("right");
  }
  const serviceHeader = table
    .getByRole("columnheader", { name: "服务" })
    .element();
  expect(getComputedStyle(serviceHeader).textAlign).toBe("left");

  const zeroRow = table.getByRole("row").filter({ hasText: "edge-zero" });
  await expect
    .element(zeroRow.getByRole("cell", { name: "0 req/s", exact: true }))
    .toBeVisible();
  await expect
    .element(zeroRow.getByRole("cell", { name: "0 B", exact: true }))
    .toBeVisible();
  await expect
    .element(zeroRow.getByRole("cell", { name: "0 秒", exact: true }))
    .toBeVisible();
  await expect
    .element(zeroRow.getByRole("cell", { name: "0", exact: true }))
    .toBeVisible();
  await expect
    .element(zeroRow.getByRole("cell", { name: "2025年1月1日", exact: true }))
    .toBeVisible();
  await expect
    .element(zeroRow.getByRole("cell", { name: "0%", exact: true }))
    .toBeVisible();

  const busyRow = table.getByRole("row").filter({ hasText: "edge-busy" });
  const trafficCell = busyRow.getByRole("cell", {
    name: "1.5 KiB",
    exact: true,
  });
  await expect.element(trafficCell).toBeVisible();
  const trafficCellStyle = getComputedStyle(trafficCell.element());
  expect(trafficCellStyle.textAlign).toBe("right");
  expect(trafficCellStyle.fontVariantNumeric).toContain("tabular-nums");

  await expect
    .element(busyRow.getByRole("cell", { name: "12.35 req/s", exact: true }))
    .toBeVisible();
  await expect
    .element(busyRow.getByRole("cell", { name: "1 分钟 30 秒", exact: true }))
    .toBeVisible();
  for (const name of [
    "12",
    "2.5%",
    "2 KiB/s",
    "2.5 Mbit/s",
    "2025年1月1日 12:00 UTC",
    "23.5 °C",
    "1.25 kW",
    "12 V",
    "—",
  ]) {
    await expect
      .element(busyRow.getByRole("cell", { name, exact: true }))
      .toBeVisible();
  }
  for (const name of ["12", "—"]) {
    const cell = busyRow.getByRole("cell", { name, exact: true }).element();
    const style = getComputedStyle(cell);
    expect(style.textAlign).toBe("right");
    expect(style.fontVariantNumeric).toContain("tabular-nums");
  }
  const discreteCell = busyRow
    .getByRole("cell", { name: "edge-busy" })
    .element();
  expect(getComputedStyle(discreteCell).textAlign).toBe("left");
  const deadline = busyRow.getByRole("cell", {
    name: "剩余 3 小时 20 分钟",
    exact: true,
  });
  await expect
    .element(deadline)
    .toHaveAttribute("title", "2025-01-01 15:20:00 UTC");
  const card = table.element().closest("[data-block-id]")!;
  expect(card.querySelector("[data-block-overlay]")).toBeNull();
  expect(card.textContent).not.toContain("数据不足");

  // Stale table exposes badge in header and applies low-saturation grayscale to content area.
  const staleBadge = page.getByText("数据过期", { exact: true });
  await expect.element(staleBadge).toBeVisible();
  const staleContentFilter = getComputedStyle(
    table.element().closest("[data-block-content]")!,
  ).filter;
  expect(staleContentFilter).not.toBe("none");

  // Empty legitimate table renders headers and "暂无记录" without frosted overlay.
  const emptyTable = page.getByRole("table", { name: "空记录表" });
  await expect.element(emptyTable.getByText("暂无记录")).toBeVisible();
  await expect
    .element(emptyTable.getByRole("columnheader", { name: "字节" }))
    .toBeVisible();
  expect(
    emptyTable
      .element()
      .closest("[data-block-id]")!
      .querySelector("[data-block-overlay]"),
  ).toBeNull();

  // Exposed title opens lens inspector modal.
  await page.getByRole("button", { name: "量纲指标表", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "量纲指标表" });
  await expect
    .element(dialog.getByText("// unit-metrics-table source"))
    .toBeVisible();
});

it("shows partial table rows without column definitions and aligns values by key", async () => {
  const at = Date.UTC(2025, 0, 1, 13, 0);

  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/check-results?at=${at}&include=recent%2Cavailability`]: {
      at,
      items: [],
    } satisfies CheckResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items: [
        {
          status: "insufficient",
          lensId: "partial-rows",
          blockId: '["lenses/partial-rows.ts",null,"partial-rows"]',
          scope: "global",
          kind: "table",
          title: "无列名的部分表格",
          partial: {
            rows: [
              { proxy: "edge", n: 0 },
              { active: false, n: 8, proxy: "relay" },
            ],
          },
          inputs: [],
        },
      ],
    } satisfies LensResultsCollection,
  });

  const table = page.getByRole("table", { name: "无列名的部分表格" });
  await expect.element(table.getByRole("cell", { name: "edge" })).toBeVisible();
  const rows = table
    .element()
    .querySelectorAll<HTMLTableRowElement>("tbody tr");
  expect(
    [...rows].map((row) =>
      [...row.cells].map((cell) => cell.textContent?.trim()),
    ),
  ).toEqual([
    ["edge", "0", "—"],
    ["relay", "8", "false"],
  ]);
  expect(
    table.element().querySelector("thead")?.textContent?.trim() ?? "",
  ).toBe("");
  await expect
    .element(page.getByText("数据不足", { exact: true }))
    .toBeVisible();
});

it("keeps table headers, alignment, and row spacing when a frosted table recovers", async ({
  onTestFinished,
}) => {
  await page.viewport(390, 900);
  const at = Date.UTC(2025, 0, 1, 13, 0);
  const failedTableBlockId = '["lenses/failed-table.ts",null,"failed-table"]';
  const failedSeriesBlockId =
    '["lenses/failed-series.ts",null,"failed-series"]';
  const insuffTableId = '["lenses/insuff-table.ts",null,"insuff-table"]';
  const partialTableId = '["lenses/partial-table.ts",null,"partial-table"]';
  const columns = [
    { key: "node", label: "节点" },
    { key: "rate", label: "速率", unit: lensUnits.bitsPerSec },
    { key: "exit", label: "出口" },
  ];
  const longExit = "edgegateway".repeat(6);

  const items: LensBlockOutcome[] = [
    {
      status: "insufficient",
      lensId: "insuff-table",
      blockId: insuffTableId,
      scope: "global",
      kind: "table",
      title: "缺数空表",
      stale: false,
      partial: { columns, rows: [{ node: null, rate: null, exit: null }] },
      inputs: [],
    },
    {
      status: "insufficient",
      lensId: "partial-table",
      blockId: partialTableId,
      scope: "global",
      kind: "table",
      title: "部分可用表格",
      stale: false,
      partial: {
        columns: [
          { key: "node", label: "节点" },
          { key: "bytes", label: "流量", unit: lensUnits.bytes },
        ],
        rows: [{ node: "nas-01", bytes: 2048 }],
      },
      inputs: [],
    },
    {
      status: "failed",
      lensId: "failed-table",
      blockId: failedTableBlockId,
      scope: "global",
      kind: "table",
      title: "故障表格",
      errorCode: "lens_evaluation_failed",
      error: "boom",
    },
    {
      status: "failed",
      lensId: "failed-series",
      blockId: failedSeriesBlockId,
      scope: "global",
      kind: "series",
      title: "故障时序图",
      errorCode: "lens_evaluation_failed",
      error: "series boom",
    },
  ];

  let tableRetryAttempt = 0;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/check-results") {
        return Promise.resolve(
          Response.json({ at, items: [] } satisfies CheckResultsCollection),
        );
      }
      if (url.pathname === "/api/lens-results") {
        return Promise.resolve(
          Response.json({
            at,
            scope: "global",
            versionScope: "current",
            items,
          } satisfies LensResultsCollection),
        );
      }
      if (url.pathname === "/api/lenses/insuff-table") {
        return Promise.resolve(
          Response.json({
            versionScope: "current",
            lensId: "insuff-table",
            path: "lenses/insuff-table.ts",
            scope: "global",
            kind: "table",
            id: "insuff-table",
            title: "缺数空表",
            hash: "b".repeat(64),
            source: "// insuff-table source",
          } satisfies LensDefinitionResponse),
        );
      }
      if (url.pathname === "/api/lenses/failed-table/result") {
        tableRetryAttempt += 1;
        if (tableRetryAttempt <= 2) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return Promise.resolve(
          Response.json({
            at,
            versionScope: "current",
            item: {
              status: "available",
              lensId: "failed-table",
              blockId: failedTableBlockId,
              scope: "global",
              kind: "table",
              title: "故障表格",
              block: {
                kind: "table",
                lensId: "failed-table",
                blockId: failedTableBlockId,
                title: "故障表格",
                stale: false,
                columns,
                rows: [
                  { node: "recovered-host", rate: 2_500_000, exit: longExit },
                ],
              },
              inputs: [],
            },
          } satisfies LensResultResponse),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    transport.mockRestore();
    lockSession();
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
  await router.push(`/?at=${at}`);
  await render(Harness, { global: { plugins: [router] } });

  await expect.element(page.getByText("缺数空表")).toBeVisible();

  // Whole-insufficient table shows column headers + 3 placeholder row slots under frosted gray overlay.
  const insuffCard = page.elementLocator(
    document.querySelector(`[data-block-id='${insuffTableId}']`)!,
  );
  await expect.element(insuffCard).toBeVisible();
  const insuffUnderlayRows = insuffCard
    .element()
    .querySelectorAll<HTMLTableRowElement>("tbody tr");
  expect(insuffUnderlayRows).toHaveLength(3);
  const insuffHeaders = [...insuffCard.element().querySelectorAll("th")];
  expect(insuffHeaders.map((header) => header.textContent?.trim())).toEqual([
    "节点",
    "速率",
    "出口",
  ]);
  expect(insuffCard.element().querySelector("tbody")?.textContent?.trim()).toBe(
    "",
  );
  const insuffOverlay = insuffCard
    .element()
    .querySelector<HTMLElement>("[data-block-overlay]")!;
  expect(insuffOverlay.textContent?.trim()).toBe("数据不足");
  const insuffStyle = getComputedStyle(insuffOverlay);
  expect(insuffStyle.backdropFilter).toContain("blur");
  // Exposed title remains clickable outside the frosted overlay.
  await insuffCard.getByRole("button", { name: "缺数空表" }).click();
  const lensDialog = page.getByRole("dialog", { name: "缺数空表" });
  await expect
    .element(lensDialog.getByText("// insuff-table source"))
    .toBeVisible();
  await lensDialog.getByRole("button", { name: "关闭" }).click();

  // Partial table renders available rows without frosted overlay and shows header badge.
  const partialCard = page.elementLocator(
    document.querySelector(`[data-block-id='${partialTableId}']`)!,
  );
  await expect.element(partialCard.getByText("2 KiB")).toBeVisible();
  await expect.element(partialCard.getByText("数据不足")).toBeVisible();
  expect(
    partialCard.element().querySelector("[data-block-overlay]"),
  ).toBeNull();

  // A failed series card shows an inline failure message and retry.
  const failedSeriesCard = page.getByRole("figure", { name: "故障时序图" });
  await expect.element(failedSeriesCard.getByText("计算失败")).toBeVisible();
  const seriesOverlay = failedSeriesCard
    .element()
    .querySelector<HTMLElement>("[data-block-overlay]")!;
  expect(getComputedStyle(seriesOverlay).backdropFilter).toContain("blur");

  // Failed table shows rose overlay with "计算失败" and retry button; retry HTTP errors emit deduplicated transient toast.
  const failedTableCard = page.elementLocator(
    document.querySelector(`[data-block-id='${failedTableBlockId}']`)!,
  );
  await expect.element(failedTableCard.getByText("计算失败")).toBeVisible();
  const genericTable = failedTableCard.element().querySelector("table")!;
  expect(genericTable.tHead?.rows[0]?.cells).toHaveLength(3);
  expect(genericTable.tHead?.textContent?.trim()).toBe("");
  expect(genericTable.tBodies[0]?.rows).toHaveLength(3);
  const failedOverlay = failedTableCard
    .element()
    .querySelector<HTMLElement>("[data-block-overlay]")!;
  expect(getComputedStyle(failedOverlay).backgroundImage).not.toBe(
    insuffStyle.backgroundImage,
  );
  for (const overlay of [insuffOverlay, failedOverlay]) {
    const card = overlay.closest("[data-block-id]")!;
    const bounds = card.getBoundingClientRect();
    const header = card.querySelector("header")!.getBoundingClientRect();
    const cover = overlay.getBoundingClientRect();
    expect(cover.top).toBeCloseTo(header.bottom, 0);
    expect(cover.bottom).toBeCloseTo(bounds.bottom - 1, 0);
    expect(cover.left).toBeCloseTo(bounds.left + 1, 0);
    expect(cover.right).toBeCloseTo(bounds.right - 1, 0);
  }
  const retryButton = failedTableCard.getByRole("button", { name: "重试" });
  const toastRegion = page.getByRole("region", { name: "通知" });

  await retryButton.click();
  await expect.element(toastRegion.getByRole("listitem")).toBeVisible();
  expect(toastRegion.getByRole("listitem").elements()).toHaveLength(1);

  // Second consecutive failure updates the same transient toast in place without stacking.
  await retryButton.click();
  await expect.element(toastRegion.getByText(/已连续失败 2 次/u)).toBeVisible();
  expect(toastRegion.getByRole("listitem").elements()).toHaveLength(1);

  // Compare single-line row spacing with room for the longest reading.
  await page.viewport(900, 900);
  await retryButton.click();
  const recoveredTable = page.getByRole("table", { name: "故障表格" });
  await expect
    .element(recoveredTable.getByText("recovered-host"))
    .toBeVisible();
  await expect.element(recoveredTable.getByText("2.5 Mbit/s")).toBeVisible();
  const recovered = recoveredTable.element() as HTMLTableElement;
  const recoveredHeaders = [...recovered.tHead!.rows[0]!.cells];
  const recoveredRow = recovered.tBodies[0]!.rows[0]!;
  expect(recoveredHeaders.map((header) => header.textContent?.trim())).toEqual([
    "节点",
    "速率",
    "出口",
  ]);
  expect(getComputedStyle(insuffHeaders[1]!).textAlign).toBe("right");
  expect(getComputedStyle(recoveredHeaders[1]!).textAlign).toBe("right");
  for (const row of insuffUnderlayRows) {
    expect(
      Math.abs(
        row.getBoundingClientRect().height -
          recoveredRow.getBoundingClientRect().height,
      ),
    ).toBeLessThanOrEqual(1);
    expect(getComputedStyle(row.cells[1]!).textAlign).toBe("right");
  }
  expect(getComputedStyle(recoveredRow.cells[1]!).textAlign).toBe("right");
  expect(recoveredRow.cells[2]!.textContent?.trim()).toBe(longExit);
  expect(recoveredHeaders[2]!.getBoundingClientRect().width).toBeGreaterThan(
    insuffHeaders[2]!.getBoundingClientRect().width,
  );
  await page.viewport(390, 900);
  const scroller = recovered.parentElement!;
  expect(["auto", "scroll"]).toContain(getComputedStyle(scroller).overflowX);
  expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);
  await expect
    .element(failedTableCard.getByText("计算失败"))
    .not.toBeInTheDocument();
  expect(
    recoveredTable
      .element()
      .closest("[data-block-id]")!
      .getAttribute("data-block-id"),
  ).toBe(failedTableBlockId);
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
});

it("renders scalar block states and exposes block source while node card metrics retry in place", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 900);
  const at = Date.UTC(2025, 0, 1, 14, 0);
  const items: LensBlockOutcome[] = [
    {
      status: "available",
      lensId: "duration-meter",
      blockId: '["lenses/duration-meter.ts",null,"duration-meter"]',
      scope: "global",
      kind: "meter",
      title: "窗口时长计量",
      block: {
        kind: "meter",
        lensId: "duration-meter",
        blockId: '["lenses/duration-meter.ts",null,"duration-meter"]',
        title: "窗口时长计量",
        current: 90_000,
        max: 3_600_000,
        ratio: 0.025,
        unit: lensUnits.duration,
        stale: true,
      },
      inputs: [],
    },
    {
      status: "insufficient",
      lensId: "billing-meter",
      blockId: '["lenses/billing-meter.ts",null,"billing-meter"]',
      scope: "global",
      kind: "meter",
      title: "缺数计量槽",
      stale: false,
      partial: { max: 1024, unit: lensUnits.bytes },
      inputs: [],
    },
    {
      status: "failed",
      lensId: "broken-meter",
      blockId: '["lenses/broken-meter.ts",null,"broken-meter"]',
      scope: "global",
      kind: "meter",
      title: "失败计量条",
      errorCode: "lens_evaluation_failed",
      error: "meter boom",
    },
    {
      status: "insufficient",
      lensId: "empty-stat",
      blockId: '["lenses/empty-stat.ts",null,"empty-stat"]',
      scope: "global",
      kind: "stat",
      title: "缺数单值槽",
      stale: false,
      inputs: [],
    },
    {
      status: "failed",
      lensId: "broken-stat",
      blockId: '["lenses/broken-stat.ts",null,"broken-stat"]',
      scope: "global",
      kind: "stat",
      title: "失败单值卡",
      errorCode: "lens_evaluation_failed",
      error: "stat boom",
    },
  ];

  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/check-results?at=${at}&include=recent%2Cavailability`]: {
      at,
      items: [],
    } satisfies CheckResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items,
    } satisfies LensResultsCollection,
    "/api/lenses/billing-meter": {
      versionScope: "current",
      lensId: "billing-meter",
      path: "lenses/billing-meter.ts",
      scope: "global",
      kind: "meter",
      id: "billing-meter",
      title: "缺数计量槽",
      hash: "c".repeat(64),
      source: "// billing-meter source",
    } satisfies LensDefinitionResponse,
    "/api/lenses/broken-stat": {
      versionScope: "current",
      lensId: "broken-stat",
      path: "lenses/broken-stat.ts",
      scope: "global",
      kind: "stat",
      id: "broken-stat",
      title: "失败单值卡",
      hash: "d".repeat(64),
      source: "// broken-stat source",
    } satisfies LensDefinitionResponse,
    [`/api/lenses/broken-meter/result?at=${at}`]: {
      at,
      versionScope: "current",
      item: {
        status: "insufficient",
        lensId: "broken-meter",
        blockId: '["lenses/broken-meter.ts",null,"broken-meter"]',
        scope: "global",
        kind: "meter",
        title: "失败计量条",
        stale: false,
        partial: { current: 0, max: 1024, ratio: 0, unit: lensUnits.bytes },
        inputs: [],
      },
    } satisfies LensResultResponse,
  });

  // Stale meter keeps its progressbar and formatted duration while desaturating its content.
  const durationBar = page.getByRole("progressbar", { name: "窗口时长计量" });
  await expect.element(durationBar).toBeVisible();
  await expect.element(page.getByText(/1 分钟 30 秒 \/ 1 小时/u)).toBeVisible();
  const durationItem = page
    .getByRole("listitem")
    .filter({ hasText: "窗口时长计量" });
  await expect.element(durationItem.getByText("数据过期")).toBeVisible();
  const durationContent = durationBar
    .element()
    .closest("[data-block-content]")!;
  expect(getComputedStyle(durationContent).filter).not.toBe("none");

  // Whole-insufficient meter and stat render frosted gray overlays while keeping titles clickable.
  const insuffMeterItem = page
    .getByRole("listitem")
    .filter({ hasText: "缺数计量槽" });
  await expect.element(insuffMeterItem.getByText("数据不足")).toBeVisible();
  const insuffMeterOverlay = insuffMeterItem
    .element()
    .querySelector<HTMLElement>("[data-block-overlay]")!;
  expect(getComputedStyle(insuffMeterOverlay).backdropFilter).toContain("blur");
  await insuffMeterItem.getByRole("button", { name: "缺数计量槽" }).click();
  await expect
    .element(
      page
        .getByRole("dialog", { name: "缺数计量槽" })
        .getByText("// billing-meter source"),
    )
    .toBeVisible();
  await page
    .getByRole("dialog", { name: "缺数计量槽" })
    .getByRole("button", { name: "关闭" })
    .click();

  const insuffStatItem = page
    .getByRole("listitem")
    .filter({ hasText: "缺数单值槽" });
  await expect.element(insuffStatItem.getByText("数据不足")).toBeVisible();
  const insuffStatOverlay = insuffStatItem
    .element()
    .querySelector<HTMLElement>("[data-block-overlay]")!;
  expect(getComputedStyle(insuffStatOverlay).backdropFilter).toContain("blur");
  const statBounds = insuffStatItem.element().getBoundingClientRect();
  const statHeaderBounds = insuffStatItem
    .element()
    .querySelector("header")!
    .getBoundingClientRect();
  const statOverlayBounds = insuffStatOverlay.getBoundingClientRect();
  expect(statBounds.height).toBeCloseTo(
    durationItem.element().getBoundingClientRect().height,
    0,
  );
  expect(statOverlayBounds.top).toBeCloseTo(statHeaderBounds.bottom, 0);
  expect(statOverlayBounds.bottom).toBeCloseTo(statBounds.bottom - 1, 0);
  expect(statOverlayBounds.left).toBeCloseTo(statBounds.left + 1, 0);
  expect(statOverlayBounds.right).toBeCloseTo(statBounds.right - 1, 0);
  expect(statOverlayBounds.height).toBeGreaterThan(
    insuffStatItem
      .element()
      .querySelector("[data-block-content]")!
      .getBoundingClientRect().height,
  );
  expect(getComputedStyle(insuffStatOverlay).backgroundImage).toContain(
    "linear-gradient",
  );

  // Failed meter and stat render centered "计算失败" + retry and keep exposed title clickable.
  const failedMeterItem = page
    .getByRole("listitem")
    .filter({ hasText: "失败计量条" });
  await expect.element(failedMeterItem.getByText("计算失败")).toBeVisible();
  const failedMeterOverlay = failedMeterItem
    .element()
    .querySelector<HTMLElement>("[data-block-overlay]")!;
  const failedBackground = getComputedStyle(failedMeterOverlay).backgroundImage;
  expect(failedBackground).toContain("linear-gradient");
  expect(failedBackground).not.toBe(
    getComputedStyle(insuffStatOverlay).backgroundImage,
  );
  const meterContent = failedMeterItem
    .element()
    .querySelector("[data-block-content]")!;
  const emptyMeterHeight = meterContent.getBoundingClientRect().height;
  await expect
    .element(failedMeterItem.getByRole("progressbar"))
    .not.toBeInTheDocument();
  await failedMeterItem.getByRole("button", { name: "重试" }).click();
  await expect
    .element(failedMeterItem.getByRole("progressbar"))
    .toHaveAttribute("aria-valuenow", "0");
  await expect.element(failedMeterItem.getByText("0 B / 1 KiB")).toBeVisible();
  await expect.element(failedMeterItem.getByText("数据不足")).toBeVisible();
  expect(
    failedMeterItem.element().querySelector("[data-block-overlay]"),
  ).toBeNull();
  expect(meterContent.getBoundingClientRect().height).toBeCloseTo(
    emptyMeterHeight,
    0,
  );

  const failedStatItem = page
    .getByRole("listitem")
    .filter({ hasText: "失败单值卡" });
  await expect.element(failedStatItem.getByText("计算失败")).toBeVisible();
  await failedStatItem.getByRole("button", { name: "失败单值卡" }).click();
  await expect
    .element(
      page
        .getByRole("dialog", { name: "失败单值卡" })
        .getByText("// broken-stat source"),
    )
    .toBeVisible();
  await page
    .getByRole("dialog", { name: "失败单值卡" })
    .getByRole("button", { name: "关闭" })
    .click();

  // Scalar node cards show their own insufficient and failed metrics and retries them in place.
  const surface = networkSurface();
  const directory = directoryWithStatus(surface);
  const directoryNode = directory.nodes[0]!;
  let directoryRetryCount = 0;
  const originalFetch = window.fetch.bind(window);
  const directoryTransport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/nodes") {
        return Promise.resolve(
          Response.json({ at: surface.at, nodes: [directoryNode] }),
        );
      }
      if (url.pathname === "/api/lens-results") {
        return Promise.resolve(
          Response.json({
            at: surface.at,
            scope: "node",
            versionScope: "current",
            items: [
              {
                status: "insufficient",
                lensId: "disk",
                blockId: `disk:${directoryNode.nodeId}`,
                scope: "node",
                nodeId: directoryNode.nodeId,
                kind: "meter",
                title: "根分区",
                stale: false,
                inputs: [],
              },
              {
                status: "failed",
                lensId: "load",
                blockId: `load:${directoryNode.nodeId}`,
                scope: "node",
                nodeId: directoryNode.nodeId,
                kind: "stat",
                title: "负载",
                errorCode: "lens_evaluation_failed",
                error: "timeout",
              },
            ],
          } satisfies LensResultsCollection),
        );
      }
      if (url.pathname === "/api/lenses/load/result") {
        directoryRetryCount += 1;
        if (directoryRetryCount === 1) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return Promise.resolve(
          Response.json({
            at: surface.at,
            versionScope: "current",
            item: {
              status: "available",
              lensId: "load",
              blockId: `load:${directoryNode.nodeId}`,
              scope: "node",
              nodeId: directoryNode.nodeId,
              kind: "stat",
              title: "负载",
              block: {
                kind: "stat",
                lensId: "load",
                blockId: `load:${directoryNode.nodeId}`,
                title: "负载",
                value: "0.31",
                stale: false,
              },
              inputs: [],
            },
          } satisfies LensResultResponse),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    directoryTransport.mockRestore();
    lockSession();
  });

  const NodeDirectoryHarness = defineComponent({
    setup() {
      return () => h("div", [h(NodeDirectoryView), h(ToastHost)]);
    },
  });
  const directoryRouter = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/nodes", component: NodeDirectoryHarness },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await directoryRouter.push("/nodes");
  await render(NodeDirectoryHarness, {
    global: { plugins: [directoryRouter] },
  });

  const directoryCard = page.getByRole("article", {
    name: directoryNode.title,
  });
  await expect.element(directoryCard.getByText("数据不足")).toBeVisible();
  await expect.element(directoryCard.getByText("计算失败")).toBeVisible();

  const directoryRetry = directoryCard.getByRole("button", { name: "重试" });
  const directoryToast = page.getByRole("region", { name: "通知" });
  await directoryRetry.click();
  await expect.element(directoryToast.getByRole("listitem")).toBeVisible();
  await directoryRetry.click();
  await expect.element(directoryCard.getByText("0.31")).toBeVisible();
  await expect
    .element(directoryToast.getByRole("listitem"))
    .not.toBeInTheDocument();
});

it.each(["node overview", "topology drawer"])(
  "fits frosted scalar states and retries at the same observation time in the narrow %s",
  async (view) => {
    await page.viewport(390, 900);
    const surface = networkSurface();
    const at = surface.at;
    const { nodeId, href, ...node } = surface.nodes.find(
      (item) => item.nodeId === "west-0",
    )!;
    const failed = {
      status: "failed",
      lensId: "load",
      blockId: `load:${nodeId}`,
      scope: "node",
      nodeId,
      kind: "stat",
      title: "负载",
      errorCode: "lens_evaluation_failed",
      error: "timeout",
    } satisfies LensBlockOutcome;
    const missing = {
      status: "insufficient",
      lensId: "relay-expiry",
      blockId: `relay-expiry:${nodeId}`,
      scope: "node",
      nodeId,
      kind: "stat",
      title: "中继证书到期",
      stale: false,
      inputs: [],
    } satisfies LensBlockOutcome;
    const inDrawer = view === "topology drawer";
    await renderSurfaceView(
      inDrawer
        ? TopologyView
        : defineComponent({ setup: () => () => h(NodeView, { nodeId }) }),
      `${inDrawer ? "/topology" : href}?at=${at}`,
      {
        [`/api/topology?at=${at}&include=status%2CcheckLinks`]:
          topologyWithStatus(surface),
        [`/api/lens-results?scope=node&at=${at}&kinds=meter%2Cstat`]: {
          at,
          scope: "node",
          versionScope: "current",
          items: [],
        } satisfies LensResultsCollection,
        [`/api${href}?at=${at}`]: {
          ...node,
          nodeId,
          href,
          at,
          checks: [],
          lensOutcomes: [missing, failed],
        },
        [`/api/lenses/load/result?at=${at}&node=${nodeId}`]: {
          at,
          versionScope: "current",
          item: {
            status: "available",
            lensId: failed.lensId,
            blockId: failed.blockId,
            scope: "node",
            nodeId,
            kind: "stat",
            title: failed.title,
            block: {
              kind: "stat",
              lensId: failed.lensId,
              blockId: failed.blockId,
              title: failed.title,
              value: 0,
              stale: false,
            },
            inputs: [],
          },
        } satisfies LensResultResponse,
      },
    );
    if (inDrawer) {
      await page.getByRole("link", { name: node.title, exact: true }).click();
    }

    const region = inDrawer
      ? page.getByRole("dialog", { name: node.title })
      : page;
    const cards = region.getByRole("listitem");
    for (const [title, message] of [
      [missing.title, "数据不足"],
      [failed.title, "计算失败"],
    ] as const) {
      const card = cards.filter({ hasText: title });
      const label = card.getByText(message, { exact: true });
      await expect.element(label).toBeVisible();
      const cardBounds = card.element().getBoundingClientRect();
      const titleBounds = card
        .element()
        .querySelector("header")!
        .getBoundingClientRect();
      const overlay = label.element().closest("[data-block-overlay]")!;
      const bounds = overlay.getBoundingClientRect();
      expect(bounds.top).toBeCloseTo(titleBounds.bottom, 0);
      expect(bounds.bottom).toBeCloseTo(cardBounds.bottom - 1, 0);
      expect(bounds.width).toBeCloseTo(cardBounds.width - 2, 0);
      expect(cardBounds.right).toBeLessThanOrEqual(390);
    }

    const failedCard = cards.filter({ hasText: failed.title });
    const emptyHeight = failedCard.element().getBoundingClientRect().height;
    await failedCard.getByRole("button", { name: "重试" }).click();
    await expect
      .element(failedCard.getByText("0", { exact: true }))
      .toBeVisible();
    await expect
      .element(failedCard.getByText("计算失败"))
      .not.toBeInTheDocument();
    expect(failedCard.element().getBoundingClientRect().height).toBeCloseTo(
      emptyHeight,
      0,
    );
  },
);

it("keeps non-available compact outcomes on topology micro-tiles with concise insufficient and failed labels", async () => {
  await page.viewport(1100, 820);
  const topology = topologyWithStatus(networkSurface());
  const at = topology.at;

  await renderSurfaceView(TopologyView, `/topology?at=${at}`, {
    [`/api/topology?at=${at}&include=status%2CcheckLinks`]: topology,
    [`/api/lens-results?scope=node&at=${at}&kinds=meter%2Cstat`]: {
      at,
      scope: "node",
      versionScope: "current",
      items: [
        {
          status: "insufficient",
          lensId: "disk",
          blockId: "disk:west-0",
          scope: "node",
          nodeId: "west-0",
          kind: "meter",
          title: "根分区",
          stale: false,
          inputs: [],
        },
        {
          status: "failed",
          lensId: "load",
          blockId: "load:west-0",
          scope: "node",
          nodeId: "west-0",
          kind: "stat",
          title: "负载",
          errorCode: "lens_evaluation_failed",
          error: "boom",
        },
        {
          status: "available",
          lensId: "uptime",
          blockId: "uptime:west-0",
          scope: "node",
          nodeId: "west-0",
          kind: "stat",
          title: "运行时长",
          block: {
            kind: "stat",
            lensId: "uptime",
            blockId: "uptime:west-0",
            title: "运行时长",
            value: "5 天",
            stale: false,
          },
          inputs: [],
        },
        {
          status: "available",
          lensId: "memory",
          blockId: "memory:west-1",
          scope: "node",
          nodeId: "west-1",
          kind: "meter",
          title: "内存",
          block: {
            kind: "meter",
            lensId: "memory",
            blockId: "memory:west-1",
            title: "内存",
            current: 0,
            max: 1024,
            ratio: 0,
            unit: lensUnits.bytes,
            stale: true,
          },
          inputs: [],
        },
        {
          status: "insufficient",
          lensId: "uptime",
          blockId: "uptime:west-1",
          scope: "node",
          nodeId: "west-1",
          kind: "stat",
          title: "运行",
          stale: false,
          inputs: [],
        },
      ],
    } satisfies LensResultsCollection,
  });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const west0 = canvas.getByRole("link", { name: "west-0", exact: true });
  await expect.element(west0).toBeVisible();
  await expect.element(west0.getByText("根分区")).toBeVisible();
  await expect.element(west0.getByText("数据不足")).toBeVisible();
  await expect.element(west0.getByText("负载")).toBeVisible();
  await expect.element(west0.getByText("计算失败")).toBeVisible();
  await expect.element(west0.getByText("运行时长")).not.toBeInTheDocument();

  const west1 = canvas.getByRole("link", { name: "west-1", exact: true });
  await expect.element(west1.getByText("内存")).toBeVisible();
  await expect.element(west1.getByText("0 B")).toBeVisible();
  await expect.element(west1.getByText("运行")).toBeVisible();
  await expect.element(west1.getByText("数据不足")).toBeVisible();
});
