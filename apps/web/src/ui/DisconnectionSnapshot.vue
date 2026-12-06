<script setup lang="ts">
import type { DisconnectionSnapshotSummary } from "@enoki/core";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "reka-ui";
import { computed, onUnmounted, ref, watch } from "vue";

import { describeSurfaceError, readTimelineEvent } from "../state/api.ts";

const props = defineProps<{
  eventRef: string;
  at: number | undefined;
  snapshotSummary: DisconnectionSnapshotSummary;
}>();

const open = ref(false);
const loading = ref(false);
const errorMessage = ref<string>();
const snapshot = ref<Record<string, unknown>>();
let controller: AbortController | undefined;

const sizeLabel = computed(() => {
  const { bytes } = props.snapshotSummary;
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
});

/** Fetches the full event only on demand; a previously loaded snapshot stays cached while mounted. */
async function load(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  errorMessage.value = undefined;
  controller?.abort();
  const current = new AbortController();
  controller = current;
  try {
    const detail = await readTimelineEvent(
      props.eventRef,
      props.at,
      current.signal,
    );
    if (current.signal.aborted) return;
    if (detail.event.kind !== "disconnectionRecord") {
      throw new Error("Timeline event is not a disconnection record");
    }
    snapshot.value = detail.event.frozenSnapshot;
  } catch (error) {
    if (current.signal.aborted) return;
    errorMessage.value = describeSurfaceError(error);
  } finally {
    if (controller === current) {
      loading.value = false;
      controller = undefined;
    }
  }
}

function handleOpenChange(next: boolean): void {
  open.value = next;
  if (next && snapshot.value === undefined && !loading.value) void load();
}

watch(
  () => props.eventRef,
  () => {
    controller?.abort();
    controller = undefined;
    loading.value = false;
    errorMessage.value = undefined;
    snapshot.value = undefined;
    if (open.value) void load();
  },
);

onUnmounted(() => controller?.abort());
</script>

<template>
  <CollapsibleRoot
    :open="open"
    unmount-on-hide
    class="mt-2"
    @update:open="handleOpenChange"
  >
    <CollapsibleTrigger
      class="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-action outline-none hover:underline focus-visible:ring-2 focus-visible:ring-action/50"
    >
      <span>冻存快照</span>
      <span class="text-xs font-normal text-muted tabular-nums"
        >{{ snapshotSummary.entries }} 条现场记录 · {{ sizeLabel }}</span
      >
    </CollapsibleTrigger>
    <CollapsibleContent>
      <div class="mt-2">
        <p v-if="loading" role="status" class="text-sm text-muted">
          正在加载冻存快照…
        </p>
        <div
          v-else-if="errorMessage"
          role="alert"
          class="flex flex-wrap items-center gap-2 rounded-md border border-line bg-paper p-3 text-sm"
        >
          <span class="text-muted">{{ errorMessage }}</span>
          <button
            type="button"
            class="cursor-pointer rounded-md border border-line bg-panel px-2 py-1 text-sm font-medium text-action outline-none hover:border-ink/40 hover:bg-paper focus-visible:ring-2 focus-visible:ring-action/50"
            @click="load"
          >
            重试
          </button>
        </div>
        <pre
          v-else-if="snapshot"
          data-disconnection-snapshot
          class="mt-2 max-h-80 overflow-auto rounded-md border border-line bg-paper p-3 text-xs text-ink"
          >{{ JSON.stringify(snapshot, null, 2) }}</pre>
      </div>
    </CollapsibleContent>
  </CollapsibleRoot>
</template>
