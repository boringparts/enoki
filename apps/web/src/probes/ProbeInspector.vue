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
import { computed } from "vue";

import { readProbeDefinition } from "../state/api.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import CodeRevisionPanel from "../ui/CodeRevisionPanel.vue";
import IconTooltip from "../ui/IconTooltip.vue";
import CodeInspectorSkeleton from "../ui/skeletons/CodeInspectorSkeleton.vue";

const { probeId, name, revisionId, hideTrigger, triggerClass } = defineProps<{
  probeId: string;
  name: string;
  revisionId?: number | undefined;
  /** Hide the built-in name trigger when the caller opens the dialog itself. */
  hideTrigger?: boolean | undefined;
  triggerClass?: string | undefined;
}>();

const open = defineModel<boolean>("open", { default: false });

const probeQuery = useScreenQuery(
  () => (open.value ? probeId : undefined),
  readProbeDefinition,
);
const definition = probeQuery.data;

const resolvedName = computed(() => {
  const def = definition.value;
  if (!def || def.status !== "active") return name;
  return def.header.name;
});
const rulePath = computed(() => `probes/${probeId}.ts`);
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogTrigger
      v-if="!hideTrigger"
      :class="
        triggerClass ??
        'min-w-0 text-left font-medium wrap-anywhere hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action'
      "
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
          <div class="min-w-0 space-y-1">
            <DialogTitle class="text-xl font-semibold wrap-anywhere">
              {{ resolvedName }}
            </DialogTitle>
            <p v-if="definition" class="font-mono text-xs text-muted">
              {{ rulePath }}
            </p>
            <div
              v-else-if="probeQuery.initialLoading.value"
              class="flex h-4 items-center"
              aria-hidden="true"
            >
              <span
                class="h-2.5 w-40 max-w-full animate-pulse rounded bg-line/50"
              />
            </div>
          </div>
          <IconTooltip label="关闭">
            <DialogClose aria-label="关闭" class="icon-button">
              <X :size="18" />
            </DialogClose>
          </IconTooltip>
        </div>
        <AsyncRegion :state="probeQuery" size="panel">
          <template #skeleton>
            <CodeInspectorSkeleton with-toolbar />
          </template>
          <CodeRevisionPanel
            v-if="definition"
            :revisions="definition.revisions"
            :initial-revision-id="revisionId"
          />
        </AsyncRegion>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
