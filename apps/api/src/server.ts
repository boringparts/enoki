import { startCenter } from "./center.ts";

try {
  const { HOST, PORT, ENOKI_ADMIN_TOKEN, ENOKI_DB_PATH, ENOKI_WEB_ROOT } =
    process.env;
  const {
    ENOKI_CATCHUP_MAX_BYTES,
    ENOKI_CATCHUP_MAX_ITEMS,
    ENOKI_LEASE_EXPIRY_GRACE_MS,
    ENOKI_WEB_TITLE,
    ENOKI_WEB_FAVICON,
  } = process.env;
  const center = await startCenter({
    ...(ENOKI_LEASE_EXPIRY_GRACE_MS === undefined
      ? {}
      : { leaseExpiryGraceMs: Number(ENOKI_LEASE_EXPIRY_GRACE_MS) }),
    ...(ENOKI_CATCHUP_MAX_BYTES === undefined
      ? {}
      : { catchupMaxBytes: Number(ENOKI_CATCHUP_MAX_BYTES) }),
    ...(ENOKI_CATCHUP_MAX_ITEMS === undefined
      ? {}
      : { catchupMaxItems: Number(ENOKI_CATCHUP_MAX_ITEMS) }),
    adminToken: ENOKI_ADMIN_TOKEN ?? "",
    databasePath: ENOKI_DB_PATH ?? "./data/enoki.db",
    host: HOST ?? "0.0.0.0",
    port: Number(PORT ?? 3000),
    ...(ENOKI_WEB_ROOT === undefined ? {} : { webRoot: ENOKI_WEB_ROOT }),
    webAppearance: { title: ENOKI_WEB_TITLE, faviconPath: ENOKI_WEB_FAVICON },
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
