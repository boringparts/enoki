export type CenterConfiguration = {
  readonly url?: string | undefined;
  readonly adminToken?: string | undefined;
};

export type CenterErrorCode = keyof typeof centerErrorMessages;

export const centerErrorMessages = {
  missing_token: "Set ENOKI_ADMIN_TOKEN to access the center.",
  invalid_url: "ENOKI_URL must be an HTTP or HTTPS URL.",
  unreachable: "Could not connect to the center.",
  invalid_observer: "The center rejected the observer ID.",
  unauthorized: "The center rejected the admin token.",
  not_found: "No credential exists for the observer.",
  conflict: "The observer already has a credential.",
  center_unavailable: "The center could not complete the request.",
  invalid_response: "The center returned an unexpected response.",
} as const;

function responseError(status: number): CenterErrorCode {
  switch (status) {
    case 400:
      return "invalid_observer";
    case 401:
    case 403:
      return "unauthorized";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    default:
      return "center_unavailable";
  }
}

export type CenterResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: CenterErrorCode };

/** Executes CLI requests without forwarding the admin token across redirects. */
export function createCenterClient(configuration: CenterConfiguration) {
  return async function request<T>(options: {
    readonly path: string;
    readonly method: string;
    readonly body?: object;
    readonly decode: (response: Response) => Promise<T> | T;
  }): Promise<CenterResult<T>> {
    const { adminToken } = configuration;
    if (!adminToken) return { ok: false, code: "missing_token" };
    let url: URL;
    try {
      url = new URL(options.path, configuration.url ?? "http://127.0.0.1:3000");
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      ) {
        return { ok: false, code: "invalid_url" };
      }
    } catch {
      return { ok: false, code: "invalid_url" };
    }
    const headers = { Authorization: `Bearer ${adminToken}` };
    let response: Response;
    try {
      response = await fetch(url, {
        method: options.method,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        ...(options.body === undefined
          ? { headers }
          : {
              headers: { ...headers, "Content-Type": "application/json" },
              body: JSON.stringify(options.body),
            }),
      });
    } catch {
      return { ok: false, code: "unreachable" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, code: responseError(response.status) };
    }
    try {
      return { ok: true, value: await options.decode(response) };
    } catch {
      return { ok: false, code: "invalid_response" };
    }
  };
}
