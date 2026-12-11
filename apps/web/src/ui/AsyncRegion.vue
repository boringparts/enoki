<script setup lang="ts">
import { AlertCircle } from "@lucide/vue";

import type { AsyncSurfaceHandle } from "../state/use-surface.ts";

const props = withDefaults(
  defineProps<{
    state: AsyncSurfaceHandle;
    /** Heading shown on the centered blocking error card when no prior data exists. */
    errorTitle?: string;
    /** Container sizing preset: full page views center across the viewport, panels fit drawers and dialogs. */
    size?: "page" | "panel";
  }>(),
  {
    errorTitle: "暂时无法加载",
    size: "page",
  },
);
</script>

<template>
  <template v-if="props.state.blockingError.value">
    <slot
      name="error"
      :retry="props.state.reload"
      :message="props.state.errorMessage.value"
    >
      <div
        role="alert"
        class="flex w-full flex-1 items-center justify-center p-4"
        :class="props.size === 'page' ? 'min-h-[50dvh]' : 'min-h-48'"
      >
        <div
          class="w-full max-w-md rounded-xl border border-line bg-panel p-6 text-center shadow-sm"
        >
          <div
            class="mx-auto mb-3 inline-grid size-10 place-items-center rounded-full border border-line bg-paper text-muted"
            aria-hidden="true"
          >
            <AlertCircle :size="18" />
          </div>
          <h2 class="text-base font-semibold text-ink">
            {{ props.errorTitle }}
          </h2>
          <p class="mt-1.5 text-sm text-muted">
            {{
              props.state.errorMessage.value ??
              "暂时无法连接中心或读取数据，请重试。"
            }}
          </p>
          <button
            type="button"
            class="mt-4 inline-flex h-9 cursor-pointer items-center justify-center rounded-lg bg-action px-4 text-sm font-medium text-on-action outline-none hover:bg-ink focus-visible:ring-2 focus-visible:ring-action/50"
            @click="props.state.reload()"
          >
            重试
          </button>
        </div>
      </div>
    </slot>
  </template>
  <div
    v-else-if="props.state.initialLoading.value"
    role="status"
    aria-busy="true"
    aria-label="内容加载中"
    class="w-full min-w-0"
  >
    <slot name="skeleton">
      <div class="space-y-3 py-4" aria-hidden="true">
        <div class="h-5 w-44 animate-pulse rounded bg-line/60" />
        <div
          class="h-28 w-full animate-pulse rounded-xl border border-line bg-panel"
        />
      </div>
    </slot>
  </div>
  <div
    v-else-if="props.state.hasData.value"
    class="w-full min-w-0 transition-opacity duration-150"
    :class="
      props.state.slowTimeSwitch.value ? 'pointer-events-none opacity-60' : ''
    "
    :aria-busy="props.state.slowTimeSwitch.value ? 'true' : undefined"
  >
    <slot />
  </div>
</template>
