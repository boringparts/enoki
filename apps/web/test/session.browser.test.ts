import { expect, it, vi } from "vitest";

import {
  checkSession,
  currentCenterNow,
  lockSession,
  sessionStatus,
  unlockSession,
} from "../src/state/api.ts";

it("preserves the new credential when an old session check returns unauthorized", async ({
  onTestFinished,
}) => {
  const pending = Promise.withResolvers<Response>();
  const checked = Promise.withResolvers<void>();
  const originalFetch = window.fetch.bind(window);
  const credentials: (string | null)[] = [];
  const redirects: (RequestRedirect | undefined)[] = [];
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/session") return originalFetch(input, init);
      const bearer = new Headers(init?.headers).get("Authorization");
      credentials.push(bearer);
      redirects.push(init?.redirect);
      if (credentials.length === 2) {
        checked.resolve();
        return pending.promise;
      }
      return Promise.resolve(
        new Response(null, {
          status: bearer === "Bearer rejected" ? 401 : 204,
        }),
      );
    });
  onTestFinished(() => {
    lockSession();
    transport.mockRestore();
  });

  expect(await unlockSession("old")).toBe("accepted");
  const oldCheck = checkSession();
  await checked.promise;
  expect(await unlockSession("rejected")).toBe("rejected");
  expect(localStorage.getItem("enoki.adminToken")).toBe("old");
  expect(await unlockSession("new")).toBe("accepted");
  pending.resolve(new Response(null, { status: 401 }));
  await oldCheck;
  expect(sessionStatus.value).toBe("unlocked");
  expect(localStorage.getItem("enoki.adminToken")).toBe("new");
  expect(credentials).toEqual([
    "Bearer old",
    "Bearer old",
    "Bearer rejected",
    "Bearer new",
  ]);
  expect(redirects).toEqual(["error", "error", "error", "error"]);
});

it("synchronizes centerClockOffset from X-Center-Time and defaults to zero without it", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const browserNow = Date.UTC(2026, 11, 3, 12, 0, 0);
  const centerNow = Date.UTC(2025, 0, 1, 0, 0, 0);
  vi.setSystemTime(browserNow);
  const originalFetch = window.fetch.bind(window);
  let header: string | undefined;
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname !== "/api/session") return originalFetch(input, init);
      return Promise.resolve(
        new Response(null, {
          status: 204,
          headers: header === undefined ? {} : { "X-Center-Time": header },
        }),
      );
    });
  onTestFinished(() => {
    lockSession();
    transport.mockRestore();
    vi.useRealTimers();
  });

  // Without X-Center-Time, offset stays 0 and tracks vi.setSystemTime directly.
  expect(await unlockSession("no-header")).toBe("accepted");
  expect(currentCenterNow()).toBe(browserNow);

  header = String(centerNow);
  await checkSession();
  expect(currentCenterNow()).toBe(centerNow);

  vi.setSystemTime(browserNow + 30_000);
  expect(currentCenterNow()).toBe(centerNow + 30_000);

  lockSession();
  expect(currentCenterNow()).toBe(browserNow + 30_000);
});
