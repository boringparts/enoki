<script setup lang="ts">
import type { NodeSurface } from "@enoki/core";

import { indicatorClasses, indicatorLabels } from "./node-indicator.ts";

defineProps<{ indicator: NodeSurface["nodeIndicator"] }>();
</script>

<template>
  <span
    role="img"
    class="size-2 shrink-0 rounded-full"
    :class="indicatorClasses[indicator]"
    :aria-label="indicatorLabels[indicator]"
    :title="indicatorLabels[indicator]"
  />
</template>
