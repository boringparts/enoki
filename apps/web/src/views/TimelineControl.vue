<script setup lang="ts">
import { Clock3, FastForward, X } from "@lucide/vue";
import {
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  PaginationNext,
  PaginationPrev,
  PaginationRoot,
} from "reka-ui";
import { computed, ref, shallowRef, useId, useTemplateRef, watch } from "vue";
import { RouterLink } from "vue-router";

import { readTimeline } from "../state/api.ts";
import {
  formatLocalDateTimeInput,
  formatLocalTimestamp,
  parseLocalDateTimeInput,
} from "../state/local-time.ts";
import { useObservationTime } from "../state/observation-time.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import DisconnectionSnapshot from "../ui/DisconnectionSnapshot.vue";
import IconTooltip from "../ui/IconTooltip.vue";
import TimelineSkeleton from "../ui/skeletons/TimelineSkeleton.vue";
import { alertStateLabels } from "./node-indicator.ts";

const causeLabels = {
  realityChange: "现实变化",
  standardChange: "告警修订",
  both: "现实与告警均变化",
};
const pageSize = 20;
const pageButtonClass =
  "h-9 rounded-md px-2 text-sm outline-none enabled:hover:bg-paper focus-visible:ring-2 focus-visible:ring-action/50 disabled:text-muted/60";
const open = ref(false);
const selection = ref("");
const invalidSelection = ref(false);
const selectionErrorId = useId();
const position = shallowRef<{ at: number; cursors: string[] }>();
const page = computed(() => (position.value?.cursors.length ?? 0) + 1);
const eventScroll = useTemplateRef<HTMLDivElement>("eventScroll");
const { at, changeObservationTime, replayLink } = useObservationTime();
const timelineQuery = useScreenQuery(
  () =>
    open.value
      ? { at: position.value?.at, cursor: position.value?.cursors.at(-1) }
      : undefined,
  (query, _screenAt, signal) =>
    readTimeline({ ...query, limit: pageSize }, signal),
  {
    sourceKey: "dialog:timeline",
    refreshOnObservationTimeChange: false,
    refreshToastAt: (): number | undefined => timelineQuery.data.value?.at,
  },
);
const data = timelineQuery.data;
// Reka uses a numeric total to bound Next. The cursor exposes one more page at a time.
const reachableItems = computed(
  () =>
    (page.value + (data.value?.nextCursor === undefined ? 0 : 1)) * pageSize,
);

function changePage(next: number): void {
  if (next === 1) {
    position.value = undefined;
  } else if (next < page.value && position.value !== undefined) {
    position.value = {
      at: position.value.at,
      cursors: position.value.cursors.slice(0, next - 1),
    };
  } else if (data.value?.nextCursor !== undefined) {
    position.value = {
      at: position.value?.at ?? data.value.at,
      cursors: [...(position.value?.cursors ?? []), data.value.nextCursor],
    };
  }
  eventScroll.value?.scrollTo({ top: 0 });
}

function showLatestPage(): void {
  if (page.value === 1) timelineQuery.reload();
  changePage(1);
}

watch(
  [open, at, () => data.value?.at],
  ([isOpen, routeAt, dataAt], [wasOpen, prevRouteAt]) => {
    const candidate = routeAt ?? dataAt;
    const justOpened = isOpen && !wasOpen;
    const routeChanged = routeAt !== prevRouteAt;
    if (justOpened || routeChanged) {
      selection.value =
        candidate === undefined ? "" : formatLocalDateTimeInput(candidate);
    } else if (candidate !== undefined && selection.value === "") {
      // A timeline response can seed the input without discarding an edited value.
      selection.value = formatLocalDateTimeInput(candidate);
    }
  },
  { immediate: true },
);

async function show(time?: number): Promise<void> {
  await changeObservationTime(time);
  open.value = false;
}

function apply(): void {
  const time = parseLocalDateTimeInput(selection.value);
  invalidSelection.value = time === undefined;
  if (time !== undefined) void show(time);
}

watch([open, selection], () => {
  invalidSelection.value = false;
});
</script>

