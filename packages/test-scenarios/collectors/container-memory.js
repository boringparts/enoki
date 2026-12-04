export async function collect(ctx) {
  // The private cgroup root includes the init process and its service subgroups.
  const value = (
    await ctx.fs.readText("/sys/fs/cgroup/memory.current", { maxBytes: 32 })
  ).trim();
  const bytes = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(bytes)) {
    throw new Error("Invalid cgroup memory usage");
  }
  return {
    metrics: [
      {
        key: "lab.memory_used_bytes",
        kind: "gauge",
        unit: "bytes",
        value: bytes,
      },
    ],
  };
}
