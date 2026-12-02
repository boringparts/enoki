-- Rows from a pre-attribution center after a sweep of the current bucket.
-- The first peer report binds peer:x to first. Only second later attests peer:x.

CREATE TABLE observations (
        observer_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        PRIMARY KEY (observer_id, envelope_id)
      ) STRICT;
INSERT INTO observations VALUES ('first', 's0', 1735689600000);
INSERT INTO observations VALUES ('third', 's1', 1735689600001);
INSERT INTO observations VALUES ('second', 's2', 1735689600002);
INSERT INTO observations VALUES ('third', 's3', 1735689600003);
INSERT INTO observations VALUES ('third', 's5', 1735689600005);

CREATE TABLE topology_nodes (
      id INTEGER PRIMARY KEY,
      alias_of INTEGER REFERENCES topology_nodes(id)
    ) STRICT;
INSERT INTO topology_nodes VALUES (1, NULL);
INSERT INTO topology_nodes VALUES (2, NULL);
INSERT INTO topology_nodes VALUES (3, NULL);

CREATE TABLE topology_identities (
      identity TEXT PRIMARY KEY NOT NULL,
      node_id INTEGER NOT NULL REFERENCES topology_nodes(id)
    ) STRICT;
INSERT INTO topology_identities VALUES ('anchor:peer:a', 1);
INSERT INTO topology_identities VALUES ('observer:first', 1);
INSERT INTO topology_identities VALUES ('anchor:peer:c', 2);
INSERT INTO topology_identities VALUES ('observer:third', 2);
INSERT INTO topology_identities VALUES ('anchor:peer:x', 1);
INSERT INTO topology_identities VALUES ('anchor:peer:unique', 3);
INSERT INTO topology_identities VALUES ('observer:second', 3);

CREATE TABLE topology_intervals (
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      envelope_id TEXT NOT NULL,
      valid_from INTEGER NOT NULL,
      valid_to INTEGER NOT NULL,
      output TEXT NOT NULL,
      PRIMARY KEY (observer_id, collector_id, valid_from, envelope_id)
    ) STRICT;
INSERT INTO topology_intervals VALUES ('first', 'builtin:tailscale', 's0', 1735689600000, 1735689720000, '{"anchors":["peer:a"],"neighbors":[]}');
INSERT INTO topology_intervals VALUES ('third', 'builtin:tailscale', 's1', 1735689600001, 1735689600003, '{"anchors":["peer:c"],"neighbors":[{"anchors":["peer:a","peer:x"],"attributes":{"test.peer_mark":"initial"}}]}');
INSERT INTO topology_intervals VALUES ('second', 'builtin:tailscale', 's2', 1735689600002, 1735689720002, '{"anchors":["peer:unique","peer:x"],"neighbors":[]}');
INSERT INTO topology_intervals VALUES ('third', 'builtin:tailscale', 's3', 1735689600003, 1735689600005, '{"anchors":["peer:c"],"neighbors":[{"anchors":["peer:unique"],"attributes":{"test.peer_mark":"pending"}}]}');
INSERT INTO topology_intervals VALUES ('third', 'builtin:tailscale', 's5', 1735689600005, 1735689720005, '{"anchors":["peer:c"],"neighbors":[{"anchors":["peer:x"],"attributes":{"test.peer_mark":"ok"}}]}');

CREATE TABLE self_observations (
      observer_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY (observer_id, observed_at)
    ) STRICT;
INSERT INTO self_observations VALUES ('first', 1735689600000);
INSERT INTO self_observations VALUES ('third', 1735689600001);
INSERT INTO self_observations VALUES ('second', 1735689600002);
INSERT INTO self_observations VALUES ('third', 1735689600003);
INSERT INTO self_observations VALUES ('third', 1735689600005);

CREATE TABLE attribute_confirmations (
      node_id INTEGER NOT NULL REFERENCES topology_nodes(id),
      key TEXT NOT NULL,
      authority TEXT NOT NULL,
      value TEXT NOT NULL,
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      collector_version TEXT NOT NULL,
      envelope_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL
    ) STRICT;
INSERT INTO attribute_confirmations VALUES (1, 'sys.name', 'self', '"first"', 'first', 'builtin:tailscale', '0.1.0', 's0', 1735689600000);
INSERT INTO attribute_confirmations VALUES (1, 'test.peer_mark', 'neighbor', '"initial"', 'third', 'builtin:tailscale', '0.1.0', 's1', 1735689600001);
INSERT INTO attribute_confirmations VALUES (2, 'sys.name', 'self', '"third"', 'third', 'builtin:tailscale', '0.1.0', 's1', 1735689600001);
INSERT INTO attribute_confirmations VALUES (3, 'sys.name', 'self', '"second"', 'second', 'builtin:tailscale', '0.1.0', 's2', 1735689600002);
INSERT INTO attribute_confirmations VALUES (3, 'test.peer_mark', 'neighbor', '"pending"', 'third', 'builtin:tailscale', '0.1.0', 's3', 1735689600003);
INSERT INTO attribute_confirmations VALUES (2, 'sys.name', 'self', '"third"', 'third', 'builtin:tailscale', '0.1.0', 's3', 1735689600003);
INSERT INTO attribute_confirmations VALUES (1, 'test.peer_mark', 'neighbor', '"ok"', 'third', 'builtin:tailscale', '0.1.0', 's5', 1735689600005);
INSERT INTO attribute_confirmations VALUES (2, 'sys.name', 'self', '"third"', 'third', 'builtin:tailscale', '0.1.0', 's5', 1735689600005);

