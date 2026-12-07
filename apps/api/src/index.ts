import type { ApplyGlobalResponse } from "hono/client";

import type { createApp } from "./runtime.ts";
import type { mountWebRoutes } from "./web-routes.ts";

export { startCenter, type CenterOptions } from "./center.ts";
export {
  createAlertService,
  type AlertService,
  type AlertTransitionListener,
} from "./alert-service.ts";
export {
  createProbeService,
  type HostProbeSnapshot,
  type ProbeService,
} from "./probe-service.ts";
export {
  createNotificationService,
  type NotificationService,
  type NotificationServiceOptions,
} from "./notification-service.ts";
export type AppType = ReturnType<typeof createApp>;
/** The mounted Web reads also share the center's Bearer and error middleware. */
export type WebAppType = ApplyGlobalResponse<
  ReturnType<typeof mountWebRoutes>,
  { 401: { json: { code: string } }; 500: { json: { code: string } } }
>;
export type {
  CenterLogEvent,
  CenterLogWriter,
  Clock,
} from "./observability.ts";
