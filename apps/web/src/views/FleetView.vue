<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";

import FleetCardMetrics from "../blocks/FleetCardMetrics.vue";
import { groupNodeCompactCards } from "../blocks/node-compact-cards.ts";
import { readFleet, readLensResults } from "../state/api.ts";
import { useObservationTime } from "../state/observation-time.ts";
import { useLensCardRetries } from "../state/use-lens-retries.ts";
import { useScreenGroup } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import FleetSkeleton from "../ui/skeletons/FleetSkeleton.vue";
import NodeIndicatorDot from "./NodeIndicatorDot.vue";

const { replayLink } = useObservationTime();

const screen = useScreenGroup({
  syncLiveClock: true,
  sourceKey: "group:fleet",
});
const { data: fleet } = screen.query(
  () => true,
  (_sel, at, signal) => readFleet(at, signal),
);
const { data: lensResults } = screen.query(
  () => true,
  (_sel, at, signal) =>
    readLensResults({ scope: "node", kinds: ["meter", "stat"], at }, signal),
);

const { overrides, retrying, retryOutcome } = useLensCardRetries(
  [() => lensResults.value],
  () => lensResults.value?.at,
);

const cardsByNode = computed(() =>
  groupNodeCompactCards(lensResults.value?.items, overrides.value),
);
</script>

<template>
  <AsyncRegion :state="screen">
    <template #skeleton>
      <FleetSkeleton />
    </template>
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
          <RouterLink
            v-slot="{ href, navigate }"
            :to="replayLink({ path: node.href })"
            custom
          >
            <div class="grow space-y-3">
              <a
                :href="href"
                class="block rounded outline-none group-hover:text-action after:absolute after:inset-0 after:z-1 after:rounded-xl after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-action/50"
                @click="navigate"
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
              </a>
              <FleetCardMetrics
                :cards="cardsByNode.get(node.nodeId)"
                :observation-at="lensResults?.at"
                :retrying="retrying"
                @click="navigate"
                @retry="retryOutcome"
              />
            </div>
          </RouterLink>
        </article>
      </li>
    </ul>
  </AsyncRegion>
</template>
