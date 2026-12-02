import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const context = fileURLToPath(new URL("../lab/images/", import.meta.url));
const directory = new URL("../.local/lab/", import.meta.url);
await mkdir(directory, { recursive: true });
const staging = await mkdtemp(join(fileURLToPath(directory), "build-"));
try {
  const images: Record<string, string> = {};
  for (const target of ["systemd", "openwrt", "volatile-init"]) {
    const iidfile = join(staging, target);
    execFileSync(
      "docker",
      ["build", "--target", target, "--iidfile", iidfile, context],
      { stdio: "inherit" },
    );
    images[target] = (await readFile(iidfile, "utf8")).trim();
  }
  const manifest = join(staging, "images.json");
  await writeFile(manifest, JSON.stringify(images));
  await rename(manifest, new URL("images.json", directory));
} finally {
  await rm(staging, { recursive: true, force: true });
}
