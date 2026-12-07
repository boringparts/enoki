import { text, type DefineCli } from "@boringparts/cli-contract";
import {
  notificationSinkConfigSchema,
  notificationSinkListResponseSchema,
  notificationSinkNameSchema,
  notificationSinkSummarySchema,
  notificationSinkTestResponseSchema,
  smtpSecuritySchema,
  type NotificationSinkConfig,
  type NotificationSinkSummary,
} from "@enoki/core";
import { z } from "zod";

import { centerErrorMessages, type CenterErrorCode } from "./center.ts";
import type { CliDependencies } from "./edge.ts";
import { formatTable, formatTime, structuredOutput } from "./format.ts";

const nameField = {
  kind: "positional",
  placeholder: "name",
  description: "Notification sink name",
} as const;

type SinkError = {
  readonly code: CenterErrorCode;
  readonly name?: string | undefined;
  readonly message?: string | undefined;
};

const failures = {
  centerError: {
    description: "The center could not complete the sink operation",
    exitCode: 1,
    schema: z.object({
      code: z.enum(Object.keys(centerErrorMessages) as SinkError["code"][]),
      name: z.string().optional(),
      message: z.string().optional(),
    }),
  },
};

function centerFailurePayload(
  code: CenterErrorCode,
  name?: string,
  message?: string,
): SinkError {
  return {
    code,
    ...(name === undefined ? {} : { name }),
    ...(message === undefined ? {} : { message }),
  };
}

function renderFailure({ code, name, message }: SinkError) {
  const base = centerErrorMessages[code];
  const target = name === undefined ? base : `${base} (${name})`;
  return text.line(message === undefined ? target : `${target}: ${message}`);
}

function formatSinkDetails(sink: NotificationSinkSummary): string {
  if (sink.kind === "smtp") {
    const auth = sink.hasAuth ? "auth=yes" : "auth=no";
    const tls = sink.rejectUnauthorized ? "" : ", tls-verify=off";
    return `security=${sink.security}, ${auth}${tls}, from=${sink.from}, to=${sink.to.join(",")}`;
  }
  return `bearer=${sink.hasBearerToken ? "yes" : "no"}, secret=${sink.hasSecret ? "yes" : "no"}, headers=${sink.hasHeaders ? "yes" : "no"}`;
}

function summarizeSink(sink: NotificationSinkSummary): string {
  return `${sink.name} (${sink.kind}) -> ${sink.target} [${formatSinkDetails(sink)}]`;
}

function parseHeaders(entries: readonly string[]):
  | { readonly ok: true; readonly headers: Record<string, string> }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  const headers: Record<string, string> = {};
  for (const entry of entries) {
    const eqIndex = entry.indexOf("=");
    if (eqIndex <= 0) {
      return {
        ok: false,
        message: `Invalid header '${entry}'; expected key=value.`,
      };
    }
    const key = entry.slice(0, eqIndex);
    const value = entry.slice(eqIndex + 1);
    headers[key] = value;
  }
  return { ok: true, headers };
}

