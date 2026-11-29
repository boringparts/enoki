import { text, type DefineCli } from "@boringparts/cli-contract";
import {
  edgeTokenSummarySchema,
  issuedEdgeTokenSchema,
  observerIdSchema,
} from "@enoki/core";
import { z } from "zod";

import {
  centerErrorMessages,
  type CenterErrorCode,
  type createCenterClient,
} from "./center.ts";

export type CliDependencies = {
  readonly request: ReturnType<typeof createCenterClient>;
};

const observerInput = z.object({ observerId: observerIdSchema });
const observerFields = {
  observerId: { kind: "positional", description: "Observer identifier" },
} as const;
const listSchema = z.object({ tokens: z.array(edgeTokenSummarySchema) });
const failures = {
  centerError: {
    description: "The center could not complete the operation",
    exitCode: 1,
    schema: z.object({
      code: z.enum(Object.keys(centerErrorMessages) as CenterErrorCode[]),
    }),
  },
};
const structured = { description: "Machine-readable JSON" };
const renderFailure = ({ code }: { readonly code: CenterErrorCode }) =>
  text.line(centerErrorMessages[code]);

export function edgeCommands(define: DefineCli<CliDependencies>) {
  return {
    edge: {
      kind: "commandGroup",
      parent: "cli",
      name: "edge",
      description: "Manage observer credentials on the center.",
    } as const,
    ...define.command("edgeIssue")({
      kind: "command",
      parent: "edge",
      name: "issue",
      description: "Issue a credential and display it once.",
      fields: observerFields,
      input: observerInput,
      examples: [{ input: { observerId: "home-router" } }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              issued: {
                description: "Edge credential issued",
                exitCode: 0,
                schema: issuedEdgeTokenSchema,
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const result = await dependencies.request({
              method: "POST",
              path: "/api/edge-tokens",
              body: input,
              decode: async (response) =>
                issuedEdgeTokenSchema.parse(await response.json()),
            });
            return result.ok
              ? outcome.data.issued(result.value)
              : outcome.failure.centerError({ code: result.code });
          },
        });
        return {
          default: "structured",
          modes: {
            structured: execution.structured(structured),
            text: execution.text({
              description: "Observer ID and token",
              success: {
                issued: ({ observerId, edgeToken }) =>
                  text.line(`${observerId}\t${edgeToken}`),
              },
              failures: { centerError: renderFailure },
            }),
          },
        };
      },
    }),
    ...define.command("edgeList")({
      kind: "command",
      parent: "edge",
      name: "list",
      description: "List active observer credentials.",
      input: z.object({}),
      examples: [{ input: {} }, { input: {}, outputMode: "text" }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              listed: {
                description: "Active edge credentials",
                exitCode: 0,
                schema: listSchema,
              },
            },
          },
          failures,
          async handler({ dependencies, outcome }) {
            const result = await dependencies.request({
              method: "GET",
              path: "/api/edge-tokens",
              decode: async (response) =>
                listSchema.parse(await response.json()),
            });
            return result.ok
              ? outcome.data.listed(result.value)
              : outcome.failure.centerError({ code: result.code });
          },
        });
        return {
          default: "structured",
          modes: {
            structured: execution.structured(structured),
            text: execution.text({
              description: "Observer IDs and issue times",
              success: {
                listed: ({ tokens }) => {
                  const [first, ...rest] = tokens.map(
                    ({ observerId, createdAt }) =>
                      `${observerId}\t${new Date(createdAt).toISOString()}`,
                  );
                  return first === undefined
                    ? text.line("No active edge credentials")
                    : text.lines([first, ...rest]);
                },
              },
              failures: { centerError: renderFailure },
            }),
          },
        };
      },
    }),
    ...define.command("edgeRevoke")({
      kind: "command",
      parent: "edge",
      name: "revoke",
      description: "Revoke the credential for an observer.",
      fields: observerFields,
      input: observerInput,
      examples: [{ input: { observerId: "home-router" } }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              revoked: {
                description: "Edge credential revoked",
                exitCode: 0,
                schema: observerInput,
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const result = await dependencies.request({
              method: "DELETE",
              path: `/api/edge-tokens/${encodeURIComponent(input.observerId)}`,
              decode: (response) => {
                if (response.status !== 204)
                  throw new Error("Expected an empty response");
                return input;
              },
            });
            return result.ok
              ? outcome.data.revoked(result.value)
              : outcome.failure.centerError({ code: result.code });
          },
        });
        return {
          default: "structured",
          modes: {
            structured: execution.structured(structured),
            text: execution.text({
              description: "Revoked observer ID",
              success: {
                revoked: ({ observerId }) => text.line(`Revoked ${observerId}`),
              },
              failures: { centerError: renderFailure },
            }),
          },
        };
      },
    }),
  };
}
