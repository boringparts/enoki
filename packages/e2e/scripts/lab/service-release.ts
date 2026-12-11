import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { command, docker } from "./command.ts";
import type { LabRun } from "./run.ts";

export const releaseSource = "https://10.77.0.3:4443/releases";
export const damagedSource = "https://10.77.0.3:4443/damaged";
export const redirectedSource = "https://10.77.0.3:4443/redirected";
export const installerPath = "/tmp/enoki-install.sh";

export async function serveEdgeReleases(run: LabRun) {
  const dockerArch = await docker("version", "--format", "{{.Server.Arch}}");
  assert.ok(dockerArch === "amd64" || dockerArch === "arm64");
  const arch = dockerArch === "amd64" ? "x86_64" : "aarch64";
  const asset = (entry: string) =>
    readFile(
      fileURLToPath(import.meta.resolve(`@enoki/enoki-edge/archive/${entry}`)),
    );
  const [
    installer,
    versionFile,
    archive,
    checksums,
    fixture,
    fixtureChecksums,
    fixtureVersionFile,
  ] = await Promise.all([
    asset("install"),
    asset("version"),
    asset(arch),
    asset("checksums"),
    asset(`fixture/${arch}`),
    asset("fixture/checksums"),
    asset("fixture/version"),
  ]);
  const version = versionFile.toString().trim();
  const fixtureVersion = fixtureVersionFile.toString().trim();
  const recorder = run.container("recorder");
  for (const [release, binary, manifest] of [
    [version, archive, checksums],
    [fixtureVersion, fixture, fixtureChecksums],
  ] as const) {
    for (const [name, contents] of [
      [`enoki-edge-${arch}-linux-musl.tar.gz`, binary],
      ["SHA256SUMS", manifest],
    ] as const) {
      await command(
        "docker",
        [
          "exec",
          "-i",
          recorder,
          "sh",
          "-ec",
          'mkdir -p "$1"; cat >"$1/$2"',
          "sh",
          `/tmp/release-assets/${release}`,
          name,
        ],
        contents,
      );
    }
  }
  const certificate = await docker(
    "exec",
    recorder,
    "cat",
    "/tmp/release-certificate.pem",
  );
  return {
    version,
    fixtureVersion,
    async prepareHost(name: string) {
      await command(
        "docker",
        [
          "exec",
          "-i",
          name,
          "sh",
          "-ec",
          `if command -v update-ca-trust >/dev/null 2>&1; then
  cat >/etc/pki/ca-trust/source/anchors/enoki-lab.crt
  update-ca-trust
else
  cat >>/etc/ssl/certs/ca-certificates.crt
fi`,
        ],
        `\n${certificate}\n`,
      );
      await command(
        "docker",
        ["exec", "-i", name, "sh", "-ec", 'cat >"$1"', "sh", installerPath],
        installer,
      );
    },
  };
}
