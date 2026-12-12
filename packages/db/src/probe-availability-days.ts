import { hourMs } from "./metric-hours.ts";

const dayMs = 86_400_000;
const availabilityDays = 90;
const minDateMs = -8_640_000_000_000_000;
const maxDateMs = 8_640_000_000_000_000;
const maxCachedFormatters = 64;

type LocalDateParts = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
};

type LocalDateKey = Pick<LocalDateParts, "year" | "month" | "day">;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function resolveCanonicalTimeZone(timeZone: string): string | undefined {
  // IANA zone identifiers always start with an ASCII letter; reject numeric offsets like "+08:00".
  if (timeZone.length === 0 || !/^[A-Za-z]/u.test(timeZone)) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions()
      .timeZone;
  } catch {
    return undefined;
  }
}

function getDateTimeFormatter(canonicalTimeZone: string): Intl.DateTimeFormat {
  const existing = formatterCache.get(canonicalTimeZone);
  if (existing !== undefined) return existing;
  if (formatterCache.size >= maxCachedFormatters) {
    const oldest = formatterCache.keys().next().value;
    if (oldest !== undefined) formatterCache.delete(oldest);
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: canonicalTimeZone,
    era: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  formatterCache.set(canonicalTimeZone, formatter);
  return formatter;
}

function utcMs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  const value = date.getTime();
  if (Number.isFinite(value)) return value;
  // Local calendars in positive-offset zones can step past JS Date's +275760-09-13T00:00Z ceiling.
  const shifted = new Date(0);
  shifted.setUTCFullYear(year, month - 1, day - 2);
  shifted.setUTCHours(0, 0, 0, 0);
  return (
    shifted.getTime() + 2 * dayMs + ((hour * 60 + minute) * 60 + second) * 1000
  );
}

function readLocalParts(
  formatter: Intl.DateTimeFormat,
  ms: number,
): LocalDateParts {
  let era = "AD";
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatter.formatToParts(ms)) {
    switch (part.type) {
      case "era":
        era = part.value;
        break;
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }
  return {
    year: era === "BC" || era === "B" ? 1 - year : year,
    month,
    day,
    hour,
    minute,
    second,
  };
}

function compareLocalDate(a: LocalDateKey, b: LocalDateKey): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

function startOfLocalDay(
  formatter: Intl.DateTimeFormat,
  target: LocalDateKey,
  hintMs: number,
): number {
  const clampDateMs = (ms: number): number =>
    Math.min(maxDateMs, Math.max(minDateMs, ms));
  const offsetAt = (ms: number): number => {
    const floored = clampDateMs(Math.floor(ms / 1000) * 1000);
    const parts = readLocalParts(formatter, floored);
    return (
      utcMs(
        parts.year,
        parts.month,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second,
      ) - floored
    );
  };
  const wallMidnight = utcMs(target.year, target.month, target.day);
  let candidate = clampDateMs(wallMidnight - offsetAt(hintMs));
  for (let attempt = 0; attempt < 2; attempt++) {
    candidate = clampDateMs(wallMidnight - offsetAt(candidate));
    if (
      candidate > minDateMs &&
      compareLocalDate(readLocalParts(formatter, candidate), target) === 0 &&
      compareLocalDate(readLocalParts(formatter, candidate - 1), target) < 0
    ) {
      return candidate;
    }
  }
  // Midnight DST transitions (skipped or repeated 00:00) resolve to the earliest instant on `target`.
  let lo = Math.max(minDateMs, candidate - 4 * hourMs);
  while (
    lo > minDateMs &&
    compareLocalDate(readLocalParts(formatter, lo), target) >= 0
  ) {
    lo = Math.max(minDateMs, lo - 4 * hourMs);
  }
  let hi = clampDateMs(hintMs);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (compareLocalDate(readLocalParts(formatter, mid), target) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** Validates whether `value` is a supported IANA time zone identifier (excluding bare numeric offsets). */
export function isValidTimeZone(value: string): boolean {
  return resolveCanonicalTimeZone(value) !== undefined;
}

/**
 * Returns the 90 ascending epoch-millisecond local calendar day starts ending on the day containing `at`.
 * Handles DST 23h/25h transitions, midnight DST shifts, and non-integer UTC offsets cleanly.
 *
 * @param at - Observation timestamp in epoch milliseconds within JS `Date` bounds.
 * @param timeZone - IANA time zone identifier satisfying {@link isValidTimeZone} (defaults to `"UTC"`).
 * @throws {RangeError} When `timeZone` does not satisfy {@link isValidTimeZone}.
 */
export function resolveAvailabilityDayStarts(
  at: number,
  timeZone = "UTC",
): number[] {
  const canonical = resolveCanonicalTimeZone(timeZone);
  if (canonical === undefined) {
    throw new RangeError(`Invalid IANA time zone: ${timeZone}`);
  }
  if (canonical === "UTC") {
    const start = (Math.floor(at / dayMs) - (availabilityDays - 1)) * dayMs;
    return Array.from(
      { length: availabilityDays },
      (_entry, index) => start + index * dayMs,
    );
  }
  const formatter = getDateTimeFormatter(canonical);
  const starts = Array.from<number>({ length: availabilityDays });
  let cursor = at;
  for (let index = availabilityDays - 1; index >= 0; index--) {
    if (cursor < minDateMs + dayMs) {
      const next = starts[index + 1];
      starts[index] = next === undefined ? at : next - dayMs;
      cursor = starts[index]! - 1;
      continue;
    }
    const localDay = readLocalParts(formatter, cursor);
    const dayStart = startOfLocalDay(formatter, localDay, cursor);
    starts[index] = dayStart;
    cursor = dayStart - 1;
  }
  return starts;
}
