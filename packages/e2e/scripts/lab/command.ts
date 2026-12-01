import { execFile } from "node:child_process";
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
  timeout = 30_000,
  combined = false,
) {
  return new Promise<string>((resolve, reject) => {
    if (interruption) {
      reject(interruption);
      return;
    }
    const child = execFile(
      file,
      args,
      { timeout, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new Error(
              redact(
                `${file} exited ${error.code ?? error.signal}: ${stderr || stdout}`,
              ),
            ),
          );
        else resolve((combined ? stdout + stderr : stdout).trimEnd());
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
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
