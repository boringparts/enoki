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

export type CenterLogEvent =
  | (InternalError & {
      readonly event: "internal_error";
      readonly level: "error";
    })
  | {
      readonly event: "check_evaluation";
      readonly level: "info" | "error";
      readonly at: number;
      readonly errorCode: "check_evaluation_failed" | null;
      readonly durationMs: number;
    }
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

  return {
    clock,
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
    checkEvaluationFinished(
      this: void,
      startedAt: number,
      errorCode: "check_evaluation_failed" | null,
    ): void {
      const at = clock.now();
      const durationMs = performance.now() - startedAt;
      write({
        event: "check_evaluation",
        level: errorCode === null ? "info" : "error",
        at,
        errorCode,
        durationMs,
      });
      if (errorCode !== null) {
        rememberError({ at, durationMs, errorCode });
        diagnostics();
      }
    },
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
