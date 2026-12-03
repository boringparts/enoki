<script setup lang="ts">
import type { TimelineEvent } from "@enoki/core";
import { Clock3, FastForward, X } from "@lucide/vue";
import {
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from "reka-ui";
import { ref, watch } from "vue";
import { RouterLink } from "vue-router";

import { readTimeline } from "./api.ts";
import { checkLabels } from "./node-indicator.ts";
import {
  dateTimeInput,
  displayObservationTime,
  parseDateTimeInput,
  useObservationTime,
} from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useScreenQuery } from "./use-surface.ts";

const causeLabels = {
  realityChange: "现实变化",
  standardChange: "检查修订",
  both: "现实与检查均变化",
};
const open = ref(false);
const selection = ref("");
const { at, changeObservationTime, replayLink } = useObservationTime();
const { data, loading, failed, lastSuccessAt, reload } = useScreenQuery(
  () => open.value || undefined,
  (_open, at, signal) => readTimeline(at, signal),
);

function eventKey(event: TimelineEvent, index: number): string {
  switch (event.kind) {
    case "transitionEvent":
      return `transition:${event.eventId}`;
    case "attributeRevision":
      return `attr:${event.nodeId}:${event.key}:${event.observedAt}:${index}`;
    case "disconnectionRecord":
      return `disconnect:${event.observerId}:${event.startedAt}:${event.recoveredAt}`;
    case "caseArchived":
      return `case:${event.caseId}:${event.observedAt}`;
    case "nodeRetired":
      return `retired:${event.nodeId}:${event.observedAt}`;
  }
}

watch(
  [open, at, () => data.value?.at],
  ([isOpen, routeAt, dataAt], [wasOpen, prevRouteAt, prevDataAt]) => {
    const candidate = routeAt ?? dataAt;
    if (candidate === undefined) return;
    const justOpened = isOpen && !wasOpen;
    const routeChanged = routeAt !== prevRouteAt;
    const initialLoad = dataAt !== undefined && prevDataAt === undefined;
    if (justOpened || routeChanged || initialLoad || selection.value === "") {
      selection.value = dateTimeInput(candidate);
    }
  },
  { immediate: true },
);

async function show(time?: number): Promise<void> {
  await changeObservationTime(time);
  open.value = false;
}

