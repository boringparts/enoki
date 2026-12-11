<script setup lang="ts">
import AlertList from "../alerts/AlertList.vue";
import SurfaceBlocks from "../blocks/SurfaceBlocks.vue";
import ProbeList from "../probes/ProbeList.vue";
import {
  readActiveAlerts,
  readLensResults,
  readProbeResults,
} from "../state/api.ts";
import { useScreenGroup } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import ContentState from "../ui/ContentState.vue";
import GlobalSkeleton from "../ui/skeletons/GlobalSkeleton.vue";

const screen = useScreenGroup({
  syncLiveClock: true,
  sourceKey: "group:global",
});
const alerts = screen.query(
  () => true,
  (_, at, signal) => readActiveAlerts({}, at, signal),
);
const probes = screen.query(
  () => true,
  (_, at, signal) =>
    readProbeResults({ include: ["recent", "availability"] }, at, signal),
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
    <div
      v-if="alerts.data.value && probes.data.value && lenses.data.value"
      class="flex flex-1 flex-col gap-5"
    >
      <AlertList
        :alerts="alerts.data.value.alerts"
        :observation-at="alerts.data.value.at"
        show-node
      />
      <ProbeList
        :probes="probes.data.value.items"
        :observation-at="probes.data.value.at"
      />
      <SurfaceBlocks
        :outcomes="lenses.data.value.items"
        :observation-at="lenses.data.value.at"
      >
        <template #empty>
          <ContentState
            v-if="
              alerts.data.value.alerts.length === 0 &&
              probes.data.value.items.length === 0
            "
            kind="empty"
            title="暂无概览内容"
            class="min-h-[50dvh]"
          />
        </template>
      </SurfaceBlocks>
    </div>
  </AsyncRegion>
</template>
