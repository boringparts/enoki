import { observedAtSchema } from "@enoki/core";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { validator } from "hono/validator";

export type Env = {
  Variables: { observerId: string; errorCode: string; startedAt: number };
};

export function failure<T extends ContentfulStatusCode>(
  context: Context<Env>,
  status: T,
  code: string,
) {
  context.set("errorCode", code);
  return context.json({ code }, status);
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

export function observedTime(input: string | undefined) {
  if (input === undefined || !/^-?\d+$/u.test(input)) return undefined;
  const result = observedAtSchema.safeParse(Number(input));
  return result.success ? result.data : undefined;
}

export function atFor(context: Context<Env>, now: number) {
  const query = context.req.query("at");
  return query === undefined ? now : observedTime(query);
}

export const emptyQuery = validator("query", (_value, context) => {
  if (new URL(context.req.url).searchParams.size > 0)
    return failure(context, 400, "invalid_query");
  const query: Record<string, undefined> = {};
  return query;
});

/** Exposes optional, single-valued fields to the handler and the RPC client. Use emptyQuery for fieldless routes. */
export function scalarQuery<Field extends string>(
  ...fields: [Field, ...Field[]]
) {
  return validator("query", (_value, context) => {
    const query: Partial<Record<Field, string | undefined>> = {};
    // URLSearchParams retains empty field names, which Hono omits from req.queries().
    for (const [name, value] of new URL(context.req.url).searchParams) {
      const field = fields.find((key) => key === name);
      if (field === undefined || Object.hasOwn(query, field))
        return failure(context, 400, "invalid_query");
      query[field] = value;
    }
    return query;
  });
}

/** Parses a comma-separated `include` parameter against an allowlist without empty or duplicate entries. */
export function parseInclude<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
): Set<T> | undefined {
  const selected = new Set<T>();
  if (raw === undefined) return selected;
  const parts = raw.split(",");
  for (const part of parts) {
    const match = allowed.find((entry) => entry === part);
    if (match === undefined || selected.has(match)) return undefined;
    selected.add(match);
  }
  return selected;
}
