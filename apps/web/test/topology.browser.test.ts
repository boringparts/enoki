import type { ProbeDefinitionResponse, ProbeLink } from "@enoki/core";
import { beforeEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { cdp, page, userEvent } from "vitest/browser";
import { defineComponent, h, nextTick } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/state/api.ts";
import { formatLocalTimestamp } from "../src/state/local-time.ts";
import { clearToasts } from "../src/ui/toast.ts";
import ToastHost from "../src/ui/ToastHost.vue";
import TopologyCanvas from "../src/views/TopologyCanvas.vue";
import TopologyView from "../src/views/TopologyView.vue";

import "../src/style.css";
import {
  emptyNodeLensResults,
  emptyProbeResults,
  networkSurface,
  topologyWithStatus,
} from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

beforeEach(() => {
  localStorage.removeItem("enoki.topology.show-probes");
});

function showLinkTooltip(element: Element): void {
  const bounds = element.getBoundingClientRect();
  element.dispatchEvent(
    new PointerEvent("pointerenter", {
      pointerType: "mouse",
      clientX: bounds.left + bounds.width / 2,
      clientY: bounds.top + bounds.height / 2,
    }),
  );
}

function hideLinkTooltip(element: Element): void {
  element.dispatchEvent(
    new PointerEvent("pointerleave", { pointerType: "mouse" }),
  );
}

it("fits nested LAN and host frames and routes the dense graph around its tiles", async () => {
  await page.viewport(1100, 820);
  const topology = networkSurface();
  const originalProbe = topology.probeLinks![0]!;
  topology.probeLinks!.push({
    ...originalProbe,
    linkId: "probe:parallel",
    probeId: "parallel",
    name: "Parallel probe",
  });
  topology.lanScopes.push({ scopeKey: "single", cidrs: ["192.168.70.0/24"] });
  topology.nodes
    .find((node) => node.nodeId === "north-0")!
    .lanScopes.unshift("single");
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: TopologyCanvas }],
  });
  await router.push("/topology");
  const withoutProbes: typeof topology = { ...topology, probeLinks: [] };
  const view = await render(TopologyCanvas, {
    props: { topology: withoutProbes, selected: undefined },
    global: { plugins: [router] },
  });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const toggle = page.getByRole("button", { name: "显示探针连线" });
  const tiles = canvas.getByRole("link");
  await expect.element(tiles.first()).toBeVisible();
  expect(tiles.elements()).toHaveLength(24);
  await expect
    .element(canvas.getByRole("group", { name: "192.168.70.0/24" }))
    .not.toBeInTheDocument();
  const frame = (name: string) =>
    canvas
      .getByRole("group", { name, exact: true })
      .element()
      .getBoundingClientRect();
  const tile = (name: string) =>
    canvas
      .getByRole("link", { name, exact: true })
      .element()
      .getBoundingClientRect();
  for (const [index, site] of ["north", "south", "west"].entries()) {
    const lan = frame(`10.0.${index}.0/24`);
    const host = frame(`${site}-1 宿生框`);
    for (const [outer, inner] of [
      [lan, host],
      [host, tile(`${site}-1`)],
      [host, tile(`${site}-2`)],
      [host, tile(`${site}-3`)],
      [lan, tile(`${site}-0`)],
    ] as const) {
      expect(inner.left).toBeGreaterThan(outer.left);
      expect(inner.right).toBeLessThan(outer.right);
      expect(inner.top).toBeGreaterThan(outer.top);
      expect(inner.bottom).toBeLessThan(outer.bottom);
    }
  }
  const west = frame("10.0.2.0/24");
  for (const cidr of ["10.0.0.0/24", "10.0.1.0/24"]) {
    const other = frame(cidr);
    expect(
      west.right < other.left ||
        west.left > other.right ||
        west.bottom < other.top ||
        west.top > other.bottom,
    ).toBe(true);
  }

  const positions = () =>
    tiles.elements().map((link) => link.getBoundingClientRect().toJSON());
  const before = positions();
  const viewBoxBefore = canvas.element().getAttribute("viewBox");
  const lanBefore = frame("10.0.0.0/24").toJSON();
  const hostBefore = frame("north-1 宿生框").toJSON();
  const denseNeighbors = topology.nodes.flatMap(
    ({ nodeId: sourceId, lanScopes: sourceScopes }) =>
      topology.nodes
        .filter(
          ({ nodeId, lanScopes }) =>
            nodeId !== sourceId &&
            !lanScopes.some((scope) => sourceScopes.includes(scope)),
        )
        .map(({ nodeId: targetId }) => ({
          linkId: `neighbor:${sourceId}:${targetId}`,
          sourceId,
          targetId,
          kind: "neighbor" as const,
        })),
  );
  await view.rerender({
    topology: { ...topology, links: [...topology.links, ...denseNeighbors] },
  });
  await expect.element(toggle).toBeVisible();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
  const routes = canvas.getByRole("img", { name: / → /u });
  const probe = canvas.getByRole("img", {
    name: "north-0 → south-0（Probe south-0）",
  });
  await expect.element(probe).toBeVisible();
  const withProbes = positions();
  const routesWithProbes = routes
    .elements()
    .map((link) => link.querySelector("path")!.getAttribute("d"));
  expect(withProbes).not.toEqual(before);
  expect(routes.elements()).toHaveLength(23);
  const parallel = canvas.getByRole("img", {
    name: "north-0 → south-0（Parallel probe）",
  });
  await expect.element(parallel).toBeVisible();
  const start = (element: HTMLElement | SVGElement) =>
    element.querySelector("path")!.getPointAtLength(0);
  const originalStart = start(probe.element());
  const parallelStart = start(parallel.element());
  expect(
    Math.hypot(
      originalStart.x - parallelStart.x,
      originalStart.y - parallelStart.y,
    ),
  ).toBeGreaterThan(10);

  const boxes = new Map(
    tiles
      .elements()
      .map((tile) => [
        tile.getAttribute("aria-label")!,
        tile.closest("foreignObject")!.getBBox(),
      ]),
  );
  let roundedTurn = false;
  for (const link of [...topology.links, ...(topology.probeLinks ?? [])]) {
    const label = `${link.sourceId} → ${link.targetId}${"name" in link ? `（${link.name}）` : ""}`;
    const route = canvas
      .getByRole("img", { name: label, exact: true })
      .element();
    const path = [...route.querySelectorAll("path")].find((segment) => {
      const { stroke, strokeOpacity } = getComputedStyle(segment);
      return (
        stroke !== "none" &&
        stroke !== "rgba(0, 0, 0, 0)" &&
        Number(strokeOpacity) > 0
      );
    })!;
    const length = path.getTotalLength();
    expect(length, label).toBeGreaterThan(0);
    for (const [id, offset] of [
      [link.sourceId, 0],
      [link.targetId, length],
    ] as const) {
      const point = path.getPointAtLength(offset);
      const edge = boxes.get(id)!;
      expect(point.x, label).toBeGreaterThanOrEqual(edge.x - 0.1);
      expect(point.x, label).toBeLessThanOrEqual(edge.x + edge.width + 0.1);
      expect(point.y, label).toBeGreaterThanOrEqual(edge.y - 0.1);
      expect(point.y, label).toBeLessThanOrEqual(edge.y + edge.height + 0.1);
    }
    // Sample the painted centerline. Orthogonal runs only leave their axis
    // during a rounded turn, where the tangent changes between samples.
    let previousDiagonal: number | undefined;
    let previous = path.getPointAtLength(0);
    for (let offset = 2; offset < length; offset += 2) {
      const point = path.getPointAtLength(offset);
      const dx = point.x - previous.x;
      const dy = point.y - previous.y;
      if (Math.abs(dx) > 0.02 && Math.abs(dy) > 0.02) {
        const angle = Math.atan2(dy, dx);
        if (previousDiagonal !== undefined) {
          expect(
            Math.abs(Math.sin(angle - previousDiagonal)),
            label,
          ).toBeGreaterThan(0.001);
          roundedTurn = true;
        }
        previousDiagonal = angle;
      } else {
        previousDiagonal = undefined;
      }
      for (const [id, box] of boxes) {
        if (
          point.x > box.x + 0.1 &&
          point.x < box.x + box.width - 0.1 &&
          point.y > box.y + 0.1 &&
          point.y < box.y + box.height - 0.1
        )
          throw new Error(
            `${label} crosses tile ${id} at (${point.x}, ${point.y})`,
          );
      }
      previous = point;
    }
  }
  expect(roundedTurn).toBe(true);
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.element(probe).not.toBeInTheDocument();
  expect(positions()).toEqual(before);
  expect(canvas.element().getAttribute("viewBox")).toBe(viewBoxBefore);
  expect(frame("10.0.0.0/24").toJSON()).toEqual(lanBefore);
  expect(frame("north-1 宿生框").toJSON()).toEqual(hostBefore);
  await toggle.click();
  await expect.element(probe).toBeVisible();
  expect(positions()).toEqual(withProbes);
  expect(
    routes
      .elements()
      .map((link) => link.querySelector("path")!.getAttribute("d")),
  ).toEqual(routesWithProbes);
});

