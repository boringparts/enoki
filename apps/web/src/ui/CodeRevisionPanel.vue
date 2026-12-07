<script setup lang="ts">
import { Check, ChevronDown } from "@lucide/vue";
import {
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

import { displayObservationTime } from "../state/observation-time.ts";

export type CodeRevisionEntry = {
  revisionId: number;
  activatedAt: number;
  source: string;
};

const props = defineProps<{
  revisions: readonly CodeRevisionEntry[];
  initialRevisionId?: number | undefined;
}>();

const mode = ref<"source" | "diff">("source");
const selected = ref<number>();

watch(
  () => [props.revisions, props.initialRevisionId] as const,
  ([revisions, preferredId]) => {
    if (!revisions.length) {
      selected.value = undefined;
      return;
    }
    if (!revisions.some(({ revisionId }) => revisionId === selected.value)) {
      selected.value =
        preferredId !== undefined &&
        revisions.some(({ revisionId }) => revisionId === preferredId)
          ? preferredId
          : revisions[0]!.revisionId;
      mode.value = "source";
    }
  },
  { immediate: true },
);

function selectRevision(value: unknown): void {
  if (typeof value !== "number") return;
  selected.value = value;
  mode.value = "source";
}

function selectView(value: unknown): void {
  if (value === "source" || value === "diff") mode.value = value;
}

const index = computed(() =>
  props.revisions.findIndex(({ revisionId }) => revisionId === selected.value),
);
const revision = computed(() => props.revisions[index.value]);
const previous = computed(() => props.revisions[index.value + 1]);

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
                  v-for="entry in revisions"
                  :key="entry.revisionId"
                  :value="entry.revisionId"
                  class="relative flex cursor-pointer items-center rounded-md py-1.5 pr-8 pl-2 text-sm text-ink outline-none select-none data-[highlighted]:bg-paper data-[state=checked]:font-medium data-[state=checked]:text-action"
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
</template>
