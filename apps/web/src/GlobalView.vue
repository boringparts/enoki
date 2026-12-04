<script setup lang="ts">
import { readCheckResults, readLensResults } from "./api.ts";
import WhiteboardBlocks from "./blocks/WhiteboardBlocks.vue";
import AsyncRegion from "./ui/AsyncRegion.vue";
import GlobalSkeleton from "./ui/skeletons/GlobalSkeleton.vue";
import { useScreenGroup } from "./use-surface.ts";

const screen = useScreenGroup({
  syncLiveClock: true,
  sourceKey: "group:global",
});
const checks = screen.query(
  () => true,
  (_, at, signal) =>
    readCheckResults({ include: ["recent", "uptime"] }, at, signal),
);
const lenses = screen.query(
  () => true,
  (_, at, signal) => readLensResults({ scope: "global", at }, signal),
);
</script>

<template>
  <AsyncRegion :state="screen">
    <template #skeleton>
      <GlobalSkeleton />
    </template>
    <div v-if="checks.data.value && lenses.data.value" class="space-y-5">
      <WhiteboardBlocks
        :outcomes="lenses.data.value.items"
        :checks="checks.data.value.items"
        :observation-at="lenses.data.value.at"
      />
    </div>
  </AsyncRegion>
</template>