it("renders uniform single-line tiles without fetching node lens results", async ({
  onTestFinished,
}) => {
  await page.viewport(1100, 820);
  const topology = topologyWithStatus(networkSurface());
  const lensRequests: string[] = [];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/topology")
        return Promise.resolve(Response.json(topology));
      if (url.pathname === "/api/lens-results") {
        lensRequests.push(url.pathname + url.search);
        return Promise.resolve(
          Response.json(emptyNodeLensResults(topology.at)),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => transport.mockRestore());
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/topology", component: TopologyView },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/topology");
  await render(TopologyView, { global: { plugins: [router] } });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const tiles = canvas.getByRole("link");
  await expect.element(tiles.first()).toBeVisible();
  expect(lensRequests).toEqual([]);
  const heights = tiles
    .elements()
    .map((tile) => tile.closest("foreignObject")!.getAttribute("height"));
  expect(heights).toHaveLength(topology.nodes.length);
  expect(new Set(heights).size).toBe(1);
  expect(Number(heights[0])).toBeLessThan(50);
  // Each tile holds only the indicator and title, with no metric rows.
  for (const tile of tiles.elements()) expect(tile.children).toHaveLength(2);
});

it("keeps fit and the probe toggle together at the desktop top left", async () => {
  await page.viewport(1100, 820);
  const topology = topologyWithStatus(networkSurface());
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: TopologyCanvas }],
  });
  await router.push("/topology");
  await render(TopologyCanvas, {
    props: { topology, selected: undefined },
    global: { plugins: [router] },
  });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const fit = page.getByRole("button", { name: "适应画布" });
  const toggle = page.getByRole("button", { name: "显示探针连线" });
  await expect.element(fit).toBeVisible();
  await expect.element(toggle).toBeVisible();
  const fitBox = fit.element().getBoundingClientRect();
  const toggleBox = toggle.element().getBoundingClientRect();
  expect(fitBox.width).toBeCloseTo(toggleBox.width, 1);
  expect(fitBox.height).toBeCloseTo(toggleBox.height, 1);
  expect(fitBox.width).toBeCloseTo(fitBox.height, 1);
  const rect = canvas.element().getBoundingClientRect();
  expect(fitBox.left - rect.left).toBeCloseTo(12, 1);
  expect(fitBox.top - rect.top).toBeCloseTo(12, 1);
  expect(toggleBox.left - fitBox.right).toBeCloseTo(8, 1);
  expect(toggleBox.top - rect.top).toBeCloseTo(12, 1);

  await userEvent.tab();
  expect(document.activeElement).toBe(fit.element());
  await expect.element(page.getByRole("tooltip")).toHaveTextContent("适应画布");
  await userEvent.tab();
  expect(document.activeElement).toBe(toggle.element());
  await expect
    .element(page.getByRole("tooltip"))
    .toHaveTextContent("显示探针连线");
  await userEvent.keyboard("{Enter}");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.element(canvas).not.toHaveAttribute("aria-busy", "true");

  const svg = canvas.element() as unknown as SVGSVGElement;
  const initialViewBox = svg.getAttribute("viewBox");
  canvas.element().dispatchEvent(
    new WheelEvent("wheel", {
      deltaY: -240,
      clientX: rect.left + 80,
      clientY: rect.top + 80,
      bubbles: true,
      cancelable: true,
    }),
  );
  await nextTick();
  expect(svg.getAttribute("viewBox")).not.toBe(initialViewBox);
  await fit.click();
  expect(svg.getAttribute("viewBox")).toBe(initialViewBox);
});

it("offers fixed step-zoom buttons on a wide touch viewport and zooms around the canvas center", async ({
  onTestFinished,
}) => {
  await page.viewport(390, 700);
  const session = cdp();
  onTestFinished(async () => {
    await session.send("Emulation.setTouchEmulationEnabled", {
      enabled: false,
    });
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/topology", component: TopologyCanvas },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/topology");
  await render(TopologyCanvas, {
    props: {
      topology: topologyWithStatus(networkSurface()),
      selected: undefined,
    },
    global: { plugins: [router] },
  });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const tile = canvas.getByRole("link", { name: "west-0", exact: true });
  const fit = page.getByRole("button", { name: "适应画布" });
  const zoomIn = page.getByRole("button", { name: "放大拓扑" });
  const zoomOut = page.getByRole("button", { name: "缩小拓扑" });
  await expect.element(tile).toBeVisible();
  const svg = canvas.element() as unknown as SVGSVGElement;
  const viewAspect = () =>
    svg.viewBox.baseVal.width / svg.viewBox.baseVal.height;
  expect(zoomIn.query()).toBeNull();
  expect(zoomOut.query()).toBeNull();
  expect(
    fit.element().getBoundingClientRect().left -
      canvas.element().getBoundingClientRect().left,
  ).toBeCloseTo(12, 1);

  await page.viewport(1100, 820);
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await expect.poll(viewAspect).toBeCloseTo(1100 / 820, 4);
  await expect.element(tile).toBeVisible();
  await expect.element(zoomIn).toBeVisible();
  await expect.element(zoomOut).toBeVisible();
  const viewport = canvas.element().getBoundingClientRect();
  const before = tile.element().getBoundingClientRect();
  const centerX = viewport.left + viewport.width / 2;
  const centerY = viewport.top + viewport.height / 2;
  const buttons = zoomIn.element().getBoundingClientRect();
  expect(viewport.right - buttons.right).toBeLessThan(24);
  expect(viewport.bottom - buttons.bottom).toBeLessThan(24);
  expect(fit.element().getBoundingClientRect().top).toBeCloseTo(buttons.top, 1);
  expect(fit.element().getBoundingClientRect().right).toBeLessThan(
    zoomOut.element().getBoundingClientRect().left,
  );
  expect(zoomOut.element().getBoundingClientRect().right).toBeLessThan(
    buttons.left,
  );

  (zoomIn.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  const closer = tile.element().getBoundingClientRect();
  expect(closer.width / before.width).toBeCloseTo(1.25, 2);
  expect(closer.x).toBeCloseTo(centerX + 1.25 * (before.x - centerX), 1);
  expect(closer.y).toBeCloseTo(centerY + 1.25 * (before.y - centerY), 1);
  await zoomOut.click();
  expect(tile.element().getBoundingClientRect().width).toBeCloseTo(
    before.width,
    1,
  );

  for (const [deltaY, limit] of [
    [-100_000, zoomIn],
    [100_000, zoomOut],
  ] as const) {
    canvas
      .element()
      .dispatchEvent(new WheelEvent("wheel", { deltaY, cancelable: true }));
    await expect.element(limit).toBeDisabled();
  }
  await fit.click();
  expect(tile.element().getBoundingClientRect().width).toBeCloseTo(
    before.width,
    1,
  );

  await page.viewport(860, 110);
  await expect.poll(viewAspect).toBeCloseTo(860 / 110, 4);
  await expect.element(tile).toBeVisible();
  await expect.element(zoomOut).toBeDisabled();
  const tinyFit = tile.element().getBoundingClientRect().width;
  await zoomIn.click();
  expect(tile.element().getBoundingClientRect().width / tinyFit).toBeCloseTo(
    1.25,
    2,
  );
});

it("adjusts the zoom-out limit to the current drawing after a same-view refresh", async () => {
  await page.viewport(860, 440);
  const surface = networkSurface();
  const nodes = Array.from({ length: 180 }, (_, index) => ({
    ...surface.nodes[0]!,
    title: `Chain ${index}`,
    nodeId: `chain-${index}`,
    href: `/nodes/chain-${index}`,
    lanScopes: [],
  }));
  const single = {
    ...surface,
    nodes: nodes.slice(0, 1),
    lanScopes: [],
    links: [],
    probeLinks: [],
  };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: TopologyCanvas }],
  });
  await router.push("/topology");
  const view = await render(TopologyCanvas, {
    props: { topology: topologyWithStatus(single), selected: undefined },
    global: { plugins: [router] },
  });
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const first = canvas.getByRole("link", { name: "Chain 0", exact: true });
  await expect.element(first).toBeVisible();
  const initial = first.element().getBoundingClientRect().width;
  canvas.element().dispatchEvent(
    new WheelEvent("wheel", {
      deltaY: -80,
      clientX: 204,
      clientY: 180,
      cancelable: true,
    }),
  );
  await expect
    .poll(() => first.element().getBoundingClientRect().width)
    .toBeGreaterThan(initial);
  const zoomed = canvas.element().getAttribute("viewBox");

  const links = nodes.slice(1).map((node, index) => ({
    kind: "gateway" as const,
    linkId: `chain-link-${index}`,
    sourceId: nodes[index]!.nodeId,
    targetId: node.nodeId,
  }));
  await view.rerender({
    topology: topologyWithStatus({
      ...single,
      at: single.at + 1000,
      nodes,
      links,
    }),
  });
  await expect
    .element(canvas.getByRole("link", { name: "Chain 179", exact: true }))
    .toBeInTheDocument();
  expect(canvas.element().getAttribute("viewBox")).toBe(zoomed);

  canvas
    .element()
    .dispatchEvent(
      new WheelEvent("wheel", { deltaY: 100_000, cancelable: true }),
    );
  await nextTick();
  const atLimit = first.element().getBoundingClientRect().width;
  await page.getByRole("button", { name: "适应画布" }).click();
  expect(atLimit).toBeCloseTo(first.element().getBoundingClientRect().width, 2);
});