<template>
  <DialogRoot v-model:open="open">
    <IconTooltip :label="at === undefined ? '时间线' : '观察时刻'">
      <DialogTrigger
        aria-label="时间线"
        :aria-describedby="at === undefined ? undefined : 'observation-time'"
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
          {{ formatLocalTimestamp(at) }}
        </time>
      </DialogTrigger>
    </IconTooltip>
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-10 bg-action/20 backdrop-blur-sm" />
      <DialogContent
        :aria-describedby="undefined"
        class="fixed inset-y-0 right-0 z-20 flex w-full max-w-lg flex-col border-l border-line bg-panel p-5 shadow-xl shadow-action/15 outline-none sm:p-7"
      >
        <div class="flex shrink-0 items-center justify-between gap-4">
          <DialogTitle class="text-xl font-semibold tracking-tight"
            >观察时间线</DialogTitle
          >
          <IconTooltip label="关闭">
            <DialogClose aria-label="关闭" class="icon-button">
              <X :size="18" />
            </DialogClose>
          </IconTooltip>
        </div>
        <form
          class="mt-5 flex shrink-0 flex-wrap items-end gap-2 border-b border-line pb-5"
          @submit.prevent="apply"
        >
          <label class="grid grow gap-1.5 text-sm text-muted">
            观察时刻
            <input
              v-model="selection"
              type="datetime-local"
              step="0.001"
              required
              :aria-invalid="invalidSelection ? 'true' : undefined"
              :aria-describedby="
                invalidSelection ? selectionErrorId : undefined
              "
              class="min-w-0 rounded-md border border-line bg-paper px-2 py-1.5 text-ink outline-none focus:border-action"
            />
          </label>
          <button
            type="submit"
            class="h-10 rounded-lg bg-action px-3 text-sm font-semibold text-on-action outline-none hover:bg-ink focus-visible:ring-2 focus-visible:ring-action/50"
          >
            应用
          </button>
          <IconTooltip v-if="at !== undefined" label="返回实时">
            <button
              type="button"
              aria-label="返回实时"
              class="icon-button"
              @click="show()"
            >
              <FastForward :size="18" />
            </button>
          </IconTooltip>
          <p
            v-if="invalidSelection"
            :id="selectionErrorId"
            role="alert"
            class="basis-full text-sm text-red-800"
          >
            请输入有效的观察时刻。
          </p>
        </form>
        <PaginationRoot
          :page="page"
          :items-per-page="pageSize"
          :total="reachableItems"
          aria-label="事件分页"
          class="flex shrink-0 flex-wrap items-center gap-1 border-b border-line py-2"
          @update:page="changePage"
        >
          <PaginationPrev aria-label="上一页" :class="pageButtonClass">
            上一页
          </PaginationPrev>
          <span
            aria-live="polite"
            aria-current="page"
            class="px-1 text-sm whitespace-nowrap text-muted tabular-nums"
          >
            第 {{ page }} 页
          </span>
          <PaginationNext aria-label="下一页" :class="pageButtonClass">
            下一页
          </PaginationNext>
          <button
            type="button"
            :class="pageButtonClass"
            class="ml-auto font-medium"
            @click="showLatestPage"
          >
            最新一页
          </button>
        </PaginationRoot>
        <div
          ref="eventScroll"
          class="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain bg-panel contain-content"
        >
          <AsyncRegion
            :state="timelineQuery"
            size="panel"
            :empty-title="
              data?.events.length === 0 ? '这个时段暂无事件。' : undefined
            "
          >
            <template #skeleton>
              <TimelineSkeleton />
            </template>
            <ol class="divide-y divide-line">
              <li
                v-for="event in data?.events"
                :key="event.eventRef"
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
                    {{ formatLocalTimestamp(event.observedAt) }}
                  </time>
                  <template v-if="event.kind === 'attributeRevision'">
                    <span
                      class="mt-1 block text-sm font-medium wrap-anywhere"
                      >{{ event.key }}</span
                    >
                    <span class="block text-sm wrap-anywhere">
                      <template
                        v-if="event.revision.previousValue !== undefined"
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
                      >{{ event.observerId }}，{{
                        formatLocalTimestamp(event.startedAt)
                      }}
                      起</span
                    >
                  </template>
                  <template
                    v-else-if="
                      event.kind === 'transitionEvent' && 'alertKey' in event
                    "
                  >
                    <span
                      class="mt-1 block text-sm font-medium wrap-anywhere"
                      >{{ event.title }}</span
                    >
                    <span class="block text-sm"
                      >{{ alertStateLabels[event.fromState] }} →
                      {{ alertStateLabels[event.toState] }}（{{
                        causeLabels[event.cause]
                      }}）</span
                    >
                    <span
                      v-if="event.suppressedReason"
                      class="mt-1 inline-block rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800"
                      >通知已抑制：{{ event.suppressedReason }}</span
                    >
                  </template>
                  <template v-else-if="event.kind === 'caseArchived'">
                    <span class="mt-1 block text-sm font-medium wrap-anywhere"
                      >{{ event.title }}（已归档）</span
                    >
                    <span class="block text-sm wrap-anywhere">{{
                      event.verdict
                    }}</span>
                  </template>
                  <template v-else-if="event.kind === 'nodeRetired'">
                    <span class="mt-1 block text-sm font-medium wrap-anywhere"
                      >{{ event.title }}（已退役）</span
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
                  >打开节点详情</RouterLink
                >
                <DisconnectionSnapshot
                  v-if="event.kind === 'disconnectionRecord'"
                  :event-ref="event.eventRef"
                  :at="data?.at"
                  :snapshot-summary="event.snapshotSummary"
                />
              </li>
            </ol>
          </AsyncRegion>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
