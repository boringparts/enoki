import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  fleetSurfaceSchema,
  metricWindowSchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import {
  createScenarioClient,
  loadScenarioHistory,
} from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

const exec = promisify(execFile);

for (const [scenario, title, caseTitle] of [
  ["standard-home", "Home router", "无线漫游后偶发断网"],
  ["bypass-gateway", "Bypass router", "旁路切换时网关冲突"],
  ["all-in-one", "Virtualization host", "宿主升级后存储来宾失联"],
  ["vps-fleet", "VPS 4", "云主机间歇性断联"],
] as const) {
  test(`opens the live and historical views of ${scenario}`, async ({
    page,
    world,
  }) => {
    const [baseline] = await loadScenarioHistory(world, scenario);
    if (baseline === undefined)
      throw new Error("Scenario is missing its baseline");

    await page.goto(world.url.href);
    const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
    await unlock.getByLabel("访问密钥").fill(world.adminToken);
    await unlock.getByRole("button", { name: "解锁" }).click();
    const home = page.getByRole("main");
    await expect(
      home.getByRole("figure", { name: "链路响应时延" }).locator("canvas"),
    ).toBeVisible();

    const nav = page.getByRole("navigation", { name: "主导航" });
    await nav.getByRole("link", { name: "案卷" }).click();
    await expect(page.getByRole("heading", { name: caseTitle })).toBeVisible();
    await nav.getByRole("link", { name: "节点" }).click();
    await page.getByRole("link", { name: new RegExp(title, "u") }).click();
    const heading = page.getByRole("heading", { name: title, exact: true });
    await expect(heading).toBeVisible();
    const nodeUrl = new URL(page.url());
    nodeUrl.searchParams.set("at", String(baseline));
    await page.goto(nodeUrl.href);
    await expect(heading).toBeVisible();
    await expect(page.getByRole("banner").getByRole("time")).toHaveAttribute(
      "datetime",
      new Date(baseline).toISOString(),
    );

    await nav.getByRole("link", { name: "拓扑" }).click();
    await expect(page).toHaveURL(
      new URL(`/topology?at=${baseline}`, world.url).href,
    );
    const canvas = page.getByRole("group", { name: "网络拓扑" });
    await canvas.getByRole("link", { name: title, exact: true }).click();
    await expect(
      page
        .getByRole("dialog", { name: title })
        .getByRole("heading", { name: title }),
    ).toBeVisible();
  });
}

