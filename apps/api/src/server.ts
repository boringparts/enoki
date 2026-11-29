import { startCenter } from "./center.ts";

try {
  const {
    HOST,
    PORT,
    ENOKI_ADMIN_TOKEN,
    ENOKI_DB_PATH,
    ENOKI_SOCKET_PATH,
    ENOKI_WEB_ROOT,
  } = process.env;
  const center = await startCenter({
    adminToken: ENOKI_ADMIN_TOKEN ?? "",
    databasePath: ENOKI_DB_PATH ?? "./data/enoki.db",
    host: HOST ?? "0.0.0.0",
    port: Number(PORT ?? 3000),
    ...(ENOKI_SOCKET_PATH === undefined
      ? {}
      : { socketPath: ENOKI_SOCKET_PATH }),
    ...(ENOKI_WEB_ROOT === undefined ? {} : { webRoot: ENOKI_WEB_ROOT }),
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(
      signal,
      () =>
        void center.close().catch(() => {
          process.exitCode = 1;
        }),
    );
  }
} catch {
  process.exitCode = 1;
}
