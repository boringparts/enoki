<script setup lang="ts">
import {
  checkAvailabilityTier,
  recentCheckEvaluationLimit,
  type CheckCounts,
  type RecordedCheckEvaluation,
} from "@enoki/core";
import { X } from "@lucide/vue";
import {
  PopoverAnchor,
  PopoverArrow,
  PopoverClose,
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
  PopoverTrigger,
} from "reka-ui";
import { computed, onMounted, onUnmounted, ref } from "vue";

import { displayObservationTime } from "../state/observation-time.ts";
import BlockStateOverlay from "../ui/BlockStateOverlay.vue";
import { checkLabels } from "../views/node-indicator.ts";
import {
  availabilityToneClasses,
  formatCheckAvailability,
  resolveCheckUptimeSummary,
  type CheckRowItem,
} from "./check-row.ts";
import CheckInspector from "./CheckInspector.vue";

const { check } = defineProps<{ check: CheckRowItem }>();

const dotWidthPx = 6;
const dotGapPx = 2;
const dotsTrackStyle = {
  "--check-dot-width": `${dotWidthPx}px`,
  "--check-dot-gap": `${dotGapPx}px`,
};
const dotLayoutClass = "h-6 w-(--check-dot-width) shrink-0 rounded-xs";

const dotsTrackRef = ref<HTMLElement>();
const dotsGroupRef = ref<HTMLElement>();
const dotElements = new Map<string, HTMLButtonElement>();
const dotRefsVersion = ref(0);
const stripWidth = ref(0);
let resizeObserver: ResizeObserver | undefined;
let hoverCloseTimer: ReturnType<typeof setTimeout> | undefined;

function setDotRef(evaluationId: string, el: unknown): void {
  if (el instanceof HTMLButtonElement) {
    if (dotElements.get(evaluationId) !== el) {
      dotElements.set(evaluationId, el);
      dotRefsVersion.value++;
    }
  } else if (dotElements.delete(evaluationId)) {
    dotRefsVersion.value++;
  }
}

function cancelHoverClose(): void {
  if (hoverCloseTimer !== undefined) {
    clearTimeout(hoverCloseTimer);
    hoverCloseTimer = undefined;
  }
}

onMounted(() => {
  const track = dotsTrackRef.value;
  if (!track) return;
  const initialWidth = track.getBoundingClientRect().width;
  if (initialWidth > 0) stripWidth.value = initialWidth;
  if (typeof ResizeObserver === "undefined") return;
  resizeObserver = new ResizeObserver((entries) => {
    const width = entries[0]?.contentRect.width ?? 0;
    if (width > 0) stripWidth.value = width;
  });
  resizeObserver.observe(track);
});
onUnmounted(() => {
  resizeObserver?.disconnect();
  cancelHoverClose();
});

const summary = computed(() => resolveCheckUptimeSummary(check));
const recent = computed(
  () => check.recent ?? { evaluations: [], hasLegacyGap: false },
);
const availabilityText = computed(() =>
  formatCheckAvailability(summary.value.counts),
);
const availabilityClass = computed(
  () => availabilityToneClasses[checkAvailabilityTier(summary.value.counts)],
);
const orderedDays = computed(() => [...summary.value.days].reverse());

const maxVisibleCount = computed(() =>
  stripWidth.value > 0
    ? Math.max(
        1,
        Math.min(
          recentCheckEvaluationLimit,
          Math.floor((stripWidth.value + dotGapPx) / (dotWidthPx + dotGapPx)),
        ),
      )
    : recentCheckEvaluationLimit,
);
const visibleEvaluations = computed(() =>
  recent.value.evaluations.slice(-maxVisibleCount.value),
);
const isInsufficientStrip = computed(
  () =>
    visibleEvaluations.value.length === 0 &&
    (Boolean(recent.value.outOfRetention) ||
      recent.value.hasLegacyGap ||
      summary.value.status === "insufficient" ||
      check.status === "insufficient"),
);

