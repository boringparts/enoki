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
  "alerts/proxy-2-region.ts": proxyRegionAlert("灾备代理出口地区", "proxy-2", [
    "SG",
  ]),
  "alerts/dns-vip.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  subject: "dns",
  title: "家庭 DNS 虚拟地址归属",
  debounce: 1,
  ttlSeconds: 60,
  evaluate(ctx) {
    const vip = ctx.probe("dns-vip");
    if (vip.status !== "evaluated" || vip.state === "unknown") return ctx.unknown();
    if (vip.state === "down") {
      return ctx.critical(vip.reading ?? { value: "failover" });
    }
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
  "alerts/switch-http.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  subject: "router",
  title: "交换机管理页",
  debounce: 1,
  ttlSeconds: 60,
  evaluate(ctx) {
    const sw = ctx.probe("switch-http");
    if (sw.status !== "evaluated" || sw.state === "unknown") return ctx.unknown();
    if (sw.state === "down") {
      return ctx.critical(sw.reading ?? { value: "不可达" });
    }
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
  "alerts/billing-expiry.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "实例到期预警",
  debounce: 1,
  ttlSeconds: 120,
  evaluate(ctx) {
    if (!ctx.self.isFresh("billing.expires_at")) return ctx.notApplicable();
    const expiresAt = ctx.self.timestamp("billing.expires_at");
    if (expiresAt === undefined) return ctx.unknown();
    const days = (expiresAt - Date.parse(ctx.at)) / 86_400_000;
    const reading = { value: expiresAt, unit: ctx.units.countdown };
    if (days <= 3) return ctx.critical(reading);
    if (days <= 14) return ctx.warning(reading);
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
  "alerts/billing-quota.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "月度流量配额",
  debounce: 1,
  ttlSeconds: 120,
  evaluate(ctx) {
    if (
      !ctx.self.isFresh("billing.quota_bytes") ||
      !ctx.self.isFresh("billing.reset_day") ||
      !ctx.self.isFresh("net.lan0.rx_bytes") ||
      !ctx.self.isFresh("net.lan0.tx_bytes")
    ) {
      return ctx.notApplicable();
    }
    const quota = ctx.self.attr<number>("billing.quota_bytes");
    if (typeof quota !== "number" || quota <= 0) return ctx.notApplicable();
    const used = ctx.self.counterDelta(
      ["net.lan0.rx_bytes", "net.lan0.tx_bytes"],
      { monthlyResetDayAttr: "billing.reset_day" },
    );
    const usagePct = (used / quota) * 100;
    const reading = { value: usagePct, unit: ctx.units.percent };
    if (usagePct >= 95) return ctx.critical(reading);
    if (usagePct >= 80) return ctx.warning(reading);
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
  "alerts/disk-usage.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "根分区磁盘空间",
  debounce: 1,
  ttlSeconds: 120,
  evaluate(ctx) {
    if (
      ctx.self.onlineState !== "up" ||
      !ctx.self.isFresh("sys.disk_used_bytes") ||
      !ctx.self.isFresh("sys.disk_total_bytes")
    ) {
      return ctx.notApplicable();
    }
    const used = ctx.self.metric("sys.disk_used_bytes");
    const total = ctx.self.metric("sys.disk_total_bytes");
    if (total <= 0) return ctx.unknown();
    const usedPct = (used / total) * 100;
    const reading = { value: usedPct, unit: ctx.units.percent };
    if (usedPct >= 99) return ctx.critical(reading);
    if (usedPct >= 97) return ctx.warning(reading);
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
  "probes/relay-certificate.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "中继 TLS 证书",
  source: "relay-cn",
  ttlSeconds: 60,
  evaluate(ctx) {
    const expiresAt = ctx.self.timestamp("probe.tls_expiry");
    if (expiresAt === undefined) return ctx.unknown();
    const reading = { value: expiresAt, unit: ctx.units.countdown };
    return expiresAt <= Date.parse(ctx.at) ? ctx.down(reading) : ctx.up(reading);
  },
} satisfies ProbeDefinition;`,
  "lenses/tailnet-overview.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "table",
  id: "tailnet-overview",
  title: "Tailnet 节点概览",
  project(ctx) {
    const columns = [
      { key: "node" as const, label: "节点" },
      { key: "dnsName" as const, label: "Tailnet DNS" },
      { key: "transport" as const, label: "链路模式" },
      { key: "state" as const, label: "状态" },
    ];
    const tailnetTitles = new Set([
      "router",
      "nas",
      "relay-cn",
      "proxy-1",
      "laptop",
    ]);
    const rows = [];
    for (const node of ctx.nodes()) {
      if (
        !tailnetTitles.has(node.title) &&
        !node.title.endsWith(".enoki.test")
      ) {
        continue;
      }
      const dnsName = node.attr<string>("overlay.dns_name");
      const transport = node.attr<string>("overlay.tailnet.transport");
      if (dnsName === undefined && transport === undefined) continue;
      rows.push({
        node: node.title,
        dnsName: dnsName ?? null,
        transport: transport ?? null,
        state: node.nodeIndicator,
      });
    }
    if (rows.length === 0) return ctx.insufficient({ columns });
    return ctx.table({ columns, rows });
  },
} satisfies LensDefinition;`,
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
  "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (
      ctx.event.alertId === "switch-http" &&
      ctx.probe("dns-vip")?.state === "down"
    ) {
      return ctx.suppress("upstream-dns-vip-down");
    }
    if (
      ctx.event.alertId === "proxy-2-region" &&
      ctx.node("proxy-2").onlineState === "offline"
    ) {
      return ctx.suppress("upstream-proxy-2-offline");
    }
    if (ctx.event.severity === "critical") {
      return { sinks: ["smtp", "webhook"], repeatMinutes: 30 };
    }
    if (ctx.event.alertId === "proxy-1-region") {
      return { sinks: ["smtp", "webhook"] };
    }
    return { sinks: ["webhook"] };
  },
} satisfies NotificationPolicyDefinition;`,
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
