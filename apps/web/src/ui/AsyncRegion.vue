<script setup lang="ts">
import type { AsyncSurfaceHandle } from "../state/use-surface.ts";
import ContentState from "./ContentState.vue";

const props = withDefaults(
  defineProps<{
    state: AsyncSurfaceHandle;
    /** Heading shown on the centered blocking error card when no prior data exists. */
    errorTitle?: string;
    emptyTitle?: string | undefined;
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
      <ContentState
        kind="error"
        :title="props.errorTitle"
        :message="
          props.state.errorMessage.value ?? '暂时无法读取数据，请重试。'
        "
        :retry="props.state.reload"
        :class="props.size === 'page' ? 'min-h-[50dvh]' : 'min-h-48'"
      />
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
  <ContentState
    v-else-if="props.state.hasData.value && props.emptyTitle"
    kind="empty"
    :title="props.emptyTitle"
    :class="props.size === 'page' ? 'min-h-[50dvh]' : 'min-h-48'"
    :aria-busy="props.state.slowTimeSwitch.value ? 'true' : undefined"
  />
  <div
    v-else-if="props.state.hasData.value"
    class="flex w-full min-w-0 flex-1 flex-col transition-opacity duration-150"
    :class="
      props.state.slowTimeSwitch.value ? 'pointer-events-none opacity-60' : ''
    "
    :aria-busy="props.state.slowTimeSwitch.value ? 'true' : undefined"
  >
    <slot />
  </div>
</template>
