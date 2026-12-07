import type { TopologySurface } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

import type { ObservationFrame } from "./rule-data.ts";

export type SnapshotDirectoryKey = "base" | "links" | "status";

export type SnapshotDirectoryEntry = {
  readonly topology: TopologySurface;
  readonly validUntilNow: number;
};

export type ReadSnapshotEntry = {
  readonly frame: ObservationFrame;
  readonly directories: Map<SnapshotDirectoryKey, SnapshotDirectoryEntry>;
};

type DatabaseSnapshotCache = {
  readonly generation: number;
  readonly entries: Map<string, ReadSnapshotEntry>;
};

function freezeTopology(topology: TopologySurface): TopologySurface {
  for (const node of topology.nodes) Object.freeze(node);
  Object.freeze(topology.nodes);
  Object.freeze(topology.lanScopes);
  Object.freeze(topology.links);
  Object.freeze(topology.checkLinks);
  if (topology.probeLinks !== undefined) Object.freeze(topology.probeLinks);
  return Object.freeze(topology);
}

function freezeFrame(frame: ObservationFrame): ObservationFrame {
  freezeTopology(frame.topology);
  Object.freeze(frame.refs);
  Object.freeze(frame.retiredRefs);
  return Object.freeze(frame);
}

/**
 * Bounded LRU read-snapshot memoizer keyed by `(database, writeGeneration, at, includeRetiredNode)`.
 * Any committed transaction increments `writeGeneration`, discarding prior entries immediately.
 */
export function createSnapshotCache(
  onLookup?: (hit: boolean) => void,
  maxEntries = 32,
) {
  const byDatabase = new WeakMap<CenterDatabase, DatabaseSnapshotCache>();

  function activeStore(database: CenterDatabase): DatabaseSnapshotCache {
    const generation = database.writeGeneration();
    const existing = byDatabase.get(database);
    if (existing !== undefined && existing.generation === generation) {
      return existing;
    }
    const fresh: DatabaseSnapshotCache = { generation, entries: new Map() };
    byDatabase.set(database, fresh);
    return fresh;
  }

  function snapshotKey(at: number, includeRetiredNode?: string): string {
    return `${at}\0${includeRetiredNode ?? ""}`;
  }

  return {
    getOrBuildEntry(
      database: CenterDatabase,
      at: number,
      includeRetiredNode: string | undefined,
      buildFrame: () => ObservationFrame,
    ): ReadSnapshotEntry {
      const store = activeStore(database);
      const key = snapshotKey(at, includeRetiredNode);
      const existing = store.entries.get(key);
      if (existing !== undefined) {
        // Refresh MRU order so frequently polled `at` instants remain warm.
        store.entries.delete(key);
        store.entries.set(key, existing);
        onLookup?.(true);
        return existing;
      }
      onLookup?.(false);
      const entry: ReadSnapshotEntry = {
        frame: freezeFrame(buildFrame()),
        directories: new Map(),
      };
      store.entries.set(key, entry);
      if (store.entries.size > maxEntries) {
        store.entries.delete(store.entries.keys().next().value!);
      }
      return entry;
    },
    getDirectory(
      database: CenterDatabase,
      at: number,
      dirKey: SnapshotDirectoryKey,
      now: number,
    ): TopologySurface | undefined {
      const store = byDatabase.get(database);
      if (
        store === undefined ||
        store.generation !== database.writeGeneration()
      ) {
        return undefined;
      }
      const entry = store.entries.get(snapshotKey(at, undefined));
      const cached = entry?.directories.get(dirKey);
      if (cached === undefined || now >= cached.validUntilNow) return undefined;
      return cached.topology;
    },
    setDirectory(
      database: CenterDatabase,
      at: number,
      dirKey: SnapshotDirectoryKey,
      topology: TopologySurface,
      validUntilNow: number,
    ): TopologySurface {
      const store = activeStore(database);
      const entry = store.entries.get(snapshotKey(at, undefined));
      const frozen = freezeTopology(topology);
      if (entry !== undefined && nowStillValid(validUntilNow)) {
        entry.directories.set(dirKey, { topology: frozen, validUntilNow });
      }
      return frozen;
    },
  };
}

function nowStillValid(validUntilNow: number): boolean {
  return (
    Number.isFinite(validUntilNow) || validUntilNow === Number.POSITIVE_INFINITY
  );
}

export type SnapshotCache = ReturnType<typeof createSnapshotCache>;
