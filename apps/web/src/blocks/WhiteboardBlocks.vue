<script setup lang="ts">
import { observedAtSchema, type LensCardOutcome } from "@enoki/core";
import { computed, inject } from "vue";
import { routeLocationKey } from "vue-router";

import { provideCursorSyncScope } from "../charts/index.ts";
import { useLensCardRetries } from "../state/use-lens-retries.ts";
import {
  normalizeLensCards,
  partitionScalarLensCards,
} from "./lens-card-model.ts";
import WhiteboardLensCard from "./WhiteboardLensCard.vue";
import WhiteboardScalarGrid from "./WhiteboardScalarGrid.vue";

const props = defineProps<{
  outcomes?: readonly LensCardOutcome[] | undefined;
  observationAt?: number | undefined;
}>();

provideCursorSyncScope();

const route = inject(routeLocationKey, undefined);
const replayAt = computed(() => {
  const query = route?.query.at;
  if (typeof query !== "string" || !/^-?\d+$/u.test(query)) return undefined;
  const parsed = observedAtSchema.safeParse(Number(query));
  return parsed.success ? parsed.data : undefined;
});

const { overrides, retrying, retryOutcome } = useLensCardRetries(
  [() => props.outcomes],
  () => props.observationAt ?? replayAt.value,
);

const cards = computed(() => {
  const normalized = normalizeLensCards(
    props.outcomes,
    overrides.value,
    props.observationAt,
  );
  return {
    scalars: partitionScalarLensCards(normalized).ordered,
    details: ["series", "table", "comparison"].flatMap((kind) =>
      normalized.filter((card) => card.kind === kind),
    ),
  };
});
</script>

<template>
  <div v-if="cards.scalars.length || cards.details.length" class="space-y-5">
    <WhiteboardScalarGrid v-if="cards.scalars.length">
      <WhiteboardLensCard
        v-for="card in cards.scalars"
        :key="card.blockId"
        :card="card"
        :observation-at="observationAt"
        :retrying="retrying.has(card.blockId)"
        @retry="retryOutcome(card)"
      />
    </WhiteboardScalarGrid>
    <WhiteboardLensCard
      v-for="card in cards.details"
      :key="card.blockId"
      :card="card"
      :observation-at="observationAt"
      :retrying="retrying.has(card.blockId)"
      @retry="retryOutcome(card)"
    />
  </div>
</template>
