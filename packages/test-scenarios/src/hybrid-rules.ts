function proxyRegion(
  name: string,
  target: string,
  allowedRegions: readonly string[],
) {
  return `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: ${JSON.stringify(name)},
  source: "router",
  target: { node: ${JSON.stringify(target)} },
  ttlSeconds: 60, debounce: 1,
  evaluate(ctx) {
    const v4up = ctx.self.attr<boolean>("probe.${target}.v4.reachable");
    const v6up = ctx.self.attr<boolean>("probe.${target}.v6.reachable");
    const v4 = v4up ? ctx.self.attr<string | null>("probe.${target}.v4.region") ?? "未知" : "不可达";
    const v6 = v6up ? ctx.self.attr<string | null>("probe.${target}.v6.region") ?? "未知" : "不可达";
    const allowed = ${JSON.stringify(allowedRegions)};
    const detail = "IPv4 " + v4 + "，IPv6 " + v6;
    if (!v4up && !v6up) return ctx.down(detail);
    return allowed.includes(v4) && allowed.includes(v6)
      ? ctx.up(detail)
      : ctx.degraded(detail);
  },
} satisfies CheckDefinition;`;
}

export const hybridRules = {
  "checks/dns-vip.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "家庭 DNS 虚拟地址归属",
  source: "nas",
  target: { address: "192.168.10.53", scope: "lan" },
  ttlSeconds: 60, debounce: 1,
  evaluate(ctx) {
    const owner = ctx.target;
    if (owner?.onlineState !== "up") return ctx.unknown("无法确认 DNS 虚拟地址归属");
    if (owner.id === ctx.node("dns").id) return ctx.up("DNS 来宾持有虚拟地址");
    if (owner.id === ctx.node("router").id) return ctx.degraded("路由器已接管虚拟地址");
    return ctx.unknown("DNS 虚拟地址归属不明");
  },
} satisfies CheckDefinition;`,
  "checks/switch-http.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "交换机管理页",
  source: "router",
  target: { address: "192.168.10.2", scope: "lan" },
  ttlSeconds: 60, debounce: 1,
  evaluate(ctx) {
    const status = ctx.self.attr("probe.switch_http_status");
    return status === 200 ? ctx.up("HTTP 200") : ctx.down("HTTP " + status);
  },
} satisfies CheckDefinition;`,
  "checks/proxy-1-region.ts": proxyRegion("主力代理出口地区", "proxy-1", [
    "JP",
  ]),
  "checks/proxy-2-region.ts": proxyRegion("灾备代理出口地区", "proxy-2", [
    "SG",
  ]),
  "checks/relay-certificate.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "中继 TLS 证书",
  source: "relay-cn",
  ttlSeconds: 60, debounce: 1,
  evaluate(ctx) {
    const days = ctx.self.untilDays("probe.tls_expiry");
    if (days <= 0) return ctx.down("证书已过期");
    const detail = "证书将在 " + Math.ceil(days) + " 天内到期";
    return days < 7 ? ctx.degraded(detail) : ctx.up(detail);
  },
} satisfies CheckDefinition;`,
  "checks/monthly-traffic.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "灾备代理本月流量",
  source: "proxy-2",
  ttlSeconds: 60, debounce: 1,
  evaluate(ctx) {
    const bytes = ctx.self.counterDelta(
      ["net.lan0.rx_bytes", "net.lan0.tx_bytes"],
      { monthlyResetDayAttr: "billing.reset_day" },
    );
    return ctx.up(String(bytes));
  },
} satisfies CheckDefinition;`,
  "lenses/hybrid-overview.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    const nodes = ctx.nodes();
    const router = nodes.find((n) => n.title === "router");
    const backup = nodes.find((n) => n.title === "proxy-2");
    const relay = nodes.find((n) => n.title === "relay-cn");
    const blocks = [];
    const days = relay?.untilDays("probe.tls_expiry");
    if (days !== undefined) blocks.push(ctx.stat({
      id: "certificate-days",
      title: "中继证书剩余天数",
      value: String(Math.ceil(days)),
    }));
    const used = router?.metric("sys.disk_used_bytes");
    const total = router?.metric("sys.disk_total_bytes");
    if (used !== undefined && total !== undefined) blocks.push(ctx.meter({
      id: "router-flash",
      title: "家庭路由器闪存",
      current: used, max: total, unit: "bytes",
    }));
    if (router) {
      const rows = [];
      for (const proxy of ["proxy-1", "proxy-2"]) {
        const prefix = "probe." + proxy;
        const v4up = router.attr<boolean>(prefix + ".v4.reachable");
        const v6up = router.attr<boolean>(prefix + ".v6.reachable");
        if (v4up !== undefined && v6up !== undefined) rows.push({
          proxy,
          v4: v4up ? router.attr<string>(prefix + ".v4.region") ?? "未知" : "不可达",
          v6: v6up ? router.attr<string>(prefix + ".v6.region") ?? "未知" : "不可达",
        });
      }
      if (rows.length) blocks.push(ctx.table({
        id: "proxy-regions",
        title: "代理出口地区",
        columns: [
          { key: "proxy", label: "代理" },
          { key: "v4", label: "IPv4" },
          { key: "v6", label: "IPv6" },
        ],
        rows,
      }));
    }
    if (backup) blocks.push(ctx.series({
      id: "proxy-traffic",
      title: "灾备代理流量",
      unit: "bytes",
      lines: [
        { node: backup.id, label: "接收", metricKey: "net.lan0.rx_bytes", transform: "cumulative_delta" },
        { node: backup.id, label: "发送", metricKey: "net.lan0.tx_bytes", transform: "cumulative_delta" },
      ],
    }));
    return blocks;
  },
} satisfies LensDefinition;`,
};

export const revisedHybridStandard = {
  "checks/proxy-1-region.ts": proxyRegion("主力代理出口地区", "proxy-1", [
    "JP",
    "CN",
  ]),
};
