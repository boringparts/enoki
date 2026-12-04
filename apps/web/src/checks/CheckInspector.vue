<script setup lang="ts">
import { X } from "@lucide/vue";
import {
  DialogClose,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from "reka-ui";
import { computed, ref, watch } from "vue";

import { readCheckHistory } from "../state/api.ts";
import { displayObservationTime } from "../state/observation-time.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import CodeInspectorSkeleton from "../ui/skeletons/CodeInspectorSkeleton.vue";

const { checkId, name, revisionId } = defineProps<{
  checkId: string;
  name: string;
  revisionId?: number | undefined;
}>();
const open = ref(false);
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
const index = computed(
  () =>
    data.value?.revisions.findIndex(
      ({ revisionId }) => revisionId === selected.value,
    ) ?? -1,
);
const revision = computed(() => data.value?.revisions[index.value]);
const previous = computed(() => data.value?.revisions[index.value + 1]);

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
          <DialogClose aria-label="关闭" title="关闭" class="icon-button">
            <X :size="18" />
          </DialogClose>
        </div>
        <AsyncRegion :state="historyQuery" size="panel">
          <template #skeleton>
            <CodeInspectorSkeleton with-toolbar />
          </template>
          <template v-if="revision">
            <div class="my-4 flex flex-wrap items-center gap-2 text-sm">
              <label class="flex items-center gap-2 text-muted">
                修订
                <select
                  v-model="selected"
                  class="rounded-md border border-line bg-paper px-2 py-1 text-ink"
                  @change="mode = 'source'"
                >
                  <option
                    v-for="entry in data?.revisions"
                    :key="entry.revisionId"
                    :value="entry.revisionId"
                  >
                    {{ displayObservationTime(entry.activatedAt) }}
                  </option>
                </select>
              </label>
              <button
                type="button"
                :aria-pressed="mode === 'source'"
                class="rounded-md border border-line px-2 py-1 aria-pressed:border-action aria-pressed:text-action"
                @click="mode = 'source'"
              >
                源码
              </button>
              <button
                v-if="previous"
                type="button"
                :aria-pressed="mode === 'diff'"
                class="rounded-md border border-line px-2 py-1 aria-pressed:border-action aria-pressed:text-action"
                @click="mode = 'diff'"
              >
                修订差异
              </button>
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