const hoveredId = ref<string>();
const focusedId = ref<string>();
const pinnedId = ref<string>();

const activeEvaluation = computed(() => {
  const id = hoveredId.value ?? focusedId.value ?? pinnedId.value;
  return id === undefined
    ? undefined
    : visibleEvaluations.value.find((entry) => entry.evaluationId === id);
});

const activeDotElement = computed(() => {
  void dotRefsVersion.value;
  const id = activeEvaluation.value?.evaluationId;
  return id === undefined ? undefined : dotElements.get(id);
});

function enterDot(evaluationId: string): void {
  cancelHoverClose();
  hoveredId.value = evaluationId;
}

function scheduleHoverClose(expectedId?: string): void {
  cancelHoverClose();
  hoverCloseTimer = setTimeout(() => {
    hoverCloseTimer = undefined;
    if (expectedId === undefined || hoveredId.value === expectedId) {
      hoveredId.value = undefined;
    }
  }, 120);
}

function togglePin(evaluationId: string): void {
  cancelHoverClose();
  if (pinnedId.value === evaluationId) {
    pinnedId.value = undefined;
    if (hoveredId.value === evaluationId) hoveredId.value = undefined;
    if (focusedId.value === evaluationId) focusedId.value = undefined;
  } else {
    pinnedId.value = evaluationId;
  }
}

function clearActive(): void {
  cancelHoverClose();
  hoveredId.value = undefined;
  focusedId.value = undefined;
  pinnedId.value = undefined;
}

function handleEvaluationOutsideInteraction(event: Event): void {
  const target =
    event instanceof CustomEvent
      ? ((event.detail as { originalEvent?: Event } | undefined)?.originalEvent
          ?.target ?? event.target)
      : event.target;
  if (target instanceof Node && dotsGroupRef.value?.contains(target)) {
    event.preventDefault();
  }
}

function dayCellColor({ up, degraded, down, unknown }: CheckCounts): string {
  if (down > 0) return "bg-rose-700";
  if (degraded > 0) return "bg-amber-500";
  if (up > 0) return "bg-emerald-600";
  if (unknown > 0) return "bg-slate-400";
  return "bg-line";
}

function dotClass(outcome: RecordedCheckEvaluation["outcome"]): string {
  if (outcome.status === "failed") return "check-dot-failed";
  switch (outcome.verdict.state) {
    case "up":
      return "bg-emerald-600";
    case "degraded":
      return "bg-amber-500";
    case "down":
      return "bg-rose-700";
    case "unknown":
      return "bg-slate-400";
  }
}

function outcomeText(outcome: RecordedCheckEvaluation["outcome"]): string {
  return outcome.status === "failed"
    ? "执行失败"
    : checkLabels[outcome.verdict.state];
}

function outcomePillClass(outcome: RecordedCheckEvaluation["outcome"]): string {
  if (outcome.status === "failed") {
    return "border-purple-300 bg-purple-100 text-purple-900";
  }
  switch (outcome.verdict.state) {
    case "up":
      return "border-emerald-200 bg-emerald-50 text-emerald-800";
    case "degraded":
      return "border-amber-200 bg-amber-50 text-amber-800";
    case "down":
      return "border-rose-200 bg-rose-50 text-rose-800";
    case "unknown":
      return "border-line bg-paper text-muted";
  }
}

function dotLabel(evaluation: RecordedCheckEvaluation): string {
  return `${displayObservationTime(evaluation.observedAt)} · ${outcomeText(evaluation.outcome)}`;
}

function utcDayLabel(from: number): string {
  return new Date(from).toISOString().slice(0, 10);
}
</script>

