import { connect as connectTcp, isIP, type Socket } from "node:net";
import { hostname } from "node:os";
import { connect as connectTls, type TLSSocket } from "node:tls";

import {
  extractMailboxAddress,
  isLoopbackSmtpHost,
  normalizeSmtpHost,
  type SmtpSinkConfig,
} from "@enoki/core";

export type SmtpMail = {
  readonly config: SmtpSinkConfig;
  readonly messageId: string;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
  readonly subject: string;
  readonly body: string;
  readonly date?: Date | undefined;
  readonly timeoutMs?: number | undefined;
};

type SmtpReply = {
  readonly code: number;
  readonly lines: readonly string[];
};

const defaultSmtpTimeoutMs = 10_000;

function sanitizeHeaderLine(value: string): string {
  return value.replace(/[\r\n\0]+/gu, " ").trim();
}

function encodeUtf8Base64Word(text: string): string {
  const clean = sanitizeHeaderLine(text);
  if (/^[\x20-\x7E]*$/u.test(clean)) return clean;
  // Split at codepoint boundaries so each UTF-8 Base64 encoded-word stays <= 75 chars.
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const char of clean) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (currentBytes + charBytes > 45 && current.length > 0) {
      chunks.push(
        `=?UTF-8?B?${Buffer.from(current, "utf8").toString("base64")}?=`,
      );
      current = char;
      currentBytes = charBytes;
    } else {
      current += char;
      currentBytes += charBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(
      `=?UTF-8?B?${Buffer.from(current, "utf8").toString("base64")}?=`,
    );
  }
  return chunks.join("\r\n ");
}

function formatMailboxHeader(raw: string): string {
  const clean = sanitizeHeaderLine(raw);
  if (/^[\x20-\x7E]*$/u.test(clean)) return clean;
  const addr = extractMailboxAddress(clean);
  if (addr === undefined) return encodeUtf8Base64Word(clean);
  const angleIndex = clean.indexOf(`<${addr}>`);
  if (angleIndex <= 0) return `<${addr}>`;
  const display = clean.slice(0, angleIndex).trim();
  if (display.length === 0) return `<${addr}>`;
  return `${encodeUtf8Base64Word(display)} <${addr}>`;
}

