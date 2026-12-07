import { createHmac } from "node:crypto";

import type { WebhookSinkConfig } from "@enoki/core";

export type WebhookDelivery = {
  readonly config: WebhookSinkConfig;
  readonly idempotencyKey: string;
  readonly body: string;
  readonly timeoutMs?: number | undefined;
};

const defaultWebhookTimeoutMs = 5_000;

/**
 * Posts a structured JSON notification payload to a configured webhook sink
 * with `Idempotency-Key`, optional Bearer auth, custom headers, and HMAC-SHA256.
 */
export async function sendWebhook({
  config,
  idempotencyKey,
  body,
  timeoutMs = defaultWebhookTimeoutMs,
}: WebhookDelivery): Promise<void> {
  const headers: Record<string, string> = {};
  if (config.headers !== undefined) {
    for (const [name, value] of Object.entries(config.headers)) {
      headers[name] = value;
    }
  }
  const hasAuthorization = Object.keys(headers).some(
    (name) => name.toLowerCase() === "authorization",
  );
  if (config.bearerToken !== undefined && !hasAuthorization) {
    headers["Authorization"] = `Bearer ${config.bearerToken}`;
  }
  if (config.secret !== undefined) {
    const signature = createHmac("sha256", config.secret)
      .update(body, "utf8")
      .digest("hex");
    headers["X-Enoki-Signature-256"] = `sha256=${signature}`;
  }
  headers["Content-Type"] = "application/json";
  headers["Idempotency-Key"] = idempotencyKey;

  const response = await fetch(config.url, {
    method: "POST",
    redirect: "error",
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error(`Webhook delivery rejected with HTTP ${response.status}.`);
  }
}
