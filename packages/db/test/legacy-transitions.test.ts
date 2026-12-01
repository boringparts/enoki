import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { openDatabase } from "@enoki/db";

void it("reads old transition history and pending notifications with the current attribution field after restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-legacy-events-"));
  const path = join(directory, "center.db");
  try {
    openDatabase(path).close();
    const old = new DatabaseSync(path);
    const event = {
      kind: "transitionEvent",
      eventId: "transition-1",
      observedAt: 123,
      checkId: "health",
      name: "Health",
      nodeId: "n00000001",
      previousRevisionId: 1,
      revisionId: 1,
      before: { state: "up", detail: "ready" },
      after: { state: "down", detail: "offline" },
      cause: "realityChange",
    };
    old
      .prepare("INSERT INTO check_transitions VALUES (?, ?, ?)")
      .run(1, 123, JSON.stringify(event));
    old
      .prepare("INSERT INTO notification_outbox VALUES (?, ?, ?)")
      .run(1, "https://example.test", JSON.stringify({ type: "alert", event }));
    old.close();
    const center = openDatabase(path);
    try {
      const { cause, ...other } = event;
      const expected = { ...other, transitionCause: cause };
      assert.deepEqual(center.readTransitions(0, 123, 5), [expected]);
      assert.deepEqual(
        JSON.parse(center.notificationsToDeliver()[0]!.payload),
        { type: "alert", event: expected },
      );
    } finally {
      center.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
