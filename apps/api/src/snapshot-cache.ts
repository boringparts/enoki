import type {
  ActiveAlert,
  NodeIndicator,
  ProbeLink,
  TopologySurface,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

import type { HostProbeSnapshot } from "./probe-service.ts";
import type { ObservationFrame, ProbeEvaluationOutcome } from "./rule-data.ts";

export type SnapshotDirectoryKey = "base" | "links" | "status";

export type SnapshotDirectoryEntry = {
  readonly topology: TopologySurface;
  readonly validUntilNow: number;
};

export type ReadSnapshotEntry = {
  readonly frame: ObservationFrame;
  readonly directories: Map<SnapshotDirectoryKey, SnapshotDirectoryEntry>;
};

export type SnapshotProbeItem = {
  readonly probeId: string;
  readonly path: string;
  readonly revisionId: number;
  readonly name: string;
  readonly outcome: ProbeEvaluationOutcome;
};

export type SnapshotProbeBundle = {
  readonly items: readonly SnapshotProbeItem[];
  readonly links: readonly ProbeLink[];
  readonly validUntilNow: number;
};

export type SnapshotHostProbeCache = {
  readonly dayStart: number;
  readonly rawRetainedFrom: number;
  readonly items: readonly HostProbeSnapshot[];
};

export type SnapshotAlertBundle = {
  readonly at: number;
  readonly alerts: readonly ActiveAlert[];
  readonly byNode: ReadonlyMap<string, readonly ActiveAlert[]>;
  readonly indicatorsByNode: ReadonlyMap<string, NodeIndicator>;
  readonly validUntilNow: number;
};

type ProbeSnapshotSlot = {
  readonly bundle: SnapshotProbeBundle;
  host?: SnapshotHostProbeCache;
};

type DatabaseSnapshotCache = {
  readonly generation: number;
  readonly entries: Map<string, ReadSnapshotEntry>;
  readonly probesByAt: Map<number, ProbeSnapshotSlot>;
  readonly alertsByAt: Map<number, SnapshotAlertBundle>;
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

function freezeProbeBundle(bundle: SnapshotProbeBundle): SnapshotProbeBundle {
  for (const item of bundle.items) {
    if (
      item.outcome.status === "evaluated" &&
      "reading" in item.outcome.verdict &&
      item.outcome.verdict.reading !== undefined
    ) {
      if (
        "unit" in item.outcome.verdict.reading &&
        item.outcome.verdict.reading.unit !== undefined
      ) {
        Object.freeze(item.outcome.verdict.reading.unit);
      }
      Object.freeze(item.outcome.verdict.reading);
    }
    if (item.outcome.status === "evaluated") {
      Object.freeze(item.outcome.verdict);
    }
    Object.freeze(item.outcome);
    Object.freeze(item);
  }
  Object.freeze(bundle.items);
  for (const link of bundle.links) Object.freeze(link);
  Object.freeze(bundle.links);
  return Object.freeze(bundle);
}

function freezeHostSnapshots(
  items: readonly HostProbeSnapshot[],
): readonly HostProbeSnapshot[] {
  for (const item of items) {
    Object.freeze(item.availability.counts);
    for (const day of item.availability.days) {
      Object.freeze(day.counts);
      Object.freeze(day);
    }
    Object.freeze(item.availability.days);
    Object.freeze(item.availability.gaps);
    Object.freeze(item.availability);
    Object.freeze(item);
  }
  return Object.freeze(items);
}

function freezeAlertBundle(bundle: SnapshotAlertBundle): SnapshotAlertBundle {
  for (const alert of bundle.alerts) {
    if (alert.reading !== undefined) {
      if ("unit" in alert.reading && alert.reading.unit !== undefined) {
        Object.freeze(alert.reading.unit);
      }
      Object.freeze(alert.reading);
    }
    Object.freeze(alert);
  }
  Object.freeze(bundle.alerts);
  for (const nodeAlerts of bundle.byNode.values()) Object.freeze(nodeAlerts);
  return Object.freeze(bundle);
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
    const fresh: DatabaseSnapshotCache = {
      generation,
      entries: new Map(),
      probesByAt: new Map(),
      alertsByAt: new Map(),
    };
    byDatabase.set(database, fresh);
    return fresh;
  }

  function snapshotKey(at: number, includeRetiredNode?: string): string {
    return `${at}\0${includeRetiredNode ?? ""}`;
  }

  function touchSlot<K, V>(map: Map<K, V>, key: K, value: V): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > maxEntries) {
      map.delete(map.keys().next().value!);
    }
  }

  function getOrBuildProbeSlot(
    database: CenterDatabase,
    at: number,
    now: number,
    buildBundle: () => SnapshotProbeBundle,
  ): { store: DatabaseSnapshotCache; slot: ProbeSnapshotSlot; hit: boolean } {
    const store = activeStore(database);
    const existing = store.probesByAt.get(at);
    if (existing !== undefined && now < existing.bundle.validUntilNow) {
      touchSlot(store.probesByAt, at, existing);
      return { store, slot: existing, hit: true };
    }
    const frozenBundle = freezeProbeBundle(buildBundle());
    const slot: ProbeSnapshotSlot = { bundle: frozenBundle };
    if (
      nowStillValid(frozenBundle.validUntilNow) &&
      now < frozenBundle.validUntilNow
    ) {
      touchSlot(store.probesByAt, at, slot);
    }
    return { store, slot, hit: false };
  }

  return {
    getOrBuildEntry(
      database: CenterDatabase,
      at: number,
      includeRetiredNode: string | undefined,
      buildFrame: () => ObservationFrame,
    ): ReadSnapshotEntry {
      // Uncommitted writes inside a transaction do not bump writeGeneration()
      // until COMMIT, so bypass cached snapshots while writing.
      if (database.isWriting()) {
        return {
          frame: freezeFrame(buildFrame()),
          directories: new Map(),
        };
      }
      const store = activeStore(database);
      const key = snapshotKey(at, includeRetiredNode);
      const existing = store.entries.get(key);
      if (existing !== undefined) {
        // Refresh MRU order so frequently polled `at` instants remain warm.
        touchSlot(store.entries, key, existing);
        onLookup?.(true);
        return existing;
      }
      onLookup?.(false);
      const entry: ReadSnapshotEntry = {
        frame: freezeFrame(buildFrame()),
        directories: new Map(),
      };
      touchSlot(store.entries, key, entry);
      return entry;
    },
    getDirectory(
      database: CenterDatabase,
      at: number,
      dirKey: SnapshotDirectoryKey,
      now: number,
    ): TopologySurface | undefined {
      if (database.isWriting()) return undefined;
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
      const frozen = freezeTopology(topology);
      if (database.isWriting()) return frozen;
      const store = activeStore(database);
      const entry = store.entries.get(snapshotKey(at, undefined));
      if (entry !== undefined && nowStillValid(validUntilNow)) {
        entry.directories.set(dirKey, { topology: frozen, validUntilNow });
      }
      return frozen;
    },
    getOrBuildProbes(
      database: CenterDatabase,
      at: number,
      now: number,
      buildBundle: () => SnapshotProbeBundle,
    ): SnapshotProbeBundle {
      if (database.isWriting()) {
        return freezeProbeBundle(buildBundle());
      }
      const { slot, hit } = getOrBuildProbeSlot(database, at, now, buildBundle);
      onLookup?.(hit);
      return slot.bundle;
    },
    getOrBuildHostProbes(
      database: CenterDatabase,
      at: number,
      now: number,
      window: { readonly dayStart: number; readonly rawRetainedFrom: number },
      buildBundle: () => SnapshotProbeBundle,
      buildHostItems: (
        bundle: SnapshotProbeBundle,
      ) => readonly HostProbeSnapshot[],
    ): readonly HostProbeSnapshot[] {
      if (database.isWriting()) {
        return freezeHostSnapshots(
          buildHostItems(freezeProbeBundle(buildBundle())),
        );
      }
      const { slot, hit } = getOrBuildProbeSlot(database, at, now, buildBundle);
      onLookup?.(hit);
      if (
        slot.host !== undefined &&
        slot.host.dayStart === window.dayStart &&
        slot.host.rawRetainedFrom === window.rawRetainedFrom
      ) {
        return slot.host.items;
      }
      const items = freezeHostSnapshots(buildHostItems(slot.bundle));
      if (nowStillValid(slot.bundle.validUntilNow)) {
        slot.host = {
          dayStart: window.dayStart,
          rawRetainedFrom: window.rawRetainedFrom,
          items,
        };
      }
      return items;
    },
    getOrBuildAlerts(
      database: CenterDatabase,
      at: number,
      now: number,
      buildBundle: () => SnapshotAlertBundle,
    ): SnapshotAlertBundle {
      if (database.isWriting()) {
        return freezeAlertBundle(buildBundle());
      }
      const store = activeStore(database);
      const existing = store.alertsByAt.get(at);
      if (existing !== undefined && now < existing.validUntilNow) {
        touchSlot(store.alertsByAt, at, existing);
        onLookup?.(true);
        return existing;
      }
      onLookup?.(false);
      const frozen = freezeAlertBundle(buildBundle());
      if (nowStillValid(frozen.validUntilNow) && now < frozen.validUntilNow) {
        touchSlot(store.alertsByAt, at, frozen);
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
