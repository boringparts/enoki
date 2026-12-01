import { expect, it } from "vitest";
import { page } from "vitest/browser";

import FleetView from "../src/FleetView.vue";
import { networkSurface } from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

it("distinguishes four attention indicators and keeps both healthy and unchecked cards neutral", async () => {
  const { at, nodes } = networkSurface();
  await renderSurfaceView(FleetView, "/nodes", { "/api/nodes": { at, nodes } });
  const cards = page.getByRole("list").getByRole("link");
  await expect.element(cards.first()).toBeVisible();
  expect(cards.elements()).toHaveLength(24);

  const colors = new Set<string>();
  for (const [index, label] of [
    "故障",
    "降级",
    "预期休眠",
    "状态未知",
  ].entries()) {
    const card = page.getByRole("link", {
      name: new RegExp(`^north-${index} `, "u"),
    });
    const summary = card.getByText(label, { exact: false });
    await expect.element(summary).toHaveTextContent(`${label} 1 项检查`);
    const lamp = summary
      .element()
      .querySelector<HTMLElement>('[aria-hidden="true"]')!;
    await expect.element(lamp).toBeVisible();
    const color = getComputedStyle(lamp).backgroundColor;
    expect(color).not.toBe("rgba(0, 0, 0, 0)");
    colors.add(color);
  }
  expect(colors.size).toBe(4);

  const healthy = page.getByRole("link", { name: /^north-4 /u });
  const unchecked = page.getByRole("link", { name: /^north-5 /u });
  const passed = healthy.getByText("全部通过", { exact: false });
  const empty = unchecked.getByText("未设检查", { exact: true });
  await expect.element(passed).toHaveTextContent("全部通过 1 项检查");
  await expect.element(empty).toBeVisible();
  expect(passed.element().querySelector('[aria-hidden="true"]')).toBeNull();
  expect(empty.element().querySelector('[aria-hidden="true"]')).toBeNull();
  const pixel = new OffscreenCanvas(1, 1).getContext("2d")!;
  for (const [checked, bare] of [
    [healthy.element(), unchecked.element()],
    [passed.element(), empty.element()],
  ] as const) {
    for (const property of [
      "backgroundColor",
      "borderColor",
      "color",
    ] as const) {
      const color = getComputedStyle(checked)[property];
      expect(getComputedStyle(bare)[property]).toBe(color);
      pixel.clearRect(0, 0, 1, 1);
      pixel.fillStyle = color;
      pixel.fillRect(0, 0, 1, 1);
      const rgb = pixel.getImageData(0, 0, 1, 1).data.slice(0, 3);
      expect(
        Math.max(...rgb) - Math.min(...rgb),
        `neutral ${property}`,
      ).toBeLessThan(24);
    }
  }
});
