<script setup lang="ts">
import type { CheckLink } from "@enoki/core";
import { Check, ChevronDown, X } from "@lucide/vue";
import {
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectViewport,
  ToggleGroupItem,
  ToggleGroupRoot,
} from "reka-ui";
import { computed, ref, watch } from "vue";

import { readCheckHistory } from "../state/api.ts";
import { displayObservationTime } from "../state/observation-time.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import IconTooltip from "../ui/IconTooltip.vue";
import CodeInspectorSkeleton from "../ui/skeletons/CodeInspectorSkeleton.vue";
import { checkLabels } from "../views/node-indicator.ts";

const { checkId, name, revisionId, outcome, hideTrigger } = defineProps<{
  checkId: string;
  name: string;
  revisionId?: number | undefined;
  /**
   * The check's outcome at the selected observation time. Callers that already
   * hold it show the current verdict or execution failure under the title so
   * touch users can read the reason without hovering.
   */
  outcome?: CheckLink | undefined;
  /** Hide the built-in name trigger when the caller opens the dialog itself. */
  hideTrigger?: boolean | undefined;
}>();
const open = defineModel<boolean>("open", { default: false });
const mode = ref<"source" | "diff">("source");
const selected = ref<number>();
const historyQuery = useScreenQuery(
  () => (open.value ? checkId : undefined),
  readCheckHistory,
);
const data = historyQuery.data;
watch(open, (isOpen) => {
  if (!isOpen) {
    selected.value = undefined;
    mode.value = "source";
  }
});
watch(data, (history) => {
  if (!history?.revisions.length) {
    selected.value = undefined;
    return;
  }
  if (!history.revisions.some(({ revisionId: id }) => id === selected.value)) {
    selected.value =
      revisionId !== undefined &&
      history.revisions.some(({ revisionId: id }) => id === revisionId)
        ? revisionId
        : history.revisions[0]!.revisionId;
    mode.value = "source";
  }
});
function selectRevision(value: unknown): void {
  if (typeof value !== "number") return;
  selected.value = value;
  mode.value = "source";
}

function selectView(value: unknown): void {
  // A single toggle group clears its value when the active item is pressed again.
  if (value === "source" || value === "diff") mode.value = value;
}

const index = computed(
  () =>
    data.value?.revisions.findIndex(
      ({ revisionId }) => revisionId === selected.value,
    ) ?? -1,
);
const revision = computed(() => data.value?.revisions[index.value]);
const previous = computed(() => data.value?.revisions[index.value + 1]);

const outcomeLabel = computed(() => {
  if (outcome === undefined) return "";
  if (outcome.status === "failed") return "检查执行失败";
  if (outcome.status === "insufficient") return "数据不足";
  return checkLabels[outcome.verdict.state];
});
const outcomeTone = computed(() => {
  if (outcome === undefined) return "";
  if (outcome.status === "failed")
    return "border-purple-300 bg-purple-100 text-purple-900";
  if (outcome.status === "insufficient")
    return "border-line bg-paper text-muted";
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
});
const evaluatedDetail = computed(() =>
  outcome?.status === "evaluated" ? outcome.verdict.detail : undefined,
);
const failure = computed(() =>
  outcome?.status === "failed" ? outcome : undefined,
);
const insufficient = computed(() =>
  outcome?.status === "insufficient" ? outcome : undefined,
);

