import assert from "node:assert/strict";
import { it } from "node:test";

import { sendSmtpMail } from "../src/smtp-client.ts";
import { sendWebhook } from "../src/webhook-client.ts";
import {
  createEphemeralLoopbackCert,
  createLoopbackSmtpServer,
  createLoopbackWebhookServer,
} from "./loopback-servers.ts";

function decodeRfc2047(headerValue: string): string {
  return headerValue.replace(
    /=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=\s*/giu,
    (_match, b64: string) => Buffer.from(b64, "base64").toString("utf8"),
  );
}

void it("delivers SMTP mail over plaintext, STARTTLS, and implicit TLS with AUTH PLAIN/LOGIN, dot-stuffing, UTF-8, and thread headers", async (t) => {
  const cert = createEphemeralLoopbackCert();
  t.after(() => cert.cleanup());

  // 1. Plaintext + AUTH PLAIN + dot-stuffing + UTF-8 + multiple recipients.
  const plainServer = await createLoopbackSmtpServer({
    mode: "none",
    authMechanisms: ["PLAIN"],
    expectedAuth: { username: "enoki-bot", password: "plain-secret-password" },
  });
  t.after(() => plainServer.close());

  await sendSmtpMail({
    config: {
      kind: "smtp",
      host: plainServer.host,
      port: plainServer.port,
      security: "none",
      auth: { username: "enoki-bot", password: "plain-secret-password" },
      from: "Enoki 中心 <alerts@enoki.test>",
      to: ["ops@enoki.test", "NOC <noc@enoki.test>"],
    },
    messageId: "<root-1@enoki.test>",
    subject: "[Enoki][CRITICAL] router - 节点失联",
    body: "Line 1\n.leading dot\n..double dot\n状态：失联",
  });
  assert.equal(plainServer.messages.length, 1);
  const m1 = plainServer.messages[0]!;
  assert.equal(m1.mailFrom, "<alerts@enoki.test>");
  assert.deepEqual(m1.rcptTo, ["<ops@enoki.test>", "<noc@enoki.test>"]);
  assert.equal(m1.auth?.mechanism, "PLAIN");
  assert.equal(m1.auth?.username, "enoki-bot");
  assert.equal(m1.headers["message-id"], "<root-1@enoki.test>");
  assert.equal(m1.headers["in-reply-to"], undefined);
  assert.equal(m1.headers.references, undefined);
  assert.equal(
    decodeRfc2047(m1.headers.subject!),
    "[Enoki][CRITICAL] router - 节点失联",
  );
  assert.equal(
    m1.body.replaceAll("\r\n", "\n"),
    "Line 1\n.leading dot\n..double dot\n状态：失联",
  );

  // 2. STARTTLS + AUTH LOGIN + thread headers + rejectUnauthorized enforcement.
  const starttlsServer = await createLoopbackSmtpServer(
    {
      mode: "starttls",
      authMechanisms: ["LOGIN"],
      expectedAuth: { username: "login-user", password: "login-secret-pass" },
    },
    cert,
  );
  t.after(() => starttlsServer.close());

  await assert.rejects(
    sendSmtpMail({
      config: {
        kind: "smtp",
        host: starttlsServer.host,
        port: starttlsServer.port,
        security: "starttls",
        auth: { username: "login-user", password: "login-secret-pass" },
        from: "alerts@enoki.test",
        to: ["ops@enoki.test"],
        rejectUnauthorized: true,
      },
      messageId: "<reject-1@enoki.test>",
      subject: "Should fail untrusted cert",
      body: "Body",
    }),
  );

  await sendSmtpMail({
    config: {
      kind: "smtp",
      host: starttlsServer.host,
      port: starttlsServer.port,
      security: "starttls",
      auth: { username: "login-user", password: "login-secret-pass" },
      from: "alerts@enoki.test",
      to: ["ops@enoki.test"],
      rejectUnauthorized: false,
    },
    messageId: "<reply-2@enoki.test>",
    inReplyTo: "<root-1@enoki.test>",
    references: ["<root-1@enoki.test>"],
    subject: "[Enoki][RECOVERED] router - 节点失联",
    body: "Recovered cleanly",
  });
  assert.equal(starttlsServer.messages.length, 1);
  const m2 = starttlsServer.messages[0]!;
  assert.equal(m2.starttlsUpgraded, true);
  assert.equal(m2.encrypted, true);
  assert.equal(m2.auth?.mechanism, "LOGIN");
  assert.equal(m2.headers["message-id"], "<reply-2@enoki.test>");
  assert.equal(m2.headers["in-reply-to"], "<root-1@enoki.test>");
  assert.equal(m2.headers.references, "<root-1@enoki.test>");

  // 3. Implicit TLS (465-style) + wrong password must not leak password in error.
  const tlsServer = await createLoopbackSmtpServer(
    {
      mode: "tls",
      authMechanisms: ["PLAIN"],
      expectedAuth: { username: "tls-user", password: "correct-password" },
    },
    cert,
  );
  t.after(() => tlsServer.close());

  await assert.rejects(
    sendSmtpMail({
      config: {
        kind: "smtp",
        host: tlsServer.host,
        port: tlsServer.port,
        security: "tls",
        auth: { username: "tls-user", password: "wrong-secret-password" },
        from: "alerts@enoki.test",
        to: ["ops@enoki.test"],
        rejectUnauthorized: false,
      },
      messageId: "<bad-auth@enoki.test>",
      subject: "Bad auth",
      body: "Body",
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes("wrong-secret-password"));
      return true;
    },
  );

  await sendSmtpMail({
    config: {
      kind: "smtp",
      host: tlsServer.host,
      port: tlsServer.port,
      security: "tls",
      auth: { username: "tls-user", password: "correct-password" },
      from: "alerts@enoki.test",
      to: ["ops@enoki.test"],
      rejectUnauthorized: false,
    },
    messageId: "<tls-ok@enoki.test>",
    subject: "Implicit TLS OK",
    body: "Delivered via implicit TLS",
  });
  assert.equal(tlsServer.messages.length, 1);
  assert.equal(tlsServer.messages[0]?.encrypted, true);
  assert.equal(tlsServer.messages[0]?.starttlsUpgraded, false);

  // 4. Timeout handling cleans up socket cleanly.
  const hangingServer = await createLoopbackSmtpServer({
    mode: "none",
    hangBeforeGreeting: true,
  });
  t.after(() => hangingServer.close());

  await assert.rejects(
    sendSmtpMail({
      config: {
        kind: "smtp",
        host: hangingServer.host,
        port: hangingServer.port,
        security: "none",
        from: "alerts@enoki.test",
        to: ["ops@enoki.test"],
      },
      messageId: "<hang@enoki.test>",
      subject: "Timeout",
      body: "Timeout",
      timeoutMs: 150,
    }),
    /timeout|timed out/iu,
  );

  // 5. Refuse plaintext security: "none" on non-loopback hosts and malformed bracketed hosts.
  for (const remoteHost of ["10.77.0.3", "smtp.example.test"]) {
    await assert.rejects(
      sendSmtpMail({
        config: {
          kind: "smtp",
          host: remoteHost,
          port: 2525,
          security: "none",
          from: "alerts@enoki.test",
          to: ["ops@enoki.test"],
        },
        messageId: "<plain-remote@enoki.test>",
        subject: "Rejected plaintext remote SMTP",
        body: "Body",
      }),
      /loopback/iu,
    );
  }
  for (const malformedHost of ["[localhost]", "[127.0.0.1]"]) {
    await assert.rejects(
      sendSmtpMail({
        config: {
          kind: "smtp",
          host: malformedHost,
          port: 465,
          security: "tls",
          from: "alerts@enoki.test",
          to: ["ops@enoki.test"],
        },
        messageId: "<bad-bracket@enoki.test>",
        subject: "Rejected bracketed non-IPv6 host",
        body: "Body",
      }),
      /valid hostname/iu,
    );
  }

  // 6. Deliver over bracketed IPv6 loopback (`[::1]`) with plaintext and STARTTLS.
  let ipv6Starttls:
    | Awaited<ReturnType<typeof createLoopbackSmtpServer>>
    | undefined;
  try {
    ipv6Starttls = await createLoopbackSmtpServer(
      { mode: "starttls", host: "::1" },
      cert,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") throw error;
  }
  if (ipv6Starttls !== undefined) {
    const server = ipv6Starttls;
    t.after(() => server.close());
    await sendSmtpMail({
      config: {
        kind: "smtp",
        host: "[::1]",
        port: server.port,
        security: "starttls",
        from: "alerts@enoki.test",
        to: ["ops@enoki.test"],
        rejectUnauthorized: false,
      },
      messageId: "<ipv6-starttls@enoki.test>",
      subject: "IPv6 STARTTLS",
      body: "Delivered over [::1]",
    });
    assert.equal(server.messages.length, 1);
    assert.equal(server.messages[0]?.starttlsUpgraded, true);
  }
});

void it("delivers webhooks with Idempotency-Key, Bearer token, HMAC signature, and safe errors", async (t) => {
  const hook = await createLoopbackWebhookServer();
  t.after(() => hook.close());

  const body = JSON.stringify({
    kind: "sinkTest",
    sinkName: "pager",
    sentAt: 1,
  });
  await sendWebhook({
    config: {
      kind: "webhook",
      url: `${hook.url}?secret=hidden-query-val`,
      headers: { "X-Custom": "val-1" },
      bearerToken: "secret-bearer-token",
      secret: "hmac-signing-key",
    },
    idempotencyKey: "idem-123",
    body,
  });
  assert.equal(hook.requests.length, 1);
  const req = hook.requests[0]!;
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers["idempotency-key"], "idem-123");
  assert.equal(req.headers["authorization"], "Bearer secret-bearer-token");
  assert.equal(req.headers["x-custom"], "val-1");
  assert.match(
    String(req.headers["x-enoki-signature-256"]),
    /^sha256=[a-f0-9]{64}$/u,
  );

  hook.setStatusSequence([502]);
  await assert.rejects(
    sendWebhook({
      config: {
        kind: "webhook",
        url: `${hook.url}?secret=hidden-query-val`,
        bearerToken: "secret-bearer-token",
      },
      idempotencyKey: "idem-456",
      body,
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /502/u);
      assert.ok(!error.message.includes("hidden-query-val"));
      assert.ok(!error.message.includes("secret-bearer-token"));
      return true;
    },
  );
});
