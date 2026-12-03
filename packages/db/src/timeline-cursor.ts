import type { TimelineCursor, TimelineEventEntry } from "@enoki/core";

/** Orders timeline entries by `(observedAt DESC, eventRef DESC)` using code-unit comparison. */
export function compareTimelineEvents(
  left: Pick<TimelineEventEntry, "observedAt" | "eventRef">,
  right: Pick<TimelineEventEntry, "observedAt" | "eventRef">,
): number {
  if (left.observedAt !== right.observedAt)
    return right.observedAt - left.observedAt;
  if (left.eventRef === right.eventRef) return 0;
  return right.eventRef < left.eventRef ? -1 : 1;
}

/**
 * Buffers same-millisecond rows before truncating to `limit + 1` entries so SQL
 * ordering never drops intra-millisecond ties relative to `eventRef DESC`.
 */
export function collectTimelineSlice<Row>(
  rows: Iterable<Row>,
  toEvent: (row: Row) => TimelineEventEntry | undefined,
  limit: number,
  cursor?: TimelineCursor,
): TimelineEventEntry[] {
  const collected: TimelineEventEntry[] = [];
  let batchTime: number | undefined;
  let batch: TimelineEventEntry[] = [];
  const flush = () => {
    if (batch.length === 0) return false;
    batch.sort(compareTimelineEvents);
    for (const event of batch) {
      if (
        cursor !== undefined &&
        event.observedAt === cursor.observedAt &&
        !(event.eventRef < cursor.eventRef)
      )
        continue;
      collected.push(event);
      if (collected.length > limit) return true;
    }
    batch = [];
    return false;
  };
  for (const row of rows) {
    const event = toEvent(row);
    if (event === undefined) continue;
    if (cursor !== undefined && event.observedAt > cursor.observedAt) continue;
    if (batchTime !== undefined && event.observedAt !== batchTime) {
      if (flush()) return collected;
    }
    batchTime = event.observedAt;
    batch.push(event);
  }
  flush();
  return collected;
}