it("pinches from a node and probe link, continues panning after lifting a finger, and accepts the next tap", async ({
  onTestFinished,
}) => {
  await page.viewport(860, 700);
  const session = cdp();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  onTestFinished(async () => {
    await session
      .send("Input.dispatchTouchEvent", {
        type: "touchCancel",
        touchPoints: [],
      })
      .catch(() => {});
    await session.send("Emulation.setTouchEmulationEnabled", {
      enabled: false,
    });
  });

  const surface = networkSurface();
  const probe = surface.probeLinks![0]!;
  surface.nodes = surface.nodes.filter(
    ({ nodeId }) => nodeId === probe.sourceId || nodeId === probe.targetId,
  );
  surface.links = [];
  const source = surface.nodes.find(({ nodeId }) => nodeId === probe.sourceId)!;
  await renderSurfaceView(TopologyView, "/topology", {
    "/api/topology?include=status%2CprobeLinks": topologyWithStatus(surface),
    ["/api/nodes/" + source.nodeId]: source,
    ["/api/probe-results?node=" +
    source.nodeId +
    "&include=recent%2Cavailability&nodeScope=endpoints"]: emptyProbeResults(
      surface.at,
    ),
  });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const node = canvas.getByRole("link", { name: source.title, exact: true });
  const link = canvas.getByRole("img", { name: /Probe south-0/u });
  await expect.element(node).toBeVisible();
  await expect.element(link).toBeInTheDocument();
  const before = node.element().getBoundingClientRect();
  const edge = link.element().querySelector("path")!;
  const edgePoint = edge
    .getPointAtLength(edge.getTotalLength() / 2)
    .matrixTransform(edge.getScreenCTM()!);
  expect(
    document
      .elementFromPoint(edgePoint.x, edgePoint.y)
      ?.closest("[data-topology-link]"),
  ).not.toBeNull();
  const start = [
    {
      id: 1,
      x: Math.round(before.left + before.width / 2),
      y: Math.round(before.top + before.height / 2),
    },
    { id: 2, x: Math.round(edgePoint.x), y: Math.round(edgePoint.y) },
  ];
  const center = {
    x: (start[0]!.x + start[1]!.x) / 2,
    y: (start[0]!.y + start[1]!.y) / 2,
  };
  const end = start.map(({ id, x, y }) => ({
    id,
    x: center.x + (x - center.x) * 1.25 + 20,
    y: center.y + (y - center.y) * 1.25 + 12,
  }));
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [start[0]!],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: start,
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: end,
  });
  await expect
    .poll(() => node.element().getBoundingClientRect().width)
    .toBeGreaterThan(before.width * 1.2);
  const zoomed = node.element().getBoundingClientRect();
  expect(zoomed.width / before.width).toBeCloseTo(1.25, 2);
  expect(
    Math.abs(zoomed.x - (center.x + 1.25 * (before.x - center.x) + 20)),
  ).toBeLessThan(1.5);
  expect(
    Math.abs(zoomed.y - (center.y + 1.25 * (before.y - center.y) + 12)),
  ).toBeLessThan(1.5);
  expect(page.getByRole("dialog").query()).toBeNull();

  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [end[1]!],
  });
  const remaining = end[0]!;
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ ...remaining, x: remaining.x + 36, y: remaining.y + 24 }],
  });
  await expect
    .poll(() => node.element().getBoundingClientRect().x)
    .toBeCloseTo(zoomed.x + 36, 0);
  const moved = node.element().getBoundingClientRect();
  expect(moved.y).toBeCloseTo(zoomed.y + 24, 0);
  expect(moved.width).toBeCloseTo(zoomed.width, 2);
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  expect(page.getByRole("dialog").query()).toBeNull();

  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      { x: moved.left + moved.width / 2, y: moved.top + moved.height / 2 },
    ],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await expect
    .element(page.getByRole("dialog", { name: source.title }))
    .toBeVisible();
  await page
    .getByRole("dialog", { name: source.title })
    .getByRole("button", { name: "关闭" })
    .click();

  const blank = { id: 3, x: 70, y: 98 };
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [blank],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [blank, { id: 4, x: 140, y: 98 }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchCancel",
    touchPoints: [],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [blank],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ ...blank, x: blank.x + 45 }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await expect
    .poll(() => node.element().getBoundingClientRect().x)
    .toBeCloseTo(moved.x + 45, 0);
  expect(node.element().getBoundingClientRect().width).toBeCloseTo(
    moved.width,
    2,
  );

  canvas
    .element()
    .dispatchEvent(
      new WheelEvent("wheel", { deltaY: 100_000, cancelable: true }),
    );
  await expect
    .element(page.getByRole("button", { name: "缩小拓扑" }))
    .toBeDisabled();
  const atLimit = node.element().getBoundingClientRect();
  const pair = [
    { id: 5, x: 280, y: 260 },
    { id: 6, x: 460, y: 260 },
  ];
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [pair[0]!],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: pair,
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ ...pair[0]!, x: 320 }, pair[1]!],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: pair.map((point) => ({ ...point, x: point.x + 40 })),
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await expect
    .poll(() => node.element().getBoundingClientRect().x - atLimit.x)
    .toBeCloseTo(40, 0);
  expect(node.element().getBoundingClientRect().width).toBeCloseTo(
    atLimit.width,
    2,
  );
});

it("spotlights direct paths and opens the selected node's detail drawer", async () => {
  await page.viewport(1100, 820);
  const topology = topologyWithStatus(networkSurface());
  await renderSurfaceView(TopologyView, "/topology", {
    "/api/topology?include=status%2CprobeLinks": topology,
    "/api/probe-results?node=west-0&include=recent%2Cavailability&nodeScope=endpoints":
      {
        at: topology.at,
        items: [],
      },
    "/api/nodes/west-0": {
      ...networkSurface().nodes.find(({ nodeId }) => nodeId === "west-0")!,
      role: "Site gateway",
    },
  });
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const tile = (name: string) =>
    canvas.getByRole("link", { name, exact: true });
  const route = (name: string) =>
    canvas.getByRole("img", { name, exact: true });
  const gatewayTile = tile("west-0");
  const host = tile("west-1");
  const peer = tile("west-7");
  const remote = tile("south-0");
  const hostPath = route("west-1 → west-0");
  const peerPath = route("west-7 → west-0");
  const remotePath = route("south-1 → south-0");
  const tileOpacity = (element: Element) =>
    Number(getComputedStyle(element.closest("foreignObject")!).opacity);
  const opacity = (element: Element) =>
    Number(getComputedStyle(element).opacity);

  await gatewayTile.hover();
  expect(tileOpacity(host.element())).toBeGreaterThan(
    tileOpacity(remote.element()),
  );
  expect(tileOpacity(peer.element())).toBe(tileOpacity(gatewayTile.element()));
  expect(opacity(hostPath.element())).toBeGreaterThan(
    opacity(remotePath.element()),
  );
  expect(opacity(peerPath.element())).toBe(opacity(hostPath.element()));

  // The center of a bent path's bounding rectangle can lie outside its stroke.
  const path = hostPath.element().querySelector("path")!;
  const hostLink = hostPath.element().getAttribute("data-topology-link");
  const strokePoint = Array.from({ length: 19 }, (_, index) => {
    const point = path.getPointAtLength(
      (path.getTotalLength() * (index + 1)) / 20,
    );
    return point.matrixTransform(path.getScreenCTM()!);
  }).find(
    ({ x, y }) =>
      document
        .elementFromPoint(Math.floor(x), Math.floor(y))
        ?.closest("[data-topology-link]")
        ?.getAttribute("data-topology-link") === hostLink,
  );
  expect(strokePoint, "reachable point on the host link").toBeDefined();
  const viewport = canvas.element().getBoundingClientRect();
  await canvas.hover({
    position: {
      x: Math.floor(strokePoint!.x) - viewport.x,
      y: Math.floor(strokePoint!.y) - viewport.y,
    },
  });
  expect(opacity(hostPath.element())).toBeGreaterThan(
    opacity(peerPath.element()),
  );
  expect(tileOpacity(host.element())).toBe(tileOpacity(gatewayTile.element()));
  expect(tileOpacity(host.element())).toBeGreaterThan(
    tileOpacity(peer.element()),
  );

  await gatewayTile.click();
  const drawer = page.getByRole("dialog", { name: "west-0" });
  await expect
    .element(drawer.getByRole("heading", { name: "west-0" }))
    .toBeVisible();
  await expect.element(drawer.getByText("Site gateway")).toBeVisible();
  const maximize = drawer.getByRole("link", { name: "打开完整节点详情" });
  await expect.element(maximize).toHaveAttribute("href", "/nodes/west-0");
  expect(maximize.element().getAttribute("title")).toBeNull();
  await maximize.hover();
  await expect
    .element(page.getByRole("tooltip"))
    .toHaveTextContent("打开完整节点详情");
  await expect.element(gatewayTile).toHaveAttribute("aria-expanded", "true");
  await drawer.getByRole("button", { name: "关闭" }).click();
  await expect.element(drawer).not.toBeInTheDocument();
  await expect.element(gatewayTile).toHaveFocus();
});

