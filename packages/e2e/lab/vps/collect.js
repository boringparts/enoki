// The DNS answer supplies the address for each subsequent protocol request.
export async function collect(ctx) {
  const [address] = await ctx.net.dnsLookup("probe.vps.test.", {
    recordType: "A",
    server: "10.77.0.4",
  });
  const tcp = await ctx.net.tcpConnect(`${address}:53`);
  const http = await ctx.net.httpRequest(`http://${address}:8080/status`);
  const tls = await ctx.net.tlsInspect(`${address}:8443`, {
    serverName: "probe.vps.test",
  });
  const echo = await ctx.net.httpRequest(`http://${address}:8080/egress`);
  return {
    attributes: {
      "probe.dns": address,
      "probe.tcp_connected": tcp.ok,
      "probe.http_status": http.status,
      "probe.http_body": http.bodyText,
      "probe.tls_expiry": tls.notAfter ?? null,
    },
    topology: {
      globalAddresses: [{ address: echo.bodyText, role: "egress" }],
    },
  };
}
