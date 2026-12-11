<script setup lang="ts">
import {
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
  PopoverTrigger,
} from "reka-ui";

defineProps<{ reason: string }>();
</script>

<template>
  <PopoverRoot>
    <PopoverTrigger as-child>
      <button
        type="button"
        class="pointer-events-auto relative z-10 cursor-pointer rounded-sm font-medium underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-action/50"
        @click.stop
      >
        计算失败
      </button>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent
        side="top"
        :side-offset="6"
        :collision-padding="12"
        class="z-30 w-max max-w-64 rounded-md border border-line bg-panel p-2.5 text-xs wrap-anywhere text-ink shadow-lg outline-none"
      >
        {{ reason }}
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>
