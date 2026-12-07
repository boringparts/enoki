import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { gunzipSync } from "node:zlib";

// Pre-create capture logs so test queries work even before traffic arrives.
for (const path of [
  "/tmp/accepted.ndjson",
  "/tmp/ingest-encodings.ndjson",
  "/tmp/smtp-messages.ndjson",
  "/tmp/webhook-requests.ndjson",
]) {
  writeFileSync(path, "", { flag: "a" });
}

// Reserve an entry when the full body arrives. Overlapping requests can be
// acknowledged out of order. Publish only the settled prefix to phase readers.
const arrivals: {
  settled: boolean;
  line?: string;
  encodingLine?: string;
}[] = [];

createServer(async (request, response) => {
  if (request.url !== "/api/ingest" || request.method !== "POST") {
    response.writeHead(404).end();
    return;
  }
  const entry: (typeof arrivals)[number] = { settled: false };
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    arrivals.push(entry);
    const receivedAt = Date.now();
    const contentEncodingHeader = request.headers["content-encoding"];
    const contentEncoding = Array.isArray(contentEncodingHeader)
      ? contentEncodingHeader[0]
      : contentEncodingHeader;
    const normalizedEncoding = contentEncoding?.trim().toLowerCase();
    const upstreamHeaders: Record<string, string> = {
      authorization: request.headers.authorization ?? "",
      "content-type":
        typeof request.headers["content-type"] === "string"
          ? request.headers["content-type"]
          : "application/json",
    };
    if (typeof contentEncoding === "string") {
      upstreamHeaders["content-encoding"] = contentEncoding;
    }
    const result = await fetch("http://10.77.0.2:3000/api/ingest", {
      method: "POST",
      headers: upstreamHeaders,
      body,
      signal: AbortSignal.timeout(8000),
    });
    const acknowledgement = await result.text();
    if (result.status === 202 && JSON.parse(acknowledgement).ok === true) {
      const digest = createHash("sha256")
        .update((request.headers.authorization ?? "").replace(/^Bearer /iu, ""))
        .digest("hex");
      const observerId = readFileSync("/tmp/observer-" + digest, "utf8");
      const decoded =
        normalizedEncoding === "gzip"
          ? gunzipSync(body).toString("utf8")
          : body.toString("utf8");
      entry.line =
        JSON.stringify({
          receivedAt,
          observerId,
          body: JSON.parse(decoded),
        }) + "\n";
      entry.encodingLine =
        JSON.stringify({
          receivedAt,
          observerId,
          contentEncoding: normalizedEncoding ?? "identity",
          compressedBytes: body.length,
          uncompressedBytes: Buffer.byteLength(decoded, "utf8"),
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
      const { line, encodingLine } = arrivals.shift()!;
      if (line) appendFileSync("/tmp/accepted.ndjson", line);
      if (encodingLine) {
        appendFileSync("/tmp/ingest-encodings.ndjson", encodingLine);
      }
    }
  }
}).listen(3000, "0.0.0.0");

function parseRfc5322Headers(rawHeaderBlock: string): Record<string, string> {
  const unfolded = rawHeaderBlock.replace(/\r\n[ \t]+/gu, " ");
  const headers: Record<string, string> = {};
  for (const line of unfolded.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = value;
  }
  return headers;
}

// Plaintext SMTP sink inside the isolated 10.77.0.0/24 services bridge.
createNetServer((socket) => {
  let buffer = "";
  let inData = false;
  let mailFrom = "";
  let rcptTo: string[] = [];
  let dataLines: string[] = [];

  const handleLine = (line: string) => {
    if (inData) {
      if (line === ".") {
        inData = false;
        const raw = dataLines.join("\r\n");
        const splitIndex = raw.indexOf("\r\n\r\n");
        const headerBlock = splitIndex >= 0 ? raw.slice(0, splitIndex) : raw;
        const body = splitIndex >= 0 ? raw.slice(splitIndex + 4) : "";
        appendFileSync(
          "/tmp/smtp-messages.ndjson",
          JSON.stringify({
            receivedAt: Date.now(),
            mailFrom,
            rcptTo: [...rcptTo],
            headers: parseRfc5322Headers(headerBlock),
            body,
            raw,
          }) + "\n",
        );
        mailFrom = "";
        rcptTo = [];
        dataLines = [];
        socket.write("250 2.0.0 Ok: queued\r\n");
        return;
      }
      dataLines.push(line.startsWith("..") ? line.slice(1) : line);
      return;
    }

    const upper = line.toUpperCase();
    if (upper.startsWith("EHLO ") || upper === "EHLO") {
      socket.write("250-enoki.lab\r\n250 8BITMIME\r\n");
    } else if (upper.startsWith("HELO")) {
      socket.write("250 enoki.lab\r\n");
    } else if (upper.startsWith("MAIL FROM:")) {
      mailFrom = line.slice("MAIL FROM:".length).trim();
      socket.write("250 2.1.0 Ok\r\n");
    } else if (upper.startsWith("RCPT TO:")) {
      rcptTo.push(line.slice("RCPT TO:".length).trim());
      socket.write("250 2.1.5 Ok\r\n");
    } else if (upper === "DATA") {
      inData = true;
      dataLines = [];
      socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
    } else if (upper === "RSET") {
      mailFrom = "";
      rcptTo = [];
      dataLines = [];
      socket.write("250 2.0.0 Ok\r\n");
    } else if (upper === "NOOP") {
      socket.write("250 2.0.0 Ok\r\n");
    } else if (upper === "QUIT") {
      socket.write("221 2.0.0 Bye\r\n");
      socket.end();
    } else {
      socket.write("502 5.5.1 Command not implemented\r\n");
    }
  };

  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const idx = buffer.indexOf("\r\n");
      if (idx < 0) break;
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      handleLine(line);
    }
  });
  socket.on("error", () => socket.destroy());
  socket.write("220 enoki.lab ESMTP\r\n");
}).listen(2525, "0.0.0.0");

function readNdjson(path: string): unknown[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

// HTTP Webhook sink + capture query endpoints inside the isolated 10.77.0.0/24 services bridge.
createServer(async (request, response) => {
  if (request.method === "GET") {
    const routes: Record<string, { key: string; path: string }> = {
      "/captured/smtp": { key: "messages", path: "/tmp/smtp-messages.ndjson" },
      "/captured/webhooks": {
        key: "requests",
        path: "/tmp/webhook-requests.ndjson",
      },
      "/captured/encodings": {
        key: "encodings",
        path: "/tmp/ingest-encodings.ndjson",
      },
      "/captured/accepted": { key: "batches", path: "/tmp/accepted.ndjson" },
    };
    const route = request.url === undefined ? undefined : routes[request.url];
    if (route !== undefined) {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ [route.key]: readNdjson(route.path) }));
      return;
    }
    response.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString("utf8");
  if (request.method === "POST") {
    appendFileSync(
      "/tmp/webhook-requests.ndjson",
      JSON.stringify({
        receivedAt: Date.now(),
        method: request.method,
        url: request.url,
        headers: request.headers,
        body,
      }) + "\n",
    );
  }
  response
    .writeHead(200, { "content-type": "application/json" })
    .end('{"ok":true}');
}).listen(8088, "0.0.0.0");