it("labels and spotlights default gateway paths while keeping neighbor paths off the canvas", async () => {
  await page.viewport(1100, 820);
  const surface = networkSurface();
  surface.links.push({
    linkId: "neighbor:west-7:west-1",
    sourceId: "west-7",
    targetId: "west-1",
    kind: "neighbor",
  });
  await renderSurfaceView(TopologyView, "/topology", {
    "/api/topology?include=status%2CprobeLinks": topologyWithStatus(surface),
  });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const route = (name: string) =>
    canvas.getByRole("img", { name, exact: true });
  const gateway = route("west-1 → west-0");
  const neighbor = route("west-7 → west-1");
  const other = route("west-2 → west-0");
  await expect
    .element(canvas.getByRole("link", { name: "west-0", exact: true }))
    .toBeVisible();
  const opacity = (element: Element) =>
    Number(getComputedStyle(element).opacity);
  const tile = (name: string) =>
    canvas.getByRole("link", { name, exact: true });
  const tileOpacity = (element: Element) =>
    Number(getComputedStyle(element.closest("foreignObject")!).opacity);
  const tooltip = page.getByRole("tooltip");

  showLinkTooltip(gateway.element());
  await expect
    .element(tooltip)
    .toHaveTextContent("默认网关（west-1 → west-0）");
  hideLinkTooltip(gateway.element());
  await expect.element(tooltip).not.toBeInTheDocument();

  await expect.element(neighbor).not.toBeInTheDocument();

  gateway.element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await nextTick();
  expect(page.getByRole("dialog").query()).toBeNull();
  expect(opacity(gateway.element())).toBe(1);
  expect(opacity(other.element())).toBe(0.2);
  expect(tileOpacity(tile("west-1").element())).toBe(1);
  expect(tileOpacity(tile("south-0").element())).toBe(0.32);

  gateway.element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await nextTick();
  expect(opacity(gateway.element())).toBe(0.8);
});

it("keeps a gateway and multiple probes between the same nodes individually reachable", async () => {
  await page.viewport(1100, 820);
  const surface = networkSurface();
  surface.nodes = surface.nodes.filter(({ nodeId }) =>
    ["west-0", "west-1"].includes(nodeId),
  );
  surface.links = surface.links.filter(({ sourceId }) => sourceId === "west-1");
  const baseProbe = surface.probeLinks![0]!;
  surface.probeLinks = Array.from({ length: 6 }, (_, index) => ({
    ...baseProbe,
    linkId: `probe:parallel-${index}`,
    probeId: `parallel-${index}`,
    name: `Parallel probe ${index}`,
    sourceId: "west-1",
    targetId: "west-0",
    status: "evaluated",
    verdict: { state: "down" },
  }));
  await renderSurfaceView(TopologyView, "/topology", {
    "/api/topology?include=status%2CprobeLinks": topologyWithStatus(surface),
  });
  await expect
    .element(page.getByRole("button", { name: "显示探针连线" }))
    .toHaveAttribute("aria-pressed", "true");
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const bounds = canvas.element().getBoundingClientRect();
  for (const [route, hint] of [
    ["west-1 → west-0", "默认网关（west-1 → west-0）"],
    ...surface.probeLinks.map(({ name }) => [
      `west-1 → west-0（${name}）`,
      `${name}，故障`,
    ]),
  ] as const) {
    const link = canvas.getByRole("img", { name: route, exact: true });
    const path = link.element().querySelector("path")!;
    const midpoint = path
      .getPointAtLength(path.getTotalLength() / 2)
      .matrixTransform(path.getScreenCTM()!);
    await canvas.hover({
      position: { x: bounds.width - 24, y: bounds.height - 24 },
    });
    await canvas.hover({
      position: { x: midpoint.x - bounds.left, y: midpoint.y - bounds.top },
    });
    await expect.element(page.getByRole("tooltip")).toHaveTextContent(hint);
  }
});

it("lists unique observed neighbors and opens peers at the selected replay time", async () => {
  await page.viewport(390, 844);
  const surface = networkSurface();
  const discovered = surface.nodes.find(({ nodeId }) => nodeId === "west-4")!;
  discovered.lanScopes = [];
  discovered.claimAuthority = "neighbor";
  surface.links = surface.links.filter(
    ({ sourceId }) => sourceId !== discovered.nodeId,
  );
  const [firstAt, laterAt] = [surface.at, surface.at + 60_000];
  const observed = (sourceId: string, targetId: string) => ({
    linkId: `neighbor:${sourceId}:${targetId}`,
    sourceId,
    targetId,
    kind: "neighbor" as const,
  });
  const discovery = observed("north-7", "west-4");
  const responses: Record<string, unknown> = {};
  for (const [at, neighbors] of [
    [
      firstAt,
      [
        discovery,
        observed("north-7", "south-1"),
        observed("south-1", "north-7"),
        observed("west-7", "north-7"),
      ],
    ],
    [laterAt, [discovery, observed("west-6", "north-7")]],
  ] as const) {
    responses[`/api/topology?at=${at}&include=status%2CprobeLinks`] =
      topologyWithStatus({
        ...surface,
        at,
        links: [...surface.links, ...neighbors],
      });
    for (const nodeId of ["west-4", "north-7"]) {
      const baseNode = surface.nodes.find((node) => node.nodeId === nodeId)!;
      responses[`/api/nodes/${nodeId}?at=${at}`] = {
        ...baseNode,
        // Verify west-4 (zero addresses) still gets the network tab while north-7 renders scoped addresses above adjacent nodes.
        addresses:
          nodeId === "west-4"
            ? []
            : [
                {
                  address: "100.64.0.7",
                  scope: "global",
                  scopeKey: "global",
                  addressRole: "owned",
                  claimAuthority: "self",
                },
                {
                  address: "10.0.0.7",
                  scope: "lan",
                  scopeKey: "north",
                  addressRole: "owned",
                  claimAuthority: "self",
                },
              ],
        at,
        role: at === firstAt ? "First snapshot" : "Later snapshot",
      };
      responses[
        `/api/probe-results?at=${at}&node=${nodeId}&include=recent%2Cavailability&nodeScope=endpoints`
      ] = emptyProbeResults(at);
    }
  }
  const router = await renderSurfaceView(
    TopologyView,
    `/topology?at=${firstAt}`,
    responses,
  );
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  await canvas.getByRole("link", { name: "west-4", exact: true }).click();
  const discoveryDrawer = page.getByRole("dialog", { name: "west-4" });
  await discoveryDrawer.getByRole("tab", { name: "网络" }).click();
  expect(
    discoveryDrawer.getByRole("heading", { name: "受管地址" }).query(),
  ).toBeNull();
  await expect
    .element(discoveryDrawer.getByRole("heading", { name: "邻接节点（1）" }))
    .toBeVisible();
  const observer = discoveryDrawer.getByRole("row", {
    name: "north-7 对端上报",
  });
  await expect
    .element(discoveryDrawer.getByRole("columnheader", { name: "节点" }))
    .toBeVisible();
  await expect
    .element(discoveryDrawer.getByRole("columnheader", { name: "上报方" }))
    .toBeVisible();
  const peerLink = observer.getByRole("button", { name: "north-7" });
  (peerLink.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const peerDrawer = page.getByRole("dialog", { name: "north-7" });
  await expect
    .element(peerDrawer.getByText("north-7", { exact: true }).first())
    .toHaveFocus();
  await expect.element(peerDrawer.getByText("First snapshot")).toBeVisible();
  const peerHeader = peerDrawer.element().querySelector("header")!;
  for (const ip of ["100.64.0.7", "10.0.0.7"]) {
    expect(peerHeader.textContent).not.toContain(ip);
  }
  await expect
    .element(peerDrawer.getByRole("link", { name: "打开完整节点详情" }))
    .toHaveAttribute("href", `/nodes/north-7?at=${firstAt}`);
  expect(
    peerDrawer
      .getByRole("tab", { name: "概览" })
      .element()
      .getAttribute("data-state"),
  ).toBe("active");
  await peerDrawer.getByRole("tab", { name: "网络" }).click();
  const peerAddressesHeading = peerDrawer.getByRole("heading", {
    name: "受管地址",
  });
  const peerNeighborsHeading = peerDrawer.getByRole("heading", {
    name: "邻接节点（3）",
  });
  await expect.element(peerAddressesHeading).toBeVisible();
  await expect.element(peerNeighborsHeading).toBeVisible();
  expect(
    peerAddressesHeading.element().getBoundingClientRect().top,
  ).toBeLessThan(peerNeighborsHeading.element().getBoundingClientRect().top);
  for (const row of [
    "south-1 双方上报",
    "west-4 本节点上报",
    "west-7 对端上报",
  ]) {
    await expect
      .element(peerDrawer.getByRole("row", { name: row }))
      .toBeVisible();
  }
  await router.push(`/topology?at=${laterAt}`);
  await expect.element(peerDrawer.getByText("Later snapshot")).toBeVisible();
  await expect
    .element(peerDrawer.getByRole("heading", { name: "邻接节点（2）" }))
    .toBeVisible();
  await expect
    .element(peerDrawer.getByRole("row", { name: "west-6 对端上报" }))
    .toBeVisible();
  await expect
    .element(peerDrawer.getByRole("row", { name: "south-1 双方上报" }))
    .not.toBeInTheDocument();
  await peerDrawer.getByRole("button", { name: "关闭" }).click();
  await expect
    .element(canvas.getByRole("link", { name: "west-4", exact: true }))
    .toHaveFocus();
});

it("retries a replay with missing probe links or node fields and accepts empty links", async () => {
  const topology = topologyWithStatus(networkSurface());
  const node = topology.nodes[0]!;
  const minimal = {
    at: topology.at,
    links: [],
    lanScopes: [],
    nodes: [node],
  };
  const path = `/api/topology?at=${topology.at}&include=status%2CprobeLinks`;
  const responses: Record<string, unknown> = {
    [path]: minimal,
  };
  await renderSurfaceView(
    TopologyView,
    `/topology?at=${topology.at}`,
    responses,
    { invalidResponses: [path] },
  );
  const retry = page.getByRole("button", { name: "重试" });
  await expect.element(retry).toBeVisible();
  responses[path] = {
    ...minimal,
    probeLinks: [],
    nodes: [{ ...node, topologyConflicts: undefined }],
  };
  await retry.click();
  await expect.element(retry).toBeVisible();
  responses[path] = { ...minimal, probeLinks: [] };
  await retry.click();
  await expect
    .element(page.getByRole("link", { name: node.title, exact: true }))
    .toBeVisible();
});

it("cancels pending detail when switching or closing and keeps the latest drawer", async ({
  onTestFinished,
}) => {
  await page.viewport(1100, 820);
  const topology = networkSurface();
  const first = topology.nodes.find((node) => node.nodeId === "west-0")!;
  const second = topology.nodes.find((node) => node.nodeId === "west-1")!;
  const pending: {
    signal: AbortSignal | null | undefined;
    resolve: (response: Response) => void;
  }[] = [];
  let attempted = false;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (
        url.pathname === "/api/probe-results" &&
        url.searchParams.get("at") === "0" &&
        url.searchParams.get("include") === "recent,availability" &&
        url.searchParams.get("nodeScope") === "endpoints" &&
        (url.searchParams.get("node") === "west-0" ||
          url.searchParams.get("node") === "west-1")
      ) {
        return Promise.resolve(Response.json({ at: 0, items: [] }));
      }
      switch (url.pathname + url.search) {
        case "/api/topology?at=0&include=status%2CprobeLinks":
          return Promise.resolve(
            Response.json({ ...topologyWithStatus(topology), at: 0 }),
          );
        case "/api/nodes/west-0?at=0": {
          const { promise, resolve } = Promise.withResolvers<Response>();
          pending.push({ signal: init?.signal, resolve });
          return promise;
        }
        case "/api/nodes/west-1?at=0": {
          const node = attempted
            ? second
            : { ...second, activeAlerts: undefined };
          attempted = true;
          return Promise.resolve(Response.json(node));
        }
        default:
          return originalFetch(input, init);
      }
    });
  onTestFinished(() => transport.mockRestore());
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/topology", component: TopologyView },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/topology?at=0");
  await render(TopologyView, { global: { plugins: [router] } });
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const firstTile = canvas.getByRole("link", {
    name: first.title,
    exact: true,
  });
  const secondTile = canvas.getByRole("link", {
    name: second.title,
    exact: true,
  });
  await firstTile.click();
  await secondTile.click();
  const secondDrawer = page.getByRole("dialog", { name: second.title });
  await secondDrawer.getByRole("button", { name: "重试" }).click();
  const heading = secondDrawer.getByRole("heading", { name: second.title });
  await expect.element(heading).toBeVisible();
  expect(pending[0]?.signal?.aborted).toBe(true);
  pending[0]!.resolve(Response.json(first));
  await new Promise(requestAnimationFrame);
  await expect.element(heading).toBeVisible();

  await firstTile.click();
  const firstDrawer = page.getByRole("dialog", { name: first.title });
  await firstDrawer.getByRole("button", { name: "关闭" }).click();
  expect(pending[1]?.signal?.aborted).toBe(true);
  pending[1]!.resolve(Response.json(first));
  await new Promise(requestAnimationFrame);
  await expect.element(firstDrawer).not.toBeInTheDocument();
});