function dotStuffCrlfBody(body: string): string {
  const normalized = body.replace(/\r\n|\r|\n/gu, "\r\n");
  const lines = normalized.split("\r\n");
  const stuffed = lines
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
  return stuffed.endsWith("\r\n") ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`;
}

function safeEhloDomain(): string {
  const local = hostname()
    .trim()
    .replace(/[^A-Za-z0-9.-]/gu, "");
  return local.length > 0 && !local.startsWith(".") && !local.endsWith(".")
    ? local
    : "enoki.local";
}

function formatSmtpError(step: string, reply: SmtpReply): Error {
  const summary = sanitizeHeaderLine(reply.lines[0] ?? "");
  return new Error(
    `SMTP ${step} rejected (${reply.code}${summary === "" ? "" : `: ${summary}`}).`,
  );
}

function parseCapabilities(lines: readonly string[]): {
  readonly starttls: boolean;
  readonly authMethods: ReadonlySet<string>;
} {
  let starttls = false;
  const authMethods = new Set<string>();
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    const upper = trimmed.toUpperCase();
    if (upper === "STARTTLS") {
      starttls = true;
    } else if (upper.startsWith("AUTH ") || upper.startsWith("AUTH=")) {
      const rest = upper.slice(5).trim();
      for (const method of rest.split(/\s+/u)) {
        if (method.length > 0) authMethods.add(method);
      }
    }
  }
  return { starttls, authMethods };
}

class SmtpConnection {
  #socket: Socket | TLSSocket;
  #buffer = "";
  #pendingLines: string[] = [];
  #pendingCode: number | undefined;
  #queuedReplies: SmtpReply[] = [];
  #waitingReply:
    | {
        readonly resolve: (reply: SmtpReply) => void;
        readonly reject: (error: Error) => void;
      }
    | undefined;
  #closedError: Error | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #timeoutMs: number;

  constructor(socket: Socket | TLSSocket, timeoutMs: number) {
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;
    this.#attach(socket);
  }

  #onData = (chunk: Buffer): void => {
    this.#buffer += chunk.toString("utf8");
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) break;
      const rawLine = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const match = /^(\d{3})([ -])?(.*)$/u.exec(line);
      if (match === null) {
        this.#fail(new Error("Malformed SMTP server reply."));
        return;
      }
      const code = Number(match[1]);
      const separator = match[2] ?? " ";
      const text = match[3] ?? "";
      if (this.#pendingCode !== undefined && this.#pendingCode !== code) {
        this.#fail(new Error("Mismatched SMTP multiline reply code."));
        return;
      }
      this.#pendingCode = code;
      this.#pendingLines.push(text);
      if (separator === " ") {
        const reply: SmtpReply = { code, lines: this.#pendingLines };
        this.#pendingCode = undefined;
        this.#pendingLines = [];
        if (this.#waitingReply !== undefined) {
          const waiter = this.#waitingReply;
          this.#waitingReply = undefined;
          this.#clearTimer();
          waiter.resolve(reply);
        } else {
          this.#queuedReplies.push(reply);
        }
      }
    }
  };

  #onError = (error: Error): void => {
    this.#fail(new Error(`SMTP transport error: ${error.message}`));
  };

  #onEnd = (): void => {
    this.#fail(new Error("SMTP connection closed unexpectedly."));
  };

  #attach(socket: Socket | TLSSocket): void {
    socket.on("data", this.#onData);
    socket.on("error", this.#onError);
    socket.on("close", this.#onEnd);
  }

  #detach(socket: Socket | TLSSocket): void {
    socket.off("data", this.#onData);
    socket.off("error", this.#onError);
    socket.off("close", this.#onEnd);
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  #fail(error: Error): void {
    if (this.#closedError === undefined) this.#closedError = error;
    this.#clearTimer();
    if (this.#waitingReply !== undefined) {
      const waiter = this.#waitingReply;
      this.#waitingReply = undefined;
      waiter.reject(error);
    }
  }

  readReply(): Promise<SmtpReply> {
    if (this.#queuedReplies.length > 0) {
      return Promise.resolve(this.#queuedReplies.shift()!);
    }
    if (this.#closedError !== undefined) {
      return Promise.reject(this.#closedError);
    }
    return new Promise((resolve, reject) => {
      this.#waitingReply = { resolve, reject };
      this.#timer = setTimeout(() => {
        const err = new Error(
          `SMTP reply timed out after ${this.#timeoutMs}ms.`,
        );
        this.#fail(err);
        this.destroy();
      }, this.#timeoutMs);
    });
  }

  async writeCommand(line: string): Promise<void> {
    if (this.#closedError !== undefined) throw this.#closedError;
    await new Promise<void>((resolve, reject) => {
      this.#socket.write(`${line}\r\n`, "utf8", (error) => {
        if (error !== undefined && error !== null) {
          reject(new Error(`SMTP write error: ${error.message}`));
        } else {
          resolve();
        }
      });
    });
  }

  async writeRaw(payload: string): Promise<void> {
    if (this.#closedError !== undefined) throw this.#closedError;
    await new Promise<void>((resolve, reject) => {
      this.#socket.write(payload, "utf8", (error) => {
        if (error !== undefined && error !== null) {
          reject(new Error(`SMTP write error: ${error.message}`));
        } else {
          resolve();
        }
      });
    });
  }

  async upgradeStartTls(
    host: string,
    rejectUnauthorized: boolean,
  ): Promise<void> {
    const plain = this.#socket;
    this.#detach(plain);
    this.#buffer = "";
    this.#pendingCode = undefined;
    this.#pendingLines = [];
    this.#queuedReplies = [];

    const tlsSocket = await new Promise<TLSSocket>((resolve, reject) => {
      let upgraded: TLSSocket | undefined;
      const timer = setTimeout(() => {
        upgraded?.destroy();
        reject(
          new Error(`SMTP STARTTLS timed out after ${this.#timeoutMs}ms.`),
        );
      }, this.#timeoutMs);

      const onError = (error: Error) => {
        clearTimeout(timer);
        upgraded?.destroy();
        reject(new Error(`SMTP STARTTLS failed: ${error.message}`));
      };

      try {
        upgraded = connectTls({
          socket: plain,
          ...(isIP(host) === 0 ? { servername: host } : {}),
          rejectUnauthorized,
        });
      } catch (error) {
        clearTimeout(timer);
        plain.destroy();
        reject(
          new Error(
            `SMTP STARTTLS failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      upgraded.once("error", onError);
      upgraded.once("secureConnect", () => {
        clearTimeout(timer);
        upgraded?.off("error", onError);
        resolve(upgraded);
      });
    });

    this.#socket = tlsSocket;
    this.#attach(tlsSocket);
  }

  destroy(): void {
    this.#clearTimer();
    this.#detach(this.#socket);
    if (!this.#socket.destroyed) this.#socket.destroy();
  }
}

async function openInitialSocket(
  connectHost: string,
  config: SmtpSinkConfig,
  timeoutMs: number,
): Promise<Socket | TLSSocket> {
  const rejectUnauthorized = config.rejectUnauthorized ?? true;
  return await new Promise<Socket | TLSSocket>((resolve, reject) => {
    let socket: Socket | TLSSocket | undefined;
    const timer = setTimeout(() => {
      socket?.destroy();
      reject(new Error(`SMTP connect timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    const onError = (error: Error) => {
      clearTimeout(timer);
      socket?.destroy();
      reject(new Error(`SMTP connect failed: ${error.message}`));
    };

    try {
      socket =
        config.security === "tls"
          ? connectTls({
              host: connectHost,
              port: config.port,
              ...(isIP(connectHost) === 0 ? { servername: connectHost } : {}),
              rejectUnauthorized,
            })
          : connectTcp({
              host: connectHost,
              port: config.port,
            });
    } catch (error) {
      clearTimeout(timer);
      reject(
        new Error(
          `SMTP connect failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }
    socket.once("error", onError);
    socket.once(config.security === "tls" ? "secureConnect" : "connect", () => {
      clearTimeout(timer);
      socket?.off("error", onError);
      resolve(socket);
    });
  });
}

/**
 * Sends a single RFC 5322 email via SMTP using Node built-in `node:net` + `node:tls`.
 * Supports implicit TLS, STARTTLS upgrade, plaintext relay, AUTH PLAIN/LOGIN,
 * dot-stuffing, UTF-8 MIME headers, and incident threading headers.
 */
export async function sendSmtpMail(mail: SmtpMail): Promise<void> {
  const { config } = mail;
  const connectHost = normalizeSmtpHost(config.host);
  if (connectHost === undefined) {
    throw new Error(
      "SMTP host must be a valid hostname, IP address, or bracketed IPv6 literal.",
    );
  }
  if (config.security === "none" && !isLoopbackSmtpHost(connectHost)) {
    throw new Error(
      'SMTP security "none" is permitted only for loopback hosts (localhost, 127.0.0.0/8, ::1).',
    );
  }
  const timeoutMs = mail.timeoutMs ?? defaultSmtpTimeoutMs;
  const fromAddress = extractMailboxAddress(config.from);
  if (fromAddress === undefined) {
    throw new Error("Invalid SMTP sender mailbox address.");
  }
  const rcptAddresses = config.to.map((recipient) => {
    const addr = extractMailboxAddress(recipient);
    if (addr === undefined) {
      throw new Error("Invalid SMTP recipient mailbox address.");
    }
    return addr;
  });

  const socket = await openInitialSocket(connectHost, config, timeoutMs);
  const conn = new SmtpConnection(socket, timeoutMs);
  const ehloName = safeEhloDomain();
  const rejectUnauthorized = config.rejectUnauthorized ?? true;

  try {
    const greeting = await conn.readReply();
    if (greeting.code !== 220) {
      throw formatSmtpError("greeting", greeting);
    }

    await conn.writeCommand(`EHLO ${ehloName}`);
    let ehlo = await conn.readReply();
    if (ehlo.code !== 250) {
      throw formatSmtpError("EHLO", ehlo);
    }
    let caps = parseCapabilities(ehlo.lines);

    if (config.security === "starttls") {
      if (!caps.starttls) {
        throw new Error("SMTP server does not advertise STARTTLS.");
      }
      await conn.writeCommand("STARTTLS");
      const starttlsReply = await conn.readReply();
      if (starttlsReply.code !== 220) {
        throw formatSmtpError("STARTTLS", starttlsReply);
      }
      await conn.upgradeStartTls(connectHost, rejectUnauthorized);
      await conn.writeCommand(`EHLO ${ehloName}`);
      ehlo = await conn.readReply();
      if (ehlo.code !== 250) {
        throw formatSmtpError("post-STARTTLS EHLO", ehlo);
      }
      caps = parseCapabilities(ehlo.lines);
    }

    if (config.auth !== undefined) {
      const { username, password } = config.auth;
      if (caps.authMethods.has("PLAIN") || caps.authMethods.size === 0) {
        const token = Buffer.from(
          `\0${username}\0${password}`,
          "utf8",
        ).toString("base64");
        await conn.writeCommand(`AUTH PLAIN ${token}`);
        let authReply = await conn.readReply();
        if (authReply.code === 334) {
          await conn.writeCommand(token);
          authReply = await conn.readReply();
        }
        if (authReply.code !== 235) {
          throw formatSmtpError("AUTH PLAIN", authReply);
        }
      } else if (caps.authMethods.has("LOGIN")) {
        await conn.writeCommand("AUTH LOGIN");
        const userPrompt = await conn.readReply();
        if (userPrompt.code !== 334) {
          throw formatSmtpError("AUTH LOGIN", userPrompt);
        }
        await conn.writeCommand(
          Buffer.from(username, "utf8").toString("base64"),
        );
        const passPrompt = await conn.readReply();
        if (passPrompt.code !== 334) {
          throw formatSmtpError("AUTH LOGIN", passPrompt);
        }
        await conn.writeCommand(
          Buffer.from(password, "utf8").toString("base64"),
        );
        const authReply = await conn.readReply();
        if (authReply.code !== 235) {
          throw formatSmtpError("AUTH LOGIN", authReply);
        }
      } else {
        throw new Error("SMTP server does not support AUTH PLAIN or LOGIN.");
      }
    }

    await conn.writeCommand(`MAIL FROM:<${fromAddress}>`);
    const mailReply = await conn.readReply();
    if (mailReply.code !== 250) {
      throw formatSmtpError("MAIL FROM", mailReply);
    }

    for (const rcpt of rcptAddresses) {
      await conn.writeCommand(`RCPT TO:<${rcpt}>`);
      const rcptReply = await conn.readReply();
      if (rcptReply.code !== 250 && rcptReply.code !== 251) {
        throw formatSmtpError("RCPT TO", rcptReply);
      }
    }

    await conn.writeCommand("DATA");
    const dataReady = await conn.readReply();
    if (dataReady.code !== 354) {
      throw formatSmtpError("DATA", dataReady);
    }

    const headerLines = [
      `Date: ${(mail.date ?? new Date()).toUTCString()}`,
      `From: ${formatMailboxHeader(config.from)}`,
      `To: ${config.to.map(formatMailboxHeader).join(", ")}`,
      `Subject: ${encodeUtf8Base64Word(mail.subject)}`,
      `Message-ID: ${sanitizeHeaderLine(mail.messageId)}`,
      ...(mail.inReplyTo !== undefined
        ? [`In-Reply-To: ${sanitizeHeaderLine(mail.inReplyTo)}`]
        : []),
      ...(mail.references !== undefined && mail.references.length > 0
        ? [
            `References: ${mail.references.map((id) => sanitizeHeaderLine(id)).join(" ")}`,
          ]
        : []),
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: 8bit",
    ];
    const messagePayload = `${headerLines.join("\r\n")}\r\n\r\n${dotStuffCrlfBody(mail.body)}`;
    await conn.writeRaw(messagePayload);
    const dataDone = await conn.readReply();
    if (dataDone.code !== 250) {
      throw formatSmtpError("message delivery", dataDone);
    }

    try {
      await conn.writeCommand("QUIT");
      await conn.readReply();
    } catch {
      // Server already accepted DATA; ignore benign close races during QUIT.
    }
  } finally {
    conn.destroy();
  }
}
