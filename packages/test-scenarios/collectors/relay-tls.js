export async function collect(ctx) {
  const tls = await ctx.net.tlsInspect("192.0.2.10:8443", {
    serverName: "relay.enoki.test",
  });
  return { attributes: { "probe.tls_expiry": tls.notAfter ?? null } };
}