function installControllableWorkers() {
  const OriginalWorker = window.Worker;
  const controls: {
    release: () => void;
    fail: (message?: string) => void;
  }[] = [];
  let holdMessages = false;
  let failNext = false;

  class ControlledWorker {
    #inner: Worker | undefined;
    #buffered: MessageEvent[] = [];
    #released = false;
    onerror: ((this: AbstractWorker, ev: ErrorEvent) => unknown) | null = null;
    onmessage: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
    onmessageerror: ((this: Worker, ev: MessageEvent) => unknown) | null = null;

    constructor(url: string | URL, options?: WorkerOptions) {
      const control = {
        release: () => {
          this.#released = true;
          for (const event of this.#buffered.splice(0)) {
            this.onmessage?.call(this as unknown as Worker, event);
          }
        },
        fail: (message = "Worker interrupted") => {
          this.onerror?.call(
            this as unknown as Worker,
            new ErrorEvent("error", { message }),
          );
        },
      };
      controls.push(control);

      if (failNext) {
        failNext = false;
        queueMicrotask(() => control.fail());
        return;
      }

      const inner = new OriginalWorker(url, options);
      this.#inner = inner;
      inner.onmessage = (event) => {
        if (holdMessages && !this.#released) {
          this.#buffered.push(event);
        } else {
          this.onmessage?.call(this as unknown as Worker, event);
        }
      };
      inner.onerror = (event) => {
        this.onerror?.call(this as unknown as Worker, event);
      };
      inner.onmessageerror = (event) => {
        this.onmessageerror?.call(this as unknown as Worker, event);
      };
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
      class extends ControlledWorker {} as unknown as typeof Worker,
    );

  return {
    controls,
    hold(next = true) {
      holdMessages = next;
    },
    failNextCreation() {
      failNext = true;
    },
    restore() {
      spy.mockRestore();
    },
  };
}

it("preserves zoom/pan, selection, probe toggle, drawer scroll and canvas while refreshing and retains state on failure", async ({
  onTestFinished,
}) => {
  await page.viewport(1100, 820);
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const t0 = Date.UTC(2025, 0, 1, 10, 0, 0);
  vi.setSystemTime(t0);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const workers = installControllableWorkers();

  const topology = networkSurface();
  const west0 = topology.nodes.find(({ nodeId }) => nodeId === "west-0")!;
  const longAttributes = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [
      `sys.item_${index}`,
      `value-${index}`,
    ]),
  );
  const makeNode = (role: string) => ({
    ...west0,
    role,
    addresses: [
      ...west0.addresses,
      ...Array.from({ length: 18 }, (_, index) => ({
        address: `172.16.${index}.1`,
        scope: "host" as const,
        scopeKey: "host:west-0",
        addressRole: "owned" as const,
        claimAuthority: "self" as const,
      })),
    ],
    attributes: longAttributes,
    attributeRevisions: {
      "sys.item_0": {
        value: "value-0",
        firstMs: t0 - 60_000,
        lastConfirmedMs: t0,
        claimAuthority: "self" as const,
        provenance: {
          observerId: "west-0",
          collectorId: "builtin:system",
          collectorVersion: "1.0.0",
          observedAt: t0,
        },
      },
    },
    attributeHistory: {
      "sys.item_0": [
        {
          value: "value-0",
          firstMs: t0 - 60_000,
          lastConfirmedMs: t0,
          claimAuthority: "self" as const,
          provenance: {
            observerId: "west-0",
            collectorId: "builtin:system",
            collectorVersion: "1.0.0",
            observedAt: t0,
          },
        },
      ],
    },
  });

  let nodeRefreshDeferred:
    | ReturnType<typeof Promise.withResolvers<Response>>
    | undefined;
  let failNextRefresh = false;
  let roundLabel = "Initial Site Gateway";
  const requests: { path: string; at: string | null }[] = [];
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/topology") {
        requests.push({ path: url.pathname, at: url.searchParams.get("at") });
        const topoSurface = topologyWithStatus(topology);
        const reportedPeer =
          roundLabel === "Initial Site Gateway" ? "west-1" : "west-2";
        return Promise.resolve(
          Response.json({
            ...topoSurface,
            at: Number(url.searchParams.get("at") ?? t0),
            links: [
              ...topoSurface.links,
              {
                kind: "neighbor",
                linkId: `neighbor:west-0:${reportedPeer}`,
                sourceId: "west-0",
                targetId: reportedPeer,
              },
            ],
            nodes: topoSurface.nodes.map((node) =>
              node.nodeId === "west-0" ? { ...node, role: roundLabel } : node,
            ),
          }),
        );
      }
      if (url.pathname === "/api/probe-results") {
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at") ?? t0),
            items: [],
          }),
        );
      }
      if (url.pathname === "/api/nodes/west-0") {
        requests.push({ path: url.pathname, at: url.searchParams.get("at") });
        if (failNextRefresh) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        if (nodeRefreshDeferred !== undefined) {
          return nodeRefreshDeferred.promise;
        }
        return Promise.resolve(Response.json(makeNode(roundLabel)));
      }
      if (url.pathname === "/api/nodes/west-2") {
        requests.push({ path: url.pathname, at: url.searchParams.get("at") });
        const peer = topology.nodes.find(({ nodeId }) => nodeId === "west-2")!;
        return Promise.resolve(
          Response.json({ ...peer, role: "Retained peer" }),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    workers.restore();
    transport.mockRestore();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const Harness = defineComponent({
    setup() {
      return () => h("div", [h(TopologyView), h(ToastHost)]);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/topology", component: Harness },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/topology");
  await render(Harness, { global: { plugins: [router] } });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const toggle = page.getByRole("button", { name: "显示探针连线" });
  const tile = canvas.getByRole("link", { name: "west-0", exact: true });
  await expect.element(tile).toBeVisible();
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.element(canvas).not.toHaveAttribute("aria-busy", "true");

  // Zoom and pan away from default fitted camera.
  const rect = canvas.element().getBoundingClientRect();
  const initialBox = tile.element().getBoundingClientRect();
  canvas.element().dispatchEvent(
    new WheelEvent("wheel", {
      deltaY: -240,
      clientX: rect.left + 80,
      clientY: rect.top + 80,
      bubbles: true,
      cancelable: true,
    }),
  );
  await nextTick();
  const zoomedBox = tile.element().getBoundingClientRect();
  expect(zoomedBox.width).toBeGreaterThan(initialBox.width + 5);

  // Open west-0 drawer, switch to network tab, expand host addresses and scroll drawer.
  await tile.click();
  const drawer = page.getByRole("dialog", { name: "west-0" });
  await expect.element(drawer.getByText("Initial Site Gateway")).toBeVisible();
  await drawer.getByRole("tab", { name: "网络" }).click();
  const initialNeighbor = drawer.getByRole("row", {
    name: "west-1 本节点上报",
  });
  await expect.element(initialNeighbor).toBeVisible();
  const addressesHeading = drawer.getByRole("heading", { name: "受管地址" });
  const neighborsHeading = drawer.getByRole("heading", {
    name: "邻接节点（1）",
  });
  expect(addressesHeading.element().getBoundingClientRect().top).toBeLessThan(
    neighborsHeading.element().getBoundingClientRect().top,
  );
  const hostToggle = drawer.getByRole("button", { name: "本机内部（18）" });
  await expect.element(hostToggle).toHaveAttribute("aria-expanded", "false");
  await hostToggle.click();
  await expect.element(drawer.getByText("172.16.17.1")).toBeVisible();
  const scrollContainer = drawer
    .element()
    .querySelector<HTMLElement>(".overflow-y-auto")!;
  scrollContainer.scrollTop = 160;
  const savedScrollTop = scrollContainer.scrollTop;
  expect(savedScrollTop).toBeGreaterThan(0);

  // Trigger 30s foreground refresh with slow drawer + held layout Worker.
  roundLabel = "Refreshed Site Gateway";
  nodeRefreshDeferred = Promise.withResolvers<Response>();
  workers.hold(true);
  await vi.advanceTimersByTimeAsync(30_000);
  const t2 = Number(requests.at(-1)!.at);
  expect(t2).toBeGreaterThanOrEqual(t0 + 30_000);
  // Topology and the open drawer both used the exact same `at`.
  expect(requests.slice(-2)).toEqual([
    { path: "/api/topology", at: String(t2) },
    { path: "/api/nodes/west-0", at: String(t2) },
  ]);

  // While drawer response is still pending, neither topology nor drawer commits prematurely.
  await Promise.resolve();
  await expect.element(drawer.getByText("Initial Site Gateway")).toBeVisible();
  await expect.element(initialNeighbor).toBeInTheDocument();

  // Resolve drawer: commits atomically while Worker is held without clearing existing canvas!
  nodeRefreshDeferred.resolve(Response.json(makeNode(roundLabel)));
  nodeRefreshDeferred = undefined;
  await expect
    .element(drawer.getByText("Refreshed Site Gateway"))
    .toBeVisible();
  await expect.element(initialNeighbor).toBeInTheDocument();
  await expect.element(initialNeighbor.getByRole("button")).toBeDisabled();
  await expect.element(tile).toBeVisible();
  expect(page.getByText("正在准备拓扑…").query()).toBeNull();

  // Release second layout Worker: camera, probe toggle, selection, tab, details and scrollTop stay preserved.
  workers.controls.at(-1)!.release();
  await expect.element(initialNeighbor).not.toBeInTheDocument();
  await expect
    .element(
      drawer
        .getByRole("row", { name: "west-2 本节点上报" })
        .getByRole("button"),
    )
    .toBeEnabled();
  await Promise.resolve();
  await nextTick();
  const afterBox = tile.element().getBoundingClientRect();
  expect(afterBox.width).toBeCloseTo(zoomedBox.width, 1);
  expect(afterBox.x).toBeCloseTo(zoomedBox.x, 1);
  expect(afterBox.y).toBeCloseTo(zoomedBox.y, 1);
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.element(tile).toHaveAttribute("aria-expanded", "true");
  expect(scrollContainer.scrollTop).toBe(savedScrollTop);
  await expect.element(drawer.getByText("172.16.17.1")).toBeVisible();

  // Refresh fails on visibility return: retains round 2 state, shows round 2 observation timestamp in toast and recovers on retry.
  failNextRefresh = true;
  vi.setSystemTime(t0 + 60_000);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect
    .element(toastRegion.getByText(formatLocalTimestamp(t2)))
    .toBeVisible();
  await expect
    .element(drawer.getByText("Refreshed Site Gateway"))
    .toBeVisible();

  failNextRefresh = false;
  roundLabel = "Recovered Site Gateway";
  workers.hold(false);
  await toastRegion.getByRole("button", { name: "重试" }).click();
  await expect
    .element(drawer.getByText("Recovered Site Gateway"))
    .toBeVisible();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();

  const recoveredAt = requests.findLast(
    ({ path }) => path === "/api/topology",
  )!.at;
  const retainedPeer = drawer.getByRole("button", { name: "west-2" });
  await expect.element(retainedPeer).toBeEnabled();
  failNextRefresh = true;
  await vi.advanceTimersByTimeAsync(30_000);
  await expect
    .element(toastRegion.getByText(formatLocalTimestamp(Number(recoveredAt))))
    .toBeVisible();
  await retainedPeer.click();
  await expect
    .element(
      page.getByRole("dialog", { name: "west-2" }).getByText("Retained peer"),
    )
    .toBeVisible();
  expect(requests.at(-1)).toEqual({
    path: "/api/nodes/west-2",
    at: recoveredAt,
  });
});

it("centers layout progress and error retry in the exposed canvas area and updates when drawer toggles during layout", async ({
  onTestFinished,
}) => {
  await page.viewport(1100, 820);
  const workers = installControllableWorkers();
  workers.hold(true);
  const topology = networkSurface();
  const west0 = topology.nodes.find(({ nodeId }) => nodeId === "west-0")!;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/topology") {
        return Promise.resolve(
          Response.json({
            ...topologyWithStatus(topology),
            at: Number(url.searchParams.get("at") ?? 1000),
          }),
        );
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
        if (url.searchParams.get("at") === "2000") {
          return Promise.resolve(new Response(null, { status: 404 }));
        }
        return Promise.resolve(Response.json(west0));
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    clearToasts();
    workers.restore();
    transport.mockRestore();
    lockSession();
  });

  const Harness = defineComponent({
    setup() {
      return () => h("div", [h(TopologyView), h(ToastHost)]);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/topology", component: Harness },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/topology?at=1000");
  await render(Harness, { global: { plugins: [router] } });

  const status = page.getByRole("status").filter({ hasText: "正在准备拓扑…" });
  await expect.element(status).toBeVisible();
  await expect.poll(() => workers.controls.length).toBe(1);
  const canvasEl = document.querySelector<HTMLElement>(
    "[data-topology-canvas]",
  )!;
  const initialCanvasRect = canvasEl.getBoundingClientRect();
  const initialStatusRect = status.element().getBoundingClientRect();
  expect(initialStatusRect.left + initialStatusRect.width / 2).toBeCloseTo(
    initialCanvasRect.left + initialCanvasRect.width / 2,
    0,
  );
  expect(initialStatusRect.top + initialStatusRect.height / 2).toBeCloseTo(
    initialCanvasRect.top + initialCanvasRect.height / 2,
    0,
  );

  // Release initial layout, open west-0 drawer, then switch historical time while drawer gets 404.
  workers.controls.at(-1)!.release();
  await page.getByRole("link", { name: "west-0", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "west-0" });
  await expect
    .element(drawer.getByRole("heading", { name: "west-0" }))
    .toBeVisible();

  await router.push("/topology?at=2000");
  await expect.poll(() => workers.controls.length).toBe(2);
  // The requested node is absent at the new time, so its drawer reports the failed selection.
  const toastRegion = page.getByRole("region", { name: "通知" });
  await expect
    .element(drawer.getByRole("alert").getByRole("button", { name: "重试" }))
    .toBeVisible();
  await expect
    .element(
      drawer
        .getByRole("alert")
        .getByText("请求的对象不存在或在该观察时刻尚未记录。"),
    )
    .toBeVisible();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
  workers.controls.at(-1)!.release();

  // Triggering a re-layout via viewport aspect-ratio change while drawer is open centers progress in exposed canvas.
  await page.viewport(960, 820);
  await expect.element(status).toBeVisible();
  await expect.poll(() => workers.controls.length).toBe(3);
  const exposedCanvasRect = document
    .querySelector<HTMLElement>("[data-topology-canvas]")!
    .getBoundingClientRect();
  const drawerEl = drawer.element() as HTMLElement;
  await expect
    .poll(() =>
      Math.abs(drawerEl.getBoundingClientRect().left - drawerEl.offsetLeft),
    )
    .toBeLessThan(1);
  const drawerOpenStatusRect = status.element().getBoundingClientRect();
  const expectedExposedCenterX =
    exposedCanvasRect.left + (drawerEl.offsetLeft - exposedCanvasRect.left) / 2;
  expect(
    drawerOpenStatusRect.left + drawerOpenStatusRect.width / 2,
  ).toBeCloseTo(expectedExposedCenterX, 0);
  expect(
    drawerOpenStatusRect.top + drawerOpenStatusRect.height / 2,
  ).toBeCloseTo(exposedCanvasRect.top + exposedCanvasRect.height / 2, 0);

  // Closing the drawer mid-layout re-centers progress across the full canvas.
  await drawer.getByRole("button", { name: "关闭" }).click();
  await expect.element(drawer).not.toBeInTheDocument();
  await expect
    .element(toastRegion.getByRole("listitem"))
    .not.toBeInTheDocument();
  const recenteredRect = status.element().getBoundingClientRect();
  expect(recenteredRect.left + recenteredRect.width / 2).toBeCloseTo(
    exposedCanvasRect.left + exposedCanvasRect.width / 2,
    0,
  );
  workers.controls.at(-1)!.release();
  await expect.element(status).not.toBeInTheDocument();
});

it("centers layout error retry in the upper exposed canvas on narrow viewports with bottom drawer open", async ({
  onTestFinished,
}) => {
  await page.viewport(390, 820);
  const workers = installControllableWorkers();
  const topology = networkSurface();
  const west0 = topology.nodes.find(({ nodeId }) => nodeId === "west-0")!;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/topology") {
        return Promise.resolve(
          Response.json({
            ...topologyWithStatus(topology),
            at: Number(url.searchParams.get("at") ?? 1000),
          }),
        );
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
        return Promise.resolve(Response.json(west0));
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    workers.restore();
    transport.mockRestore();
    lockSession();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/topology", component: TopologyView },
      { path: "/nodes/:nodeId", component: { render: () => null } },
    ],
  });
  await router.push("/topology?at=1000");
  await render(TopologyView, { global: { plugins: [router] } });

  const tile = page.getByRole("link", { name: "west-0", exact: true });
  await expect.element(tile).toBeVisible();
  await tile.click();
  const drawer = page.getByRole("dialog", { name: "west-0" });
  await expect
    .element(drawer.getByRole("heading", { name: "west-0" }))
    .toBeVisible();

  // Switch historical moment while bottom drawer is open and fail initial worker load.
  workers.failNextCreation();
  await router.push("/topology?at=2000");
  const alert = page.getByRole("alert");
  await expect.element(alert).toBeVisible();
  await expect
    .element(alert.getByText("拓扑布局生成失败，请重试。"))
    .toBeVisible();
  expect(alert.element().textContent).not.toMatch(/工作线程|worker/iu);
  const canvasEl = document.querySelector<HTMLElement>(
    "[data-topology-canvas]",
  )!;
  const drawerEl = drawer.element() as HTMLElement;
  const canvasRect = canvasEl.getBoundingClientRect();
  const alertRect = alert.element().getBoundingClientRect();
  expect(alertRect.left + alertRect.width / 2).toBeCloseTo(
    canvasRect.left + canvasRect.width / 2,
    0,
  );
  expect(alertRect.top + alertRect.height / 2).toBeCloseTo(
    canvasRect.top + drawerEl.offsetTop / 2,
    0,
  );

  await alert.getByRole("button", { name: "重试" }).click();
  await expect.element(alert).not.toBeInTheDocument();
  await expect.element(tile).toBeVisible();
});

