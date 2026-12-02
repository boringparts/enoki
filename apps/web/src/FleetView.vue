<script setup lang="ts">
import { fleetSurfaceSchema } from "@enoki/core";
import { RouterLink } from "vue-router";

import CompactBlocks from "./CompactBlocks.vue";
import NodeIndicatorDot from "./NodeIndicatorDot.vue";
import { useObservationTime } from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurface } from "./use-surface.ts";

const { replayLink } = useObservationTime();

const {
  data: fleet,
  failed,
  reload,
} = useSurface(
  () => "/api/nodes",
  (value) => fleetSurfaceSchema.parse(value),
);
</script>

<template>
  <SurfaceStatus
    :failed="failed"
    :loading="fleet === undefined"
    @retry="reload"
  >
    <p v-if="fleet?.nodes.length === 0" class="text-sm text-muted">
      暂无节点。
    </p>
    <ul
      v-else
      class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
    >
      <li v-for="node in fleet?.nodes" :key="node.nodeId">
        <RouterLink
          :to="replayLink({ path: node.href })"
          class="flex h-full min-h-35 flex-col rounded-xl border border-line bg-panel outline-none transition-colors hover:border-action/60 focus-visible:ring-2 focus-visible:ring-action/50"
        >
          <div class="grow space-y-3 px-4 py-4">
            <div>
              <div class="flex items-center gap-2">
                <NodeIndicatorDot :indicator="node.nodeIndicator" />
                <h2 class="min-w-0 font-semibold wrap-break-word">
                  {{ node.title }}
                </h2>
                <span
                  v-if="node.checks.length"
                  class="ml-auto shrink-0 text-xs text-muted tabular-nums"
                  >{{ node.checks.length }} 项检查</span
                >
              </div>
              <p v-if="node.role" class="mt-1 text-sm text-muted">
                {{ node.role }}
              </p>
            </div>
            <CompactBlocks :blocks="node.blocks" />
          </div>
        </RouterLink>
      </li>
    </ul>
  </SurfaceStatus>
</template>
