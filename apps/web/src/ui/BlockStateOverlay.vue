<script setup lang="ts">
defineProps<{
  tone: "insufficient" | "failed";
  compact?: boolean;
}>();
</script>

<template>
  <!-- The positioned parent defines the area to frost. Actions opt into pointer events. -->
  <div
    data-block-overlay
    :data-tone="tone"
    role="status"
    class="glass pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-2"
    :class="{ compact }"
  >
    <div
      class="state flex max-w-full flex-wrap items-center justify-center gap-x-2"
    >
      <slot />
    </div>
  </div>
</template>

<style scoped>
.glass {
  --glass-blur: 2.8px;
  background: linear-gradient(125deg, #ffffff8c, #edf3f750 48%, #dfe8f163);
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(1.12);
  backdrop-filter: blur(var(--glass-blur)) saturate(1.12);
  box-shadow: inset 0 1px 0 #ffffffb3;
  color: #34434e;
}

.glass[data-tone="failed"] {
  background: linear-gradient(125deg, #fff9f9a6, #f9e8eb69 48%, #f3dce365);
  color: #842e45;
}

.state {
  overflow-wrap: anywhere;
  padding: 3px 10px;
  border: 1px solid #ffffffc7;
  border-radius: 7px;
  background: #ffffffb3;
  box-shadow: 0 1px 3px #1633490e;
  font-size: 12px;
  font-weight: 560;
  line-height: 1.6;
  text-align: center;
}

.glass[data-tone="failed"] .state {
  background: #fffafbc7;
}

:root[data-theme="dark"] .glass {
  background: linear-gradient(125deg, #1c2027b3, #27313a68);
  box-shadow: inset 0 1px 0 #4551609c;
  color: var(--color-ink);
}

:root[data-theme="dark"] .glass .state {
  border-color: var(--color-line);
  background: #232a34e6;
}

:root[data-theme="dark"] .glass[data-tone="failed"] {
  background: linear-gradient(125deg, #391e2a9c, #33233182);
  color: var(--color-rose-800);
}

:root[data-theme="dark"] .glass[data-tone="failed"] .state {
  border-color: var(--color-rose-200);
  background: #39232de6;
}

.compact {
  --glass-blur: 1.8px;
  padding-inline: 1px;
}

.compact .state {
  padding: 0 6px;
  border-radius: 4px;
  font-size: 11px;
}
</style>
