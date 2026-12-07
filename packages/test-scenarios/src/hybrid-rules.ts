function proxyRegionProbe(
  name: string,
  target: string,
  allowedRegions: readonly string[],
) {
  return `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: ${JSON.stringify(name)},
  source: "router",
  target: { node: ${JSON.stringify(target)} },
  ttlSeconds: 60,
  evaluate(ctx) {
    const v4up = ctx.self.attr<boolean>("probe.${target}.v4.reachable");
    const v6up = ctx.self.attr<boolean>("probe.${target}.v6.reachable");
    const v4 = v4up ? ctx.self.attr<string | null>("probe.${target}.v4.region") ?? "未知" : "不可达";
    const v6 = v6up ? ctx.self.attr<string | null>("probe.${target}.v6.region") ?? "未知" : "不可达";
    const allowed = ${JSON.stringify(allowedRegions)};
    const value = v4 + "/" + v6;
    if (!v4up && !v6up) return ctx.down({ value });
    return allowed.includes(v4) && allowed.includes(v6)
      ? ctx.up({ value })
      : ctx.down({ value });
  },
} satisfies ProbeDefinition;`;
}

function proxyRegionAlert(
  title: string,
  target: string,
  allowedRegions: readonly string[],
) {
  return `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  subject: "router",
  title: ${JSON.stringify(title)},
  debounce: 1,
  ttlSeconds: 60,
  evaluate(ctx) {
    const v4up = ctx.self.attr<boolean>("probe.${target}.v4.reachable");
    const v6up = ctx.self.attr<boolean>("probe.${target}.v6.reachable");
    const v4 = v4up ? ctx.self.attr<string | null>("probe.${target}.v4.region") ?? "未知" : "不可达";
    const v6 = v6up ? ctx.self.attr<string | null>("probe.${target}.v6.region") ?? "未知" : "不可达";
    const allowed = ${JSON.stringify(allowedRegions)};
    const value = v4 + "/" + v6;
    if (!v4up && !v6up) return ctx.critical({ value });
    return allowed.includes(v4) && allowed.includes(v6)
      ? ctx.ok()
      : ctx.warning({ value });
  },
} satisfies AlertDefinition;`;
}

