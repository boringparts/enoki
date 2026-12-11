<script setup lang="ts">
import { observedAtSchema, type LensBlockOutcome } from "@enoki/core";
import { computed, inject } from "vue";
import { routeLocationKey } from "vue-router";

import { provideCursorSyncScope } from "../charts/index.ts";
import { useLensBlockRetries } from "../state/use-lens-block-retries.ts";
import {
  normalizeLensBlocks,
  partitionScalarLensBlocks,
} from "./lens-block-model.ts";
import ScalarBlockGrid from "./ScalarBlockGrid.vue";
import SurfaceBlockFrame from "./SurfaceBlockFrame.vue";

const props = defineProps<{
  outcomes?: readonly LensBlockOutcome[] | undefined;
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

const { overrides, retrying, retryOutcome } = useLensBlockRetries(
  [() => props.outcomes],
  () => props.observationAt ?? replayAt.value,
);

const blocks = computed(() => {
  const normalized = normalizeLensBlocks(
    props.outcomes,
    overrides.value,
    props.observationAt,
  );
  return {
    scalars: partitionScalarLensBlocks(normalized).ordered,
    details: ["series", "table", "comparison"].flatMap((kind) =>
      normalized.filter((block) => block.kind === kind),
    ),
  };
});
</script>

<template>
  <div v-if="blocks.scalars.length || blocks.details.length" class="space-y-5">
    <ScalarBlockGrid v-if="blocks.scalars.length">
      <SurfaceBlockFrame
        v-for="block in blocks.scalars"
        :key="block.blockId"
        :block="block"
        :observation-at="observationAt"
        :retrying="retrying.has(block.blockId)"
        @retry="retryOutcome(block)"
      />
    </ScalarBlockGrid>
    <SurfaceBlockFrame
      v-for="block in blocks.details"
      :key="block.blockId"
      :block="block"
      :observation-at="observationAt"
      :retrying="retrying.has(block.blockId)"
      @retry="retryOutcome(block)"
    />
  </div>
  <slot v-else name="empty" />
</template>
