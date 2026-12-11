import type {
  NodeSurface,
  ProbeLink,
  TopologyLink,
  TopologyNodeWithStatus,
  TopologySurface,
  TopologyWithStatusAndProbeLinks,
} from "@enoki/core";
import ELK, {
  type ElkExtendedEdge,
  type ElkNode,
  type ElkPoint,
  type ElkEdgeSection,
} from "elkjs/lib/elk-api.js";
import workerUrl from "elkjs/lib/elk-worker.min.js?url";

import { routeProbe } from "./topology-probe-route.ts";

const tileHeight = 36;

export type TopologyRenderNode = TopologyNodeWithStatus | NodeSurface;
export type TopologyRenderSurface =
  | TopologyWithStatusAndProbeLinks
  | TopologySurface;

type Bounds = ElkPoint & { width: number; height: number };
type Tile = Bounds & { id: string; node: TopologyRenderNode };
type Frame = Bounds & { id: string; kind: "lan" | "host"; title: string };
type GatewayLink = TopologyLink & { kind: "gateway" };
export type TopologyPath = (GatewayLink | ProbeLink) & {
  d: string;
  label: string;
  sourceTitle: string;
  targetTitle: string;
};
type Layout = {
  width: number;
  height: number;
  frames: Frame[];
  tiles: Tile[];
  paths: TopologyPath[];
  probes: {
    probe: ProbeLink;
    source: Tile;
    target: Tile;
    portPosition: number;
  }[];
};

function tilePair(source: string, target: string): string {
  return JSON.stringify([source, target].sort());
}

function pathFor(
  link: GatewayLink | ProbeLink,
  d: string,
  sourceTitle: string,
  targetTitle: string,
): TopologyPath {
  return {
    ...link,
    d,
    label: `${sourceTitle} → ${targetTitle}${"probeId" in link ? ` · ${link.name}` : ""}`,
    sourceTitle,
    targetTitle,
  };
}

