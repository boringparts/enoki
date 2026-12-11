import {
  createHash,
  createSign,
  generateKeyPairSync,
  type KeyObject,
  X509Certificate,
} from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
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
      const acceptedAt = Date.now();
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
          acceptedAt,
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

function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

// Generate in-memory ECDSA P-256 certificates using node:crypto because
// the slim runtime image does not bundle the `openssl` CLI binary.
function createCertificate(
  commonName: string,
  authority?: { name: Buffer; privateKey: KeyObject },
  isAuthority = false,
) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const version = derTlv(0xa0, Buffer.from([0x02, 0x01, 0x02]));
  const serial = derTlv(0x02, Buffer.from([authority === undefined ? 1 : 2]));
  const sigAlg = derTlv(
    0x30,
    Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]),
  );
  const cnAttr = derTlv(
    0x30,
    Buffer.concat([
      Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]),
      derTlv(0x0c, Buffer.from(commonName, "utf8")),
    ]),
  );
  const name = derTlv(0x30, derTlv(0x31, cnAttr));
  const validity = derTlv(
    0x30,
    Buffer.concat([
      derTlv(0x17, Buffer.from("240101000000Z", "ascii")),
      derTlv(0x17, Buffer.from("490101000000Z", "ascii")),
    ]),
  );
  const sanSeq = derTlv(
    0x30,
    Buffer.concat([
      derTlv(0x82, Buffer.from("enoki.lab", "ascii")),
      derTlv(0x87, Buffer.from([10, 77, 0, 3])),
    ]),
  );
  const sanExt = derTlv(
    0x30,
    Buffer.concat([
      Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]),
      derTlv(0x04, sanSeq),
    ]),
  );
  const caExt = derTlv(
    0x30,
    Buffer.from("0603551d130101ff040530030101ff", "hex"),
  );
  const extensions = derTlv(0xa3, derTlv(0x30, isAuthority ? caExt : sanExt));
  const tbs = derTlv(
    0x30,
    Buffer.concat([
      version,
      serial,
      sigAlg,
      authority?.name ?? name,
      validity,
      name,
      spki,
      extensions,
    ]),
  );
  const signature = createSign("SHA256")
    .update(tbs)
    .sign(authority?.privateKey ?? privateKey);
  const certDer = derTlv(
    0x30,
    Buffer.concat([
      tbs,
      sigAlg,
      derTlv(0x03, Buffer.concat([Buffer.from([0x00]), signature])),
    ]),
  );
  const b64 = certDer.toString("base64").replace(/(.{64})/gu, "$1\n");
  const cert = `-----BEGIN CERTIFICATE-----\n${b64.trimEnd()}\n-----END CERTIFICATE-----\n`;
  new X509Certificate(cert);
  return {
    name,
    privateKey,
    key: privateKey.export({ format: "pem", type: "pkcs8" }),
    cert,
  };
}

const authority = createCertificate("Enoki Lab CA", undefined, true);
const releaseCert = createCertificate("enoki.lab", authority);
const smtpCert = createCertificate("enoki.lab");
writeFileSync("/tmp/release-certificate.pem", authority.cert);

createHttpsServer(releaseCert, (request, response) => {
  try {
    const [, source, label, asset, ...rest] = (request.url ?? "").split("/");
    const version = /^@boringparts\/enoki@([0-9A-Za-z.-]+)$/u.exec(
      decodeURIComponent(label ?? ""),
    )?.[1];
    if (
      request.method !== "GET" ||
      (source !== "releases" &&
        source !== "damaged" &&
        source !== "redirected") ||
      version === undefined ||
      !/^(?:SHA256SUMS|enoki-edge-(?:x86_64|aarch64)-linux-musl\.tar\.gz)$/u.test(
        asset ?? "",
      ) ||
      rest.length !== 0
    ) {
      response.writeHead(404).end();
      return;
    }
    if (source === "redirected") {
      response
        .writeHead(302, { location: `/releases/${label}/${asset}` })
        .end();
      return;
    }
    const bytes = readFileSync(`/tmp/release-assets/${version}/${asset}`);
    response.end(
      source === "damaged" && asset !== "SHA256SUMS"
        ? Buffer.concat([bytes, Buffer.from("damaged archive")])
        : bytes,
    );
  } catch {
    response.writeHead(404).end();
  }
}).listen(4443, "0.0.0.0");

// STARTTLS-capable SMTP sink inside the isolated 10.77.0.0/24 services bridge.
createNetServer((rawSocket) => {
  let socket: Socket | TLSSocket = rawSocket;
  let buffer = "";
  let inData = false;
  let encrypted = false;
  let starttlsUpgraded = false;
  let mailFrom = "";
  let rcptTo: string[] = [];
  let dataLines: string[] = [];

  const write = (text: string) => {
    if (!socket.destroyed) socket.write(text);
  };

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
            encrypted,
            starttlsUpgraded,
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
        write("250 2.0.0 Ok: queued\r\n");
        return;
      }
      dataLines.push(line.startsWith("..") ? line.slice(1) : line);
      return;
    }

    const upper = line.toUpperCase();
    if (upper.startsWith("EHLO ") || upper === "EHLO") {
      const caps = ["250-enoki.lab"];
      if (!encrypted) caps.push("250-STARTTLS");
      caps.push("250 8BITMIME");
      write(`${caps.join("\r\n")}\r\n`);
    } else if (upper === "HELO" || upper.startsWith("HELO ")) {
      write("250 enoki.lab\r\n");
    } else if (upper === "STARTTLS") {
      if (encrypted) {
        write("454 4.3.0 TLS not available\r\n");
        return;
      }
      socket.off("data", onData);
      write("220 2.0.0 Ready to start TLS\r\n");
      const upgraded = new TLSSocket(socket, {
        isServer: true,
        key: smtpCert.key,
        cert: smtpCert.cert,
      });
      upgraded.once("error", () => upgraded.destroy());
      socket = upgraded;
      encrypted = true;
      starttlsUpgraded = true;
      buffer = "";
      socket.on("data", onData);
    } else if (upper.startsWith("MAIL FROM:")) {
      mailFrom = line.slice("MAIL FROM:".length).trim();
      write("250 2.1.0 Ok\r\n");
    } else if (upper.startsWith("RCPT TO:")) {
      rcptTo.push(line.slice("RCPT TO:".length).trim());
      write("250 2.1.5 Ok\r\n");
    } else if (upper === "DATA") {
      inData = true;
      dataLines = [];
      write("354 End data with <CR><LF>.<CR><LF>\r\n");
    } else if (upper === "RSET") {
      mailFrom = "";
      rcptTo = [];
      dataLines = [];
      write("250 2.0.0 Ok\r\n");
    } else if (upper === "NOOP") {
      write("250 2.0.0 Ok\r\n");
    } else if (upper === "QUIT") {
      write("221 2.0.0 Bye\r\n");
      socket.end();
    } else {
      write("502 5.5.1 Command not implemented\r\n");
    }
  };

  const onData = (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const idx = buffer.indexOf("\r\n");
      if (idx < 0) break;
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      handleLine(line);
    }
  };

  socket.on("data", onData);
  socket.on("error", () => socket.destroy());
  write("220 enoki.lab ESMTP\r\n");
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
