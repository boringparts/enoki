<script setup lang="ts">
defineProps<{ failed: boolean; loading: boolean }>();
defineEmits<{ retry: [] }>();
</script>

<template>
  <div
    v-if="failed"
    class="flex items-center gap-4 py-8 text-sm text-muted"
    role="status"
  >
    <p>暂时无法加载，请重试。</p>
    <button
      type="button"
      class="font-medium text-action underline underline-offset-4"
      @click="$emit('retry')"
    >
      重试
    </button>
  </div>
  <p v-else-if="loading" class="py-8 text-sm text-muted" role="status">
    正在加载…
  </p>
  <slot v-else />
</template>
