import assert from "node:assert/strict";
import { it } from "node:test";

import {
  edgeTokenListResponseSchema,
  edgeTokenSummarySchema,
  issuedEdgeTokenSchema,
  type EdgeTokenListResponse,
  type EdgeTokenSummary,
  type IssuedEdgeToken,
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
