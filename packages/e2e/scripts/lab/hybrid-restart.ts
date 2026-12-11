import assert from "node:assert/strict";

import {
  diagnosticsSnapshotSchema,
  nodeSurfaceSchema,
  notificationWebhookPayloadSchema,
  timelineSurfaceSchema,
} from "@enoki/core";

import { until } from "./command.ts";
import type { hybridHome } from "./hybrid-home.ts";
import { verifyPersistence } from "./persistence.ts";

export async function verifyHybridRestart(
  lab: Awaited<ReturnType<typeof hybridHome>>,
) {
  const targets = [
    { role: "nas", nodeId: lab.nasId },
    { role: "router", nodeId: lab.routerId },
  ] as const;
  const read = async (url: string, path: string): Promise<unknown> => {
    const response = await fetch(url + path, {
      headers: { authorization: `Bearer ${lab.adminToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const readNode = async (url: string, nodeId: string) =>
    nodeSurfaceSchema.parse(
      await read(url, `/api/nodes/${encodeURIComponent(nodeId)}`),
    );
  for (const { nodeId } of targets) {
    const node = await readNode(lab.center.url, nodeId);
    assert.equal(node.lifecycle, "alwaysOn");
    assert.equal(node.claimAuthority, "self");
    assert.equal(node.onlineState, "up");
  }
  const statuses = () =>
    Promise.all(targets.map(({ role }) => lab.edgeStatus(role)));
  const baseline = await statuses();
  const from = Date.now();

  const replacement = await verifyPersistence(
    lab.center,
    lab.adminToken,
    lab.nasId,
    async () => {
      // The listener has closed and the original container has exited at this point.
      const stoppedAt = Date.now();
      await until(
        "center downtime crosses the last accepted self leases with data buffered on both edges",
        async () => {
          const [batches, edges] = await Promise.all([
            lab.recorded(),
            statuses(),
          ]);
          const accepted = batches.flatMap(({ body }) =>
            "envelopes" in body ? body.envelopes : [body],
          );
          return targets.map(({ role }, index) => {
            const expiresAt = Math.max(
              ...accepted
                .filter(
                  (e) =>
                    e.observerId === role && e.output.topology !== undefined,
                )
                .map((e) => e.observedAt + e.leaseMs),
            );
            return {
              expiresAt,
              failed:
                edges[index]!.upload.failures >
                baseline[index]!.upload.failures,
              buffered: edges[index]!.buffer.count,
            };
          });
        },
        (edges) =>
          edges.every(
            ({ expiresAt, failed, buffered }) =>
              Number.isFinite(expiresAt) &&
              Date.now() > expiresAt &&
              failed &&
              buffered > 0,
          ),
      );
      const bootStartedAt = Date.now();
      const replacement = await lab.restart();
      await until(
        "replacement accepts both original downtime samples and fresh self observations within startup grace",
        lab.recorded,
        (batches) =>
          targets.every(({ role }) => {
            const accepted = batches
              // A request can reach the recorder before the replacement is listening.
              .filter(
                ({ observerId, acceptedAt }) =>
                  observerId === role &&
                  acceptedAt >= bootStartedAt &&
                  acceptedAt < bootStartedAt + 60_000,
              )
              .flatMap(({ body }) =>
                "envelopes" in body ? body.envelopes : [body],
              );
            return (
              accepted.some(
                (e) =>
                  e.observedAt >= stoppedAt && e.observedAt < bootStartedAt,
              ) &&
              accepted.some(
                (e) =>
                  e.observedAt >= bootStartedAt &&
                  e.output.topology !== undefined,
              )
            );
          }),
      );
      await until("both edges drain their outage buffers", statuses, (edges) =>
        edges.every(
          (edge) =>
            edge.buffer.count === 0 && edge.upload.consecutiveFailures === 0,
        ),
      );
      await until(
        "catchup slices ran without errors and the replacement queue drained",
        async () =>
          diagnosticsSnapshotSchema
            .parse(await read(replacement.url, "/api/diagnostics"))
            .entries.find(
              (entry) =>
                entry.category === "catchup" && entry.key === "catchup",
            ),
        (entry) =>
          entry !== undefined &&
          entry.stats.calls > 0 &&
          entry.stats.errors === 0 &&
          entry.gauges.depth === 0 &&
          entry.gauges.bytes === 0,
      );
      return replacement;
    },
  );

  const offlineAlert = "builtin:node-offline";
  const [smtp, webhooks] = await Promise.all([
    lab.smtpMessages(),
    lab.webhookRequests(),
  ]);
  for (const { role, nodeId } of targets) {
    assert.equal((await readNode(replacement.url, nodeId)).onlineState, "up");
    const query = new URLSearchParams({
      kind: "transitionEvent",
      alert: offlineAlert,
      node: nodeId,
      from: String(from),
    });
    const { events } = timelineSurfaceSchema.parse(
      await read(replacement.url, `/api/timeline?${query}`),
    );
    assert.ok(
      !events.some(
        (event) =>
          event.kind === "transitionEvent" && event.toState === "critical",
      ),
      `Unexpected offline incident for ${role}`,
    );
    assert.ok(
      !smtp.some(
        (message) =>
          message.receivedAt >= from &&
          message.body.includes(`(${offlineAlert})`) &&
          message.body.includes(`Node: ${role} (${nodeId})`),
      ),
      `Unexpected offline email for ${role}`,
    );
    assert.ok(
      !webhooks.some((request) => {
        if (request.receivedAt < from) return false;
        const payload = notificationWebhookPayloadSchema.safeParse(
          JSON.parse(request.body),
        );
        return (
          payload.success &&
          payload.data.alertId === offlineAlert &&
          payload.data.subjectNodeId === nodeId
        );
      }),
      `Unexpected offline webhook for ${role}`,
    );
  }
}