test("publishes from the static edge and replays the CLI's check revision in Chromium", async ({
  page,
  world,
}) => {
  world.clock.advance(Date.now() - world.clock.now());
  await loadScenarioHistory(world, "vps-fleet");
  const read = async (path: string): Promise<unknown> => {
    const response = await fetch(new URL(path, world.url), {
      headers: { Authorization: `Bearer ${world.adminToken}` },
    });
    expect(response.status).toBe(200);
    return await response.json();
  };

  const directory = await mkdtemp(join(tmpdir(), "enoki-release-e2e-"));
  try {
    const observerId = "release-edge";
    const nodeName = "Release edge";
    const { edgeToken } =
      await createScenarioClient(world).issueEdgeToken(observerId);
    const config = join(directory, "edge.toml");
    await writeFile(
      config,
      `observer_id = "${observerId}"
edge_token = "${edgeToken}"
center_url = "${world.url}"
tailscale_socket = "${join(directory, "no-tailscale.sock")}"
socket_path = "${join(directory, "trigger.sock")}"
buffer_path = "${join(directory, "buffer.json")}"
interval_ms = 60000

[attributes]
"sys.name" = "${nodeName}"

[[collectors]]
id = "release-smoke"
path = "collect.js"
`,
      { mode: 0o600 },
    );
    await writeFile(
      join(directory, "collect.js"),
      `export async function collect() {
  return { attributes: { "release.collector": "QuickJS ran" } };
}
`,
    );

    const release = process.arch === "arm64" ? "aarch64" : "x86_64";
    const edge = fileURLToPath(
      import.meta.resolve(`@enoki/enoki-edge/release/${release}`),
    );
    const child = world.track(
      spawn(edge, ["run", "--config", config], {
        stdio: ["ignore", "ignore", "pipe"],
      }),
    );
    const logs: string[] = [];
    child.stderr.on("data", (data: Buffer) => logs.push(data.toString("utf8")));
    child.on("error", (error) => logs.push(error.message));
    const stopped = once(child, "close");
    void stopped.catch(() => {});
    let edgeHref: string | undefined;
    try {
      await expect
        .poll(async () => {
          const { nodes } = fleetSurfaceSchema.parse(await read("/api/nodes"));
          edgeHref = nodes.find(({ title }) => title === nodeName)?.href;
          return edgeHref;
        })
        .toMatch(/^\/nodes\//u);
      const apiNode = `/api${edgeHref}`;
      await expect
        .poll(async () => {
          const response = await fetch(
            new URL(`${apiNode}/metrics/sys.uptime_seconds`, world.url),
            {
              headers: { Authorization: `Bearer ${world.adminToken}` },
            },
          );
          if (response.status === 404) {
            await response.body?.cancel();
            return undefined;
          }
          expect(response.status).toBe(200);
          const window = metricWindowSchema.parse(await response.json());
          return window.segments
            .flatMap((segment) =>
              segment.granularity === "raw" ? segment.points : [],
            )
            .at(-1)?.value;
        })
        .toBeGreaterThan(0);

      await page.goto(new URL(edgeHref!, world.url).href);
      const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
      await unlock.getByLabel("访问密钥").fill(world.adminToken);
      await unlock.getByRole("button", { name: "解锁" }).click();
      await expect(page.getByRole("heading", { name: nodeName })).toBeVisible();
      await page.getByRole("tab", { name: "护栏与属性" }).click();
      await expect(
        page.getByRole("definition").filter({ hasText: /^QuickJS ran$/u }),
      ).toBeVisible();
    } catch (error) {
      console.error(logs.join(""));
      throw error;
    } finally {
      child.kill("SIGTERM");
      await stopped;
    }

    const before = world.clock.now();
    const { nodes } = fleetSurfaceSchema.parse(await read("/api/nodes"));
    const operated = nodes.find(({ title }) => title === "VPS 4");
    if (operated === undefined) throw new Error("Scenario is missing VPS 4");
    const nodeUrl = new URL(operated.href, world.url);
    await page.goto(nodeUrl.href);
    await expect(
      page.getByText("响应超过 45 ms", { exact: true }),
    ).toBeVisible();

    const cli = fileURLToPath(import.meta.resolve("@enoki/enoki/binary"));
    const env = {
      ...process.env,
      ENOKI_URL: world.url.href,
      ENOKI_ADMIN_TOKEN: world.adminToken,
    };
    const workspace = join(directory, "workspace");
    await exec(process.execPath, [cli, "pull", workspace], { env });
    const source = join(workspace, "checks", "regional-latency.ts");
    const pulled = await readFile(source, "utf8");
    expect(pulled).toContain("latency > 45");
    await writeFile(source, pulled.replaceAll("45", "120"));
    const revisedAt = world.clock.advance(1_000);
    await exec(process.execPath, [cli, "push", workspace], { env });
    const timeline = timelineSurfaceSchema.parse(
      await read(`/api/timeline?from=${revisedAt}`),
    );
    expect(timeline.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "transitionEvent",
          name: "跨区响应",
          observedAt: revisedAt,
          transitionCause: "standardChange",
          before: expect.objectContaining({ state: "degraded" }),
          after: expect.objectContaining({ state: "up" }),
        }),
      ]),
    );

    await page.reload();
    await expect(page.getByText("响应正常", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "时间线" }).click();
    const dialog = page.getByRole("dialog", { name: "观察时间线" });
    await expect(dialog.getByText("降级 → 通过 · 检查修订")).toBeVisible();
    // Playwright compares the input string to the browser's normalized datetime-local value.
    const observationTime = new Date(before).toISOString().slice(0, -1);
    const observationInput = observationTime.endsWith(":00.000")
      ? observationTime.slice(0, -":00.000".length)
      : observationTime.replace(/0+$/u, "").replace(/\.$/u, "");
    await dialog.getByLabel(/观察时刻/u).fill(observationInput);
    await dialog.getByRole("button", { name: "应用" }).click();
    await expect(
      page.getByText("响应超过 45 ms", { exact: true }),
    ).toBeVisible();
    await expect(page).toHaveURL(
      new URL(`${operated.href}?at=${before}`, world.url).href,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
