import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Browser, BrowserContext } from "@playwright/test";

import { phase } from "../../scripts/lab/lifecycle.ts";
import type { LabRun } from "../../scripts/lab/run.ts";

export async function withBrowser(
  run: LabRun,
  browser: Browser,
  scenario: string,
  work: (
    context: BrowserContext,
    rememberToken: (value: string) => void,
  ) => Promise<void>,
) {
  const context = await browser.newContext();
  await context.tracing.start({
    name: scenario,
    screenshots: true,
    snapshots: true,
  });
  let token: string | undefined;
  try {
    await work(context, (value) => {
      token = value;
    });
    await context.tracing.stop();
  } catch (error) {
    try {
      await mkdir(run.evidence, { recursive: true });
      const staging = await mkdtemp(join(tmpdir(), "enoki-browser-trace-"));
      const raw = join(staging, "trace.zip");
      try {
        await context.tracing.stop({ path: raw });
        // Browser network events and input actions may include the admin token.
        // Repack entries before the evidence directory is collected by CI.
        execFileSync(
          "python3",
          [
            "-c",
            [
              "import sys, zipfile",
              "secret = sys.stdin.buffer.read()",
              "with zipfile.ZipFile(sys.argv[1]) as src, zipfile.ZipFile(sys.argv[2], 'w', zipfile.ZIP_DEFLATED) as out:",
              " for name in src.namelist():",
              "  data = src.read(name)",
              "  out.writestr(name, data.replace(secret,b'[redacted]') if secret else data)",
            ].join("\n"),
            raw,
            join(run.evidence, "trace.zip"),
          ],
          { input: token ?? "", timeout: 15000 },
        );
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    } catch (traceError) {
      await phase(run, `Could not save browser trace: ${String(traceError)}`);
    }
    throw error;
  } finally {
    await context.close();
  }
}
