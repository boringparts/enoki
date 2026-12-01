import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

// The center remains the authentication and acknowledgement authority. Only the
// accepted request body is retained, so exported samples have no bearer header.
createServer(async (request, response) => {
  if (request.url !== "/api/ingest" || request.method !== "POST") {
    response.writeHead(404).end();
    return;
  }
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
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
      // Appending synchronously preserves acknowledgement order across concurrent requests.
      appendFileSync(
        "/tmp/accepted.ndjson",
        JSON.stringify({
          receivedAt: Date.now(),
          observerId,
          body: JSON.parse(body.toString()),
        }) + "\n",
      );
    }
    response
      .writeHead(result.status, { "content-type": "application/json" })
      .end(acknowledgement);
  } catch {
    response.writeHead(502).end();
  }
}).listen(3000, "0.0.0.0");
