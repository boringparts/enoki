import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { home } from "../../scripts/lab/home.ts";
import { withLab, phase } from "../../scripts/lab/lifecycle.ts";
import { verifyPersistence } from "../../scripts/lab/persistence.ts";

test.use({ trace: "off" });
test("a household peer joins its discovered node and the center retains its observations on restart", async ({
  browser,
}) => {
  test.setTimeout(360_000);
  await withLab(async (run) => {
    await phase(run, "Starting browser trace and isolated household");
    const context = await browser.newContext();
    await context.tracing.start({
      name: "standard-home",
      screenshots: true,
      snapshots: true,
    });
    let token: string | undefined;
    try {
      const { center, adminToken, terminalId, nasId, restart } =
        await home(run);
      token = adminToken;
      await phase(run, "Opening enrolled terminal in Chromium");
      const page = await context.newPage();
      await page.goto(`${center.url}/nodes`);
      const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
      await unlock.getByLabel("访问密钥").fill(adminToken);
      await unlock.getByRole("button", { name: "解锁" }).click();
      const member = page.getByRole("link", { name: /Living room/u });
      await expect(member).toHaveAttribute("href", `/nodes/${terminalId}`);
      await member.click();
      await expect(
        page.getByRole("heading", { name: "Living room" }),
      ).toBeVisible();
      await expect(
        page.getByText("192.168.10.50", { exact: true }),
      ).toBeVisible();
      await phase(run, "Draining and replacing production center");
      await verifyPersistence(center, adminToken, nasId, restart);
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
  });
});
