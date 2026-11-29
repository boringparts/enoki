import { readonly, ref } from "vue";

const storageKey = "enoki.adminToken";
type SessionStatus = "checking" | "locked" | "unlocked" | "unavailable";
const status = ref<SessionStatus>("checking");

function storedToken(): string | undefined {
  try {
    return localStorage.getItem(storageKey) ?? undefined;
  } catch {
    return undefined;
  }
}

let token = storedToken();
export const sessionStatus = readonly(status);

function setToken(value: string | undefined): void {
  token = value;
  try {
    if (value === undefined) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, value);
  } catch {
    // Storing the credential may be disabled by browser privacy settings.
  }
}

export function lockSession(): void {
  setToken(undefined);
  status.value = "locked";
}

function send(
  path: `/api/${string}`,
  init: RequestInit,
  bearer: string | undefined,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (bearer !== undefined) headers.set("Authorization", `Bearer ${bearer}`);
  return fetch(path, { ...init, headers, redirect: "error" });
}

/** Sends a same-origin API request using the current token and locks on a 401. */
export async function requestApi(
  path: `/api/${string}`,
  init: RequestInit = {},
): Promise<Response> {
  const credential = token;
  const response = await send(path, init, credential);
  if (response.status === 401 && credential === token) lockSession();
  return response;
}

export async function checkSession(): Promise<void> {
  status.value = "checking";
  try {
    const response = await requestApi("/api/session");
    if (response.status === 204) status.value = "unlocked";
    else if (response.status !== 401) status.value = "unavailable";
  } catch {
    status.value = "unavailable";
  }
}

export async function unlockSession(
  candidate: string,
): Promise<"accepted" | "rejected" | "unavailable"> {
  try {
    const response = await send("/api/session", {}, candidate);
    if (response.status === 401) return "rejected";
    if (response.status !== 204) return "unavailable";
    setToken(candidate);
    status.value = "unlocked";
    return "accepted";
  } catch {
    return "unavailable";
  }
}