CREATE TABLE attribute_revisions (
      node_id INTEGER NOT NULL REFERENCES topology_nodes(id),
      key TEXT NOT NULL,
      authority TEXT NOT NULL,
      value TEXT NOT NULL,
      previous_value TEXT,
      first_ms INTEGER NOT NULL,
      last_confirmed_ms INTEGER NOT NULL,
      PRIMARY KEY (node_id, key, authority, first_ms)
    ) STRICT;
INSERT INTO attribute_revisions VALUES (1, 'sys.name', 'self', '"first"', NULL, 1735689600000, 1735689600000);
INSERT INTO attribute_revisions VALUES (1, 'test.peer_mark', 'neighbor', '"initial"', NULL, 1735689600001, 1735689600001);
INSERT INTO attribute_revisions VALUES (2, 'sys.name', 'self', '"third"', NULL, 1735689600001, 1735689600005);
INSERT INTO attribute_revisions VALUES (3, 'sys.name', 'self', '"second"', NULL, 1735689600002, 1735689600002);
INSERT INTO attribute_revisions VALUES (3, 'test.peer_mark', 'neighbor', '"pending"', NULL, 1735689600003, 1735689600003);
INSERT INTO attribute_revisions VALUES (1, 'test.peer_mark', 'neighbor', '"ok"', '"initial"', 1735689600005, 1735689600005);

CREATE TABLE rule_revisions (
      revision_id INTEGER PRIMARY KEY,
      path TEXT NOT NULL,
      source TEXT NOT NULL,
      hash TEXT NOT NULL,
      javascript TEXT NOT NULL,
      binding TEXT NOT NULL,
      activated_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT;
INSERT INTO rule_revisions VALUES (1, 'checks/peer.ts', 'import type {CheckDefinition} from "@enoki/sdk"; export default {name:"Peer",source:"second",ttlSeconds:3600,evaluate(ctx){return ctx.self.attr("test.peer_mark")==="ok"?ctx.up():ctx.down("Missing peer mark");}} satisfies CheckDefinition;', '1716774ad63685be7a53881579d2cdc838c2774e0c31bf749f00ac79491fa398', '"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.default = { name: "Peer", source: "second", ttlSeconds: 3600, evaluate(ctx) { return ctx.self.attr("test.peer_mark") === "ok" ? ctx.up() : ctx.down("Missing peer mark"); } };
', '{"kind":"check","header":{"name":"Peer","source":"second","ttlSeconds":3600},"sourceId":"n00000003","refs":{"n00000001":"n00000001","first":"n00000001","n00000002":"n00000002","third":"n00000002","n00000003":"n00000003","second":"n00000003"}}', 1735689600004, NULL);

CREATE TABLE check_runtime (
      path TEXT PRIMARY KEY NOT NULL,
      data TEXT NOT NULL
    ) STRICT;
INSERT INTO check_runtime VALUES ('checks/peer.ts', '{"stable":{"revisionId":1,"verdict":{"state":"down","detail":"Missing peer mark"}},"latest":{"state":"down","detail":"Missing peer mark"},"pendingCount":0,"lastObservationAt":1735689600004,"incidentOpen":false}');

CREATE TABLE check_dependencies (
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      path TEXT NOT NULL,
      PRIMARY KEY (node_id, kind, key, path)
    ) STRICT;
INSERT INTO check_dependencies VALUES ('n00000003', 'attr', 'test.peer_mark', 'checks/peer.ts');

CREATE TABLE check_evaluations (
      path TEXT NOT NULL,
      trigger TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      revision_id INTEGER NOT NULL REFERENCES rule_revisions(revision_id),
      state TEXT NOT NULL,
      detail TEXT NOT NULL,
      signals TEXT NOT NULL,
      PRIMARY KEY (path, trigger)
    ) STRICT;
INSERT INTO check_evaluations VALUES ('checks/peer.ts', 'revision:1', 1735689600004, 1, 'down', 'Missing peer mark', '[{"nodeId":"n00000003","key":"test.peer_mark","kind":"attr"}]');
INSERT INTO check_evaluations VALUES ('checks/peer.ts', 'sweep:1735689600000', 1735689600006, 1, 'down', 'Missing peer mark', '[{"nodeId":"n00000003","key":"test.peer_mark","kind":"attr"}]');
