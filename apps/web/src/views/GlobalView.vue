<script setup lang="ts">
import WhiteboardBlocks from "../blocks/WhiteboardBlocks.vue";
import CheckUptime from "../checks/CheckUptime.vue";
import { readCheckResults, readLensResults } from "../state/api.ts";
import { useScreenGroup } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import GlobalSkeleton from "../ui/skeletons/GlobalSkeleton.vue";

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
      <CheckUptime :checks="checks.data.value.items" />
      <WhiteboardBlocks
        :outcomes="lenses.data.value.items"
        :observation-at="lenses.data.value.at"
      />
    </div>
  </AsyncRegion>
</template>
