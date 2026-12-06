<script setup lang="ts">
import {
  TooltipContent,
  TooltipPortal,
  TooltipRoot,
  TooltipTrigger,
} from "reka-ui";

withDefaults(defineProps<{ label: string; open?: boolean | undefined }>(), {
  // Keep the tooltip uncontrolled unless a caller explicitly drives it.
  open: undefined,
});
</script>

<template>
  <TooltipRoot
    ignore-non-keyboard-focus
    v-bind="open === undefined ? {} : { open }"
  >
    <TooltipTrigger as-child>
      <slot />
    </TooltipTrigger>
    <TooltipPortal>
      <TooltipContent
        side="top"
        :side-offset="6"
        class="z-40 max-w-64 rounded-md border border-line bg-ink px-2 py-1 text-xs font-medium text-panel shadow-lg"
      >
        {{ label }}
      </TooltipContent>
    </TooltipPortal>
  </TooltipRoot>
</template>
