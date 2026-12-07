import { once } from "node:events";
import { access } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createTestWorld, type TestWorld } from "@enoki/api/testing";
import {
  loadScenarioHistory,
  networkScenarioNames,
} from "@enoki/test-scenarios";

const webEntry = fileURLToPath(import.meta.resolve("@enoki/web/index.html"));
await access(webEntry);

async function startPreviewSinks(
  world: TestWorld,
): Promise<() => Promise<void>> {
  const smtpServer = createNetServer((socket) => {
    let buffer = "";
    let inData = false;
    socket.write("220 enoki.preview ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (buffer.includes("\r\n")) {
        const end = buffer.indexOf("\r\n");
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 2.0.0 ok\r\n");
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write("250-enoki.preview\r\n250 OK\r\n");
        } else if (upper.startsWith("DATA")) {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper.startsWith("QUIT")) {
          socket.write("221 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });
  smtpServer.listen(0, "127.0.0.1");
  await once(smtpServer, "listening");
  const smtpAddr = smtpServer.address();
  if (!smtpAddr || typeof smtpAddr === "string") {
    throw new Error("Failed to bind preview SMTP listener");
  }

  const webhookServer = createHttpServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end('{"ok":true}');
    });
  });
  webhookServer.listen(0, "127.0.0.1");
  await once(webhookServer, "listening");
  const webhookAddr = webhookServer.address();
  if (!webhookAddr || typeof webhookAddr === "string") {
    throw new Error("Failed to bind preview webhook listener");
  }

  const headers = {
    Authorization: `Bearer ${world.adminToken}`,
    "Content-Type": "application/json",
  };
  for (const [name, payload] of [
    [
      "smtp",
      {
        kind: "smtp",
        host: "127.0.0.1",
        port: smtpAddr.port,
        security: "none",
        from: "alerts@enoki.preview",
        to: ["ops@enoki.preview"],
      },
    ],
    [
      "webhook",
      {
        kind: "webhook",
        url: `http://127.0.0.1:${webhookAddr.port}/hook`,
      },
    ],
  ] as const) {
    const res = await fetch(
      new URL(`/api/notification-sinks/${name}`, world.url),
      {
        method: "PUT",
        headers,
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      throw new Error(
        `Failed to register preview sink "${name}": HTTP ${res.status}`,
      );
    }
    await res.body?.cancel();
  }

  return async () => {
    webhookServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => smtpServer.close(() => resolve())),
      new Promise<void>((resolve) => webhookServer.close(() => resolve())),
    ]);
  };
}

const worlds: TestWorld[] = [];
const cleanups: Array<() => Promise<void>> = [];
const stopped = new AbortController();
const stop = () => stopped.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const errors: unknown[] = [];
try {
  for (const name of networkScenarioNames) {
    if (stopped.signal.aborted) break;
    const world = await createTestWorld({ webRoot: dirname(webEntry) });
    worlds.push(world);
    if (stopped.signal.aborted) break;
    try {
      if (name === "hybrid-home") {
        cleanups.push(await startPreviewSinks(world));
      }
      const timeline = await loadScenarioHistory(world, name);
      const links = [
        name,
        `  Current    ${world.url.href}`,
        `  Access key ${world.adminToken}`,
        ...timeline.map(
          (at) =>
            `  ${new Date(at).toISOString()} ${new URL(`/topology?at=${at}`, world.url).href}`,
        ),
        "",
      ];
      process.stdout.write(links.join("\n") + "\n");
    } catch (error) {
      world.dumpLogs();
      throw new Error(`Could not load the ${name} scenario`, { cause: error });
    }
  }
  if (!stopped.signal.aborted) {
    process.stdout.write("Press Ctrl+C to stop the previews.\n");
    await new Promise<void>((resolve) => {
      stopped.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
} catch (error) {
  errors.push(error);
} finally {
  const results = await Promise.allSettled([
    ...worlds.map((world) => world.close()),
    ...cleanups.map((close) => close()),
  ]);
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  for (const result of results) {
    if (result.status === "rejected") errors.push(result.reason);
  }
}
if (errors.length === 1) throw errors[0];
if (errors.length > 1) throw new AggregateError(errors, "Preview failed");
