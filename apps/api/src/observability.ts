import type { DiagnosticsSnapshot } from "@enoki/core";

import { createSnapshotCache } from "./snapshot-cache.ts";
import { createTelemetrySink, type TelemetrySink } from "./telemetry.ts";

export type Clock = {
  readonly now: () => number;
  /** A manually driven clock calls listeners after advancing to a new time. */
  readonly subscribe?: (listener: () => void) => () => void;
};

const sweepIntervalMs = 30_000;

export function scheduleCenterSweep(
  clock: Clock,
  sweep: () => void,
): () => void {
  if (clock.subscribe !== undefined) return clock.subscribe(sweep);
  const interval = setInterval(sweep, sweepIntervalMs);
  interval.unref();
  return () => clearInterval(interval);
}

type InternalError = {
  readonly at: number;
  readonly errorCode: string;
  readonly durationMs: number;
};

/** One measured rule evaluation. Failed evaluations still carry their measured work. */
export type RuleEvaluationRecord = {
  readonly ruleId: string;
  readonly nodeId?: string;
  readonly durationMs: number;
  readonly steps: number;
  readonly dbReads: number;
  readonly errorCode:
    | "check_evaluation_failed"
    | "alert_evaluation_failed"
    | "probe_evaluation_failed"
    | "lens_evaluation_failed"
    | "policy_evaluation_failed"
    | null;
};

export type CheckEvaluationReport = (
  result: Omit<RuleEvaluationRecord, "errorCode"> & {
    readonly errorCode: "check_evaluation_failed" | null;
  },
) => void;
export type AlertEvaluationReport = (
  result: Omit<RuleEvaluationRecord, "errorCode"> & {
    readonly errorCode: "alert_evaluation_failed" | null;
  },
) => void;
export type ProbeEvaluationReport = (
  result: Omit<RuleEvaluationRecord, "errorCode"> & {
    readonly errorCode: "probe_evaluation_failed" | null;
  },
) => void;
export type LensEvaluationReport = (
  result: Omit<RuleEvaluationRecord, "errorCode"> & {
    readonly errorCode: "lens_evaluation_failed" | null;
  },
) => void;
export type PolicyEvaluationReport = (
  result: Omit<RuleEvaluationRecord, "errorCode"> & {
    readonly errorCode: "policy_evaluation_failed" | null;
  },
) => void;

type RuleLogFields = {
  readonly at: number;
  readonly ruleKind: "check" | "alert" | "probe" | "lens" | "policy";
  readonly ruleId: string;
  readonly nodeId: string | null;
  readonly durationMs: number;
  readonly steps: number;
  readonly dbReads: number;
};

export type CenterLogEvent =
  | (InternalError & {
      readonly event: "internal_error";
      readonly level: "error";
    })
  | (RuleLogFields & {
      readonly event: "check_evaluation";
      readonly level: "info" | "error";
      readonly errorCode: "check_evaluation_failed" | null;
    })
  | (RuleLogFields & {
      readonly event: "alert_evaluation";
      readonly level: "info" | "error";
      readonly errorCode: "alert_evaluation_failed" | null;
    })
  | (RuleLogFields & {
      readonly event: "probe_evaluation";
      readonly level: "info" | "error";
      readonly errorCode: "probe_evaluation_failed" | null;
    })
  | (RuleLogFields & {
      readonly event: "lens_evaluation";
      readonly level: "info" | "error";
      readonly errorCode: "lens_evaluation_failed" | null;
    })
  | (RuleLogFields & {
      readonly event: "policy_evaluation";
      readonly level: "info" | "error";
      readonly errorCode: "policy_evaluation_failed" | null;
    })
  | {
      readonly event: "request";
      readonly level: "info" | "warn" | "error";
      readonly at: number;
      readonly requestId: number;
      readonly method: string;
      readonly route: string;
      readonly status: number;
      readonly errorCode: string | null;
      readonly durationMs: number;
    }
  | {
      readonly event: "diagnostics";
      readonly level: "info";
      readonly at: number;
      readonly activeRequests: number;
      readonly completedRequests: number;
      readonly recentInternalErrors: readonly InternalError[];
    }
  | {
      readonly event: "listening";
      readonly level: "info";
      readonly at: number;
      readonly url: string;
    };

export type CenterLogWriter = (event: CenterLogEvent) => void;

