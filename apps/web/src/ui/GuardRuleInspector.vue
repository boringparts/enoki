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
import { computed, useId } from "vue";

import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "./AsyncRegion.vue";
import CodeRevisionPanel from "./CodeRevisionPanel.vue";
import { readUnknownGuardRule } from "./guard-rule.ts";
import IconTooltip from "./IconTooltip.vue";
import CodeInspectorSkeleton from "./skeletons/CodeInspectorSkeleton.vue";

const { ruleId, triggerClass } = defineProps<{
  ruleId: string;
  triggerClass?: string | undefined;
}>();

const open = defineModel<boolean>("open", { default: false });
const descriptionId = useId();

const ruleQuery = useScreenQuery(
  () => (open.value ? ruleId : undefined),
  readUnknownGuardRule,
);
const loaded = ruleQuery.data;

const resolvedTitle = computed(() => {
  const entry = loaded.value;
  if (!entry) return ruleId;
  if (entry.kind === "probe") {
    return entry.definition.status === "active"
      ? entry.definition.header.name
      : ruleId;
  }
  const def = entry.definition;
  if (def.status === "builtin") return def.title;
  if (def.status === "active") return def.header.title;
  return ruleId;
});

const resolvedDescription = computed(() => {
  const entry = loaded.value;
  if (!entry || entry.kind !== "alert") return undefined;
  const def = entry.definition;
  if (def.status === "builtin") return def.description;
  if (def.status === "active") return def.header.description;
  return undefined;
});

const resolvedPath = computed(() => {
  const entry = loaded.value;
  if (!entry) return undefined;
  return entry.kind === "probe"
    ? `probes/${entry.definition.probeId}.ts`
    : entry.definition.alertKey;
});

const revisions = computed(() => {
  const entry = loaded.value;
  if (!entry) return [];
  if (entry.kind === "probe") return entry.definition.revisions;
  return entry.definition.kind === "custom" ? entry.definition.revisions : [];
});
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogTrigger
      :class="
        triggerClass ??
        'min-w-0 text-left font-medium wrap-anywhere hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action'
      "
    >
      {{ ruleId }}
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
            <p v-if="resolvedPath" class="font-mono text-xs text-muted">
              {{ resolvedPath }}
            </p>
            <div
              v-else-if="ruleQuery.initialLoading.value"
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
        <AsyncRegion :state="ruleQuery" size="panel">
          <template #skeleton>
            <CodeInspectorSkeleton with-toolbar />
          </template>
          <CodeRevisionPanel
            v-if="revisions.length > 0"
            :revisions="revisions"
          />
        </AsyncRegion>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
