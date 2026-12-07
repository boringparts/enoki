import assert from "node:assert/strict";
import { it } from "node:test";

import { unobservedKeyDiagnostic } from "@enoki/engine";

void it("accepts observed keys and suggests the closest observed alternatives for an unknown key", () => {
  const path = "probes/traffic.ts";
  const catalog = ["sys.uptime", "net.rx", "net.tx", "net.rtt"];
  assert.equal(
    unobservedKeyDiagnostic(path, "router", "net.rx", catalog),
    undefined,
  );
  assert.deepEqual(
    unobservedKeyDiagnostic(path, "router", "net.rxz", catalog),
    {
      path,
      message:
        'Node router has never observed "net.rxz". Closest keys: net.rx, net.rtt, net.tx.',
    },
  );
  assert.deepEqual(unobservedKeyDiagnostic(path, "router", "net.rx", []), {
    path,
    message: 'Node router has never observed "net.rx".',
  });
});
