import type { CenterDatabase } from "@enoki/db";

/** Delivers committed transitions in the background. Retries carry the same event ID. */
export function createNotificationSink(
  database: CenterDatabase,
  reportFailure: () => void,
) {
  let running: Promise<void> | undefined;
  let shouldFlush = false;

  async function deliver(): Promise<void> {
    do {
      shouldFlush = false;
      for (const { id, url, payload } of database.notificationsToDeliver()) {
        try {
          const response = await fetch(url, {
            method: "POST",
            redirect: "error",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": `transition-${id}`,
            },
            body: payload,
            signal: AbortSignal.timeout(5_000),
          });
          await response.body?.cancel();
          if (!response.ok) throw new Error("Webhook rejected the transition.");
          database.completeNotification(id);
        } catch {
          reportFailure();
        }
      }
    } while (shouldFlush);
  }

  return {
    flush(): void {
      if (running !== undefined) {
        shouldFlush = true;
        return;
      }
      running = deliver()
        .catch(reportFailure)
        .finally(() => {
          running = undefined;
        });
    },
    async close(): Promise<void> {
      await running;
    },
  };
}

export type NotificationSink = ReturnType<typeof createNotificationSink>;