const difference = computed(() => {
  const before = previous.value?.source.split("\n") ?? [];
  const after = revision.value?.source.split("\n") ?? [];
  let start = 0;
  while (
    start < before.length &&
    start < after.length &&
    before[start] === after[start]
  )
    start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - end - 1] === after[after.length - end - 1]
  )
    end++;
  return [
    ...after
      .slice(0, start)
      .map((line) => ({ line: `  ${line}`, kind: "context" })),
    ...before
      .slice(start, before.length - end)
      .map((line) => ({ line: `- ${line}`, kind: "removed" })),
    ...after
      .slice(start, after.length - end)
      .map((line) => ({ line: `+ ${line}`, kind: "added" })),
    ...after
      .slice(after.length - end)
      .map((line) => ({ line: `  ${line}`, kind: "context" })),
  ];
});
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogTrigger
      v-if="!hideTrigger"
      class="min-w-0 text-left font-medium wrap-anywhere hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
    >
      {{ name }}
    </DialogTrigger>
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-20 bg-action/25 backdrop-blur-sm" />
      <DialogContent
        :aria-describedby="undefined"
        class="fixed inset-x-3 top-[8dvh] z-30 mx-auto max-w-4xl rounded-xl border border-line bg-panel p-4 shadow-xl shadow-action/15 outline-none sm:p-6"
      >
        <div class="flex items-start justify-between gap-4">
          <DialogTitle class="text-xl font-semibold wrap-anywhere">{{
            name
          }}</DialogTitle>
          <IconTooltip label="关闭">
            <DialogClose aria-label="关闭" class="icon-button">
              <X :size="18" />
            </DialogClose>
          </IconTooltip>
        </div>
        <div
          v-if="outcome"
          class="mt-3 flex flex-wrap items-start gap-x-3 gap-y-1 text-sm"
        >
          <span
            class="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-semibold"
            :class="outcomeTone"
          >
            {{ outcomeLabel }}
          </span>
          <p
            v-if="evaluatedDetail !== undefined"
            class="min-w-0 text-sm text-ink wrap-anywhere"
          >
            {{ evaluatedDetail || "无补充输出" }}
          </p>
          <div v-else-if="failure" class="min-w-0 space-y-1">
            <p class="text-sm text-purple-950 wrap-anywhere">
              {{ failure.error }}
            </p>
            <p
              v-if="failure.lastConfirmed"
              class="text-xs text-muted wrap-anywhere"
            >
              上次确认：{{ checkLabels[failure.lastConfirmed.verdict.state] }}
              ·
              {{ displayObservationTime(failure.lastConfirmed.confirmedAt)
              }}<template v-if="failure.lastConfirmed.verdict.detail">
                · {{ failure.lastConfirmed.verdict.detail }}</template
              >
            </p>
          </div>
          <p v-else-if="insufficient" class="min-w-0 text-sm text-muted">
            保留起点
            {{ displayObservationTime(insufficient.coverage.retainedFrom) }}
          </p>
        </div>
        <AsyncRegion :state="historyQuery" size="panel">
          <template #skeleton>
            <CodeInspectorSkeleton with-toolbar />
          </template>
          <template v-if="revision">
            <div class="my-4 flex flex-wrap items-center gap-2 text-sm">
              <div class="flex items-center gap-2 text-muted">
                <span>修订</span>
                <SelectRoot
                  :model-value="selected ?? ''"
                  @update:model-value="selectRevision"
                >
                  <SelectTrigger
                    aria-label="修订"
                    class="inline-flex h-8 min-w-44 items-center justify-between gap-2 rounded-md border border-line bg-paper px-2 text-ink outline-none hover:border-ink/30 focus-visible:ring-2 focus-visible:ring-action/50 data-[state=open]:border-action"
                  >
                    <SelectValue placeholder="选择修订" />
                    <SelectIcon>
                      <ChevronDown :size="14" />
                    </SelectIcon>
                  </SelectTrigger>
                  <SelectPortal>
                    <SelectContent
                      position="popper"
                      :side-offset="4"
                      class="z-30 max-h-72 w-(--reka-select-trigger-width) overflow-hidden rounded-lg border border-line bg-panel shadow-xl shadow-action/15"
                    >
                      <SelectViewport class="p-1">
                        <SelectItem
                          v-for="entry in data?.revisions"
                          :key="entry.revisionId"
                          :value="entry.revisionId"
                          class="relative flex cursor-pointer select-none items-center rounded-md py-1.5 pr-8 pl-2 text-sm text-ink outline-none data-[highlighted]:bg-paper data-[state=checked]:font-medium data-[state=checked]:text-action"
                        >
                          <SelectItemText>{{
                            displayObservationTime(entry.activatedAt)
                          }}</SelectItemText>
                          <SelectItemIndicator class="absolute right-2">
                            <Check :size="14" />
                          </SelectItemIndicator>
                        </SelectItem>
                      </SelectViewport>
                    </SelectContent>
                  </SelectPortal>
                </SelectRoot>
              </div>
              <ToggleGroupRoot
                type="single"
                :model-value="mode"
                aria-label="修订视图"
                class="flex items-center gap-2"
                @update:model-value="selectView"
              >
                <ToggleGroupItem
                  value="source"
                  class="cursor-pointer rounded-md border border-line px-2 py-1 text-ink outline-none hover:border-action/50 focus-visible:ring-2 focus-visible:ring-action/50 data-[state=on]:border-action data-[state=on]:text-action"
                >
                  源码
                </ToggleGroupItem>
                <ToggleGroupItem
                  v-if="previous"
                  value="diff"
                  class="cursor-pointer rounded-md border border-line px-2 py-1 text-ink outline-none hover:border-action/50 focus-visible:ring-2 focus-visible:ring-action/50 data-[state=on]:border-action data-[state=on]:text-action"
                >
                  修订差异
                </ToggleGroupItem>
              </ToggleGroupRoot>
            </div>
            <pre
              v-if="mode === 'source'"
              class="max-h-[60dvh] overflow-auto rounded-md border border-line bg-paper p-3 text-xs"
            ><code>{{ revision.source }}</code></pre>
            <pre
              v-else
              class="max-h-[60dvh] overflow-auto rounded-md border border-line bg-paper p-3 text-xs"
            ><code><span
              v-for="(entry, line) in difference" :key="line" class="block"
              :class="{ 'bg-emerald-50 text-emerald-800': entry.kind === 'added', 'bg-rose-50 text-rose-800': entry.kind === 'removed' }"
            >{{ entry.line }}</span></code></pre>
          </template>
        </AsyncRegion>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
