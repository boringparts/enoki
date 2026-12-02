// Linux exposes the IPv4 route table in native byte order on these little-endian lab guests.
export async function collect(ctx) {
  const { stdout, exitCode } = await ctx.exec("/usr/bin/cat", [
    "/proc/net/route",
  ]);
  if (exitCode) throw new Error("Cannot read the IPv4 route table");
  const route = stdout
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, destination, , flags, , , , mask]) =>
        destination === "00000000" &&
        mask === "00000000" &&
        (parseInt(flags, 16) & 3) === 3,
    )
    .sort((a, b) => Number(a[6]) - Number(b[6]))[0];
  const gateway = route?.[2]
    .match(/../g)
    .reverse()
    .map((byte) => parseInt(byte, 16))
    .join(".");
  return { attributes: { "lan.default_gateway": gateway ?? null } };
}
