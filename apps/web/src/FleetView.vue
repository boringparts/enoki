<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";

import { readFleet, readLensResults } from "./api.ts";
import CompactBlocks from "./CompactBlocks.vue";
import {
  groupNodeCompactCards,
  type NodeCompactCardGroup,
} from "./node-compact-cards.ts";
import NodeIndicatorDot from "./NodeIndicatorDot.vue";
import { useObservationTime } from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useLensCardRetries } from "./use-lens-retries.ts";
import { useScreenGroup } from "./use-surface.ts";

const { replayLink } = useObservationTime();

const screen = useScreenGroup({ syncLiveClock: true });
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

const { overrides, retrying, retryOutcome } = useLensCardRetries(
  [() => lensResults.value],
  () => lensResults.value?.at,
);

const cardsByNode = computed(() => {
  const grouped = groupNodeCompactCards(lensResults.value?.items);
  if (overrides.value.size === 0) return grouped;
  const resolved = new Map<string, NodeCompactCardGroup>();
  for (const [nodeId, group] of grouped) {
    const outcomes = group.outcomes
      .map((item) => overrides.value.get(item.blockId)?.item ?? item)
      .filter((item) => item.status !== "not_applicable");
    const blocks = outcomes.flatMap((item) =>
      item.status === "available" ? [item.block] : [],
    );
    resolved.set(nodeId, { outcomes, blocks });
  }
  return resolved;
});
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
        <article
          :aria-label="node.title"
          class="group relative flex h-full min-h-35 flex-col rounded-xl border border-line bg-panel px-4 py-4 transition-colors hover:border-action/60"
        >
          <div class="grow space-y-3">
            <RouterLink
              :to="replayLink({ path: node.href })"
              class="block rounded outline-none group-hover:text-action after:absolute after:inset-0 after:z-1 after:rounded-xl after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-action/50"
            >
              <div class="flex items-center gap-2">
                <NodeIndicatorDot :indicator="node.nodeIndicator" />
                <h2 class="min-w-0 font-semibold wrap-break-word">
                  {{ node.title }}
                </h2>
              </div>
              <p v-if="node.role" class="mt-1 text-sm text-muted">
                {{ node.role }}
              </p>
            </RouterLink>
            <CompactBlocks
              :blocks="cardsByNode.get(node.nodeId)?.blocks ?? []"
              :outcomes="cardsByNode.get(node.nodeId)?.outcomes"
              :retrying="retrying"
              @retry="retryOutcome"
            />
          </div>
        </article>
      </li>
    </ul>
  </SurfaceStatus>
</template>
