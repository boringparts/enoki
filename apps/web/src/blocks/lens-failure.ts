export function describeLensFailure(error: string): string {
  const [reason] = error.trim().split(/\r?\n/u, 1);
  if (reason?.startsWith("Script execution timed out")) return "透镜计算超时。";
  return reason && reason !== "Lens evaluation failed."
    ? reason
    : "透镜未能完成计算。";
}
