export async function collect(ctx) {
  const response = await ctx.net.httpRequest("http://10.77.0.4:8080/egress");
  const peer = JSON.parse(response.bodyText);
  return {
    topology: { globalAddresses: [{ address: peer.address, role: "egress" }] },
    attributes: { "probe.egress_region": peer.region },
  };
}
