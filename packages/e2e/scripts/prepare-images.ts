import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  labImageBuildLabels,
  pruneSupersededLabImages,
  resolveWorkspaceDigest,
} from "./lab/images.ts";
import { acquireLock } from "./lab/run.ts";

const targets = ["systemd", "openwrt", "volatile-init"] as const;
const lockFileName = ".prepare.lock";
const manifestFileName = "images.json";

const context = fileURLToPath(new URL("../lab/images/", import.meta.url));
const directory = new URL("../.local/lab/", import.meta.url);
const directoryPath = fileURLToPath(directory);

async function sweepStaleStaging(dir: string) {
  for (const entry of await readdir(dir)) {
    if (entry === lockFileName || entry === manifestFileName) continue;
    await rm(join(dir, entry), { recursive: true, force: true });
  }
}

await mkdir(directory, { recursive: true });
const guard = await acquireLock(join(directoryPath, lockFileName));
try {
  await sweepStaleStaging(directoryPath);
  const workspace = resolveWorkspaceDigest();
  const staging = await mkdtemp(join(directoryPath, "build-"));
  const images: Partial<Record<(typeof targets)[number], string>> = {};
  try {
    for (const target of targets) {
      const iidfile = join(staging, target);
      execFileSync(
        "docker",
        [
          "build",
          "--target",
          target,
          ...labImageBuildLabels(target, { workspace }),
          "--iidfile",
          iidfile,
          context,
        ],
        { stdio: "inherit" },
      );
      images[target] = (await readFile(iidfile, "utf8")).trim();
    }
    const manifest = join(staging, manifestFileName);
    await writeFile(manifest, JSON.stringify(images));
    await rename(manifest, new URL(manifestFileName, directory));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  for (const target of targets) {
    const id = images[target];
    if (id !== undefined) {
      await pruneSupersededLabImages(target, id, { workspace });
    }
  }
} finally {
  await guard.close();
}
