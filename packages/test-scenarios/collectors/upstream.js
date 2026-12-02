// A successful connection traverses the real next hop and reaches the service segment.
export async function collect(ctx) {
  const site = await ctx.net.tcpConnect("10.77.0.3:3000", { timeoutMs: 500 });
  return {
    metrics: [
      {
        key: "lan.upstream_connected",
        kind: "gauge",
        unit: "count",
        value: Number(site.ok),
      },
    ],
  };
}
