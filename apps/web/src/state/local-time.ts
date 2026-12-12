import { observedAtSchema } from "@enoki/core";

const localDateTimePattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/u;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function pad3(value: number): string {
  return String(value).padStart(3, "0");
}

function padYear(year: number): string {
  return `${year < 0 ? "-" : ""}${String(Math.abs(year)).padStart(4, "0")}`;
}

function formatClockTime(date: Date): string {
  const base = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  const ms = date.getMilliseconds();
  return ms === 0 ? base : `${base}.${pad3(ms)}`;
}

/** Formats an epoch millisecond timestamp as local `YYYY-MM-DD`. */
export function formatLocalDate(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "—";
  return `${padYear(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Formats an epoch millisecond timestamp in the browser's local time zone without a suffix. */
export function formatLocalTimestamp(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "—";
  return `${formatLocalDate(at)} ${formatClockTime(date)}`;
}

/**
 * Formats a local time interval for chart tooltips, collapsing the end date when both endpoints
 * fall on the same local calendar day.
 */
export function formatLocalTimeRange(
  from: number,
  to: number,
): { readonly start: string; readonly suffix: string } {
  const startDate = new Date(from);
  const endDate = new Date(to);
  if (
    !Number.isFinite(startDate.getTime()) ||
    !Number.isFinite(endDate.getTime())
  ) {
    return { start: "—", suffix: "" };
  }
  const startDay = formatLocalDate(from);
  const endDay = formatLocalDate(to);
  const start = `${startDay} ${formatClockTime(startDate)}`;
  const endPart =
    startDay === endDay
      ? formatClockTime(endDate)
      : `${endDay} ${formatClockTime(endDate)}`;
  return { start, suffix: ` – ${endPart}` };
}

/** Formats a semantic `timestamp` unit as local `YYYY年M月D日 HH:mm`, never omitting midnight. */
export function formatLocalChineseTimestamp(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "—";
  return `${padYear(date.getFullYear())}年${date.getMonth() + 1}月${date.getDate()}日 ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Formats an epoch millisecond timestamp as local `YYYY-MM-DDTHH:mm:ss.SSS` for `datetime-local`. */
export function formatLocalDateTimeInput(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "";
  return `${formatLocalDate(at)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${pad3(date.getMilliseconds())}`;
}

/**
 * Parses a local `datetime-local` value into epoch milliseconds with millisecond precision.
 * Rejects malformed strings, overflow calendar dates (such as Feb 31), and nonexistent DST gaps.
 */
export function parseLocalDateTimeInput(value: string): number | undefined {
  const match = localDateTimePattern.exec(value);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const ms = match[7] === undefined ? 0 : Number(match[7].padEnd(3, "0"));
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, second, ms);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second ||
    date.getMilliseconds() !== ms
  ) {
    return undefined;
  }
  const parsed = observedAtSchema.safeParse(date.getTime());
  return parsed.success ? parsed.data : undefined;
}

/** Returns the browser's active IANA time zone name, falling back to `"UTC"`. */
export function browserTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof resolved === "string" && /^[A-Za-z]/u.test(resolved)) {
      // Reject ICU sentinel names such as "Etc/Unknown" that fail backend IANA validation.
      new Intl.DateTimeFormat("en-US", { timeZone: resolved });
      return resolved;
    }
  } catch {
    // Fall back to UTC when Intl time zone resolution is unavailable.
  }
  return "UTC";
}
