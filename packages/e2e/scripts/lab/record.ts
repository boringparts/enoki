import { appendFile } from "node:fs/promises";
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
      await appendFile(
        "/tmp/accepted.ndjson",
        Buffer.concat([body, Buffer.from("\n")]),
      );
    }
    response
      .writeHead(result.status, { "content-type": "application/json" })
      .end(acknowledgement);
  } catch {
    response.writeHead(502).end();
  }
}).listen(3000, "0.0.0.0");
