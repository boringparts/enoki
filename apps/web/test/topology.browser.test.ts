import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import TopologyCanvas from "../src/TopologyCanvas.vue";
import TopologyView from "../src/TopologyView.vue";

import "../src/style.css";
import { networkSurface } from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

it("fits nested LAN and host frames and routes the dense graph around its tiles", async () => {
  await page.viewport(1100, 820);
  const topology = networkSurface();
  topology.lanScopes.push({ scopeKey: "single", cidrs: ["192.168.70.0/24"] });
  topology.nodes
    .find((node) => node.nodeId === "north-0")!
    .lanScopes.unshift("single");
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
  const toggle = page.getByRole("checkbox", { name: "显示检查" });
  await expect.element(toggle).toBeVisible();
  const tiles = canvas.getByRole("link");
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
  const routes = canvas.getByRole("img", { name: / → /u });
  const probe = canvas.getByRole("img", {
    name: "north-0 → south-0 · Probe south-0",
  });
  expect(routes.elements()).toHaveLength(21);
  await expect.element(probe).not.toBeInTheDocument();
  await toggle.click();
  await expect.element(probe).toBeVisible();
  expect(positions()).toEqual(before);
  expect(routes.elements()).toHaveLength(22);

  const boxes = new Map(
    tiles
      .elements()
      .map((tile) => [
        tile.getAttribute("aria-label")!,
        tile.closest("foreignObject")!.getBBox(),
      ]),
  );
  let roundedTurn = false;
  for (const link of [...topology.links, ...topology.checkLinks]) {
    const label = `${link.sourceId} → ${link.targetId}${"name" in link ? ` · ${link.name}` : ""}`;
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
  await expect.element(probe).not.toBeInTheDocument();
  expect(positions()).toEqual(before);
});

it("spotlights direct paths and opens the selected node's whiteboard drawer", async () => {
  await page.viewport(1100, 820);
  const topology = networkSurface();
  const gateway = topology.nodes.find(({ nodeId }) => nodeId === "west-0")!;
  await renderSurfaceView(TopologyView, "/topology", {
    "/api/topology": topology,
    "/api/nodes/west-0": { ...gateway, role: "Site gateway" },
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
  const strokePoint = Array.from({ length: 19 }, (_, index) => {
    const point = path.getPointAtLength(
      (path.getTotalLength() * (index + 1)) / 20,
    );
    return point.matrixTransform(path.getScreenCTM()!);
  }).find(({ x, y }) =>
    hostPath
      .element()
      .contains(document.elementFromPoint(Math.floor(x), Math.floor(y))),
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
  await expect
    .element(drawer.getByRole("link", { name: "打开完整白板" }))
    .toHaveAttribute("href", "/nodes/west-0");
  await expect.element(gatewayTile).toHaveAttribute("aria-expanded", "true");
  await drawer.getByRole("button", { name: "关闭" }).click();
  await expect.element(drawer).not.toBeInTheDocument();
  await expect.element(gatewayTile).toHaveFocus();
});

it("retries a replay with missing check links or node fields and accepts empty links", async () => {
  const { at, nodes } = networkSurface();
  const node = nodes[0]!;
  const topology = { at, links: [], lanScopes: [], nodes: [node] };
  const path = `/api/topology?at=${at}`;
  const responses: Record<string, unknown> = { [path]: topology };
  await renderSurfaceView(TopologyView, `/topology?at=${at}`, responses);
  const retry = page.getByRole("button", { name: "重试" });
  await expect.element(retry).toBeVisible();
  responses[path] = {
    ...topology,
    checkLinks: [],
    nodes: [{ ...node, checks: undefined }],
  };
  await retry.click();
  await expect.element(retry).toBeVisible();
  responses[path] = { ...topology, checkLinks: [] };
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
      switch (url.pathname + url.search) {
        case "/api/topology?at=0":
          return Promise.resolve(Response.json({ ...topology, at: 0 }));
        case "/api/nodes/west-0?at=0": {
          const { promise, resolve } = Promise.withResolvers<Response>();
          pending.push({ signal: init?.signal, resolve });
          return promise;
        }
        case "/api/nodes/west-1?at=0": {
          const node = attempted ? second : { ...second, checks: undefined };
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
    routes: [{ path: "/topology", component: TopologyView }],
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
