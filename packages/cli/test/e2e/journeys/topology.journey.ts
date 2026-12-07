import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "topology",
  async run({ command, world, workDir }) {
    const scenario = await loadNetworkScenario(world, "hybrid-home");
    const beforeProbe = await command(["brief"]);
    assert.equal(beforeProbe.exitCode, 0, beforeProbe.stderr);
    const unmanagedLine = beforeProbe.stdout
      .split("\n")
      .find((line) => line.startsWith("laptop\t"));
    assert.ok(unmanagedLine);
    assert.match(unmanagedLine, /\bunmanaged\b/u);
    assert.doesNotMatch(unmanagedLine, /\boffline\b/u);

    const rules = join(workDir, "peer-probe");
    const pulled = await command(["pull", rules]);
    assert.equal(pulled.exitCode, 0, pulled.stderr);
    await writeFile(
      join(rules, "probes/laptop-online.ts"),
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Laptop Tailnet status", source: "router", target: { address: "100.64.0.2" }, ttlSeconds: 60,
  evaluate(ctx) { return ctx.target?.attr("overlay.tailnet.online") === true ? ctx.up() : ctx.down({ value: "Peer unavailable" }); },
} satisfies ProbeDefinition;`,
    );
    const pushed = await command(["push", rules]);
    assert.equal(pushed.exitCode, 0, pushed.stderr);
    const discovery = await command(["brief"]);
    assert.equal(discovery.exitCode, 0, discovery.stderr);
    const laptopLine = discovery.stdout
      .split("\n")
      .find((line) => line.startsWith("laptop\t"));
    assert.ok(laptopLine);
    assert.match(laptopLine, /\bhealthy\b/u);
    assert.doesNotMatch(laptopLine, /\boffline\b/u);
    assert.match(discovery.stdout, /Online state: unmanaged\tHealth: healthy/u);
    const discoveryData = await command(["brief", "--output=structured"]);
    assert.equal(discoveryData.exitCode, 0, discoveryData.stderr);
    const briefData = JSON.parse(discoveryData.stdout).data;
    const laptop = briefData.nodes.find(
      (node: { title: string }) => node.title === "laptop",
    );
    assert.partialDeepStrictEqual(laptop, {
      onlineState: "unmanaged",
      nodeIndicator: "healthy",
    });
    assert.equal(
      briefData.probeLinks.find(
        (link: { probeId: string; targetId?: string }) =>
          link.probeId === "laptop-online" && link.targetId === laptop.nodeId,
      )?.verdict?.state,
      "up",
    );
    assert.equal(laptop.offlineForMs, undefined);
    await scenario.advance(); // Enrollment adds the laptop self claim before roaming.
    const compact = await command(["brief"]);
    assert.equal(compact.exitCode, 0);
    assert.equal(compact.stderr, "");
    assert.match(compact.stdout, /192\.168\.10\.0\/24/u);
    assert.match(compact.stdout, /nas.*192\.168\.10\.20/u);
    assert.match(compact.stdout, /laptop.*192\.168\.10\.50/u);

    const structured = await command(["brief", "--output=structured"]);
    assert.equal(structured.exitCode, 0);
    assert.equal(structured.stderr, "");
    const wire = JSON.parse(structured.stdout) as {
      data: { nodes: { nodeId: string; title: string }[] };
    };
    const ids = ["nas", "router"].map((title) => {
      const node = wire.data.nodes.find((entry) => entry.title === title);
      assert.ok(node);
      return node.nodeId;
    });
    const nodes = await command(["node", ...ids, "--output=structured"]);
    assert.equal(nodes.exitCode, 0);
    assert.equal(nodes.stderr, "");
    assert.partialDeepStrictEqual(JSON.parse(nodes.stdout), {
      kind: "data",
      variant: "nodes",
      data: {
        nodes: [
          {
            nodeId: ids[0],
            title: "nas",
            nodeIndicator: "healthy",
          },
          { nodeId: ids[1], title: "router" },
        ],
      },
    });
    const text = await command(["node", ...ids]);
    assert.equal(text.exitCode, 0);
    assert.equal(text.stderr, "");
    assert.match(text.stdout, /nas[\s\S]*router/u);

    const nasDetail = await command(["node", ids[0]!, "--output=structured"]);
    assert.equal(nasDetail.exitCode, 0, nasDetail.stderr);
    const nasMetrics = (
      JSON.parse(nasDetail.stdout) as {
        data: {
          nodes: Array<{
            metrics?: Array<{
              key: string;
              kind: string;
              unit: string;
              latest?: { value: number };
            }>;
          }>;
        };
      }
    ).data.nodes[0]?.metrics;
    assert.ok(nasMetrics && nasMetrics.length > 0);
    const rxMetric = nasMetrics.find(({ key }) => key === "net.lan0.rx_bytes");
    assert.ok(rxMetric);
    assert.equal(rxMetric.kind, "counter");
    assert.equal(rxMetric.unit, "bytes");
    assert.equal(typeof rxMetric.latest?.value, "number");

    const nasText = await command(["node", "nas"]);
    assert.equal(nasText.exitCode, 0, nasText.stderr);
    const summary = nasText.stdout.slice(
      nasText.stdout.indexOf("  Continuous metrics:"),
    );
    assert.ok(summary.length > 0, nasText.stdout);
    assert.match(
      summary,
      /net\.lan0\.rx_bytes\s+counter\s+\d+(?:\.\d+)? (?:B|KiB|MiB|GiB|TiB)/u,
    );
    assert.match(summary, /sys\.uptime_seconds\s+gauge\s+\d+ 天/u);
    const tableKeys = [
      ...summary.matchAll(/^ {4}(\S+)\s{2}(?:gauge|counter)\s{2}/gmu),
    ].map((match) => match[1]!);
    assert.ok(tableKeys.length > 0, summary);
    assert.deepEqual(tableKeys, tableKeys.toSorted());

    const aliasMetric = await command([
      "node",
      "nas",
      "--metric",
      "net.lan0.rx_bytes",
      "--output=structured",
    ]);
    assert.equal(aliasMetric.exitCode, 0, aliasMetric.stderr);
    const aliasMetricData = JSON.parse(aliasMetric.stdout).data;
    assert.equal(aliasMetricData.nodes[0]?.nodeId, ids[0]);
    assert.equal(
      aliasMetricData.nodes[0]?.metricWindow?.key,
      "net.lan0.rx_bytes",
    );

    const sample = readScenarioSamples("hybrid-home", {
      observerId: "nas",
      collectorId: "builtin:tailscale",
    }).find((s) => s.output.topology?.anchors?.length)!;
    const observedAt = world.clock.advance(1);
    await scenario.ingest({
      ...sample,
      observedAt,
      envelopeId: crypto.randomUUID(),
    });
    const anchor = sample.output.topology!.anchors![0]!;
    const errorKey = "edge.collector.route.last_error";
    await scenario.ingest({
      ...sample,
      observedAt,
      envelopeId: crypto.randomUUID(),
      observerId: "copy",
      output: {
        ...sample.output,
        attributes: {
          ...sample.output.attributes,
          "sys.name": "Cloned NAS",
          [errorKey]: "Invalid gateway",
        },
      },
    });
    const brief = await command(["brief", "--output=structured"]);
    const clone = JSON.parse(brief.stdout).data.nodes.find(
      (n: { title: string }) => n.title === "Cloned NAS",
    );
    for (const args of [["brief"], ["node", clone.nodeId]]) {
      const summary = await command([...args, "--output=structured"]);
      assert.equal(summary.exitCode, 0, summary.stderr);
      const n = JSON.parse(summary.stdout).data.nodes.find(
        (n: { nodeId: string }) => n.nodeId === clone.nodeId,
      );
      assert.partialDeepStrictEqual(n, {
        onlineState: "up",
        nodeIndicator: "critical",
        collectorErrors: { [errorKey]: "Invalid gateway" },
      });
      assert.ok(
        n.topologyConflicts.some(
          (c: { kind: string; anchor?: string }) =>
            c.kind === "anchor" && c.anchor === anchor,
        ),
      );
      const details = await command(args);
      assert.equal(details.exitCode, 0, details.stderr);
      assert.match(details.stdout, /Cloned NAS[^\n]*critical/u);
      assert.ok(details.stdout.includes(anchor));
      assert.match(details.stdout, /Collector.*route.*Invalid gateway/u);
      if (args[0] === "node") {
        assert.match(details.stdout, /Online state: up.*Health: critical/u);
        assert.match(
          details.stdout,
          /Collector error:.*\(copy\/builtin:tailscale at /u,
        );
      }
    }
    const missing = await command(["node", "missing", "--output=structured"]);
    assert.equal(missing.exitCode, 1);
    assert.equal(missing.stdout, "");
    assert.partialDeepStrictEqual(JSON.parse(missing.stderr), {
      kind: "failure",
      data: { code: "node_not_found", nodeId: "missing" },
    });

    // Distinguish unknown and failed probes, active alerts, and node view blocks in brief/node text & JSON.
    const pulledForFailure = await command(["pull", rules]);
    assert.equal(pulledForFailure.exitCode, 0, pulledForFailure.stderr);
    const failThreshold = world.clock.now() + 1000;
    await writeFile(
      join(rules, "probes/fail-after-up.ts"),
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Fail after up",
  source: "nas",
  ttlSeconds: 300,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${failThreshold}) throw new Error("boom from cli probe");
    return ctx.up({ value: "ok-cli" });
  }
} satisfies ProbeDefinition;`,
    );
    await writeFile(
      join(rules, "probes/explicit-unknown.ts"),
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Explicit CLI unknown",
  source: "nas",
  ttlSeconds: 300,
  evaluate(ctx) {
    return ctx.unknown();
  }
} satisfies ProbeDefinition;`,
    );
    await writeFile(
      join(rules, "alerts/nas-alert.ts"),
      `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "NAS Latency",
  evaluate(ctx) {
    return ctx.self.title === "nas"
      ? ctx.warning({ value: 55, unit: ctx.units.duration })
      : ctx.notApplicable();
  }
} satisfies AlertDefinition;`,
    );
    await writeFile(
      join(rules, "lenses/nas-stat.ts"),
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  title: "NAS Stat",
  project(ctx) {
    return ctx.self.title === "nas"
      ? ctx.stat({ value: 42, unit: ctx.units.duration })
      : ctx.notApplicable();
  }
} satisfies LensDefinition;`,
    );
    const pushedFail = await command(["push", rules]);
    assert.equal(pushedFail.exitCode, 0, pushedFail.stderr);
    world.clock.advance(2000);
    const failedBrief = await command(["brief"]);
    assert.equal(failedBrief.exitCode, 0, failedBrief.stderr);
    assert.match(
      failedBrief.stdout,
      /Probe fail-after-up \(Fail after up, .*\): failed \(boom from cli probe\)/u,
    );
    assert.match(
      failedBrief.stdout,
      /Probe explicit-unknown \(Explicit CLI unknown, .*\): unknown/u,
    );
    assert.match(
      failedBrief.stdout,
      /Alert \[warning\] nas-alert: NAS Latency \(55 毫秒\) \(active 2s\)/u,
    );
    const failedNode = await command(["node", ids[0]!]);
    assert.equal(failedNode.exitCode, 0, failedNode.stderr);
    assert.match(
      failedNode.stdout,
      /Probe fail-after-up \(Fail after up, .*\): failed \(boom from cli probe\)/u,
    );
    assert.match(
      failedNode.stdout,
      /Probe explicit-unknown \(Explicit CLI unknown, .*\): unknown/u,
    );
    assert.match(
      failedNode.stdout,
      /Alert \[warning\] nas-alert: NAS Latency \(55 毫秒\) \(active 2s\)/u,
    );
    assert.match(failedNode.stdout, /View blocks:/u);
    assert.match(failedNode.stdout, /NAS Stat 42 毫秒/u);
  },
};

export default journey;
