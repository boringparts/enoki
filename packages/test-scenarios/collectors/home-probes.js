export async function collect(ctx) {
  const [switchAddress] = await ctx.net.dnsLookup("switch.enoki.test.", {
    recordType: "A",
    server: "192.168.10.53",
  });
  const http = await ctx.net.httpRequest(`http://${switchAddress}:8080/`);
  const attributes = {
    "probe.dns": switchAddress,
    "probe.switch_http_status": http.status,
  };
  for (const [role, proxy] of [
    ["proxy-1", "http://203.0.113.10:3128"],
    ["proxy-2", "http://203.0.113.8:3128"],
  ]) {
    for (const [family, host] of [
      ["v4", "10.77.0.4"],
      ["v6", "[2001:db8:77::4]"],
    ]) {
      const response = await ctx.net.httpRequest(`http://${host}:8080/egress`, {
        proxy,
      });
      const peer = JSON.parse(response.bodyText);
      attributes[`probe.${role}.${family}.address`] = peer.address;
      attributes[`probe.${role}.${family}.region`] = peer.region;
    }
  }
  return { attributes };
}
