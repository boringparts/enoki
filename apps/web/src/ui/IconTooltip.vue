<script setup lang="ts">
import { injectTooltipProviderContext, TooltipProvider } from "reka-ui";

import TooltipHint from "./TooltipHint.vue";

withDefaults(defineProps<{ label: string; open?: boolean | undefined }>(), {
  // Undefined keeps the shared tooltip on its own hover/focus state.
  open: undefined,
});

// The app shell owns one provider so adjacent tooltips share their delay. Previews
// and component tests mount controls in isolation, so fall back to a local one.
const hasSharedProvider = injectTooltipProviderContext(null) !== null;
</script>

<template>
  <TooltipProvider v-if="!hasSharedProvider">
    <TooltipHint :label="label" :open="open"><slot /></TooltipHint>
  </TooltipProvider>
  <TooltipHint v-else :label="label" :open="open"><slot /></TooltipHint>
</template>
