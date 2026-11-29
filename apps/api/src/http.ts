import { observedAtSchema } from "@enoki/core";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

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
