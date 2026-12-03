import assert from "node:assert/strict";
import { it } from "node:test";

import {
  edgeTokenListResponseSchema,
  edgeTokenSummarySchema,
  issuedEdgeTokenSchema,
  notificationSinkResponseSchema,
  notificationSinkSchema,
  type EdgeTokenListResponse,
  type EdgeTokenSummary,
  type IssuedEdgeToken,
  type NotificationSinkResponse,
} from "@enoki/core";

void it("validates edge credential metadata, list responses, and single-use issued tokens", () => {
  const summary: EdgeTokenSummary = edgeTokenSummarySchema.parse({
    observerId: "home-router.1:main",
    createdAt: 1_735_689_600_000,
  });
  assert.deepEqual(summary, {
    observerId: "home-router.1:main",
    createdAt: 1_735_689_600_000,
  });

  const list: EdgeTokenListResponse = edgeTokenListResponseSchema.parse({
    tokens: [summary],
  });
  assert.equal(list.tokens.length, 1);

  const issued: IssuedEdgeToken = issuedEdgeTokenSchema.parse({
    ...summary,
    edgeToken: "a".repeat(43),
  });
  assert.equal(issued.edgeToken.length, 43);

  for (const invalidObserver of ["", ".bad", "-bad", "bad/id", "bad id"]) {
    assert.equal(
      edgeTokenSummarySchema.safeParse({
        observerId: invalidObserver,
        createdAt: 0,
      }).success,
      false,
      invalidObserver,
    );
  }
  assert.equal(
    edgeTokenSummarySchema.safeParse({ observerId: "router" }).success,
    false,
  );
  assert.equal(edgeTokenListResponseSchema.safeParse({}).success, false);
  assert.equal(
    issuedEdgeTokenSchema.safeParse({ ...summary, edgeToken: "short" }).success,
    false,
  );
});

void it("validates notification sink updates and readable state responses", () => {
  assert.deepEqual(
    notificationSinkSchema.parse({ url: "https://hooks.example.test/enoki" }),
    { url: "https://hooks.example.test/enoki" },
  );
  assert.deepEqual(notificationSinkSchema.parse({ url: null }), { url: null });
  assert.equal(
    notificationSinkSchema.safeParse({ url: "ftp://hooks.example.test" })
      .success,
    false,
  );
  assert.equal(
    notificationSinkSchema.safeParse({ url: null, extra: true }).success,
    false,
  );

  const setSink: NotificationSinkResponse =
    notificationSinkResponseSchema.parse({
      url: "http://127.0.0.1:8080/events",
    });
  const clearedSink: NotificationSinkResponse =
    notificationSinkResponseSchema.parse({ url: null });
  assert.equal(setSink.url, "http://127.0.0.1:8080/events");
  assert.equal(clearedSink.url, null);
  assert.equal(notificationSinkResponseSchema.safeParse({}).success, false);
});
