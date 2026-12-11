import type { AlertState, NodeSurface, ProbeState } from "@enoki/core";

type Indicator = NodeSurface["nodeIndicator"];

export const indicatorClasses: Record<Indicator, string> = {
  critical: "bg-rose-700",
  warning: "bg-amber-600",
  asleep: "bg-sky-700",
  healthy: "bg-emerald-600",
  unmanaged: "border border-slate-500 bg-transparent",
};

export const indicatorLabels: Record<Indicator, string> = {
  critical: "严重",
  warning: "预警",
  asleep: "预期休眠",
  healthy: "正常",
  unmanaged: "未纳管",
};

export const alertStateLabels: Record<AlertState, string> = {
  not_applicable: "不适用",
  ok: "恢复正常",
  warning: "预警",
  critical: "严重",
  unknown: "未知",
};

export const probeStateLabels: Record<ProbeState | "failed", string> = {
  up: "通过",
  down: "故障",
  unknown: "未知",
  failed: "执行失败",
};
