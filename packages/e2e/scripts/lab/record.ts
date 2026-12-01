import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

// Reserve an entry when the full body arrives. Overlapping requests can be
// acknowledged out of order. Publish only the settled prefix to phase readers.
const arrivals: { settled: boolean; line?: string }[] = [];
createServer(async (request, response) => {
  if (request.url !== "/api/ingest" || request.method !== "POST") {
    response.writeHead(404).end();
    return;
  }
  const entry: (typeof arrivals)[number] = { settled: false };
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    arrivals.push(entry);
    const receivedAt = Date.now();
    const result = await fetch("http://10.77.0.2:3000/api/ingest", {
      method: "POST",
      headers: {
        authorization: request.headers.authorization ?? "",
        "content-type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(8000),
    });
    const acknowledgement = await result.text();
    if (result.status === 202 && JSON.parse(acknowledgement).ok === true) {
      const digest = createHash("sha256")
        .update((request.headers.authorization ?? "").replace(/^Bearer /iu, ""))
        .digest("hex");
      const observerId = readFileSync("/tmp/observer-" + digest, "utf8");
      entry.line =
        JSON.stringify({
          receivedAt,
          observerId,
          body: JSON.parse(body.toString()),
        }) + "\n";
    }
    response
      .writeHead(result.status, { "content-type": "application/json" })
      .end(acknowledgement);
  } catch {
    response.writeHead(502).end();
  } finally {
    entry.settled = true;
    while (arrivals[0]?.settled) {
      const { line } = arrivals.shift()!;
      if (line) appendFileSync("/tmp/accepted.ndjson", line);
    }
  }
}).listen(3000, "0.0.0.0");
