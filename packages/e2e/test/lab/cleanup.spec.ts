import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { docker } from "../../scripts/lab/command.ts";
import { composeProjectResources } from "../../scripts/lab/compose.ts";
import {
  currentUid,
  labImageBuildLabels,
  pruneSupersededLabImages,
  resolveWorkspaceDigest,
} from "../../scripts/lab/images.ts";
import { phase, withLab } from "../../scripts/lab/lifecycle.ts";
import { productionBuild } from "../../scripts/lab/production.ts";
import { LabRun } from "../../scripts/lab/run.ts";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

test.use({ trace: "off" });

async function buildScratchImage(
  extraArgs: readonly string[],
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "enoki-image-prune-test-"));
  const iidfile = join(dir, "image-id");
  try {
    const nonce = randomUUID();
    await writeFile(join(dir, "nonce"), nonce);
    await writeFile(
      join(dir, "Dockerfile"),
      `FROM scratch\nCOPY nonce /nonce\nLABEL enoki.test.nonce=${nonce}\n`,
    );
    await docker("build", "--iidfile", iidfile, ...extraArgs, dir);
    return (await readFile(iidfile, "utf8")).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function imageExists(id: string): Promise<boolean> {
  try {
    await docker("image", "inspect", id);
    return true;
  } catch {
    return false;
  }
}

test("prepared center and node images carry ownership, workspace, and role labels", async () => {
  const { image: centerImage } = await productionBuild();
  const nodeImages = JSON.parse(
    await readFile(
      new URL("../../.local/lab/images.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, string>;
  const expectedUid = currentUid();
  const expectedWorkspace = resolveWorkspaceDigest();

  for (const [role, id] of [
    ["center", centerImage],
    ["systemd", nodeImages.systemd],
    ["openwrt", nodeImages.openwrt],
    ["volatile-init", nodeImages["volatile-init"]],
  ] as const) {
    expect(id, `Missing prepared image for ${role}`).toBeTruthy();
    if (!id) continue;
    const labels = JSON.parse(
      await docker("image", "inspect", "-f", "{{json .Config.Labels}}", id),
    ) as Record<string, string> | null;
    expect(labels?.["enoki.lab.uid"], role).toBe(expectedUid);
    expect(labels?.["enoki.lab.workspace"], role).toBe(expectedWorkspace);
    expect(labels?.["enoki.lab.image"], role).toBe(role);
  }
});

test("rolling image prune removes only superseded idle images in the current workspace", async () => {
  const workspaceA = `test-ws-a-${randomUUID().slice(0, 8)}`;
  const workspaceB = `test-ws-b-${randomUUID().slice(0, 8)}`;
  const containerName = `enoki-image-prune-holder-${randomUUID()}`;
  const createdImages: string[] = [];

  try {
    const supersededIdle = await buildScratchImage(
      labImageBuildLabels("center", { workspace: workspaceA }),
    );
    createdImages.push(supersededIdle);

    const supersededInUse = await buildScratchImage(
      labImageBuildLabels("center", { workspace: workspaceA }),
    );
    createdImages.push(supersededInUse);

    const currentImage = await buildScratchImage(
      labImageBuildLabels("center", { workspace: workspaceA }),
    );
    createdImages.push(currentImage);

    const otherWorkspaceImage = await buildScratchImage(
      labImageBuildLabels("center", { workspace: workspaceB }),
    );
    createdImages.push(otherWorkspaceImage);

    const unlabeledImage = await buildScratchImage([]);
    createdImages.push(unlabeledImage);

    await docker(
      "create",
      "--pull=never",
      "--name",
      containerName,
      supersededInUse,
      "/noop",
    );

    const result = await pruneSupersededLabImages("center", currentImage, {
      workspace: workspaceA,
    });

    expect(result.removed).toContain(supersededIdle);
    expect(result.skippedInUse).toContain(supersededInUse);
    expect(await imageExists(supersededIdle)).toBe(false);
    expect(await imageExists(supersededInUse)).toBe(true);
    expect(await imageExists(currentImage)).toBe(true);
    expect(await imageExists(otherWorkspaceImage)).toBe(true);
    expect(await imageExists(unlabeledImage)).toBe(true);
  } finally {
    await docker("container", "rm", "-f", containerName).catch(() => {});
    for (const id of createdImages) {
      await docker("image", "rm", "-f", id).catch(() => {});
    }
  }
});

test("LabRun deletes stage-only evidence on success and retains diagnostics on failure", async () => {
  let successEvidence = "";
  await withLab(async (run) => {
    successEvidence = run.evidence;
    await phase(run, "clean pass");
    expect(existsSync(successEvidence)).toBe(true);
  });
  expect(existsSync(successEvidence)).toBe(false);

  let failureEvidence = "";
  try {
    await expect(
      withLab(async (run) => {
        failureEvidence = run.evidence;
        await phase(run, "intentional failure");
        throw new Error("intentional cleanup test failure");
      }),
    ).rejects.toThrow(/intentional cleanup test failure/u);
    expect(existsSync(failureEvidence)).toBe(true);
    expect(existsSync(join(failureEvidence, "stage.log"))).toBe(true);
    expect(existsSync(join(failureEvidence, "failure.log"))).toBe(true);
  } finally {
    if (failureEvidence) {
      await rm(failureEvidence, { recursive: true, force: true });
    }
  }
});

test("lab:clean:all refuses when an active LabRun or Compose lock is held and leaves all resources untouched", async () => {
  await withLab(async (activeRun) => {
    const attempt = spawnSync(
      process.execPath,
      ["scripts/lab.ts", "clean:all"],
      {
        cwd: packageRoot,
        encoding: "utf8",
      },
    );
    expect(attempt.status).not.toBe(0);
    expect(attempt.stderr).toContain(activeRun.name);
    expect(existsSync(join(packageRoot, ".local", "production.json"))).toBe(
      true,
    );
    expect(existsSync(join(packageRoot, ".local", "lab", "images.json"))).toBe(
      true,
    );
  });

  // Also verify active Compose lock refusal leaves unheld orphans and images untouched.
  const testUid = String(900_000_000 + Math.floor(Math.random() * 99_999_999));
  const sandbox = await mkdtemp(join(tmpdir(), "enoki-clean-all-refuse-"));
  const stateDir = join(sandbox, "state");
  const localDir = join(sandbox, "local");
  const resultsDir = join(sandbox, "results");
  const reportDir = join(sandbox, "report");
  const createdImages: string[] = [];

  try {
    await mkdir(localDir, { recursive: true });
    await writeFile(join(localDir, "keep.json"), "{}\n");
    const testImage = await buildScratchImage(
      labImageBuildLabels("center", { uid: testUid, workspace: "ws-refuse" }),
    );
    createdImages.push(testImage);

    const lease = await LabRun.reserveCompose({
      uid: testUid,
      stateDir,
      localDir,
      resultsDir,
    });
    try {
      await expect(
        LabRun.cleanAll({
          uid: testUid,
          stateDir,
          localDir,
          resultsDir,
          reportDir,
        }),
      ).rejects.toThrow(new RegExp(lease.project, "u"));
      expect(existsSync(join(localDir, "keep.json"))).toBe(true);
      expect(await imageExists(testImage)).toBe(true);
    } finally {
      await lease.release(true);
    }
  } finally {
    for (const id of createdImages) {
      await docker("image", "rm", "-f", id).catch(() => {});
    }
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("lab:clean:all removes orphans, cross-workspace lab images, and local directories while sparing unrelated images", async () => {
  const testUid = String(800_000_000 + Math.floor(Math.random() * 99_999_999));
  const sandbox = await mkdtemp(join(tmpdir(), "enoki-clean-all-pass-"));
  const stateDir = join(sandbox, "state");
  const localDir = join(sandbox, "local");
  const resultsDir = join(sandbox, "results");
  const reportDir = join(sandbox, "report");
  const orphanLabName = `enoki-lab-${randomUUID()}`;
  const orphanComposeProject = `enoki-gate-${testUid}-${randomUUID()}`;
  const orphanLabContainer = `${orphanLabName}-node`;
  const orphanComposeContainer = `${orphanComposeProject}-center-1`;
  const createdImages: string[] = [];

  try {
    await mkdir(stateDir, { recursive: true });
    await mkdir(join(localDir, orphanComposeProject), { recursive: true });
    await mkdir(join(resultsDir, "old-failure"), { recursive: true });
    await mkdir(reportDir, { recursive: true });
    await writeFile(join(stateDir, orphanLabName), "");
    await writeFile(join(stateDir, orphanComposeProject), "");
    await writeFile(join(localDir, "production.json"), "{}\n");
    await writeFile(join(resultsDir, "old-failure", "failure.log"), "err\n");
    await writeFile(join(reportDir, "index.html"), "<html></html>\n");

    const ws1Image = await buildScratchImage(
      labImageBuildLabels("center", { uid: testUid, workspace: "ws-active" }),
    );
    createdImages.push(ws1Image);
    const ws2OrphanImage = await buildScratchImage(
      labImageBuildLabels("systemd", {
        uid: testUid,
        workspace: "ws-deleted-worktree",
      }),
    );
    createdImages.push(ws2OrphanImage);
    const unrelatedImage = await buildScratchImage([]);
    createdImages.push(unrelatedImage);

    await docker(
      "create",
      "--pull=never",
      "--name",
      orphanLabContainer,
      "--label",
      `enoki.lab.uid=${testUid}`,
      "--label",
      `enoki.lab.run=${orphanLabName}`,
      ws1Image,
      "/noop",
    );
    await docker(
      "create",
      "--pull=never",
      "--name",
      orphanComposeContainer,
      "--label",
      `com.docker.compose.project=${orphanComposeProject}`,
      ws1Image,
      "/noop",
    );

    await LabRun.cleanAll({
      uid: testUid,
      stateDir,
      localDir,
      resultsDir,
      reportDir,
    });

    expect(
      await docker(
        "container",
        "ls",
        "-a",
        "-q",
        "--filter",
        `label=enoki.lab.run=${orphanLabName}`,
      ),
    ).toBe("");
    expect(await composeProjectResources(orphanComposeProject)).toEqual({
      containers: [],
      networks: [],
      volumes: [],
    });
    expect(existsSync(join(stateDir, orphanLabName))).toBe(false);
    expect(existsSync(join(stateDir, orphanComposeProject))).toBe(false);
    expect(await imageExists(ws1Image)).toBe(false);
    expect(await imageExists(ws2OrphanImage)).toBe(false);
    expect(await imageExists(unrelatedImage)).toBe(true);
    expect(existsSync(localDir)).toBe(false);
    expect(existsSync(resultsDir)).toBe(false);
    expect(existsSync(reportDir)).toBe(false);

    // Repeating deep clean on an already-clean sandbox must succeed idempotently.
    await LabRun.cleanAll({
      uid: testUid,
      stateDir,
      localDir,
      resultsDir,
      reportDir,
    });
  } finally {
    await docker("container", "rm", "-f", orphanLabContainer).catch(() => {});
    await docker("container", "rm", "-f", orphanComposeContainer).catch(
      () => {},
    );
    for (const id of createdImages) {
      await docker("image", "rm", "-f", id).catch(() => {});
    }
    await rm(sandbox, { recursive: true, force: true });
  }
});
