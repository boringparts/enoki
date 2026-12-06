<script setup lang="ts">
import { injectTooltipProviderContext, TooltipProvider } from "reka-ui";

import TooltipHint from "./TooltipHint.vue";

defineProps<{ label: string }>();

// The app shell owns one provider so adjacent tooltips share their delay. Previews
// and component tests mount controls in isolation, so fall back to a local one.
const hasSharedProvider = injectTooltipProviderContext(null) !== null;
</script>

<template>
  <TooltipProvider v-if="!hasSharedProvider">
    <TooltipHint :label="label"><slot /></TooltipHint>
  </TooltipProvider>
  <TooltipHint v-else :label="label"><slot /></TooltipHint>
</template>
