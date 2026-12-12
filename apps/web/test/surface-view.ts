import { observedAtSchema } from "@enoki/core";
import { onTestFinished, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { cdp } from "vitest/browser";
import type { Component } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import "../src/style.css";
import { browserTimeZone } from "../src/state/local-time.ts";
import { requireObservationAt, responseSchemaFor } from "./rpc-contract.ts";

export type RenderSurfaceViewOptions = {
  /**
   * Fixture keys whose body deliberately violates the response contract to exercise
   * malformed-response handling. Every other injected body is validated.
   */
  readonly invalidResponses?: readonly string[];
};

function validateResponse(key: string, body: unknown): void {
  const { pathname } = new URL(key, location.href);
  const schema = responseSchemaFor(pathname);
  if (schema === undefined) {
    throw new Error(`No shared response schema registered for ${pathname}`);
  }
  schema.parse(body);
}

/** Overrides Chromium's active IANA time zone for the current test and restores it on finish. */
export async function overrideBrowserTimeZone(
  timezoneId: string,
): Promise<void> {
  await cdp().send("Emulation.setTimezoneOverride", { timezoneId });
  onTestFinished(async () => {
    await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "" });
  });
}

/** Mounts a routed view against schema-validated fixture responses at its public HTTP boundary. */
export async function renderSurfaceView(
  component: Component,
  path: string,
  responses: Record<string, unknown>,
  options: RenderSurfaceViewOptions = {},
) {
  const invalidResponses = new Set(options.invalidResponses ?? []);
  for (const [key, body] of Object.entries(responses)) {
    if (!invalidResponses.has(key)) validateResponse(key, body);
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component }],
  });
  const originalFetch = window.fetch.bind(window);
  const fetchStub = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!url.pathname.startsWith("/api/")) return originalFetch(input, init);
      const routeAt = router.currentRoute.value.query.at;
      const expectedAt = typeof routeAt === "string" ? routeAt : null;
      const isLiveRoute = expectedAt === null;
      if (requireObservationAt(url.pathname)) {
        const at = url.searchParams.get("at");
        if (
          at === null ||
          !/^-?\d+$/u.test(at) ||
          !observedAtSchema.safeParse(Number(at)).success
        ) {
          throw new Error(
            `${url.pathname} must forward a valid observation time`,
          );
        }
        if (expectedAt !== null && at !== expectedAt) {
          throw new Error(
            `${url.pathname} forwarded at=${at} instead of ${expectedAt}`,
          );
        }
      }
      const key = url.pathname + url.search;
      if (
        url.pathname === "/api/probe-results" &&
        url.searchParams.get("include")?.split(",").includes("availability")
      ) {
        const expectedTz = browserTimeZone();
        if (url.searchParams.get("tz") !== expectedTz) {
          throw new Error(
            `${url.pathname} must forward browser tz=${expectedTz} when requesting availability`,
          );
        }
      }
      const serve = (fixtureKey: string) => {
        if (!invalidResponses.has(fixtureKey))
          validateResponse(fixtureKey, responses[fixtureKey]);
        return Promise.resolve(Response.json(responses[fixtureKey]));
      };
      const matchCandidate = (params: URLSearchParams): string | undefined => {
        const candidate = url.pathname + (params.size ? `?${params}` : "");
        return Object.hasOwn(responses, candidate) ? candidate : undefined;
      };
      if (Object.hasOwn(responses, key)) return serve(key);
      const strippedTz = new URLSearchParams(url.searchParams);
      if (strippedTz.has("tz")) {
        strippedTz.delete("tz");
        const withoutTzKey = matchCandidate(strippedTz);
        if (withoutTzKey !== undefined) return serve(withoutTzKey);
      }
      if (isLiveRoute) {
        const at = url.searchParams.get("at");
        if (
          at !== null &&
          /^-?\d+$/u.test(at) &&
          observedAtSchema.safeParse(Number(at)).success
        ) {
          const withoutAt = new URLSearchParams(url.searchParams);
          withoutAt.delete("at");
          const fallbackKey = matchCandidate(withoutAt);
          if (fallbackKey !== undefined) return serve(fallbackKey);
          if (withoutAt.has("tz")) {
            withoutAt.delete("tz");
            const withoutAtAndTz = matchCandidate(withoutAt);
            if (withoutAtAndTz !== undefined) return serve(withoutAtAndTz);
          }
        }
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
  onTestFinished(() => fetchStub.mockRestore());
  await router.push(path);
  await render(component, { global: { plugins: [router] } });
  return router;
}
