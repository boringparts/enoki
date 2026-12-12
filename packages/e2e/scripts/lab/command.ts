import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

let interruption: Error | undefined;
export function interrupt(error: Error) {
  interruption = error;
}
export function resumeCommands() {
  interruption = undefined;
}

const secrets = new Set<string>();

export function secret(value: string) {
  secrets.add(value);
  return value;
}

export function redact(value: string) {
  for (const token of secrets) value = value.replaceAll(token, "[redacted]");
  return value.replace(/(Bearer\s+)[\w.-]+/gi, "$1[redacted]");
}

/** Keep argv out of diagnostics; several production commands carry credentials. */
export function command(
  file: string,
  args: string[],
  input?: string | Buffer,
  options: {
    readonly timeout?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  } = {},
) {
  return new Promise<string>((resolve, reject) => {
    if (interruption) {
      reject(interruption);
      return;
    }
    if (options.signal?.aborted) {
      reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error(String(options.signal.reason ?? "Command aborted")),
      );
      return;
    }
    const child = execFile(
      file,
      args,
      {
        timeout: options.timeout ?? 30_000,
        maxBuffer: 16 * 1024 * 1024,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      (error, stdout, stderr) => {
        if (error) {
          if (interruption) {
            reject(interruption);
            return;
          }
          reject(
            new Error(
              redact(
                `${file} exited ${error.code ?? error.signal}: ${stderr || stdout}`,
              ),
            ),
          );
        } else resolve(stdout.trimEnd());
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** Keep Docker's stdout and stderr together, including partial output on failure. */
export async function saveDockerLog(path: string, args: string[]) {
  const child = spawn(
    "sh",
    ["-c", 'exec docker "$@" 2>&1', "docker", ...args],
    {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
    },
  );
  try {
    const [[code, signal]] = await Promise.all([
      once(child, "close"),
      pipeline(
        child.stdout.setEncoding("utf8"),
        redactLog,
        createWriteStream(path),
      ),
    ]);
    if (code !== 0)
      throw new Error(`docker exited ${code ?? signal}; see ${path}`);
  } finally {
    child.kill();
  }
}

/** Keep line endings and redact credentials even when they span stream chunks. */
async function* redactLog(chunks: AsyncIterable<string>) {
  let partial = "";
  let afterBearer = false;
  function lines(value: string) {
    if (afterBearer) value = value.replace(/^(\s*)([\w.-]+)/u, "$1[redacted]");
    afterBearer =
      /Bearer\s*$/iu.test(value) || (afterBearer && /^\s*$/u.test(value));
    return redact(value);
  }
  for await (const chunk of chunks) {
    const end = chunk.lastIndexOf("\n") + 1;
    if (end) {
      yield lines(partial + chunk.slice(0, end));
      partial = chunk.slice(end);
    } else partial += chunk;
  }
  if (partial) yield lines(partial);
}

export function docker(...args: string[]) {
  return command("docker", args);
}

export function kernel(...args: string[]) {
  const [file, ...rest] = args;
  if (!file) throw new Error("Missing kernel command");
  return process.getuid?.() === 0
    ? command(file, rest)
    : command("sudo", ["-n", file, ...rest]);
}

/** Save the last observation, including a transient command failure, in any timeout. */
export async function until<T>(
  description: string,
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  timeout = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  let last = "";
  do {
    try {
      const value = await read();
      if (ready(value)) return value;
      last = JSON.stringify(value) ?? String(value);
    } catch (error) {
      last = String(error);
    }
    if (interruption) throw interruption;
    await delay(350);
  } while (Date.now() < deadline);
  throw new Error(
    redact(`Timed out waiting for ${description}: ${last.slice(-8000)}`),
  );
}
