<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";

import { readFleet, readLensResults } from "./api.ts";
import CompactBlocks from "./CompactBlocks.vue";
import { groupNodeCompactCards } from "./node-compact-cards.ts";
import NodeIndicatorDot from "./NodeIndicatorDot.vue";
import { useObservationTime } from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useScreenGroup } from "./use-surface.ts";

const { replayLink } = useObservationTime();

const screen = useScreenGroup();
const {
  data: fleet,
  loading: fleetLoading,
  failed: fleetFailed,
} = screen.query(
  () => true,
  (_sel, at, signal) => readFleet(at, signal),
);
const {
  data: lensResults,
  loading: lensesLoading,
  failed: lensesFailed,
} = screen.query(
  () => true,
  (_sel, at, signal) =>
    readLensResults({ scope: "node", kinds: ["meter", "stat"], at }, signal),
);

const cardsByNode = computed(() =>
  groupNodeCompactCards(lensResults.value?.items),
);
</script>

<template>
  <SurfaceStatus
    :failed="screen.failed.value || fleetFailed || lensesFailed"
    :loading="
      fleetLoading ||
      lensesLoading ||
      fleet === undefined ||
      lensResults === undefined
    "
    :last-success-at="screen.lastSuccessAt.value"
    @retry="screen.reload()"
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
              </div>
              <p v-if="node.role" class="mt-1 text-sm text-muted">
                {{ node.role }}
              </p>
            </div>
            <CompactBlocks
              :blocks="cardsByNode.get(node.nodeId)?.blocks ?? []"
              :outcomes="cardsByNode.get(node.nodeId)?.outcomes"
            />
          </div>
        </RouterLink>
      </li>
    </ul>
  </SurfaceStatus>
</template>