export function writeCenterLog(event: CenterLogEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

export function createObservability(clock: Clock, write: CenterLogWriter) {
  let sequence = 0;
  let activeRequests = 0;
  let completedRequests = 0;
  const recentInternalErrors: InternalError[] = [];
  const telemetry: TelemetrySink = createTelemetrySink();

  function diagnostics(): void {
    write({
      event: "diagnostics",
      level: "info",
      at: clock.now(),
      activeRequests,
      completedRequests,
      recentInternalErrors: [...recentInternalErrors],
    });
  }
  function rememberError(error: InternalError): void {
    recentInternalErrors.push(error);
    if (recentInternalErrors.length > 10) recentInternalErrors.shift();
  }

  function ruleEvaluation(
    ruleKind: "check" | "alert" | "probe" | "lens" | "policy",
    result: Omit<RuleEvaluationRecord, "errorCode"> & {
      readonly errorCode:
        | "check_evaluation_failed"
        | "alert_evaluation_failed"
        | "probe_evaluation_failed"
        | "lens_evaluation_failed"
        | "policy_evaluation_failed"
        | null;
    },
  ): void {
    const at = clock.now();
    const { ruleId, nodeId, durationMs, steps, dbReads, errorCode } = result;
    telemetry.record({
      category: "rule",
      key: `${ruleKind}:${ruleId}`,
      ruleKind,
      ruleId,
      ...(nodeId === undefined ? {} : { nodeId }),
      durationMs,
      steps,
      dbReads,
      error: errorCode !== null,
    });
    if (ruleKind === "check") {
      write({
        event: "check_evaluation",
        level: errorCode === null ? "info" : "error",
        at,
        ruleKind,
        ruleId,
        nodeId: nodeId ?? null,
        errorCode: errorCode as "check_evaluation_failed" | null,
        durationMs,
        steps,
        dbReads,
      });
    } else if (ruleKind === "alert") {
      write({
        event: "alert_evaluation",
        level: errorCode === null ? "info" : "error",
        at,
        ruleKind,
        ruleId,
        nodeId: nodeId ?? null,
        errorCode: errorCode as "alert_evaluation_failed" | null,
        durationMs,
        steps,
        dbReads,
      });
    } else if (ruleKind === "probe") {
      write({
        event: "probe_evaluation",
        level: errorCode === null ? "info" : "error",
        at,
        ruleKind,
        ruleId,
        nodeId: nodeId ?? null,
        errorCode: errorCode as "probe_evaluation_failed" | null,
        durationMs,
        steps,
        dbReads,
      });
    } else if (ruleKind === "lens") {
      write({
        event: "lens_evaluation",
        level: errorCode === null ? "info" : "error",
        at,
        ruleKind,
        ruleId,
        nodeId: nodeId ?? null,
        errorCode: errorCode as "lens_evaluation_failed" | null,
        durationMs,
        steps,
        dbReads,
      });
    } else {
      write({
        event: "policy_evaluation",
        level: errorCode === null ? "info" : "error",
        at,
        ruleKind,
        ruleId,
        nodeId: nodeId ?? null,
        errorCode: errorCode as "policy_evaluation_failed" | null,
        durationMs,
        steps,
        dbReads,
      });
    }
    if (errorCode !== null) {
      rememberError({ at, durationMs, errorCode });
      diagnostics();
    }
  }

  function snapshotCache(hit: boolean): void {
    telemetry.increment(
      { category: "snapshot", key: "snapshot-cache" },
      hit ? "hits" : "misses",
    );
  }
  const snapshots = createSnapshotCache(snapshotCache);

  return {
    clock,
    telemetry,
    snapshots,
    listening(url: URL): void {
      write({
        event: "listening",
        level: "info",
        at: clock.now(),
        url: url.href,
      });
      diagnostics();
    },
    diagnostics,
    /** Full self-observation snapshot for the admin diagnostics endpoint. */
    diagnosticsSnapshot(): DiagnosticsSnapshot {
      return telemetry.snapshot(clock.now());
    },
    internalError(errorCode: string, startedAt: number): void {
      // Driver messages can contain SQL arguments or client input. Retain only controlled error codes.
      const error = {
        at: clock.now(),
        errorCode,
        durationMs: performance.now() - startedAt,
      };
      rememberError(error);
      write({ event: "internal_error", level: "error", ...error });
      diagnostics();
    },
    checkEvaluationFinished: ((result) => {
      ruleEvaluation("check", result);
    }) satisfies CheckEvaluationReport,
    alertEvaluationFinished: ((result) => {
      ruleEvaluation("alert", result);
    }) satisfies AlertEvaluationReport,
    probeEvaluationFinished: ((result) => {
      ruleEvaluation("probe", result);
    }) satisfies ProbeEvaluationReport,
    lensEvaluationFinished: ((result) => {
      ruleEvaluation("lens", result);
    }) satisfies LensEvaluationReport,
    policyEvaluationFinished: ((result) => {
      ruleEvaluation("policy", result);
    }) satisfies PolicyEvaluationReport,
    /** Records an ingest request once its L1 write settles. */
    ingestFinished(result: {
      readonly startedAt: number;
      readonly envelopes: number;
      readonly accepted: number;
      readonly errorCode?: string;
    }): void {
      telemetry.record({
        category: "ingest",
        key: "ingest",
        durationMs: performance.now() - result.startedAt,
        error: result.errorCode !== undefined,
      });
      telemetry.gauge(
        { category: "ingest", key: "ingest" },
        "envelopes",
        result.envelopes,
      );
      telemetry.increment(
        { category: "ingest", key: "ingest" },
        "accepted",
        result.accepted,
      );
    },
    /** Records a read-snapshot cache outcome. */
    snapshotCache,
    requestStarted(method: string) {
      const startedAt = performance.now();
      const requestId = ++sequence;
      activeRequests++;
      return (route: string, status: number, errorCode: string | null) => {
        activeRequests--;
        completedRequests++;
        const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
        write({
          event: "request",
          level,
          at: clock.now(),
          requestId,
          method,
          route,
          status,
          errorCode,
          durationMs: performance.now() - startedAt,
        });
      };
    },
  };
}

export type Observability = ReturnType<typeof createObservability>;