function apply(): void {
  const time = parseDateTimeInput(selection.value);
  if (time !== undefined) void show(time);
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogTrigger
      aria-label="时间线"
      :aria-describedby="at === undefined ? undefined : 'observation-time'"
      :title="at === undefined ? '时间线' : '观察时刻（UTC）'"
      class="icon-button"
      :class="{
        'flex w-auto items-center gap-1.5 bg-paper px-2': at !== undefined,
      }"
    >
      <Clock3 :size="18" />
      <time
        v-if="at !== undefined"
        id="observation-time"
        :datetime="new Date(at).toISOString()"
        class="text-xs font-medium whitespace-nowrap tabular-nums"
      >
        {{ displayObservationTime(at) }}
      </time>
    </DialogTrigger>
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-10 bg-action/20 backdrop-blur-sm" />
      <DialogContent
        :aria-describedby="undefined"
        class="fixed inset-y-0 right-0 z-20 w-full max-w-lg overflow-y-auto border-l border-line bg-panel p-5 shadow-xl shadow-action/15 outline-none sm:p-7"
      >
        <div class="flex items-center justify-between gap-4">
          <DialogTitle class="text-xl font-semibold tracking-tight"
            >观察时间线</DialogTitle
          >
          <DialogClose aria-label="关闭" title="关闭" class="icon-button">
            <X :size="18" />
          </DialogClose>
        </div>
        <form
          class="mt-5 flex flex-wrap items-end gap-2 border-b border-line pb-5"
          @submit.prevent="apply"
        >
          <label class="grid grow gap-1.5 text-sm text-muted">
            观察时刻（UTC）
            <input
              v-model="selection"
              type="datetime-local"
              step="0.001"
              required
              class="min-w-0 rounded-md border border-line bg-paper px-2 py-1.5 text-ink outline-none focus:border-action"
            />
          </label>
          <button
            type="submit"
            class="h-10 rounded-lg bg-action px-3 text-sm font-semibold text-white outline-none hover:bg-ink focus-visible:ring-2 focus-visible:ring-action/50"
          >
            应用
          </button>
          <button
            v-if="at !== undefined"
            type="button"
            aria-label="返回实时"
            title="返回实时"
            class="icon-button"
            @click="show()"
          >
            <FastForward :size="18" />
          </button>
        </form>
        <SurfaceStatus
          :failed="failed"
          :loading="loading || data === undefined"
          :last-success-at="lastSuccessAt"
          @retry="reload"
        >
          <p v-if="data?.events.length === 0" class="py-6 text-sm text-muted">
            这个时段暂无事件。
          </p>
          <ol v-else class="divide-y divide-line">
            <li
              v-for="(event, index) in data?.events"
              :key="eventKey(event, index)"
              class="py-4"
            >
              <button
                type="button"
                class="block w-full rounded-md text-left outline-none hover:text-action focus-visible:ring-2 focus-visible:ring-action/50"
                @click="show(event.observedAt)"
              >
                <time
                  :datetime="new Date(event.observedAt).toISOString()"
                  class="text-xs tabular-nums text-muted"
                >
                  {{ displayObservationTime(event.observedAt) }}
                </time>
                <template v-if="event.kind === 'attributeRevision'">
                  <span class="mt-1 block text-sm font-medium wrap-anywhere">{{
                    event.key
                  }}</span>
                  <span class="block text-sm wrap-anywhere">
                    <template v-if="event.revision.previousValue !== undefined"
                      >{{
                        event.revision.previousValue === null
                          ? "空"
                          : event.revision.previousValue
                      }}
                      →
                    </template>
                    {{
                      event.revision.value === null
                        ? "空"
                        : event.revision.value
                    }}
                  </span>
                </template>
                <template v-else-if="event.kind === 'disconnectionRecord'">
                  <span class="mt-1 block text-sm font-medium">断联恢复</span>
                  <span class="block text-sm wrap-anywhere"
                    >{{ event.observerId }} ·
                    {{ displayObservationTime(event.startedAt) }} 起</span
                  >
                </template>
                <template v-else-if="event.kind === 'transitionEvent'">
                  <span class="mt-1 block text-sm font-medium wrap-anywhere">{{
                    event.name
                  }}</span>
                  <span class="block text-sm"
                    >{{ checkLabels[event.before.state] }} →
                    {{ checkLabels[event.after.state] }} ·
                    {{ causeLabels[event.transitionCause] }}</span
                  >
                </template>
                <template v-else-if="event.kind === 'caseArchived'">
                  <span class="mt-1 block text-sm font-medium wrap-anywhere"
                    >{{ event.title }} · 已归档</span
                  >
                  <span class="block text-sm wrap-anywhere">{{
                    event.verdict
                  }}</span>
                </template>
                <template v-else-if="event.kind === 'nodeRetired'">
                  <span class="mt-1 block text-sm font-medium wrap-anywhere"
                    >{{ event.title }} · 已退役</span
                  >
                </template>
              </button>
              <RouterLink
                v-if="event.kind === 'nodeRetired'"
                :to="
                  replayLink({
                    path: `/nodes/${encodeURIComponent(event.nodeId)}`,
                  })
                "
                class="mt-2 inline-block text-sm font-medium text-action hover:underline"
                @click="open = false"
                >打开白板</RouterLink
              >
              <details
                v-if="event.kind === 'disconnectionRecord'"
                class="mt-2 text-sm text-muted"
              >
                <summary class="cursor-pointer">冻存快照</summary>
                <pre
                  class="mt-2 overflow-x-auto rounded-md border border-line bg-paper p-3 text-xs text-ink"
                  >{{ JSON.stringify(event.frozenSnapshot, null, 2) }}</pre>
              </details>
            </li>
          </ol>
        </SurfaceStatus>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
