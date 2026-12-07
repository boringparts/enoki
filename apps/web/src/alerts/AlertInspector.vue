<script setup lang="ts">
import { BUILTIN_ALERTS_BY_ID } from "@enoki/core";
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
import { computed, useId } from "vue";

import { readAlertDefinition } from "../state/api.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import CodeRevisionPanel from "../ui/CodeRevisionPanel.vue";
import IconTooltip from "../ui/IconTooltip.vue";
import CodeInspectorSkeleton from "../ui/skeletons/CodeInspectorSkeleton.vue";

const {
  alertId,
  alertKey,
  title,
  description,
  kind,
  revisionId,
  hideTrigger,
  triggerClass,
} = defineProps<{
  alertId: string;
  alertKey?: string | undefined;
  title: string;
  description?: string | undefined;
  kind?: "builtin" | "custom" | undefined;
  revisionId?: number | undefined;
  /** Hide the built-in title trigger when the caller opens the dialog itself. */
  hideTrigger?: boolean | undefined;
  triggerClass?: string | undefined;
}>();

const open = defineModel<boolean>("open", { default: false });
const descriptionId = useId();

const alertQuery = useScreenQuery(
  () => (open.value ? alertId : undefined),
  readAlertDefinition,
);
const definition = alertQuery.data;

const resolvedTitle = computed(() => {
  const def = definition.value;
  if (!def) return title;
  if (def.status === "builtin") return def.title;
  if (def.status === "active") return def.header.title;
  return title;
});

const resolvedDescription = computed(() => {
  const def = definition.value;
  if (def?.status === "builtin") return def.description;
  if (def?.status === "active") return def.header.description ?? description;
  return description ?? BUILTIN_ALERTS_BY_ID.get(alertId)?.description;
});

const resolvedPath = computed(
  () => definition.value?.alertKey ?? alertKey ?? alertId,
);

const revisions = computed(() =>
  definition.value?.kind === "custom" ? definition.value.revisions : [],
);

const isCustomRule = computed(
  () => definition.value?.kind === "custom" || kind === "custom",
);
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
      {{ title }}
    </DialogTrigger>
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-20 bg-action/25 backdrop-blur-sm" />
      <DialogContent
        :aria-describedby="resolvedDescription ? descriptionId : undefined"
        class="fixed inset-x-3 top-[8dvh] z-30 mx-auto max-w-4xl rounded-xl border border-line bg-panel p-4 shadow-xl shadow-action/15 outline-none sm:p-6"
      >
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0 space-y-1">
            <DialogTitle class="text-xl font-semibold wrap-anywhere">
              {{ resolvedTitle }}
            </DialogTitle>
            <p
              v-if="resolvedDescription"
              :id="descriptionId"
              class="text-sm wrap-anywhere text-muted"
            >
              {{ resolvedDescription }}
            </p>
            <p v-if="definition" class="font-mono text-xs text-muted">
              {{ resolvedPath }}
            </p>
            <template v-else-if="alertQuery.initialLoading.value">
              <div class="flex h-4 items-center" aria-hidden="true">
                <span
                  class="h-2.5 w-40 max-w-full animate-pulse rounded bg-line/50"
                />
              </div>
            </template>
          </div>
          <IconTooltip label="关闭">
            <DialogClose aria-label="关闭" class="icon-button">
              <X :size="18" />
            </DialogClose>
          </IconTooltip>
        </div>
        <AsyncRegion :state="alertQuery" size="panel">
          <template #skeleton>
            <CodeInspectorSkeleton :with-toolbar="isCustomRule" />
          </template>
          <CodeRevisionPanel
            v-if="revisions.length > 0"
            :revisions="revisions"
            :initial-revision-id="revisionId"
          />
        </AsyncRegion>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
