import assert from "node:assert/strict";

import {
  activeAlertsResponseSchema,
  attributeRevisionsResponseSchema,
  lensResultResponseSchema,
  nodeAttributesCatalogSchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import { loadScenarioContent } from "@enoki/test-scenarios";

import { docker, until } from "./command.ts";
import { exerciseHybridHome } from "./hybrid-exercise.ts";
import { createHybridHomeNetwork } from "./hybrid-network.ts";
import { enrollHybridNode, startHybridServices } from "./hybrid-services.ts";
import { packedCli } from "./production.ts";
import type { LabRun } from "./run.ts";

/** Start the healthy resident scenario. Only the capture journey changes real devices and rules. */
export async function hybridHome(run: LabRun) {
  const lab = await createHybridHomeNetwork(run);
  await startHybridServices(run, lab);
  const laptop = JSON.parse(
    await docker(
      "exec",
      run.container("laptop"),
      "tailscale",
      "status",
      "--json",
    ),
  ).Self;
  const ip = String(laptop.TailscaleIPs[0]);
  const anchor = "tailnet:" + String(laptop.ID);
  const ping = () =>
    docker(
      "exec",
      run.container("nas"),
      "tailscale",
      "ping",
      "--c=3",
      "--timeout=2s",
      ip,
    );
  await until("laptop is directly reachable on the home LAN", ping, (pong) =>
    pong.includes("41641"),
  );
  const roles = [
    "router",
    "nas",
    "dns",
    "relay-cn",
    "proxy-1",
    "proxy-2",
    "laptop",
  ] as const;
  for (const role of roles) {
    if (role === "laptop") break;
    await enrollHybridNode(lab, role);
  }
  await until(
    "NAS observes the laptop's direct endpoint and LAN MAC",
    async () => {
      await ping();
      return lab.accepted();
    },
    (entries) =>
      entries.filter(
        (e) =>
          e.observerId === "nas" &&
          e.output.topology?.neighbors?.some(
            (n) =>
              n.anchors.includes(anchor) &&
              n.contact?.active === true &&
              n.lanAddresses?.some((a) => a.mac === "02:00:00:10:00:50"),
          ),
      ).length >= 2,
  );
  const before = await until("discovered laptop", lab.topology, ({ nodes }) =>
    nodes.some(
      (n) =>
        n.claimAuthority === "neighbor" &&
        n.addresses.some((a) => a.address === ip),
    ),
  );
  const laptopId = before.nodes.find((n) =>
    n.addresses.some((a) => a.address === ip),
  )!.nodeId;
  assert.equal(
    before.nodes.find((n) => n.nodeId === laptopId)?.nodeIndicator,
    "unmanaged",
  );
  await lab.checkpoint("discovery");
  const discoveryAt = (await lab.recorded()).at(-1)!.receivedAt;
  await enrollHybridNode(lab, "laptop");
  const base = await until(
    "seven managed nodes, hosted DNS and shared cloud gateway",
    lab.topology,
    ({ nodes, links }) => {
      const n = Object.fromEntries(nodes.map((n) => [n.title, n]));
      const gw = nodes.find((n) =>
        n.addresses.some((a) => a.address === "10.12.0.1"),
      );
      return (
        roles.every((role) => n[role]?.claimAuthority === "self") &&
        n.laptop?.nodeId === laptopId &&
        n.dns?.parentId === n.nas?.nodeId &&
        !!gw &&
        ["proxy-1", "proxy-2"].every((role) =>
          links.some(
            (l) =>
              l.kind === "gateway" &&
              l.sourceId === n[role]?.nodeId &&
              l.targetId === gw.nodeId,
          ),
        ) &&
        ["dns", "nas", "laptop"].every((role) =>
          n[role]?.addresses.some(
            (a) => a.scope === "global" && a.address.startsWith("2001:db8:10:"),
          ),
        ) &&
        !!n["proxy-2"]?.addresses.some(
          (a) => a.addressRole === "egress" && a.address === "198.51.100.11",
        )
      );
    },
  );
  const nodes = Object.fromEntries(base.nodes.map((n) => [n.title, n]));
  const nasId = nodes.nas!.nodeId;
  for (const [role, address] of [
    ["router", "198.18.0.1"],
    ["nas", "172.20.0.1"],
  ] as const)
    assert(
      nodes[role]!.addresses.some(
        (a) => a.address === address && a.scope === "host",
      ),
    );
  const homeScope = nodes.router!.addresses.find(
    (a) => a.address === "192.168.10.1",
  )!.scopeKey;
  for (const role of ["router", "nas", "dns", "laptop"]) {
    assert(
      nodes[role]!.addresses.some(
        (a) => a.address.startsWith("fd10:") && a.scopeKey === homeScope,
      ),
      role,
    );
    const slaac = nodes[role]!.addresses.filter((a) =>
      a.address.startsWith("2001:db8:10:"),
    );
    assert.equal(slaac.length, 1, role);
    assert.equal(slaac[0]!.scope, "global");
  }
  const backup = nodes["proxy-2"]!;
  assert(
    backup.addresses.some(
      (a) =>
        a.scope === "global" &&
        a.claimAuthority === "self" &&
        a.addressRole === "owned" &&
        a.address === "203.0.113.8",
    ),
  );
  assert(
    !backup.addresses.some(
      (a) =>
        a.address.startsWith("100.64.") ||
        a.address.startsWith("fd7a:115c:a1e0:"),
    ),
  );
  const keys = ["router", "nas", "relay-cn", "proxy-1", "laptop"];
  const members = await Promise.all(
    keys.map(
      async (role) =>
        [
          role,
          "tailnet:" +
            JSON.parse(
              await docker(
                "exec",
                run.container(role),
                "tailscale",
                "status",
                "--json",
              ),
            ).Self.ID,
        ] as const,
    ),
  );
  await until("five real overlay identities", lab.accepted, (envelopes) =>
    members.every(([role, id]) =>
      envelopes.some(
        (e) =>
          e.observerId === role && e.output.topology?.anchors?.includes(id),
      ),
    ),
  );
  const expiry = Date.parse(
    (
      await docker(
        "exec",
        run.container("relay-cn"),
        "openssl",
        "x509",
        "-in",
        "/tmp/probe.crt",
        "-noout",
        "-enddate",
      )
    ).split("=")[1]!,
  );
  await until(
    "dual-stack proxy, black-box and TLS observations",
    lab.accepted,
    (entries) =>
      entries.some(
        (e) =>
          Date.parse(String(e.output.attributes?.["probe.tls_expiry"])) ===
          expiry,
      ) &&
      entries.some((e) => {
        const a = e.output.attributes;
        return (
          a?.["probe.dns"] === "192.168.10.2" &&
          a["probe.switch_http_status"] === 200 &&
          ["v4", "v6"].every(
            (f) =>
              a[`probe.proxy-1.${f}.region`] === "JP" &&
              a[`probe.proxy-2.${f}.region`] === "SG",
          )
        );
      }),
  );
  await packedCli(lab.center.url, lab.adminToken, [
    "sink",
    "set",
    "smtp",
    "--kind",
    "smtp",
    "--host",
    "10.77.0.3",
    "--port",
    "2525",
    "--security",
    "starttls",
    "--reject-unauthorized",
    "false",
    "--from",
    "alerts@enoki.lab",
    "--to",
    "ops@enoki.lab",
  ]);
  await packedCli(lab.center.url, lab.adminToken, [
    "sink",
    "set",
    "webhook",
    "--kind",
    "webhook",
    "--url",
    "http://10.77.0.3:8088/hook",
    "--bearer-token",
    "lab-webhook-token",
    "--secret",
    "lab-webhook-secret",
  ]);
  const listedSinks = await packedCli(lab.center.url, lab.adminToken, [
    "sink",
    "list",
    "--output=json",
  ]);
  assert.equal(listedSinks.includes("lab-webhook-token"), false);
  assert.equal(listedSinks.includes("lab-webhook-secret"), false);
  const context = { url: lab.center.url, adminToken: lab.adminToken };
  await loadScenarioContent(context, "hybrid-home");
  const ready = await until(
    "healthy switch, DNS VIP, cloud and billing probes",
    lab.topology,
    ({ probes, probeLinks }) =>
      ["dns-vip", "proxy-1-region", "proxy-2-region", "switch-http"].every(
        (id) =>
          probeLinks.some(
            (l) =>
              l.probeId === id &&
              l.status === "evaluated" &&
              l.verdict.state === "up",
          ),
      ) &&
      probes.some(
        (c) =>
          c.probeId === "relay-certificate" &&
          c.status === "evaluated" &&
          c.verdict.state === "up",
      ),
  );
  const baselineAlerts = activeAlertsResponseSchema.parse(
    await (
      await fetch(`${lab.center.url}/api/alerts`, {
        headers: { authorization: `Bearer ${lab.adminToken}` },
      })
    ).json(),
  );
  assert.deepEqual(baselineAlerts.alerts, []);
  const billingTraffic = lensResultResponseSchema.parse(
    await (
      await fetch(
        `${lab.center.url}/api/lenses/billing-traffic/result?node=${encodeURIComponent(backup.nodeId)}`,
        { headers: { authorization: `Bearer ${lab.adminToken}` } },
      )
    ).json(),
  );
  assert.equal(billingTraffic.item.status, "available");
  assert.equal(billingTraffic.item.block.kind, "meter");
  const switchId = ready.probeLinks.find(
    (l) => l.probeId === "switch-http",
  )!.targetId;
  const sw = ready.nodes.find((n) => n.nodeId === switchId)!;
  assert.equal(sw.onlineState, "unmanaged");
  assert.equal(sw.nodeIndicator, "healthy");
  assert.equal(
    ready.probeLinks.find((l) => l.probeId === "dns-vip")!.targetId,
    nodes.dns!.nodeId,
  );
  await lab.checkpoint("baseline");
  return {
    ...lab,
    roles,
    discoveryAt,
    laptopId,
    nasId,
    routerId: nodes.router!.nodeId,
    backupId: backup.nodeId,
    switchId,
    dnsId: nodes.dns!.nodeId,
    proxy1Id: nodes["proxy-1"]!.nodeId,
    capture: async () => {
      const nasAnchor = members.find(([role]) => role === "nas")![1];
      const key = "overlay.dns_name";
      const samples = await until(
        "laptop self observations overlap independent peer observations",
        async () =>
          (await lab.recorded()).flatMap(({ body }) =>
            "envelopes" in body ? body.envelopes : [body],
          ),
        (entries) => {
          const self = entries.filter(
            (e) =>
              e.observerId === "laptop" &&
              e.collectorId === "builtin:tailscale",
          );
          const first = self[0];
          const last = self.at(-1);
          return (
            first !== undefined &&
            last !== undefined &&
            first.observedAt < last.observedAt &&
            self.some((e) =>
              e.output.topology?.neighbors?.some((n) =>
                n.anchors.includes(nasAnchor),
              ),
            ) &&
            ["router", "nas"].every((role) =>
              entries.some(
                (e) =>
                  e.observerId === role &&
                  e.collectorId === "builtin:tailscale" &&
                  e.observedAt >= first.observedAt &&
                  e.observedAt <= last.observedAt &&
                  e.output.topology?.neighbors?.some(
                    (n) =>
                      n.anchors.includes(anchor) &&
                      !!n.name &&
                      n.contact !== undefined,
                  ),
              ),
            )
          );
        },
      );
      const self = samples.filter(
        (e) =>
          e.observerId === "laptop" && e.collectorId === "builtin:tailscale",
      );
      const first = self[0]!;
      const last = self.at(-1)!;
      const value = first.output.attributes?.[key];
      assert.equal(typeof value, "string");
      for (const [idx, e] of self.entries()) {
        assert.equal(e.output.attributes?.[key], value);
        const next = self[idx + 1];
        if (next) assert.ok(next.observedAt <= e.observedAt + e.leaseMs);
      }
      const attributes = `/api/nodes/${encodeURIComponent(laptopId)}/attributes`;
      const read = async (path: string): Promise<unknown> => {
        const res = await fetch(lab.center.url + path, {
          headers: { authorization: `Bearer ${lab.adminToken}` },
        });
        assert.equal(res.status, 200, path);
        return res.json();
      };
      assert.deepEqual(
        nodeAttributesCatalogSchema.parse(
          await read(`${attributes}?at=${discoveryAt}`),
        ).keys,
        [],
      );
      const at = last.observedAt;
      const catalog = nodeAttributesCatalogSchema.parse(
        await read(`${attributes}?at=${at}`),
      );
      assert.ok(
        !catalog.keys.some(({ key }) => key === "overlay.tailnet.transport"),
      );
      const { revisions } = attributeRevisionsResponseSchema.parse(
        await read(
          `${attributes}/${key}/revisions?at=${at}&from=${first.observedAt}`,
        ),
      );
      assert.equal(revisions.length, 1);
      assert.equal(revisions[0]!.value, value);
      assert.equal(revisions[0]!.lastConfirmedMs, at);
      assert.equal(revisions[0]!.provenance.collectorId, "builtin:tailscale");
      assert.equal(revisions[0]!.provenance.observerId, "laptop");
      const { events, nextCursor } = timelineSurfaceSchema.parse(
        await read(
          `/api/timeline?kind=attributeRevision&node=${encodeURIComponent(laptopId)}&from=${first.observedAt}&at=${at}&limit=500`,
        ),
      );
      assert.equal(nextCursor, undefined);
      assert.ok(events.length > 0);
      assert.ok(
        events.every(
          (event) =>
            event.kind === "attributeRevision" &&
            event.revision.provenance.observerId === "laptop",
        ),
      );
      return exerciseHybridHome(run, lab, {
        ip,
        anchor,
        laptopId,
        nasId,
        routerId: nodes.router!.nodeId,
        backupId: backup.nodeId,
      });
    },
  };
}
