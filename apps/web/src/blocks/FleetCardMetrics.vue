<script setup lang="ts">
import { computed } from "vue";

import FleetMetricFrame from "./FleetMetricFrame.vue";
import {
  partitionScalarLensCards,
  type ScalarLensCard,
} from "./lens-card-model.ts";

const props = defineProps<{
  cards?: readonly ScalarLensCard[] | undefined;
  observationAt?: number | undefined;
  retrying: ReadonlySet<string>;
}>();
const emit = defineEmits<{ retry: [card: ScalarLensCard] }>();

const groups = computed(() => partitionScalarLensCards(props.cards ?? []));
</script>

<template>
  <div v-if="groups.meters.length || groups.stats.length" class="space-y-3">
    <ul v-if="groups.meters.length" class="space-y-3">
      <FleetMetricFrame
        v-for="card in groups.meters"
        :key="card.blockId"
        :card="card"
        :observation-at="observationAt"
        :retrying="retrying.has(card.blockId)"
        @retry="emit('retry', card)"
      />
    </ul>
    <ul v-if="groups.stats.length" class="grid grid-cols-2 gap-2">
      <FleetMetricFrame
        v-for="card in groups.stats"
        :key="card.blockId"
        :card="card"
        :observation-at="observationAt"
        :retrying="retrying.has(card.blockId)"
        @retry="emit('retry', card)"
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
