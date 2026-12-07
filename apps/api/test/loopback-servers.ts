import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingHttpHeaders,
} from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createServer as createTlsServer,
  TLSSocket,
  type Server as TlsServer,
} from "node:tls";

export type CapturedSmtpMessage = {
  readonly mailFrom: string;
  readonly rcptTo: readonly string[];
  readonly auth?: {
    readonly mechanism: string;
    readonly username: string;
    readonly password: string;
  };
  readonly encrypted: boolean;
  readonly starttlsUpgraded: boolean;
  readonly raw: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

export type LoopbackSmtpOptions = {
  readonly mode: "none" | "starttls" | "tls";
  readonly host?: string;
  readonly authMechanisms?: readonly ("PLAIN" | "LOGIN")[];
  readonly expectedAuth?: {
    readonly username: string;
    readonly password: string;
  };
  readonly failNextCount?: number;
  readonly hangBeforeGreeting?: boolean;
};

export type EphemeralCert = {
  readonly key: string;
  readonly cert: string;
  readonly cleanup: () => void;
};

export function createEphemeralLoopbackCert(): EphemeralCert {
  const dir = mkdtempSync(join(tmpdir(), "enoki-smtp-cert-"));
  const keyPath = join(dir, "server.key");
  const certPath = join(dir, "server.crt");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ]);
  const key = readFileSync(keyPath, "utf8");
  const cert = readFileSync(certPath, "utf8");
  return {
    key,
    cert,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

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

export async function createLoopbackSmtpServer(
  options: LoopbackSmtpOptions,
  cert?: EphemeralCert,
) {
  const ownedCert =
    cert === undefined && options.mode !== "none"
      ? createEphemeralLoopbackCert()
      : undefined;
  const effectiveCert = cert ?? ownedCert;
  const messages: CapturedSmtpMessage[] = [];
  const activeSockets = new Set<Socket>();
  let remainingFailures = options.failNextCount ?? 0;

  function attachSession(rawSocket: Socket, initialTls: boolean): void {
    activeSockets.add(rawSocket);
    rawSocket.once("close", () => activeSockets.delete(rawSocket));

    if (options.hangBeforeGreeting) {
      return;
    }

    let socket: Socket = rawSocket;
    let encrypted = initialTls;
    let starttlsUpgraded = false;
    let buffer = "";
    let mode:
      | "command"
      | "auth_plain"
      | "auth_login_user"
      | "auth_login_pass"
      | "data" = "command";
    let authUser = "";
    let sessionAuth: CapturedSmtpMessage["auth"];
    let mailFrom = "";
    let rcptTo: string[] = [];
    let dataLines: string[] = [];

    const write = (text: string) => {
      if (!socket.destroyed) socket.write(text);
    };

    const handleLine = (line: string) => {
      if (mode === "data") {
        if (line === ".") {
          mode = "command";
          const raw = dataLines.join("\r\n");
          const splitIndex = raw.indexOf("\r\n\r\n");
          const headerBlock = splitIndex >= 0 ? raw.slice(0, splitIndex) : raw;
          const body = splitIndex >= 0 ? raw.slice(splitIndex + 4) : "";
          if (remainingFailures > 0) {
            remainingFailures--;
            write("451 4.7.1 Temporary failure, try again later\r\n");
          } else {
            messages.push({
              mailFrom,
              rcptTo: [...rcptTo],
              ...(sessionAuth === undefined ? {} : { auth: sessionAuth }),
              encrypted,
              starttlsUpgraded,
              raw,
              headers: parseRfc5322Headers(headerBlock),
              body,
            });
            write("250 2.0.0 Ok: queued\r\n");
          }
          mailFrom = "";
          rcptTo = [];
          dataLines = [];
          return;
        }
        dataLines.push(line.startsWith("..") ? line.slice(1) : line);
        return;
      }

      if (mode === "auth_plain") {
        mode = "command";
        const decoded = Buffer.from(line.trim(), "base64").toString("utf8");
        const parts = decoded.split("\0");
        const username = parts[1] ?? "";
        const password = parts[2] ?? "";
        if (
          options.expectedAuth !== undefined &&
          (username !== options.expectedAuth.username ||
            password !== options.expectedAuth.password)
        ) {
          write("535 5.7.8 Authentication credentials invalid\r\n");
          return;
        }
        sessionAuth = { mechanism: "PLAIN", username, password };
        write("235 2.7.0 Authentication successful\r\n");
        return;
      }

      if (mode === "auth_login_user") {
        authUser = Buffer.from(line.trim(), "base64").toString("utf8");
        mode = "auth_login_pass";
        write("334 UGFzc3dvcmQ6\r\n");
        return;
      }

      if (mode === "auth_login_pass") {
        mode = "command";
        const password = Buffer.from(line.trim(), "base64").toString("utf8");
        if (
          options.expectedAuth !== undefined &&
          (authUser !== options.expectedAuth.username ||
            password !== options.expectedAuth.password)
        ) {
          write("535 5.7.8 Authentication credentials invalid\r\n");
          return;
        }
        sessionAuth = { mechanism: "LOGIN", username: authUser, password };
        write("235 2.7.0 Authentication successful\r\n");
        return;
      }

      const upper = line.toUpperCase();
      if (upper.startsWith("EHLO ") || upper === "EHLO") {
        const capabilities: string[] = ["250-enoki.loopback"];
        if (options.mode === "starttls" && !encrypted) {
          capabilities.push("250-STARTTLS");
        }
        if (
          options.authMechanisms !== undefined &&
          options.authMechanisms.length > 0
        ) {
          capabilities.push(`250-AUTH ${options.authMechanisms.join(" ")}`);
        }
        capabilities.push("250 8BITMIME");
        write(`${capabilities.join("\r\n")}\r\n`);
        return;
      }
      if (upper === "STARTTLS") {
        if (
          options.mode !== "starttls" ||
          encrypted ||
          effectiveCert === undefined
        ) {
          write("454 4.3.0 TLS not available\r\n");
          return;
        }
        socket.off("data", onData);
        write("220 2.0.0 Ready to start TLS\r\n");
        const upgraded = new TLSSocket(socket, {
          isServer: true,
          key: effectiveCert.key,
          cert: effectiveCert.cert,
        });
        activeSockets.add(upgraded);
        upgraded.once("close", () => activeSockets.delete(upgraded));
        upgraded.once("error", () => upgraded.destroy());
        socket = upgraded;
        encrypted = true;
        starttlsUpgraded = true;
        buffer = "";
        socket.on("data", onData);
        return;
      }
      if (upper.startsWith("AUTH PLAIN")) {
        const rest = line.slice("AUTH PLAIN".length).trim();
        if (rest.length > 0) {
          mode = "auth_plain";
          handleLine(rest);
          return;
        }
        mode = "auth_plain";
        write("334 \r\n");
        return;
      }
      if (upper === "AUTH LOGIN") {
        mode = "auth_login_user";
        write("334 VXNlcm5hbWU6\r\n");
        return;
      }
      if (upper.startsWith("MAIL FROM:")) {
        mailFrom = line.slice("MAIL FROM:".length).trim();
        write("250 2.1.0 Ok\r\n");
        return;
      }
      if (upper.startsWith("RCPT TO:")) {
        rcptTo.push(line.slice("RCPT TO:".length).trim());
        write("250 2.1.5 Ok\r\n");
        return;
      }
      if (upper === "DATA") {
        mode = "data";
        dataLines = [];
        write("354 End data with <CR><LF>.<CR><LF>\r\n");
        return;
      }
      if (upper === "QUIT") {
        write("221 2.0.0 Bye\r\n");
        socket.end();
        return;
      }
      write("502 5.5.1 Command not implemented\r\n");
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
    write("220 enoki.loopback ESMTP\r\n");
  }

  let server: ReturnType<typeof createNetServer> | TlsServer;
  if (options.mode === "tls") {
    if (effectiveCert === undefined) {
      throw new Error("TLS mode requires a certificate.");
    }
    server = createTlsServer(
      { key: effectiveCert.key, cert: effectiveCert.cert },
      (socket) => attachSession(socket, true),
    );
  } else {
    server = createNetServer((socket) => attachSession(socket, false));
  }

  const bindHost = options.host ?? "127.0.0.1";
  server.listen(0, bindHost);
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind loopback SMTP server.");
  }

  return {
    host: bindHost,
    port: addr.port,
    messages,
    setFailNextCount(count: number) {
      remainingFailures = count;
    },
    async close(): Promise<void> {
      for (const sock of activeSockets) sock.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      ownedCert?.cleanup();
    },
  };
}

export type CapturedWebhookRequest = {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
};

export async function createLoopbackWebhookServer() {
  const requests: CapturedWebhookRequest[] = [];
  let statusSequence: number[] = [];

  const server = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    const status = statusSequence.shift() ?? 200;
    res
      .writeHead(status, { "Content-Type": "application/json" })
      .end('{"ok":true}');
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind loopback webhook server.");
  }

  return {
    url: `http://127.0.0.1:${addr.port}/hook`,
    requests,
    setStatusSequence(statuses: readonly number[]) {
      statusSequence = [...statuses];
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
