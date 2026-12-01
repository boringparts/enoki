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
  const originalFetch = window.fetch.bind(window);
  const fetchStub = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (!pathname.startsWith("/api/")) return originalFetch(input, init);
      return Promise.resolve(
        Object.hasOwn(responses, pathname)
          ? Response.json(responses[pathname])
          : new Response(null, { status: 404 }),
      );
    });
  onTestFinished(() => fetchStub.mockRestore());
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component }],
  });
  await router.push(path);
  await render(component, { global: { plugins: [router] } });
}
