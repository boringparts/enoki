<script setup lang="ts">
import { X } from "@lucide/vue";
import {
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastPortal,
  ToastProvider,
  ToastRoot,
  ToastTitle,
  ToastViewport,
} from "reka-ui";

import { displayObservationTime } from "../state/observation-time.ts";
import IconTooltip from "./IconTooltip.vue";
import { dismissToast, useToasts } from "./toast.ts";

const { toasts } = useToasts();
</script>

<template>
  <ToastProvider :duration="Number.POSITIVE_INFINITY" label="通知">
    <ToastPortal>
      <!-- `aria-live="off"` keeps the viewport outside modal `aria-hidden` hiding while `ToastRoot` manages its own live announcements. -->
      <ToastViewport
        aria-live="off"
        label="通知"
        class="pointer-events-none fixed right-4 bottom-4 z-50 flex max-h-dvh w-[min(24rem,calc(100vw-2rem))] flex-col gap-2 outline-none"
      />
    </ToastPortal>
    <ToastRoot
      v-for="item in toasts"
      :key="item.sourceKey"
      :open="true"
      :duration="Number.POSITIVE_INFINITY"
      :type="item.kind === 'persistent' ? 'foreground' : 'background'"
      :data-toast-source="item.sourceKey"
      style="pointer-events: auto"
      class="pointer-events-auto rounded-xl border border-line bg-panel p-4 text-sm text-ink shadow-lg shadow-ink/10 outline-none focus-visible:ring-2 focus-visible:ring-action/50"
      @update:open="
        (open) => {
          if (!open) dismissToast(item.sourceKey);
        }
      "
    >
      <div role="status" class="flex items-start justify-between gap-3">
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <ToastTitle class="font-semibold text-ink">{{
              item.title
            }}</ToastTitle>
            <span
              v-if="item.occurrences > 1"
              class="rounded-full border border-line bg-paper px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted"
            >
              已连续失败 {{ item.occurrences }} 次
            </span>
          </div>
          <ToastDescription class="space-y-1 text-xs text-muted">
            <p v-if="item.message" class="wrap-anywhere">{{ item.message }}</p>
            <p v-if="item.settledAt !== undefined">
              当前画面观察时刻
              <time
                :datetime="new Date(item.settledAt).toISOString()"
                class="font-medium tabular-nums text-ink"
              >
                {{ displayObservationTime(item.settledAt) }}
              </time>
            </p>
          </ToastDescription>
        </div>
        <div class="flex shrink-0 items-center gap-1.5">
          <ToastAction
            v-if="item.onRetry"
            :alt-text="item.retryLabel"
            :close-on-click="false"
            class="cursor-pointer rounded-md border border-line bg-paper px-2.5 py-1 text-xs font-medium text-action outline-none hover:border-action/50 hover:bg-panel focus-visible:ring-2 focus-visible:ring-action/50"
            @click="item.onRetry"
          >
            {{ item.retryLabel }}
          </ToastAction>
          <IconTooltip label="关闭通知">
            <ToastClose
              aria-label="关闭通知"
              class="inline-grid size-7 cursor-pointer place-items-center rounded-md text-muted outline-none hover:bg-paper hover:text-ink focus-visible:ring-2 focus-visible:ring-action/50"
            >
              <X :size="14" />
            </ToastClose>
          </IconTooltip>
        </div>
      </div>
    </ToastRoot>
  </ToastProvider>
</template>
