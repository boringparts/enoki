<script setup lang="ts">
import { fleetSurfaceSchema } from "@enoki/core";
import { RouterLink } from "vue-router";

import CompactBlocks from "./CompactBlocks.vue";
import { indicatorClasses, indicatorLabels } from "./node-indicator.ts";
import { useObservationTime } from "./observation-time.ts";
import SectionView from "./SectionView.vue";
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
  <SectionView title="节点" />
  <SurfaceStatus
    :failed="failed"
    :loading="fleet === undefined"
    @retry="reload"
  >
    <p v-if="fleet?.nodes.length === 0" class="py-8 text-sm text-muted">
      暂无节点。
    </p>
    <ul
      v-else
      class="grid grid-cols-1 gap-4 py-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
    >
      <li v-for="node in fleet?.nodes" :key="node.nodeId">
        <RouterLink
          :to="replayLink({ path: node.href })"
          class="flex h-full min-h-35 flex-col rounded-xl border border-line bg-panel outline-none transition-colors hover:border-forest/60 focus-visible:ring-2 focus-visible:ring-forest/50"
        >
          <div class="grow space-y-3 px-4 py-4">
            <div>
              <h2 class="font-semibold wrap-break-word">{{ node.title }}</h2>
              <p v-if="node.role" class="mt-1 text-sm text-muted">
                {{ node.role }}
              </p>
            </div>
            <CompactBlocks :blocks="node.blocks" />
          </div>
          <p
            class="flex items-center gap-2 border-t border-line px-4 py-2.5 text-xs text-muted"
          >
            <span
              v-if="
                node.nodeIndicator !== 'unchecked' &&
                node.nodeIndicator !== 'healthy'
              "
              class="size-2 shrink-0 rounded-full"
              :class="indicatorClasses[node.nodeIndicator]"
              aria-hidden="true"
            />
            {{ indicatorLabels[node.nodeIndicator] }}
            <span v-if="node.checks.length" class="ml-auto tabular-nums"
              >{{ node.checks.length }} 项检查</span
            >
          </p>
        </RouterLink>
      </li>
    </ul>
  </SurfaceStatus>
</template>
