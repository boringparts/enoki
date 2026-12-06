<script setup lang="ts">
import { computed } from "vue";

import {
  partitionScalarLensBlocks,
  type ScalarLensBlock,
} from "./lens-block-model.ts";
import NodeCardBlockMetricFrame from "./NodeCardBlockMetricFrame.vue";

const props = defineProps<{
  blocks?: readonly ScalarLensBlock[] | undefined;
  observationAt?: number | undefined;
  retrying: ReadonlySet<string>;
}>();
const emit = defineEmits<{ retry: [block: ScalarLensBlock] }>();

const groups = computed(() => partitionScalarLensBlocks(props.blocks ?? []));
</script>

<template>
  <div v-if="groups.meters.length || groups.stats.length" class="space-y-3">
    <ul v-if="groups.meters.length" class="space-y-3">
      <NodeCardBlockMetricFrame
        v-for="block in groups.meters"
        :key="block.blockId"
        :block="block"
        :observation-at="observationAt"
        :retrying="retrying.has(block.blockId)"
        @retry="emit('retry', block)"
      />
    </ul>
    <ul v-if="groups.stats.length" class="grid grid-cols-2 gap-2">
      <NodeCardBlockMetricFrame
        v-for="block in groups.stats"
        :key="block.blockId"
        :block="block"
        :observation-at="observationAt"
        :retrying="retrying.has(block.blockId)"
        @retry="emit('retry', block)"
      />
    </ul>
  </div>
</template>

<style scoped>
/* Allow deadline tooltips to receive pointer hover above the stretched link. */
:deep([data-block-content]:has([title])),
:deep([title]) {
  position: relative;
  z-index: 2;
  cursor: pointer;
}
</style>