<template>
  <li class="py-3 text-sm" @keydown.escape="clearActive">
    <div class="flex flex-col gap-2">
      <div class="flex min-w-0 items-baseline gap-2.5">
        <PopoverRoot>
          <PopoverTrigger as-child>
            <button
              type="button"
              class="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-semibold tabular-nums outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-action"
              :class="availabilityClass"
              :aria-label="`90 天通过率 ${availabilityText}`"
            >
              {{ availabilityText }}
            </button>
          </PopoverTrigger>
          <PopoverPortal>
            <PopoverContent
              role="presentation"
              side="bottom"
              align="start"
              :side-offset="6"
              class="z-30 outline-none"
            >
              <div
                role="dialog"
                :aria-label="`${check.name} 90 天统计`"
                class="w-[min(25rem,calc(100vw-1.5rem))] rounded-xl border border-line bg-panel p-4 text-sm shadow-xl shadow-action/15 outline-none"
              >
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0 space-y-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span
                        class="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-semibold tabular-nums"
                        :class="availabilityClass"
                      >
                        {{ availabilityText }}
                      </span>
                      <h3 class="font-semibold wrap-anywhere">
                        {{ check.name }}
                      </h3>
                    </div>
                    <p class="text-xs text-muted tabular-nums">
                      统计周期（UTC）：{{
                        displayObservationTime(summary.from)
                      }}
                      —
                      {{ displayObservationTime(summary.to) }}
                    </p>
                  </div>
                  <PopoverClose
                    aria-label="关闭"
                    title="关闭"
                    class="icon-button size-8"
                  >
                    <X :size="16" />
                  </PopoverClose>
                </div>
                <p class="mt-3 text-xs text-ink tabular-nums">
                  通过 {{ summary.counts.up }} · 降级
                  {{ summary.counts.degraded }} · 故障
                  {{ summary.counts.down }} · 未知 {{ summary.counts.unknown }}
                </p>
                <p class="mt-1 text-xs text-muted">
                  通过率仅以通过、降级和故障为分母，未知与执行失败不计入分母。
                </p>
                <div
                  v-if="summary.gaps.length || recent.hasLegacyGap"
                  class="mt-2 space-y-1 rounded-md border border-line bg-paper px-2.5 py-2 text-xs text-muted"
                >
                  <p v-if="summary.gaps.length">
                    {{
                      summary.status === "insufficient"
                        ? "数据不足"
                        : "部分覆盖"
                    }}：
                    <span
                      v-for="(gap, idx) in summary.gaps"
                      :key="`${gap.from}-${gap.to}`"
                      class="tabular-nums"
                      >{{ idx > 0 ? "；" : ""
                      }}{{ displayObservationTime(gap.from) }} —
                      {{ displayObservationTime(gap.to) }}</span
                    >
                  </p>
                  <p v-if="recent.hasLegacyGap">
                    早期小时汇总仅保留各状态次数，缺少逐次求值记录。
                  </p>
                </div>
                <div
                  v-if="summary.days.length"
                  class="mt-3 grid grid-cols-90 gap-px"
                  aria-hidden="true"
                >
                  <span
                    v-for="{ from, counts } in summary.days"
                    :key="from"
                    class="h-2.5 rounded-xs"
                    :class="dayCellColor(counts)"
                  />
                </div>
                <div
                  v-if="orderedDays.length"
                  class="mt-3 max-h-52 overflow-y-auto rounded-md border border-line"
                >
                  <table class="w-full border-collapse text-left text-xs">
                    <thead
                      class="sticky top-0 border-b border-line bg-paper text-muted"
                    >
                      <tr>
                        <th scope="col" class="px-2.5 py-1.5 font-medium">
                          UTC 日期
                        </th>
                        <th
                          scope="col"
                          class="px-2 py-1.5 text-right font-medium"
                        >
                          通过
                        </th>
                        <th
                          scope="col"
                          class="px-2 py-1.5 text-right font-medium"
                        >
                          降级
                        </th>
                        <th
                          scope="col"
                          class="px-2 py-1.5 text-right font-medium"
                        >
                          故障
                        </th>
                        <th
                          scope="col"
                          class="px-2 py-1.5 text-right font-medium"
                        >
                          未知
                        </th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-line tabular-nums">
                      <tr v-for="day in orderedDays" :key="day.from">
                        <td class="px-2.5 py-1 font-mono">
                          {{ utcDayLabel(day.from) }}
                        </td>
                        <td class="px-2 py-1 text-right">
                          {{ day.counts.up }}
                        </td>
                        <td class="px-2 py-1 text-right">
                          {{ day.counts.degraded }}
                        </td>
                        <td class="px-2 py-1 text-right">
                          {{ day.counts.down }}
                        </td>
                        <td class="px-2 py-1 text-right">
                          {{ day.counts.unknown }}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </PopoverContent>
          </PopoverPortal>
        </PopoverRoot>
        <CheckInspector
          :check-id="check.checkId"
          :name="check.name"
          :revision-id="check.revisionId"
        />
      </div>

      <div class="w-full min-w-0">
        <div
          ref="dotsTrackRef"
          class="flex w-full items-center justify-start"
          :style="dotsTrackStyle"
        >
          <span
            v-if="!isInsufficientStrip && visibleEvaluations.length === 0"
            class="text-xs text-muted"
          >
            暂无求值记录
          </span>
          <PopoverRoot
            v-else
            :open="
              activeEvaluation !== undefined && activeDotElement !== undefined
            "
            :modal="false"
            @update:open="
              (open) => {
                if (!open) clearActive();
              }
            "
          >
            <PopoverAnchor
              as-child
              v-bind="
                activeDotElement === undefined
                  ? {}
                  : { reference: activeDotElement }
              "
            >
              <div
                ref="dotsGroupRef"
                :role="isInsufficientStrip ? undefined : 'group'"
                :aria-label="isInsufficientStrip ? undefined : '近期求值记录'"
                class="relative flex items-center gap-(--check-dot-gap)"
                :class="{ 'overflow-hidden rounded-sm': isInsufficientStrip }"
              >
                <template v-if="isInsufficientStrip">
                  <span
                    v-for="slot in maxVisibleCount"
                    :key="slot"
                    aria-hidden="true"
                    data-check-underlay-slot
                    class="bg-line/70"
                    :class="dotLayoutClass"
                  />
                  <BlockStateOverlay tone="insufficient" compact>
                    数据不足
                  </BlockStateOverlay>
                </template>
                <button
                  v-for="evaluation in visibleEvaluations"
                  v-else
                  :key="evaluation.evaluationId"
                  :ref="(el) => setDotRef(evaluation.evaluationId, el)"
                  type="button"
                  class="cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-1"
                  :class="[
                    dotLayoutClass,
                    dotClass(evaluation.outcome),
                    activeEvaluation?.evaluationId === evaluation.evaluationId
                      ? 'ring-2 ring-ink ring-offset-1'
                      : '',
                  ]"
                  :aria-label="dotLabel(evaluation)"
                  :aria-pressed="pinnedId === evaluation.evaluationId"
                  @pointerenter="
                    (event: PointerEvent) => {
                      if (event.pointerType !== 'touch')
                        enterDot(evaluation.evaluationId);
                    }
                  "
                  @pointerleave="
                    (event: PointerEvent) => {
                      if (event.pointerType !== 'touch')
                        scheduleHoverClose(evaluation.evaluationId);
                    }
                  "
                  @focus="
                    focusedId = evaluation.evaluationId;
                    if (hoveredId !== evaluation.evaluationId)
                      hoveredId = undefined;
                  "
                  @blur="
                    if (focusedId === evaluation.evaluationId)
                      focusedId = undefined;
                  "
                  @click="togglePin(evaluation.evaluationId)"
                />
              </div>
            </PopoverAnchor>
            <PopoverPortal>
              <PopoverContent
                v-if="activeEvaluation"
                role="presentation"
                side="top"
                align="center"
                :side-offset="8"
                :collision-padding="12"
                class="z-30 outline-none"
                @open-auto-focus.prevent
                @close-auto-focus.prevent
                @interact-outside="handleEvaluationOutsideInteraction"
                @escape-key-down="clearActive"
                @pointerenter="
                  (event: PointerEvent) => {
                    if (event.pointerType !== 'touch') cancelHoverClose();
                  }
                "
                @pointerleave="
                  (event: PointerEvent) => {
                    if (event.pointerType !== 'touch') scheduleHoverClose();
                  }
                "
              >
                <div
                  role="region"
                  :aria-label="`${check.name} 求值详情`"
                  class="w-[min(22rem,calc(100vw-1.5rem))] rounded-xl border border-line bg-panel p-3 text-xs shadow-xl shadow-action/15"
                >
                  <div class="flex items-start justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-2">
                      <span
                        class="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-semibold"
                        :class="outcomePillClass(activeEvaluation.outcome)"
                      >
                        <span
                          v-if="activeEvaluation.outcome.status === 'failed'"
                          class="check-dot-failed size-2.5 rounded-xs"
                          aria-hidden="true"
                        />
                        {{ outcomeText(activeEvaluation.outcome) }}
                      </span>
                      <time
                        :datetime="
                          new Date(activeEvaluation.observedAt).toISOString()
                        "
                        class="font-mono tabular-nums text-muted"
                      >
                        {{
                          displayObservationTime(activeEvaluation.observedAt)
                        }}
                      </time>
                    </div>
                    <button
                      v-if="pinnedId === activeEvaluation.evaluationId"
                      type="button"
                      aria-label="收起求值详情"
                      title="关闭"
                      class="inline-grid size-7 shrink-0 cursor-pointer place-items-center rounded-md border border-line text-muted outline-none hover:border-ink/40 hover:bg-paper hover:text-ink focus-visible:ring-2 focus-visible:ring-action"
                      @click="clearActive"
                    >
                      <X :size="14" />
                    </button>
                  </div>
                  <p
                    v-if="activeEvaluation.outcome.status === 'evaluated'"
                    class="mt-1.5 text-sm text-ink wrap-anywhere"
                  >
                    {{
                      activeEvaluation.outcome.verdict.detail || "无补充输出"
                    }}
                  </p>
                  <div v-else class="mt-1.5 space-y-1">
                    <p class="text-sm text-purple-950 wrap-anywhere">
                      {{ activeEvaluation.outcome.error }}
                    </p>
                    <p
                      v-if="activeEvaluation.outcome.lastConfirmed"
                      class="text-xs text-muted wrap-anywhere"
                    >
                      上次确认：{{
                        checkLabels[
                          activeEvaluation.outcome.lastConfirmed.verdict.state
                        ]
                      }}
                      ·
                      {{
                        displayObservationTime(
                          activeEvaluation.outcome.lastConfirmed.confirmedAt,
                        )
                      }}<template
                        v-if="
                          activeEvaluation.outcome.lastConfirmed.verdict.detail
                        "
                      >
                        ·
                        {{
                          activeEvaluation.outcome.lastConfirmed.verdict.detail
                        }}</template
                      >
                    </p>
                  </div>
                </div>
                <PopoverArrow
                  :width="10"
                  :height="5"
                  class="fill-panel [filter:drop-shadow(0_1px_0_var(--color-line))]"
                />
              </PopoverContent>
            </PopoverPortal>
          </PopoverRoot>
        </div>
        <p v-if="recent.hasLegacyGap" class="mt-1 text-xs text-muted">
          {{
            visibleEvaluations.length > 0
              ? "更早区间为早期汇总，缺少逐次记录"
              : "早期汇总缺少逐次记录"
          }}
        </p>
      </div>
    </div>
  </li>
</template>
