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
import { ref, useId } from "vue";

import { readLensDefinition } from "../state/api.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import CodeInspectorSkeleton from "../ui/skeletons/CodeInspectorSkeleton.vue";

const { lensId, title, triggerClass } = defineProps<{
  lensId: string;
  title: string;
  triggerClass?: string;
}>();
const open = ref(false);
const lensQuery = useScreenQuery(
  () => (open.value ? lensId : undefined),
  (id, _at, signal) => readLensDefinition(id, signal),
);
const data = lensQuery.data;
const descriptionId = useId();
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogTrigger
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
        :aria-describedby="data?.description ? descriptionId : undefined"
        class="fixed inset-x-3 top-[8dvh] z-30 mx-auto max-w-4xl rounded-xl border border-line bg-panel p-4 shadow-xl shadow-action/15 outline-none sm:p-6"
      >
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <DialogTitle class="text-xl font-semibold wrap-anywhere">{{
                data?.title ?? title
              }}</DialogTitle>
              <span
                class="rounded-full border border-line bg-paper px-2 py-0.5 text-xs font-medium text-muted"
                >当前透镜</span
              >
            </div>
            <p
              v-if="data?.description"
              :id="descriptionId"
              class="text-sm wrap-anywhere text-muted"
            >
              {{ data.description }}
            </p>
            <p v-if="data" class="font-mono text-xs text-muted">
              {{ data.path }}
            </p>
            <template v-else-if="lensQuery.initialLoading.value">
              <div class="flex h-5 items-center" aria-hidden="true">
                <span
                  class="h-3 w-56 max-w-full animate-pulse rounded bg-line/60"
                />
              </div>
              <div class="flex h-4 items-center" aria-hidden="true">
                <span
                  class="h-2.5 w-40 max-w-full animate-pulse rounded bg-line/50"
                />
              </div>
            </template>
          </div>
          <DialogClose aria-label="关闭" title="关闭" class="icon-button">
            <X :size="18" />
          </DialogClose>
        </div>
        <AsyncRegion :state="lensQuery" size="panel">
          <template #skeleton>
            <CodeInspectorSkeleton />
          </template>
          <pre
            v-if="data"
            class="mt-4 max-h-[60dvh] overflow-auto rounded-md border border-line bg-paper p-3 text-xs"
          ><code>{{ data.source }}</code></pre>
        </AsyncRegion>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