export const hybridRules = {
  "probes/dns-vip.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "家庭 DNS 虚拟地址归属",
  source: "nas",
  target: { address: "192.168.10.53", scope: "lan" },
  ttlSeconds: 60,
  evaluate(ctx) {
    const owner = ctx.target;
    if (owner?.onlineState !== "up") return ctx.unknown();
    if (owner.id === ctx.node("dns").id) return ctx.up({ value: "dns" });
    if (owner.id === ctx.node("router").id) return ctx.down({ value: "router_failover" });
    return ctx.unknown();
  },
} satisfies ProbeDefinition;`,
  "probes/switch-http.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "交换机管理页",
  source: "router",
  target: { address: "192.168.10.2", scope: "lan" },
  ttlSeconds: 60,
  evaluate(ctx) {
    const status = ctx.self.attr("probe.switch_http_status");
    const value = typeof status === "number" ? "HTTP " + status : "不可达";
    return status === 200 ? ctx.up({ value }) : ctx.down({ value });
  },
} satisfies ProbeDefinition;`,
  "probes/proxy-1-region.ts": proxyRegionProbe("主力代理出口地区", "proxy-1", [
    "JP",
  ]),
  "alerts/proxy-1-region.ts": proxyRegionAlert("主力代理出口地区", "proxy-1", [
    "JP",
  ]),
  "probes/proxy-2-region.ts": proxyRegionProbe("灾备代理出口地区", "proxy-2", [
    "SG",
  ]),
  "probes/relay-certificate.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "中继 TLS 证书",
  source: "relay-cn",
  ttlSeconds: 60,
  evaluate(ctx) {
    const days = ctx.self.untilDays("probe.tls_expiry");
    if (days <= 0) return ctx.down({ value: 0 });
    return ctx.up({ value: Math.ceil(days) });
  },
} satisfies ProbeDefinition;`,
  "probes/monthly-traffic.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "灾备代理本月流量",
  source: "proxy-2",
  ttlSeconds: 60,
  evaluate(ctx) {
    const bytes = ctx.self.counterDelta(
      ["net.lan0.rx_bytes", "net.lan0.tx_bytes"],
      { monthlyResetDayAttr: "billing.reset_day" },
    );
    return ctx.up({ value: bytes, unit: ctx.units.bytes });
  },
} satisfies ProbeDefinition;`,
  "lenses/relay-certificate.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "certificate-days",
  title: "中继证书到期",
  project(ctx) {
    const relay = ctx.nodes().find((n) => n.title === "relay-cn");
    const expiresAt = relay?.timestamp("probe.tls_expiry");
    if (expiresAt === undefined) return ctx.insufficient();
    return ctx.stat({ value: expiresAt, unit: ctx.units.countdown });
  },
} satisfies LensDefinition;`,
  "lenses/cpu-ranking.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  title: "节点 CPU 使用率排行",
  project(ctx) {
    const items = [];
    for (const node of ctx.nodes()) {
      const value = node.listMetrics("sys.cpu_usage_pct").find((metric) => metric.key === "sys.cpu_usage_pct")?.value;
      if (value !== undefined) items.push({ label: node.title, value });
    }
    if (!items.length) return ctx.insufficient();
    return ctx.comparison({ composition: "independent", unit: ctx.units.percent, items });
  },
} satisfies LensDefinition;`,
  "lenses/router-flash.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "meter",
  id: "router-flash",
  title: "家庭路由器闪存",
  project(ctx) {
    const router = ctx.nodes().find((n) => n.title === "router");
    const used = router?.metric("sys.disk_used_bytes");
    const total = router?.metric("sys.disk_total_bytes");
    if (used === undefined || total === undefined) return ctx.insufficient();
    return ctx.meter({ current: used, max: total, unit: ctx.units.bytes });
  },
} satisfies LensDefinition;`,
  "lenses/router-flash-composition.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  title: "家庭路由器闪存构成",
  project(ctx) {
    const router = ctx.nodes().find((node) => node.title === "router");
    const total = router?.metric("sys.disk_total_bytes");
    const used = router?.metric("sys.disk_used_bytes");
    const available = router?.metric("sys.disk_avail_bytes");
    if (total === undefined || used === undefined || available === undefined) return ctx.insufficient();
    return ctx.comparison({
      composition: "parts",
      unit: ctx.units.bytes,
      total,
      items: [{ label: "已用", value: used }, { label: "可用", value: available }],
    });
  },
} satisfies LensDefinition;`,
  "lenses/proxy-regions.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "table",
  id: "proxy-regions",
  title: "代理出口地区",
  project(ctx) {
    const router = ctx.nodes().find((n) => n.title === "router");
    const columns = [
      { key: "proxy" as const, label: "代理" },
      { key: "v4" as const, label: "IPv4" },
      { key: "v6" as const, label: "IPv6" },
    ];
    if (!router) return ctx.insufficient({ columns });
    const rows = [];
    for (const proxy of ["proxy-1", "proxy-2"]) {
      const prefix = "probe." + proxy;
      const v4up = router.attr<boolean>(prefix + ".v4.reachable");
      const v6up = router.attr<boolean>(prefix + ".v6.reachable");
      if (v4up !== undefined || v6up !== undefined) {
        rows.push({
          proxy,
          v4: v4up ? router.attr<string>(prefix + ".v4.region") ?? null : null,
          v6: v6up ? router.attr<string>(prefix + ".v6.region") ?? null : null,
        });
      }
    }
    if (rows.length === 0) return ctx.insufficient({ columns });
    return ctx.table({ columns, rows });
  },
} satisfies LensDefinition;`,
  "lenses/proxy-traffic.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "proxy-traffic",
  title: "灾备代理流量",
  project(ctx) {
    const backup = ctx.nodes().find((n) => n.title === "proxy-2");
    if (!backup) return ctx.insufficient();
    return ctx.series({
      unit: ctx.units.bytes,
      lines: [
        { node: backup.id, label: "接收", metricKey: "net.lan0.rx_bytes", transform: "cumulative_delta" },
        { node: backup.id, label: "发送", metricKey: "net.lan0.tx_bytes", transform: "cumulative_delta" },
      ],
    });
  },
} satisfies LensDefinition;`,
  "lenses/proxy-traffic-buckets.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  title: "双代理分桶流量",
  project(ctx) {
    const proxies = ctx.nodes().filter((node) => ["proxy-1", "proxy-2"].includes(node.title));
    if (!proxies.length) return ctx.insufficient();
    return ctx.series({
      windowSeconds: 600,
      bucketSeconds: 60,
      unit: ctx.units.bytes,
      lines: proxies.flatMap((node) => [
        { node: node.id, label: node.title + " 接收", metricKey: "net.lan0.rx_bytes", transform: "delta" as const },
        { node: node.id, label: node.title + " 发送", metricKey: "net.lan0.tx_bytes", transform: "delta" as const },
      ]),
    });
  },
} satisfies LensDefinition;`,
};

export const revisedHybridStandard = {
  "probes/proxy-1-region.ts": proxyRegionProbe("主力代理出口地区", "proxy-1", [
    "JP",
    "CN",
  ]),
  "alerts/proxy-1-region.ts": proxyRegionAlert("主力代理出口地区", "proxy-1", [
    "JP",
    "CN",
  ]),
};