it("renders failed and insufficient probe link tooltips with Chinese status without leaking fallback English", async () => {
  await page.viewport(1100, 820);
  const surface = networkSurface();
  surface.probeLinks = [
    {
      kind: "probe",
      linkId: "probe:failed-link",
      probeId: "failed-link",
      name: "Failed cross probe",
      sourceId: "north-0",
      targetId: "south-0",
      status: "failed",
      errorCode: "probe_evaluation_failed",
      error: "timeout 50ms",
    },
    {
      kind: "probe",
      linkId: "probe:insuff-link",
      probeId: "insuff-link",
      name: "Insufficient cross probe",
      sourceId: "north-1",
      targetId: "south-1",
      status: "insufficient",
      coverage: { retainedFrom: surface.at - 30_000 },
    },
  ];
  await renderSurfaceView(TopologyView, "/topology", {
    "/api/topology?include=status%2CprobeLinks": topologyWithStatus(surface),
  });
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const toggle = page.getByRole("button", { name: "显示探针连线" });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");

  const failedRoute = canvas
    .getByRole("img", { name: "north-0 → south-0（Failed cross probe）" })
    .element();
  showLinkTooltip(failedRoute);
  const tooltip = page.getByRole("tooltip");
  await expect
    .element(tooltip)
    .toHaveTextContent("Failed cross probe，执行失败（timeout 50ms）");
  const failedText = tooltip.element().textContent ?? "";
  expect(failedText).toContain("执行失败");
  expect(failedText).toContain("timeout 50ms");
  expect(failedText).not.toContain("未知");

  hideLinkTooltip(failedRoute);
  await expect.element(tooltip).not.toBeInTheDocument();

  const insuffRoute = canvas
    .getByRole("img", {
      name: "north-1 → south-1（Insufficient cross probe）",
    })
    .element();
  showLinkTooltip(insuffRoute);
  await expect
    .element(tooltip)
    .toHaveTextContent(
      `Insufficient cross probe，数据不足（保留起点 ${formatLocalTimestamp(surface.at - 30_000)}）`,
    );
  const insuffText = tooltip.element().textContent ?? "";
  expect(insuffText).toContain("数据不足");
  expect(insuffText).toContain("保留起点");
});

