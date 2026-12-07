import type { AlertState, CheckState, NodeSurface } from "@enoki/core";

type Indicator = NodeSurface["nodeIndicator"];

export const indicatorClasses: Record<Indicator, string> = {
  critical: "bg-rose-700",
  warning: "bg-amber-600",
  asleep: "bg-sky-700",
  healthy: "bg-emerald-600",
  unmanaged: "border border-slate-500 bg-transparent",
};

export const indicatorLabels: Record<Indicator, string> = {
  critical: "故障",
  warning: "降级",
  asleep: "预期休眠",
  healthy: "全部通过",
  unmanaged: "未纳管",
};

export const alertStateLabels: Record<AlertState, string> = {
  not_applicable: "不适用",
  ok: "恢复正常",
  warning: "警告",
  critical: "严重",
  unknown: "未知",
};

export const checkLabels: Record<CheckState, string> = {
  up: "通过",
  degraded: "降级",
  down: "故障",
  unknown: "未知",
};
