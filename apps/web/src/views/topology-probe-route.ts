import type { ElkPoint } from "elkjs/lib/elk-api.js";

type TileBounds = ElkPoint & { width: number; height: number };

function outline(tile: TileBounds, clearance: number) {
  return {
    left: tile.x - clearance,
    right: tile.x + tile.width + clearance,
    top: tile.y - clearance,
    bottom: tile.y + tile.height + clearance,
  };
}

function ports(tile: TileBounds, clearance: number, position: number) {
  const { left, right, top, bottom } = outline(tile, 0);
  const inset = 3;
  const x = left + inset + (tile.width - 2 * inset) * position;
  const y = top + inset + (tile.height - 2 * inset) * position;
  return [
    { edge: { x: left, y }, outside: { x: left - clearance, y } },
    { edge: { x: right, y }, outside: { x: right + clearance, y } },
    { edge: { x, y: top }, outside: { x, y: top - clearance } },
    { edge: { x, y: bottom }, outside: { x, y: bottom + clearance } },
  ];
}

/**
 * Route over fixed tile positions using lanes along tile outlines.
 * The port position ranges from 0 to 1 along an edge. A blocked search returns
 * undefined so the caller can retry with less clearance.
 */
export function routeProbe(
  tiles: readonly TileBounds[],
  source: TileBounds,
  target: TileBounds,
  clearance: number,
  portPosition: number,
):
  | { startPoint: ElkPoint; bendPoints: ElkPoint[]; endPoint: ElkPoint }
  | undefined {
  const obstacles = tiles.map((tile) => outline(tile, clearance));
  const starts = ports(source, clearance, portPosition);
  const ends = ports(target, clearance, portPosition);
  const portPoints = [...starts, ...ends].map(({ outside }) => outside);
  const xs = [
    ...new Set([
      ...obstacles.flatMap(({ left, right }) => [left, right]),
      ...portPoints.map(({ x }) => x),
    ]),
  ].sort((a, b) => a - b);
  const ys = [
    ...new Set([
      ...obstacles.flatMap(({ top, bottom }) => [top, bottom]),
      ...portPoints.map(({ y }) => y),
    ]),
  ].sort((a, b) => a - b);

  function clear(from: ElkPoint, to: ElkPoint): boolean {
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    return !obstacles.some(
      ({ left, right, top, bottom }) =>
        left < maxX && right > minX && top < maxY && bottom > minY,
    );
  }

  const key = ({ x, y }: ElkPoint) => ys.indexOf(y) * xs.length + xs.indexOf(x);
  const point = (index: number) => ({
    x: xs[index % xs.length]!,
    y: ys[Math.floor(index / xs.length)]!,
  });
  const availableStarts = new Map(
    starts
      .filter(({ outside }) => clear(outside, outside))
      .map(({ edge, outside }) => [key(outside), edge] as const),
  );
  const destinations = new Map(
    ends.map(({ edge, outside }) => [key(outside), edge]),
  );
  const queue = [...availableStarts.keys()];
  const predecessor = new Map<number, number | undefined>(
    queue.map((index) => [index, undefined]),
  );
  for (let step = 0; step < queue.length; step++) {
    const index = queue[step]!;
    const end = destinations.get(index);
    if (end !== undefined) {
      const path = [end];
      let current = index;
      while (true) {
        path.push(point(current));
        const previous = predecessor.get(current);
        if (previous === undefined) break;
        current = previous;
      }
      path.push(availableStarts.get(current)!);
      path.reverse();
      const bends = path.slice(1, -1).filter((middle, offset) => {
        const before = path[offset]!;
        const after = path[offset + 2]!;
        return !(
          (before.x === middle.x && middle.x === after.x) ||
          (before.y === middle.y && middle.y === after.y)
        );
      });
      return { startPoint: path[0]!, bendPoints: bends, endPoint: end };
    }

    const column = index % xs.length;
    const row = Math.floor(index / xs.length);
    const from = point(index);
    for (const [x, y] of [
      [column - 1, row],
      [column + 1, row],
      [column, row - 1],
      [column, row + 1],
    ] as const) {
      if (x < 0 || y < 0 || x >= xs.length || y >= ys.length) continue;
      const next = y * xs.length + x;
      if (predecessor.has(next) || !clear(from, point(next))) continue;
      predecessor.set(next, index);
      queue.push(next);
    }
  }
  return undefined;
}
