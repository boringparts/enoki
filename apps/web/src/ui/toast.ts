import { readonly, shallowRef, type Ref } from "vue";

export type ToastKind = "persistent" | "transient";

export interface ToastInput {
  /** Stable fault-source key used to deduplicate and update notifications in place. */
  sourceKey: string;
  /** Persistent toasts stay open until cleared; transient toasts auto-dismiss after `durationMs`. */
  kind: ToastKind;
  title: string;
  message?: string | undefined;
  /** Settled observation timestamp (UTC ms) currently displayed on screen. */
  settledAt?: number | undefined;
  retryLabel?: string | undefined;
  onRetry?: (() => void) | undefined;
  /** Auto-dismiss delay in milliseconds for transient toasts (defaults to 5000). */
  durationMs?: number | undefined;
}

export interface ToastRecord {
  readonly sourceKey: string;
  readonly kind: ToastKind;
  readonly title: string;
  readonly message: string | undefined;
  readonly settledAt: number | undefined;
  readonly retryLabel: string;
  readonly onRetry: (() => void) | undefined;
  readonly occurrences: number;
  readonly updatedAt: number;
}

type StoredToast = ToastRecord & {
  token: number;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const defaultTransientDurationMs = 5_000;
// Keep internal lookup in a plain Map so calling upsertToast/dismissToast inside a Vue watchEffect
// never tracks reactive reads and triggers recursive updates.
const rawStore = new Map<string, StoredToast>();
const snapshot = shallowRef<readonly ToastRecord[]>([]);
let toastSequence = 0;

function publishSnapshot(): void {
  snapshot.value = Array.from(
    rawStore.values(),
    ({ token: _token, timer: _timer, ...record }) => record,
  );
}

function clearTimer(entry: StoredToast | undefined): void {
  if (entry?.timer !== undefined) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
}

/**
 * Inserts or updates a deduplicated notification keyed by `sourceKey`.
 * Repeated failures against the same source update the existing toast in place
 * without stacking, and transient toasts reset their auto-dismiss timer on update.
 */
export function upsertToast(input: ToastInput): void {
  const existing = rawStore.get(input.sourceKey);
  clearTimer(existing);

  const token = ++toastSequence;
  const next: StoredToast = {
    sourceKey: input.sourceKey,
    kind: input.kind,
    title: input.title,
    message: input.message,
    settledAt: input.settledAt,
    retryLabel: input.retryLabel ?? "重试",
    onRetry: input.onRetry,
    occurrences: existing ? existing.occurrences + 1 : 1,
    updatedAt: Date.now(),
    token,
    timer: undefined,
  };

  if (input.kind === "transient") {
    const duration = input.durationMs ?? defaultTransientDurationMs;
    if (Number.isFinite(duration) && duration > 0) {
      next.timer = setTimeout(() => {
        if (rawStore.get(input.sourceKey)?.token === token) {
          rawStore.delete(input.sourceKey);
          publishSnapshot();
        }
      }, duration);
    }
  }

  rawStore.set(input.sourceKey, next);
  publishSnapshot();
}

/** Dismisses the notification associated with `sourceKey`, if present. */
export function dismissToast(sourceKey: string): void {
  const existing = rawStore.get(sourceKey);
  if (existing === undefined) return;
  clearTimer(existing);
  rawStore.delete(sourceKey);
  publishSnapshot();
}

/** Clears all active notifications and cancels pending timers. */
export function clearToasts(): void {
  if (rawStore.size === 0) return;
  for (const entry of rawStore.values()) {
    clearTimer(entry);
  }
  rawStore.clear();
  publishSnapshot();
}

/** Returns a reactive list of active deduplicated toast notifications. */
export function useToasts(): { toasts: Readonly<Ref<readonly ToastRecord[]>> } {
  return { toasts: readonly(snapshot) };
}
