import { observedAtSchema } from "@enoki/core";
import { onTestFinished, vi } from "vitest";
import { render } from "vitest-browser-vue";
import type { Component } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import "../src/style.css";

/** Mounts a routed view against fixture responses at its public HTTP boundary. */
export async function renderSurfaceView(
  component: Component,
  path: string,
  responses: Record<string, unknown>,
) {
  const isLiveRoute = !new URL(path, location.href).searchParams.has("at");
  const originalFetch = window.fetch.bind(window);
  const fetchStub = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!url.pathname.startsWith("/api/")) return originalFetch(input, init);
      const key = url.pathname + url.search;
      if (Object.hasOwn(responses, key)) {
        return Promise.resolve(Response.json(responses[key]));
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
          const fallbackKey =
            url.pathname + (withoutAt.size ? `?${withoutAt}` : "");
          if (Object.hasOwn(responses, fallbackKey)) {
            return Promise.resolve(Response.json(responses[fallbackKey]));
          }
        }
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
  onTestFinished(() => fetchStub.mockRestore());
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component }],
  });
  await router.push(path);
  await render(component, { global: { plugins: [router] } });
  return router;
}
