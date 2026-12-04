import { inject, provide, type InjectionKey } from "vue";

import type { ChartTimeWindow } from "./types.ts";

export type CursorSyncParticipant = {
  readonly id: string;
  readonly getWindow: () => ChartTimeWindow | undefined;
  readonly onSyncTime: (at: number | undefined) => void;
};

export type CursorSyncScope = {
  register(participant: CursorSyncParticipant): () => void;
  broadcast(sourceId: string, at: number | undefined): void;
};

const CURSOR_SYNC_KEY: InjectionKey<CursorSyncScope> = Symbol(
  "enoki.charts.cursorSync",
);

function windowsMatch(
  a: ChartTimeWindow | undefined,
  b: ChartTimeWindow | undefined,
): boolean {
  return (
    a !== undefined && b !== undefined && a.from === b.from && a.to === b.to
  );
}

/** Creates an isolated cursor-sync bus scoped to one whiteboard or drawer container. */
export function createCursorSyncScope(): CursorSyncScope {
  const participants = new Map<string, CursorSyncParticipant>();

  return {
    register(participant) {
      participants.set(participant.id, participant);
      return () => {
        participants.delete(participant.id);
      };
    },
    broadcast(sourceId, at) {
      const source = participants.get(sourceId);
      const sourceWindow = source?.getWindow();
      for (const participant of participants.values()) {
        if (participant.id === sourceId) continue;
        if (
          at === undefined ||
          !windowsMatch(sourceWindow, participant.getWindow())
        ) {
          participant.onSyncTime(undefined);
          continue;
        }
        participant.onSyncTime(at);
      }
    },
  };
}

/** Provides an isolated time-cursor sync scope for descendant series charts. */
export function provideCursorSyncScope(): CursorSyncScope {
  const scope = createCursorSyncScope();
  provide(CURSOR_SYNC_KEY, scope);
  return scope;
}

/** Injects the enclosing whiteboard cursor-sync scope when mounted inside one. */
export function useCursorSyncScope(): CursorSyncScope | undefined {
  return inject(CURSOR_SYNC_KEY, undefined);
}
