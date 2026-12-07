import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { startCenter } from "@enoki/api";
import {
  checkResultsCollectionSchema,
  type NodeSurface,
  type TopologyWithStatusAndCheckLinks,
} from "@enoki/core";

import { centerRequest } from "./center.ts";

void it("restores peer attribution and live checks on the first read of a legacy center", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-legacy-peer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "center.db");
  const old = new DatabaseSync(databasePath);
  try {
    old.exec(
      await readFile(
        new URL("./fixtures/legacy-peer-attribution.sql", import.meta.url),
        "utf8",
      ),
    );
  } finally {
    old.close();
  }
  const at = Date.UTC(2025, 0, 1) + 7;
  const options = {
    adminToken: "legacy-peer-upgrade",
    databasePath,
    port: 0,
    clock: { now: () => at },
    log() {},
  };
  for (let boot = 0; boot < 2; boot++) {
    const center = await startCenter(options);
    try {
      const request = centerRequest({
        ...center,
        adminToken: options.adminToken,
      });
      for (const suffix of [
        "?include=status,checkLinks",
        `?at=${at}&include=status,checkLinks`,
      ]) {
        const { nodes } = (await (
          await request(`/api/topology${suffix}`)
        ).json()) as TopologyWithStatusAndCheckLinks;
        const first = nodes.find((node) => node.title === "first")!;
        const second = nodes.find((node) => node.title === "second")!;
        const atSuffix = suffix.startsWith("?at=") ? `?at=${at}` : "";
        const firstDetail = (await (
          await request(`/api/nodes/${first.nodeId}${atSuffix}`)
        ).json()) as NodeSurface;
        const secondDetail = (await (
          await request(`/api/nodes/${second.nodeId}${atSuffix}`)
        ).json()) as NodeSurface;
        assert.equal(firstDetail.attributes["test.peer_mark"], "initial");
        assert.equal(secondDetail.attributes["test.peer_mark"], "ok");
        assert.equal("nodeCheckState" in second, false);
        assert.equal(second.nodeIndicator, "healthy");
      }
      const earlier = (await (
        await request(`/api/topology?at=${at - 3}&include=status,checkLinks`)
      ).json()) as TopologyWithStatusAndCheckLinks;
      const earlierSecond = earlier.nodes.find(
        (node) => node.title === "second",
      )!;
      const earlierSecondDetail = (await (
        await request(`/api/nodes/${earlierSecond.nodeId}?at=${at - 3}`)
      ).json()) as NodeSurface;
      assert.equal(earlierSecondDetail.attributes["test.peer_mark"], "pending");
      const collection = checkResultsCollectionSchema.parse(
        await (await request("/api/check-results?include=availability")).json(),
      );
      const item = collection.items[0];
      assert.ok(item?.status === "evaluated");
      assert.equal(item.verdict.state, "up");
      assert.deepEqual(item.availability?.counts, {
        up: 0,
        degraded: 0,
        down: 2,
        unknown: 0,
      });
    } finally {
      await center.close();
    }
  }
});
