import assert from "node:assert/strict";
import { it } from "node:test";

import {
  archiveCaseSchema,
  caseEntriesResponseSchema,
  caseEntryAppendResponseSchema,
  caseEntryDetailSchema,
  caseRecordSchema,
  caseIndexListSchema,
  caseSurfaceSchema,
  decodeCaseEntryCursor,
  decodeCaseEntryId,
  diagnosticsSnapshotSchema,
  encodeCaseEntryCursor,
  encodeCaseEntryId,
} from "@enoki/core";

void it("encodes and validates case entry IDs and pagination cursors", () => {
  const id = encodeCaseEntryId(42);
  assert.equal(id, "entry-42");
  assert.equal(decodeCaseEntryId(id), 42);

  for (const invalid of [
    "",
    "42",
    "entry-",
    "entry-0",
    "entry-01",
    "entry--1",
    "entry-1.5",
    "entry-abc",
    "entry-9007199254740992",
  ]) {
    assert.equal(decodeCaseEntryId(invalid), undefined, invalid);
  }

  const at = 1_735_689_600_000;
  const cursor = encodeCaseEntryCursor(at, 7);
  assert.match(cursor, /^cek_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeCaseEntryCursor(cursor), { at, id: 7 });

  for (const invalid of [
    "",
    "cek_",
    "cek_not!base64",
    `cek_${Buffer.from("{}").toString("base64url")}`,
    `cek_${Buffer.from("[1.5,1]").toString("base64url")}`,
    `cek_${Buffer.from("[1,0]").toString("base64url")}`,
    `cek_${Buffer.from(" [1, 1] ").toString("base64url")}`,
    `cek_${Buffer.from("[1,1,2]").toString("base64url")}`,
  ]) {
    assert.equal(decodeCaseEntryCursor(invalid), undefined, invalid);
  }
});

void it("validates compact case indexes separately from expanded case surfaces and entry payloads", () => {
  const indexItem = {
    caseId: "dns-loss",
    title: "Intermittent DNS",
    verdict: "Tracing forwarder",
    verdictScope: "current" as const,
    nodeIds: ["n00000001"],
    createdAt: 100,
    updatedAt: 200,
  };
  const entry = {
    entryId: "entry-1",
    kind: "finding" as const,
    text: "Resolver reachable",
    at: 200,
  };

  assert.deepEqual(caseIndexListSchema.parse({ cases: [], nodes: [] }), {
    cases: [],
    nodes: [],
  });
  assert.equal(
    caseIndexListSchema.safeParse({
      cases: [indexItem],
      nodes: [{ nodeId: "n00000001", href: "/nodes/n00000001", title: "nas" }],
    }).success,
    true,
  );
  // Default compact index must reject unrequested entry bodies or missing required fields.
  assert.equal(
    caseIndexListSchema.safeParse({
      cases: [{ ...indexItem, entries: [entry] }],
      nodes: [],
    }).success,
    false,
  );
  assert.equal(
    caseIndexListSchema.safeParse({ cases: [indexItem] }).success,
    false,
  );
  assert.equal(
    caseIndexListSchema.safeParse({
      cases: [{ ...indexItem, verdictScope: undefined }],
      nodes: [],
    }).success,
    false,
  );

  // Expanded surface requires entries with entryId and verdictScope.
  assert.equal(
    caseSurfaceSchema.safeParse({
      cases: [{ ...indexItem, entries: [entry] }],
      nodes: [],
    }).success,
    true,
  );
  assert.equal(
    caseSurfaceSchema.safeParse({ cases: [indexItem], nodes: [] }).success,
    false,
  );
  assert.equal(
    caseRecordSchema.safeParse({
      ...indexItem,
      entries: [{ kind: "finding", text: "Missing ID", at: 200 }],
    }).success,
    false,
  );
  assert.equal(
    caseEntryAppendResponseSchema.safeParse({
      ...indexItem,
      entries: [entry],
      entryId: "entry-1",
    }).success,
    true,
  );
  assert.equal(
    caseEntryDetailSchema.safeParse({
      caseId: "dns-loss",
      ...entry,
    }).success,
    true,
  );
  assert.equal(
    caseEntriesResponseSchema.safeParse({
      at: 200,
      from: 100,
      caseId: "dns-loss",
      entries: [entry],
    }).success,
    true,
  );

  for (const ruleIds of [
    ["high-rtt"],
    ["alerts/high-rtt.ts"],
    ["probes/dns-vip.ts"],
    ["builtin:node-offline"],
  ]) {
    assert.equal(
      archiveCaseSchema.safeParse({ verdict: "Guarded", ruleIds }).success,
      true,
    );
  }
  assert.equal(
    archiveCaseSchema.safeParse({ verdict: "Invalid", extraIds: ["old"] })
      .success,
    false,
  );
  assert.equal(
    archiveCaseSchema.safeParse({
      verdict: "Invalid",
      ruleIds: ["unknown/old.ts"],
    }).success,
    false,
  );

  assert.equal(
    diagnosticsSnapshotSchema.safeParse({
      generatedAt: 1000,
      entries: [],
      edgeAgents: [
        {
          nodeId: "n00000001",
          observerId: "router",
          title: "Router",
          bufferBacklogCount: 2,
          bufferBacklogBytes: 512,
          lastUploadRttMs: 12.5,
          lastUploadSuccessAt: 950,
          collectors: [
            {
              collectorId: "builtin:system",
              durationMs: 14,
              steps: 120,
              observedAt: 950,
            },
          ],
        },
      ],
    }).success,
    true,
  );
});