it("opens the pure-code probe inspector from a probe link without outcome banners", async () => {
  await page.viewport(1100, 820);
  const surface = networkSurface();
  surface.probeLinks = [
    {
      kind: "probe",
      linkId: "probe:south-probe",
      probeId: "south-probe",
      name: "South reachability",
      sourceId: "north-0",
      targetId: "south-0",
      status: "evaluated",
      verdict: { state: "down", reading: { value: "443/tcp" } },
    },
    {
      kind: "probe",
      linkId: "probe:failed-link",
      probeId: "failed-link",
      name: "Failed cross probe",
      sourceId: "north-1",
      targetId: "south-1",
      status: "failed",
      errorCode: "probe_evaluation_failed",
      error: "timeout 50ms",
    },
  ];
  const def = (
    probeId: string,
    name: string,
    source: string,
  ): ProbeDefinitionResponse => ({
    at: surface.at,
    probeId,
    status: "active",
    revisionId: 1,
    activatedAt: surface.at - 1_000,
    header: { name, source: "north-0", target: { node: "south-0" } },
    sourceId: "north-0",
    targetId: "south-0",
    source,
    revisions: [{ revisionId: 1, activatedAt: surface.at - 1_000, source }],
  });
  await renderSurfaceView(TopologyView, `/topology?at=${surface.at}`, {
    [`/api/topology?at=${surface.at}&include=status%2CprobeLinks`]:
      topologyWithStatus(surface),
    [`/api/probes/south-probe/definition?at=${surface.at}`]: def(
      "south-probe",
      "South reachability",
      "export default probe((ctx) => ctx.down({ value: '443/tcp' }));",
    ),
    [`/api/probes/failed-link/definition?at=${surface.at}`]: def(
      "failed-link",
      "Failed cross probe",
      "export default probe(() => { throw new Error('timeout'); });",
    ),
  });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  await expect
    .element(page.getByRole("button", { name: "显示探针连线" }))
    .toHaveAttribute("aria-pressed", "true");
  const route = (name: string) =>
    canvas.getByRole("img", { name, exact: true });
  const tooltip = page.getByRole("tooltip");

  const evaluatedRoute = route("north-0 → south-0（South reachability）");
  showLinkTooltip(evaluatedRoute.element());
  await expect
    .element(tooltip)
    .toHaveTextContent("South reachability，故障，443/tcp");
  hideLinkTooltip(evaluatedRoute.element());
  await expect.element(tooltip).not.toBeInTheDocument();

  evaluatedRoute
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  const evaluatedDialog = page.getByRole("dialog", {
    name: "South reachability",
  });
  await expect.element(evaluatedDialog).toBeVisible();
  await expect
    .element(evaluatedDialog.getByText("probes/south-probe.ts"))
    .toBeVisible();
  await expect
    .element(evaluatedDialog.getByText(/export default probe/u))
    .toBeVisible();
  expect(evaluatedDialog.getByText("故障", { exact: true }).query()).toBeNull();
  expect(evaluatedDialog.getByText("上次确认").query()).toBeNull();
  await evaluatedDialog.getByRole("button", { name: "关闭" }).click();
  await expect.element(evaluatedDialog).not.toBeInTheDocument();

  const failedRoute = route("north-1 → south-1（Failed cross probe）");
  failedRoute
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  const failedDialog = page.getByRole("dialog", {
    name: "Failed cross probe",
  });
  await expect.element(failedDialog).toBeVisible();
  await expect
    .element(failedDialog.getByText("probes/failed-link.ts"))
    .toBeVisible();
  await expect
    .element(failedDialog.getByText(/throw new Error/u))
    .toBeVisible();
  expect(failedDialog.getByText("探针执行失败").query()).toBeNull();
});

