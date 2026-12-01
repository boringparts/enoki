import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";

import { installCli, packCli } from "./packed-consumer.ts";

const cache = path.resolve(".local");
mkdirSync(cache, { recursive: true });
const staging = mkdtempSync(path.join(cache, "install-"));
try {
  const packages = packCli(staging);
  // Turbo includes the locked dependency graph and preparation code in its task hash.
  const digest = createHash("sha256")
    .update(process.env.TURBO_HASH ?? "direct")
    .update(
      packages
        .map((pkg) => pkg.integrity)
        .sort()
        .join("\n"),
    )
    .digest("hex");
  const directory = path.join(cache, digest);
  if (!existsSync(directory)) {
    installCli(path.join(staging, "consumer"), packages);
    try {
      renameSync(staging, directory);
    } catch (error) {
      // A concurrent preparation may publish the same complete consumer first.
      if (!existsSync(directory)) throw error;
    }
  }
  const temporaryLink = path.join(cache, randomUUID());
  symlinkSync(
    path.join(digest, "consumer", "node_modules", ".bin", "enoki"),
    temporaryLink,
  );
  renameSync(temporaryLink, path.join(cache, "packed-enoki"));
} finally {
  rmSync(staging, { recursive: true, force: true });
}