function distance(a: ElkPoint, b: ElkPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function approach(corner: ElkPoint, end: ElkPoint, amount: number): ElkPoint {
  const ratio = amount / distance(corner, end);
  return {
    x: corner.x + (end.x - corner.x) * ratio,
    y: corner.y + (end.y - corner.y) * ratio,
  };
}

function roundedPath(
  {
    startPoint,
    bendPoints,
    endPoint,
  }: Pick<ElkEdgeSection, "startPoint" | "bendPoints" | "endPoint">,
  maxRadius = 8,
): string {
  const points = [startPoint, ...(bendPoints ?? []), endPoint];
  let path = `M${startPoint.x},${startPoint.y}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const before = points[index - 1]!;
    const corner = points[index]!;
    const after = points[index + 1]!;
    const radius = Math.min(
      maxRadius,
      distance(before, corner) / 2,
      distance(corner, after) / 2,
    );
    if (radius === 0) {
      path += `L${corner.x},${corner.y}`;
      continue;
    }
    const start = approach(corner, before, radius);
    const end = approach(corner, after, radius);
    path += `L${start.x},${start.y}Q${corner.x},${corner.y} ${end.x},${end.y}`;
  }
  return `${path}L${endPoint.x},${endPoint.y}`;
}

// Layered routes cross-hierarchy edges in compound graphs, but does not pack
// their disconnected components. Keep each top-level subtree intact for packing.
function connectedComponents(
  children: ElkNode[],
  edges: ElkExtendedEdge[],
  direction: "RIGHT" | "DOWN",
): ElkNode[] {
  const subtreeById = new Map<string, string>();
  function indexSubtree(node: ElkNode, subtree: string): void {
    subtreeById.set(node.id, subtree);
    for (const child of node.children ?? []) indexSubtree(child, subtree);
  }
  for (const child of children) indexSubtree(child, child.id);

  const parentById = new Map<string, string>();
  function find(id: string): string {
    let parent = parentById.get(id);
    while (parent !== undefined) {
      const grandparent = parentById.get(parent);
      if (grandparent !== undefined) parentById.set(id, grandparent);
      id = parent;
      parent = grandparent;
    }
    return id;
  }
  for (const edge of edges) {
    const source = find(subtreeById.get(edge.sources[0]!)!);
    const target = find(subtreeById.get(edge.targets[0]!)!);
    if (source !== target) parentById.set(target, source);
  }

  const components = new Map<
    string,
    ElkNode & { children: ElkNode[]; edges: ElkExtendedEdge[] }
  >();
  const layoutOptions = {
    "elk.algorithm": "layered",
    "elk.direction": direction,
    "elk.edgeRouting": "ORTHOGONAL",
    "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    "elk.layered.spacing.nodeNodeBetweenLayers": "48",
    "elk.spacing.nodeNode": "30",
    "elk.padding": "[top=0,left=0,bottom=0,right=0]",
  };
  for (const child of children) {
    const id = find(child.id);
    const component = components.get(id);
    if (component !== undefined) {
      component.children.push(child);
    } else {
      components.set(id, {
        id: `component:${components.size}`,
        children: [child],
        edges: [],
        layoutOptions,
      });
    }
  }
  for (const edge of edges) {
    const id = find(subtreeById.get(edge.sources[0]!)!);
    components.get(id)!.edges.push(edge);
  }
  return [...components.values()];
}

// Give each drawing its own worker so resizing or leaving the view can cancel
// obsolete ELK work. Its layout promise alone does not report worker load errors.
async function layoutGraph(
  graph: ElkNode,
  signal: AbortSignal,
): Promise<ElkNode> {
  signal.throwIfAborted();
  const worker = new Worker(workerUrl);
  const listeners = new AbortController();
  try {
    return await new Promise<ElkNode>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        signal: listeners.signal,
      });
      worker.onerror = (event) =>
        reject(
          new Error(event.message || "Topology layout worker failed to load"),
        );
      worker.onmessageerror = () =>
        reject(new Error("Could not read the topology layout"));
      const engine = new ELK({
        algorithms: ["layered", "rectpacking"],
        workerFactory: () => worker,
      });
      engine.layout(graph).then(resolve, reject);
    });
  } finally {
    listeners.abort();
    worker.terminate();
  }
}

/** Computes Web-only geometry in root coordinates for one cancellable drawing. */
export async function layoutTopology(
  surface: TopologyRenderSurface,
  aspectRatio: number,
  signal: AbortSignal,
): Promise<Layout> {
  const portrait = aspectRatio < 1;
  const tileWidth = portrait ? 148 : 172;
  const padding = portrait
    ? "[top=30,left=12,bottom=12,right=12]"
    : "[top=36,left=20,bottom=20,right=20]";
  const nodeById = new Map(surface.nodes.map((node) => [node.nodeId, node]));
  const scopeBoxes = new Map<string, ElkNode>();
  const memberCount = new Map<string, number>();
  const hosted = new Map<string, TopologyRenderNode[]>();
  for (const node of surface.nodes) {
    for (const scope of node.lanScopes)
      memberCount.set(scope, (memberCount.get(scope) ?? 0) + 1);
    if (node.parentId === undefined || !nodeById.has(node.parentId)) continue;
    const children = hosted.get(node.parentId) ?? [];
    children.push(node);
    hosted.set(node.parentId, children);
  }
  const tileNodes = new Map<string, TopologyRenderNode>();
  const frameLabels = new Map<string, { kind: Frame["kind"]; title: string }>();
  const primary = new Map<string, string | undefined>();
  function compound(
    id: string,
    kind: Frame["kind"],
    title: string,
    children: ElkNode[],
  ): ElkNode {
    frameLabels.set(id, { kind, title });
    return {
      id,
      layoutOptions: { "elk.padding": padding, "elk.spacing.nodeNode": "22" },
      children,
    };
  }
  function tileId(nodeId: string, extraScope?: string): string {
    return JSON.stringify([nodeId, extraScope]);
  }
  function tile(node: TopologyRenderNode, extraScope?: string): ElkNode {
    const id = tileId(node.nodeId, extraScope);
    tileNodes.set(id, node);
    return { id, width: tileWidth, height: tileHeight };
  }
  function nodeGroup(node: TopologyRenderNode, scope?: string): ElkNode {
    primary.set(node.nodeId, scope);
    const appearance = tile(node);
    const children = hosted.get(node.nodeId);
    return children === undefined
      ? appearance
      : compound(`host:${node.nodeId}`, "host", node.title, [
          appearance,
          ...children.map((child) => nodeGroup(child, scope)),
        ]);
  }
  const children: ElkNode[] = [];
  for (const scope of surface.lanScopes) {
    if ((memberCount.get(scope.scopeKey) ?? 0) < 2) continue;
    const box = compound(scope.scopeKey, "lan", scope.cidrs.join(", "), []);
    scopeBoxes.set(scope.scopeKey, box);
    children.push(box);
  }
  for (const node of surface.nodes) {
    if (node.parentId !== undefined && nodeById.has(node.parentId)) continue;
    const scope = node.lanScopes.find((key) => scopeBoxes.has(key));
    const box = scope === undefined ? undefined : scopeBoxes.get(scope);
    (box?.children ?? children).push(nodeGroup(node, scope));
  }
  // A node with multiple LAN memberships still opens the same detail from every domain.
  for (const node of surface.nodes) {
    for (const scope of node.lanScopes) {
      if (scope !== primary.get(node.nodeId))
        scopeBoxes.get(scope)?.children?.push(tile(node, scope));
    }
  }
  function linkTiles({ sourceId, targetId }: TopologyLink | ProbeLink) {
    const common = nodeById
      .get(sourceId)
      ?.lanScopes.find(
        (scope) =>
          scopeBoxes.has(scope) &&
          nodeById.get(targetId)?.lanScopes.includes(scope),
      );
    return [
      tileId(sourceId, common === primary.get(sourceId) ? undefined : common),
      tileId(targetId, common === primary.get(targetId) ? undefined : common),
    ] as const;
  }
  const links = surface.links.filter(
    (link): link is GatewayLink =>
      link.kind === "gateway" &&
      nodeById.has(link.sourceId) &&
      nodeById.has(link.targetId),
  );
  const edges = links.map((link) => {
    const [source, target] = linkTiles(link);
    return {
      id: link.linkId,
      sources: [source],
      targets: [target],
    };
  });
  const root = await layoutGraph(
    {
      id: "topology",
      children: connectedComponents(
        children,
        edges,
        portrait ? "DOWN" : "RIGHT",
      ),
      layoutOptions: {
        "elk.algorithm": "rectpacking",
        "elk.aspectRatio": String(aspectRatio),
        "elk.padding": "[top=12,left=12,bottom=12,right=12]",
        "elk.spacing.nodeNode": "18",
        "elk.json.shapeCoords": "ROOT",
        "elk.json.edgeCoords": "ROOT",
      },
    },
    signal,
  );
  const frames: Frame[] = [];
  const tiles: Tile[] = [];
  function collect(items: ElkNode[]): void {
    for (const item of items) {
      const bounds = {
        id: item.id,
        x: item.x ?? 0,
        y: item.y ?? 0,
        width: item.width ?? 0,
        height: item.height ?? 0,
      };
      const frame = frameLabels.get(item.id);
      const node = tileNodes.get(item.id);
      if (frame !== undefined) frames.push({ ...bounds, ...frame });
      if (node !== undefined) tiles.push({ ...bounds, node });
      collect(item.children ?? []);
    }
  }
  collect(root.children ?? []);
  const linkById = new Map(links.map((link) => [link.linkId, link]));
  const paths = (root.children ?? [])
    .flatMap(({ edges }) => edges ?? [])
    .flatMap((edge) => {
      const link = linkById.get(edge.id);
      if (link === undefined || !edge.sections?.length) return [];
      return [
        pathFor(
          link,
          edge.sections.map((section) => roundedPath(section)).join(" "),
          nodeById.get(link.sourceId)!.title,
          nodeById.get(link.targetId)!.title,
        ),
      ];
    });
  const tilesById = new Map(tiles.map((tile) => [tile.id, tile]));
  const probesByPair = new Map<
    string,
    { probe: ProbeLink; source: Tile; target: Tile }[]
  >();
  for (const probe of surface.probeLinks ?? []) {
    const [sourceId, targetId] = linkTiles(probe);
    const source = tilesById.get(sourceId);
    const target = tilesById.get(targetId);
    if (source === undefined || target === undefined || source === target)
      continue;
    const pair = tilePair(sourceId, targetId);
    const probes = probesByPair.get(pair) ?? [];
    probes.push({ probe, source, target });
    probesByPair.set(pair, probes);
  }
  const gatewayPairs = new Set(
    edges.map(({ sources, targets }) => tilePair(sources[0]!, targets[0]!)),
  );
  const probes = [...probesByPair].flatMap(([pair, group]) => {
    const hasGateway = gatewayPairs.has(pair);
    const lastPort = group.length - 1 + Number(hasGateway);
    // Leave the middle lane available to the gateway of a shared pair.
    return group.map((probe, index) => {
      const port = hasGateway && index >= group.length / 2 ? index + 1 : index;
      return { ...probe, portPosition: lastPort === 0 ? 0.5 : port / lastPort };
    });
  });
  return {
    width: root.width ?? 1,
    height: root.height ?? 1,
    frames,
    tiles,
    paths,
    probes,
  };
}

export function layoutProbePaths(layout: Layout): TopologyPath[] {
  const paths: TopologyPath[] = [];
  for (const { probe, source, target, portPosition } of layout.probes) {
    for (const clearance of [8, 0]) {
      const route = routeProbe(
        layout.tiles,
        source,
        target,
        clearance,
        portPosition,
      );
      if (route === undefined) continue;
      paths.push(
        pathFor(
          probe,
          roundedPath(route, clearance),
          source.node.title,
          target.node.title,
        ),
      );
      break;
    }
  }
  return paths;
}