function buildSinkConfig(input: {
  readonly kind: "smtp" | "webhook";
  readonly host?: string | undefined;
  readonly port?: string | undefined;
  readonly security?: z.infer<typeof smtpSecuritySchema> | undefined;
  readonly from?: string | undefined;
  readonly to?: readonly string[] | undefined;
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  readonly passwordEnv?: string | undefined;
  readonly rejectUnauthorized?: "true" | "false" | undefined;
  readonly url?: string | undefined;
  readonly bearerToken?: string | undefined;
  readonly secret?: string | undefined;
  readonly header?: readonly string[] | undefined;
}):
  | { readonly ok: true; readonly config: NotificationSinkConfig }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  let raw: unknown;
  if (input.kind === "smtp") {
    let resolvedPassword = input.password;
    if (input.passwordEnv !== undefined) {
      resolvedPassword = process.env[input.passwordEnv];
      if (resolvedPassword === undefined || resolvedPassword.length === 0) {
        return {
          ok: false,
          message: `Environment variable ${input.passwordEnv} is unset or empty.`,
        };
      }
    }
    if ((input.username !== undefined) !== (resolvedPassword !== undefined)) {
      return {
        ok: false,
        message:
          "SMTP auth requires both --username and --password or --password-env.",
      };
    }
    raw = {
      kind: "smtp",
      host: input.host,
      port: Number(input.port),
      security: input.security,
      from: input.from,
      to: input.to,
      ...(input.username !== undefined && resolvedPassword !== undefined
        ? { auth: { username: input.username, password: resolvedPassword } }
        : {}),
      ...(input.rejectUnauthorized === undefined
        ? {}
        : { rejectUnauthorized: input.rejectUnauthorized === "true" }),
    };
  } else {
    let headers: Record<string, string> | undefined;
    if (input.header !== undefined && input.header.length > 0) {
      const parsedHeaders = parseHeaders(input.header);
      if (!parsedHeaders.ok) return parsedHeaders;
      headers = parsedHeaders.headers;
    }
    raw = {
      kind: "webhook",
      url: input.url,
      ...(input.bearerToken === undefined
        ? {}
        : { bearerToken: input.bearerToken }),
      ...(input.secret === undefined ? {} : { secret: input.secret }),
      ...(headers === undefined ? {} : { headers }),
    };
  }
  const validated = notificationSinkConfigSchema.safeParse(raw);
  if (!validated.success) {
    return {
      ok: false,
      message:
        validated.error.issues[0]?.message ??
        "Invalid notification sink configuration.",
    };
  }
  return { ok: true, config: validated.data };
}

const sinkRemoveResponseSchema = z.object({
  name: notificationSinkNameSchema,
  removed: z.literal(true),
});

