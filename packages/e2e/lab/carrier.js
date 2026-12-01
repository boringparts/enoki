// Sample the actual carrier twice across a short window. The observation time
// precedes the second read, so a faster built-in can finish first.
export async function collect(ctx) {
  const carrier = () =>
    ctx.exec("/usr/bin/cat", ["/sys/class/net/lan0/carrier"]);
  const first = await carrier();
  await ctx.exec("/usr/bin/sleep", ["1.5"]);
  const last = await carrier();
  if (first.exitCode || last.exitCode)
    throw new Error("Cannot read LAN carrier");
  return {
    metrics: [
      {
        key: "lan.stable_carrier",
        kind: "gauge",
        unit: "count",
        value: Math.min(Number(first.stdout), Number(last.stdout)),
      },
    ],
  };
}
