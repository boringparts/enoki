import { ruleDiagnosticSchema, type RuleDiagnostic } from "@enoki/core";
import { z } from "zod";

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
  node_not_found: "No node matches the requested ID.",
  metric_not_found: "The requested node has no matching metric.",
  invalid_metric_window: "The center rejected the metric window.",
  invalid_observation_time: "The center rejected the observation time.",
  invalid_timeline_window: "The center rejected the timeline window.",
  invalid_cursor: "The center rejected the pagination cursor.",
  invalid_query: "The center rejected the query parameters.",
  invalid_workspace: "The center rejected the workspace.",
  workspace_conflict: "The workspace has concurrent changes.",
  typecheck_failed: "The workspace failed TypeScript checking.",
  preview_failed: "The workspace failed its real-data preview.",
  workspace_warnings:
    "The changed rules have warnings. Fix them or pass --ignore-warnings to publish.",
  invalid_guardrail: "The center rejected the guardrail.",
  invalid_case: "The center rejected the case.",
  invalid_case_entry: "The center rejected the case entry.",
  invalid_case_resolution:
    "Specify a final verdict and either guarding rules or an exemption.",
  case_exists: "A case with this ID already exists.",
  case_not_found: "No case matches the requested ID.",
  case_entry_not_found: "No case entry matches the requested ID.",
  case_archived: "The case is already archived.",
  invalid_case_window: "The center rejected the case entry window.",
  invalid_entry_id: "The center rejected the case entry ID.",
  final_verdict_required:
    "Supply a final verdict that updates the current verdict.",
  guarding_rule_not_found:
    "One or more guarding rules are inactive or unknown.",
  invalid_notification_sink_name:
    "The center rejected the notification sink name.",
  invalid_notification_sink:
    "The center rejected the notification sink configuration.",
  notification_sink_not_found:
    "No notification sink matches the requested name.",
  notification_delivery_failed: "The test notification could not be delivered.",
  invalid_retirement: "The center rejected the retirement.",
  node_already_retired: "The node was already retired with different options.",
  invalid_rebind_target: "Select an active replacement node.",
  guardrail_rebind_limit:
    "The combined guardrail would exceed its entry limit.",
} as const;

type CenterFailure = {
  readonly ok: false;
  readonly code: CenterErrorCode;
  readonly diagnostics?: RuleDiagnostic[];
  readonly message?: string;
};

const errorBody = z.object({
  code: z.string(),
  diagnostics: z.array(ruleDiagnosticSchema).optional(),
  message: z.string().optional(),
});

async function responseError(response: Response): Promise<CenterFailure> {
  const { status } = response;
  if ([400, 404, 409, 422, 502].includes(status)) {
    const parsed = errorBody.safeParse(
      await response.json().catch(() => undefined),
    );
    const body = parsed.data;
    if (body !== undefined && Object.hasOwn(centerErrorMessages, body.code)) {
      return {
        ok: false,
        code: body.code as CenterErrorCode,
        ...(body.diagnostics === undefined
          ? {}
          : { diagnostics: body.diagnostics }),
        ...(body.message === undefined ? {} : { message: body.message }),
      };
    }
  } else {
    await response.body?.cancel().catch(() => {});
  }
  switch (status) {
    case 400:
      return { ok: false, code: "invalid_observer" };
    case 401:
    case 403:
      return { ok: false, code: "unauthorized" };
    case 404:
      return { ok: false, code: "not_found" };
    case 409:
      return { ok: false, code: "conflict" };
    default:
      return { ok: false, code: "center_unavailable" };
  }
}

export type CenterResult<T> =
  | { readonly ok: true; readonly value: T }
  | CenterFailure;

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
      return await responseError(response);
    }
    try {
      return { ok: true, value: await options.decode(response) };
    } catch {
      return { ok: false, code: "invalid_response" };
    }
  };
}