it("updates an open probe inspector definition when the observation time changes", async () => {
  await page.viewport(1100, 820);
  const surface = networkSurface();
  const link: ProbeLink = {
    kind: "probe",
    linkId: "probe:current",
    probeId: "current",
    name: "Current probe",
    sourceId: "north-0",
    targetId: "south-0",
    status: "evaluated",
    verdict: { state: "down", reading: { value: "timeout" } },
  };
  surface.probeLinks = [link];
  const firstAt = surface.at;
  const secondAt = firstAt + 60_000;
  const def = (at: number, source: string): ProbeDefinitionResponse => ({
    at,
    probeId: "current",
    status: "active",
    revisionId: 1,
    activatedAt: at - 1_000,
    header: {
      name: "Current probe",
      source: "north-0",
      target: { node: "south-0" },
    },
    sourceId: "north-0",
    targetId: "south-0",
    source,
    revisions: [{ revisionId: 1, activatedAt: at - 1_000, source }],
  });
  const router = await renderSurfaceView(
    TopologyView,
    `/topology?at=${firstAt}`,
    {
      [`/api/topology?at=${firstAt}&include=status%2CprobeLinks`]:
        topologyWithStatus(surface),
      [`/api/topology?at=${secondAt}&include=status%2CprobeLinks`]:
        topologyWithStatus({
          ...surface,
          at: secondAt,
          probeLinks: [link],
        }),
      [`/api/probes/current/definition?at=${firstAt}`]: def(
        firstAt,
        "export default probe((ctx) => ctx.down({ value: 'timeout' }));",
      ),
      [`/api/probes/current/definition?at=${secondAt}`]: def(
        secondAt,
        "export default probe((ctx) => ctx.up());",
      ),
    },
  );

  await expect
    .element(page.getByRole("button", { name: "显示探针连线" }))
    .toHaveAttribute("aria-pressed", "true");
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const route = canvas.getByRole("img", {
    name: "north-0 → south-0（Current probe）",
  });
  route.element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  const dialog = page.getByRole("dialog", { name: "Current probe" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText(/ctx\.down/u)).toBeVisible();

  await router.push(`/topology?at=${secondAt}`);
  await expect.element(dialog.getByText(/ctx\.up/u)).toBeVisible();
  expect(dialog.getByText(/ctx\.down/u).query()).toBeNull();
});

it("clears the probe link tooltip when opening the probe inspector from the canvas", async () => {
  await page.viewport(1100, 820);
  const surface = networkSurface();
  surface.probeLinks = [
    {
      kind: "probe",
      linkId: "probe:current",
      probeId: "current",
      name: "Current probe",
      sourceId: "north-0",
      targetId: "south-0",
      status: "evaluated",
      verdict: { state: "up" },
    },
  ];
  await renderSurfaceView(TopologyView, `/topology?at=${surface.at}`, {
    [`/api/topology?at=${surface.at}&include=status%2CprobeLinks`]:
      topologyWithStatus(surface),
    [`/api/probes/current/definition?at=${surface.at}`]: {
      at: surface.at,
      probeId: "current",
      status: "active",
      revisionId: 1,
      activatedAt: surface.at - 1_000,
      header: {
        name: "Current probe",
        source: "north-0",
        target: { node: "south-0" },
      },
      sourceId: "north-0",
      targetId: "south-0",
      source: "export default probe((ctx) => ctx.up());",
      revisions: [
        {
          revisionId: 1,
          activatedAt: surface.at - 1_000,
          source: "export default probe((ctx) => ctx.up());",
        },
      ],
    } satisfies ProbeDefinitionResponse,
  });

  await expect
    .element(page.getByRole("button", { name: "显示探针连线" }))
    .toHaveAttribute("aria-pressed", "true");
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const route = canvas.getByRole("img", {
    name: "north-0 → south-0（Current probe）",
  });
  showLinkTooltip(route.element());
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toBeVisible();
  expect(document.querySelector("[role='tooltip']")).not.toBeNull();
  route.element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await expect
    .element(page.getByRole("dialog", { name: "Current probe" }))
    .toBeVisible();
  await new Promise(requestAnimationFrame);
  expect(document.querySelector("[role='tooltip']")).toBeNull();
});

it("does not overflow the viewport or redraw the topology when opening, switching, closing, and reopening the node drawer", async () => {
  await page.viewport(1280, 820);
  const surface = networkSurface();
  const [first, second] = surface.nodes;
  await renderSurfaceView(TopologyView, `/topology?at=${surface.at}`, {
    [`/api/topology?at=${surface.at}&include=status%2CprobeLinks`]:
      topologyWithStatus(surface),
    [`/api${first!.href}?at=${surface.at}`]: first,
    [`/api/probe-results?at=${surface.at}&node=${first!.nodeId}&include=recent%2Cavailability&nodeScope=endpoints`]:
      { at: surface.at, items: [] },
    [`/api${second!.href}?at=${surface.at}`]: second,
    [`/api/probe-results?at=${surface.at}&node=${second!.nodeId}&include=recent%2Cavailability&nodeScope=endpoints`]:
      { at: surface.at, items: [] },
  });

  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const firstTile = canvas.getByRole("link", {
    name: first!.title,
    exact: true,
  });
  const secondTile = canvas.getByRole("link", {
    name: second!.title,
    exact: true,
  });
  await expect.element(firstTile).toBeVisible();

  const svg = canvas.element() as unknown as SVGSVGElement;
  const initialViewBox = svg.getAttribute("viewBox");
  const initialRect = svg.getBoundingClientRect();
  let sawRedrawOverlay = false;
  let maxOverflowX = 0;

  const sampleDuring = async (action: () => Promise<void>) => {
    const observer = new MutationObserver(() => {
      if (document.querySelector("[data-topology-status-overlay]")) {
        sawRedrawOverlay = true;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const stopAt = performance.now() + 260;
    const poll = () => {
      const overflow =
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth;
      if (overflow > maxOverflowX) maxOverflowX = overflow;
      if (document.querySelector("[data-topology-status-overlay]")) {
        sawRedrawOverlay = true;
      }
      if (performance.now() < stopAt) requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    try {
      await action();
      await new Promise((resolve) => setTimeout(resolve, 260));
    } finally {
      observer.disconnect();
    }
  };

  // First open: must not overflow horizontally or flash the redraw overlay.
  await sampleDuring(async () => {
    await firstTile.click();
    await expect
      .element(page.getByRole("dialog", { name: first!.title }))
      .toBeVisible();
  });
  expect(maxOverflowX).toBe(0);
  expect(sawRedrawOverlay).toBe(false);
  expect(svg.getAttribute("viewBox")).toBe(initialViewBox);
  expect(svg.getBoundingClientRect().height).toBe(initialRect.height);

  // Switch nodes while drawer stays open.
  await sampleDuring(async () => {
    await secondTile.click();
    await expect
      .element(page.getByRole("dialog", { name: second!.title }))
      .toBeVisible();
  });

  // Close drawer and reopen another node: still zero overflow and zero redraw.
  await page.getByRole("button", { name: "关闭" }).click();
  await expect
    .element(page.getByRole("dialog", { name: second!.title }))
    .not.toBeInTheDocument();

  await sampleDuring(async () => {
    await firstTile.click();
    await expect
      .element(page.getByRole("dialog", { name: first!.title }))
      .toBeVisible();
  });
  expect(maxOverflowX).toBe(0);
  expect(sawRedrawOverlay).toBe(false);
  expect(svg.getAttribute("viewBox")).toBe(initialViewBox);
  expect(svg.getBoundingClientRect().height).toBe(initialRect.height);
});