export function sinkCommands(define: DefineCli<CliDependencies>) {
  return {
    sink: {
      kind: "commandGroup",
      parent: "cli",
      name: "sink",
      description: "Manage notification delivery targets on the center.",
    } as const,
    ...define.command("sinkList")({
      kind: "command",
      parent: "sink",
      name: "list",
      description:
        "List configured notification sinks without revealing secrets.",
      input: z.object({}),
      examples: [{ input: {} }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              listed: {
                description: "Configured notification sinks",
                exitCode: 0,
                schema: notificationSinkListResponseSchema,
              },
            },
          },
          failures,
          async handler({ dependencies, outcome }) {
            const result = await dependencies.request({
              method: "GET",
              path: "/api/notification-sinks",
              decode: async (response) =>
                notificationSinkListResponseSchema.parse(await response.json()),
            });
            return result.ok
              ? outcome.data.listed(result.value)
              : outcome.failure.centerError(
                  centerFailurePayload(result.code, undefined, result.message),
                );
          },
        });
        return {
          default: "text",
          modes: {
            text: execution.text({
              description: "Aligned table of redacted notification sinks",
              success: {
                listed: ({ sinks }) => {
                  if (sinks.length === 0) {
                    return text.line("No notification sinks configured");
                  }
                  const lines = formatTable(
                    [
                      { title: "Name" },
                      { title: "Kind" },
                      { title: "Target" },
                      { title: "Details" },
                      { title: "Updated" },
                    ],
                    sinks.map((sink) => [
                      sink.name,
                      sink.kind,
                      sink.target,
                      formatSinkDetails(sink),
                      formatTime(sink.updatedAt),
                    ]),
                  );
                  const [first, ...rest] = lines;
                  return first === undefined
                    ? text.line("No notification sinks configured")
                    : text.lines([first, ...rest]);
                },
              },
              failures: { centerError: renderFailure },
            }),
            json: execution.structured(structuredOutput),
            structured: execution.structured(structuredOutput),
          },
        };
      },
    }),
    ...define.command("sinkSet")({
      kind: "command",
      parent: "sink",
      name: "set",
      description: "Create or update an SMTP or webhook notification sink.",
      fields: {
        name: nameField,
        kind: {
          kind: "valueOption",
          longOption: "--kind",
          placeholder: "smtp|webhook",
          description: "Notification sink transport kind",
        },
        host: {
          kind: "valueOption",
          longOption: "--host",
          placeholder: "hostname",
          description: "SMTP server hostname",
        },
        port: {
          kind: "valueOption",
          longOption: "--port",
          placeholder: "port",
          description: "SMTP server port (1-65535)",
        },
        security: {
          kind: "valueOption",
          longOption: "--security",
          placeholder: "tls|starttls|none",
          description: "SMTP transport security mode",
        },
        from: {
          kind: "valueOption",
          longOption: "--from",
          placeholder: "address",
          description: "SMTP sender mailbox address",
        },
        to: {
          kind: "repeatableOption",
          longOption: "--to",
          placeholder: "address",
          description: "SMTP recipient mailbox address",
        },
        username: {
          kind: "valueOption",
          longOption: "--username",
          placeholder: "user",
          description: "SMTP authentication username",
        },
        password: {
          kind: "valueOption",
          longOption: "--password",
          placeholder: "secret",
          description: "SMTP authentication password",
        },
        passwordEnv: {
          kind: "valueOption",
          longOption: "--password-env",
          placeholder: "env-var",
          description: "Environment variable containing the SMTP password",
        },
        rejectUnauthorized: {
          kind: "valueOption",
          longOption: "--reject-unauthorized",
          placeholder: "true|false",
          description: "Verify SMTP TLS certificates (default: true)",
        },
        url: {
          kind: "valueOption",
          longOption: "--url",
          placeholder: "https://...",
          description: "Webhook target URL",
        },
        bearerToken: {
          kind: "valueOption",
          longOption: "--bearer-token",
          placeholder: "token",
          description: "Webhook Authorization bearer token",
        },
        secret: {
          kind: "valueOption",
          longOption: "--secret",
          placeholder: "secret",
          description: "Webhook HMAC signing secret",
        },
        header: {
          kind: "repeatableOption",
          longOption: "--header",
          placeholder: "k=v",
          description: "Custom webhook header (repeatable key=value)",
        },
      },
      input: z.object({
        name: notificationSinkNameSchema,
        kind: z.enum(["smtp", "webhook"]),
        host: z.string().min(1).optional(),
        port: z
          .string()
          .regex(/^[1-9]\d*$/u)
          .refine((value) => {
            const num = Number(value);
            return Number.isSafeInteger(num) && num >= 1 && num <= 65535;
          }, "Port must be between 1 and 65535.")
          .optional(),
        security: smtpSecuritySchema.optional(),
        from: z.string().min(1).optional(),
        to: z.array(z.string().min(1)).min(1).optional(),
        username: z.string().min(1).optional(),
        password: z.string().min(1).optional(),
        passwordEnv: z.string().min(1).optional(),
        rejectUnauthorized: z.enum(["true", "false"]).optional(),
        url: z.string().url().optional(),
        bearerToken: z.string().min(1).optional(),
        secret: z.string().min(1).optional(),
        header: z
          .array(
            z
              .string()
              .regex(/^[^=\r\n\0]+=[^\r\n\0]*$/u, "Header must be key=value."),
          )
          .min(1)
          .optional(),
      }),
      usageConstraints: [
        {
          kind: "count",
          fields: ["password", "passwordEnv"],
          max: 1,
        },
        {
          kind: "when",
          all: [{ kind: "equals", field: "kind", value: "smtp" }],
          onMatch: {
            require: ["host", "port", "security", "from", "to"],
            forbid: ["url", "bearerToken", "secret", "header"],
          },
          otherwise: {
            require: ["url"],
            forbid: [
              "host",
              "port",
              "security",
              "from",
              "to",
              "username",
              "password",
              "passwordEnv",
              "rejectUnauthorized",
            ],
          },
        },
      ],
      examples: [
        {
          input: {
            name: "ops-email",
            kind: "smtp",
            host: "smtp.example.test",
            port: "587",
            security: "starttls",
            from: "alerts@example.test",
            to: ["oncall@example.test"],
          },
        },
        {
          input: {
            name: "pager",
            kind: "webhook",
            url: "https://hooks.example.test/notify",
          },
        },
      ],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              configured: {
                description: "Saved redacted notification sink",
                exitCode: 0,
                schema: notificationSinkSummarySchema,
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const built = buildSinkConfig(input);
            if (!built.ok) {
              return outcome.failure.centerError(
                centerFailurePayload(
                  "invalid_notification_sink",
                  input.name,
                  built.message,
                ),
              );
            }
            const result = await dependencies.request({
              method: "PUT",
              path: `/api/notification-sinks/${encodeURIComponent(input.name)}`,
              body: built.config,
              decode: async (response) =>
                notificationSinkSummarySchema.parse(await response.json()),
            });
            return result.ok
              ? outcome.data.configured(result.value)
              : outcome.failure.centerError(
                  centerFailurePayload(result.code, input.name, result.message),
                );
          },
        });
        return {
          default: "text",
          modes: {
            text: execution.text({
              description: "Redacted notification sink summary",
              success: {
                configured: (sink) =>
                  text.line(`Saved notification sink ${summarizeSink(sink)}`),
              },
              failures: { centerError: renderFailure },
            }),
            json: execution.structured(structuredOutput),
            structured: execution.structured(structuredOutput),
          },
        };
      },
    }),
    ...define.command("sinkRemove")({
      kind: "command",
      parent: "sink",
      name: "remove",
      description: "Delete a configured notification sink.",
      fields: { name: nameField },
      input: z.object({ name: notificationSinkNameSchema }),
      examples: [{ input: { name: "ops-email" } }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              removed: {
                description: "Deleted notification sink",
                exitCode: 0,
                schema: sinkRemoveResponseSchema,
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const result = await dependencies.request({
              method: "DELETE",
              path: `/api/notification-sinks/${encodeURIComponent(input.name)}`,
              decode: () => ({ name: input.name, removed: true as const }),
            });
            return result.ok
              ? outcome.data.removed(result.value)
              : outcome.failure.centerError(
                  centerFailurePayload(
                    result.code === "not_found"
                      ? "notification_sink_not_found"
                      : result.code,
                    input.name,
                    result.message,
                  ),
                );
          },
        });
        return {
          default: "text",
          modes: {
            text: execution.text({
              description: "Deleted notification sink name",
              success: {
                removed: ({ name }) =>
                  text.line(`Removed notification sink ${name}`),
              },
              failures: { centerError: renderFailure },
            }),
            json: execution.structured(structuredOutput),
            structured: execution.structured(structuredOutput),
          },
        };
      },
    }),
    ...define.command("sinkTest")({
      kind: "command",
      parent: "sink",
      name: "test",
      description:
        "Send a synthetic test notification through a configured sink.",
      fields: { name: nameField },
      input: z.object({ name: notificationSinkNameSchema }),
      examples: [{ input: { name: "ops-email" } }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              tested: {
                description: "Test notification delivered",
                exitCode: 0,
                schema: notificationSinkTestResponseSchema,
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const result = await dependencies.request({
              method: "POST",
              path: `/api/notification-sinks/${encodeURIComponent(input.name)}/test`,
              decode: async (response) =>
                notificationSinkTestResponseSchema.parse(await response.json()),
            });
            return result.ok
              ? outcome.data.tested(result.value)
              : outcome.failure.centerError(
                  centerFailurePayload(
                    result.code === "not_found"
                      ? "notification_sink_not_found"
                      : result.code,
                    input.name,
                    result.message,
                  ),
                );
          },
        });
        return {
          default: "text",
          modes: {
            text: execution.text({
              description: "Test delivery timestamp and target summary",
              success: {
                tested: ({ sink, sentAt }) =>
                  text.line(
                    `Sent test notification to ${sink.name} (${sink.kind} ${sink.target}) at ${formatTime(sentAt)}`,
                  ),
              },
              failures: { centerError: renderFailure },
            }),
            json: execution.structured(structuredOutput),
            structured: execution.structured(structuredOutput),
          },
        };
      },
    }),
  };
}
