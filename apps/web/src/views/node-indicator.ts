import type { CheckState, NodeSurface } from "@enoki/core";

type Indicator = NodeSurface["nodeIndicator"];

export const indicatorClasses: Record<Indicator, string> = {
  critical: "bg-rose-700",
  warning: "bg-amber-600",
  asleep: "bg-sky-700",
  unknown: "bg-slate-500",
  healthy: "bg-emerald-600",
  unchecked: "border border-slate-500 bg-transparent",
};

export const indicatorLabels: Record<Indicator, string> = {
  critical: "故障",
  warning: "降级",
  asleep: "预期休眠",
  unknown: "状态未知",
  healthy: "全部通过",
  unchecked: "未设检查",
};

export const checkLabels: Record<CheckState, string> = {
  up: "通过",
  degraded: "降级",
  down: "故障",
  unknown: "未知",
};
