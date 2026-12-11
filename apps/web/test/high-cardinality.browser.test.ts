import { topologyWithStatusAndProbeLinksSchema } from "@enoki/core";
import { expect, it } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import TopologyCanvas from "../src/views/TopologyCanvas.vue";
import { largeNetworkSurface, topologyWithStatus } from "./network-surface.ts";

import "../src/style.css";

it("lays out every dense LAN, guest, node and probe route in Chromium", async () => {
  const started = performance.now();
  const surface = topologyWithStatusAndProbeLinksSchema.parse(
    topologyWithStatus(largeNetworkSurface()),
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: TopologyCanvas }],
  });
  await router.push("/topology");
  await page.viewport(1100, 820);
  await render(TopologyCanvas, {
    props: { topology: surface, selected: undefined },
    global: { plugins: [router] },
  });
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const toggle = page.getByRole("button", { name: "显示探针连线" });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");

  const tileLinks = canvas.getByRole("link").elements();
  const frames = canvas.getByRole("group").elements();
  const boxes = [
    ...tileLinks.map((link) => link.closest("foreignObject")!),
    ...frames.map((frame) => frame.querySelector("rect")!),
  ];
  for (const element of boxes) {
    const box = element.getBBox();
    expect([box.x, box.y, box.width, box.height].every(Number.isFinite)).toBe(
      true,
    );
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
  }
  const nodes = new Map(surface.nodes.map((node) => [node.nodeId, node]));
  const tileBoxes = (id: string) =>
    tileLinks
      .filter((link) => link.getAttribute("href") === nodes.get(id)?.href)
      .map((link) => link.closest("foreignObject")!.getBBox());
  const titles = new Map(surface.nodes.map((n) => [n.nodeId, n.title]));
  expect(new Set(tileLinks.map((link) => link.getAttribute("href")))).toEqual(
    new Set(surface.nodes.map((n) => n.href)),
  );
  const visibleLANs = surface.lanScopes.filter(
    (scope) =>
      surface.nodes.filter((n) => n.lanScopes.includes(scope.scopeKey))
        .length >= 2,
  );
  const parents = new Set(
    surface.nodes.flatMap((n) => (n.parentId ? [n.parentId] : [])),
  );
  expect(visibleLANs.length).toBeGreaterThan(1);
  expect(parents.size).toBeGreaterThan(0);
  expect(
    frames.map((frame) => frame.getAttribute("aria-label")!).sort(),
  ).toEqual(
    [
      ...visibleLANs.map((scope) => scope.cidrs.join(", ")),
      ...Array.from(parents, (id) => titles.get(id) + " 宿生框"),
    ].sort(),
  );
  function contains(outer: DOMRect, inner: DOMRect) {
    return (
      outer.x < inner.x &&
      outer.x + outer.width > inner.x + inner.width &&
      outer.y < inner.y &&
      outer.y + outer.height > inner.y + inner.height
    );
  }
  for (const id of parents) {
    const host = canvas
      .getByRole("group", { name: titles.get(id) + " 宿生框", exact: true })
      .element()
      .querySelector("rect")!
      .getBBox();
    for (const node of surface.nodes.filter(
      (n) => n.nodeId === id || n.parentId === id,
    )) {
      expect(
        tileBoxes(node.nodeId).some((tile) => contains(host, tile)),
        node.title,
      ).toBe(true);
    }
    expect(
      frames.some((frame) =>
        contains(frame.querySelector("rect")!.getBBox(), host),
      ),
    ).toBe(true);
  }
  const routes = canvas.getByRole("img", { name: / → /u }).elements();
  const links = [...surface.links, ...surface.probeLinks];
  expect(routes).toHaveLength(links.length);
  const labeled = links.map((link) => {
    const label =
      titles.get(link.sourceId) +
      " → " +
      titles.get(link.targetId) +
      ("name" in link ? " · " + link.name : "");
    return [label, link] as const;
  });
  expect(
    routes.map((route) => route.getAttribute("aria-label")!).sort(),
  ).toEqual(labeled.map(([label]) => label).sort());
  const byLabel = new Map(labeled);
  for (const element of routes) {
    const label = element.getAttribute("aria-label")!;
    const link = byLabel.get(label)!;
    const route = element.querySelector("path")!;
    expect(route.getAttribute("d")).not.toMatch(/NaN|Infinity/u);
    const length = route.getTotalLength();
    expect(Number.isFinite(length) && length > 0, label).toBe(true);
    // A straight portion longer than a rounded elbow runs along one axis.
    for (let offset = 0; offset + 32 < length; offset += 32) {
      const a = route.getPointAtLength(offset);
      const b = route.getPointAtLength(offset + 16);
      const c = route.getPointAtLength(offset + 32);
      expect([a.x, a.y, b.x, b.y, c.x, c.y].every(Number.isFinite), label).toBe(
        true,
      );
      if (Math.hypot(c.x - a.x, c.y - a.y) > 31.999)
        expect(
          Math.min(Math.abs(c.x - a.x), Math.abs(c.y - a.y)),
          label,
        ).toBeLessThan(0.5);
    }
    for (const [id, offset] of [
      [link.sourceId, 0],
      [link.targetId, length],
    ] as const) {
      const { x, y } = route.getPointAtLength(offset);
      expect(
        tileBoxes(id).some(
          (b) =>
            x >= b.x - 1 &&
            x <= b.x + b.width + 1 &&
            y >= b.y - 1 &&
            y <= b.y + b.height + 1,
        ),
        label,
      ).toBe(true);
    }
  }
  expect(performance.now() - started).toBeLessThan(10000);
  console.info(
    `Rendered ${visibleLANs.length} LANs, ${parents.size} host frames, ${tileLinks.length} tiles and ${routes.length} routes (${surface.probeLinks.length} probe links)`,
  );
});
