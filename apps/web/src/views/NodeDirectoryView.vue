<script setup lang="ts">
import { computed, shallowRef, useTemplateRef, watch } from "vue";
import { RouterLink } from "vue-router";

import { groupNodeCardBlocks } from "../blocks/node-card-blocks.ts";
import NodeCardBlockMetrics from "../blocks/NodeCardBlockMetrics.vue";
import { readNodeDirectory, readLensResults } from "../state/api.ts";
import { useObservationTime } from "../state/observation-time.ts";
import { useLensBlockRetries } from "../state/use-lens-block-retries.ts";
import { useScreenGroup } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import NodeDirectorySkeleton from "../ui/skeletons/NodeDirectorySkeleton.vue";
import NodeIndicatorDot from "./NodeIndicatorDot.vue";

const { replayLink } = useObservationTime();

const screen = useScreenGroup({
  syncLiveClock: true,
  sourceKey: "group:node-directory",
});
const { data: directory } = screen.query(
  () => true,
  (_sel, at, signal) => readNodeDirectory(at, signal),
);
const { data: lensResults } = screen.query(
  () => true,
  (_sel, at, signal) =>
    readLensResults({ scope: "node", kinds: ["meter", "stat"], at }, signal),
);

const { overrides, retrying, retryOutcome } = useLensBlockRetries(
  [() => lensResults.value],
  () => lensResults.value?.at,
);

const cardsByNode = computed(() =>
  groupNodeCardBlocks(lensResults.value?.items, overrides.value),
);

const directoryList = useTemplateRef<HTMLUListElement>("directoryList");
const layout = shallowRef<{
  columns: number;
  height: number;
  positions: { card: Element; column: number; top: number }[];
}>();

// Place the cards visually while leaving the list and its links in directory order.
watch(
  [directoryList, () => directory.value?.nodes],
  ([list], _previous, onCleanup) => {
    if (list === null) {
      layout.value = undefined;
      return;
    }
    const cards = Array.from(list.children);
    function placeCards(list: HTMLUListElement) {
      const style = getComputedStyle(list);
      const columns = Number(style.getPropertyValue("--directory-columns"));
      const gap = Number.parseFloat(style.rowGap);
      const bottoms = Array<number>(columns).fill(0);
      const previous = layout.value;
      // Vue keeps the keyed card elements through refresh and retries. A change
      // in columns or child order starts a fresh shortest-column placement.
      const keepColumns =
        previous?.columns === columns &&
        previous.positions.length === cards.length &&
        previous.positions.every(({ card }, index) => card === cards[index]);
      const positions = cards.map((card, index) => {
        const column = keepColumns
          ? previous.positions[index]!.column
          : bottoms.indexOf(Math.min(...bottoms));
        const top = bottoms[column]!;
        bottoms[column] = top + card.getBoundingClientRect().height + gap;
        return { card, column, top };
      });
      layout.value = {
        columns,
        height: Math.max(0, Math.max(...bottoms) - gap),
        positions,
      };
    }

    placeCards(list);
    let frame = 0;
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      // Updating the list's block size during resize delivery can defer its notification.
      frame = requestAnimationFrame(() => placeCards(list));
    });
    resize.observe(list);
    for (const card of cards) resize.observe(card, { box: "border-box" });
    onCleanup(() => {
      resize.disconnect();
      cancelAnimationFrame(frame);
    });
  },
  { flush: "post" },
);
</script>

<template>
  <AsyncRegion :state="screen">
    <template #skeleton>
      <NodeDirectorySkeleton class="directory-columns" />
    </template>
    <p v-if="directory?.nodes.length === 0" class="text-sm text-muted">
      暂无节点。
    </p>
    <ul
      v-else
      ref="directoryList"
      class="directory-columns relative"
      :style="layout && { height: `${layout.height}px` }"
    >
      <li
        v-for="(node, index) in directory?.nodes"
        :key="node.nodeId"
        :class="{ placed: layout?.positions[index] }"
        :style="
          layout?.positions[index] && {
            '--directory-column': layout.positions[index].column,
            top: `${layout.positions[index].top}px`,
          }
        "
      >
        <article
          :aria-label="node.title"
          class="group relative flex min-h-35 flex-col rounded-xl border border-line bg-panel px-4 py-4 transition-colors hover:border-action/60"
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
              <NodeCardBlockMetrics
                :blocks="cardsByNode.get(node.nodeId)"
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

<style scoped>
.directory-columns {
  --directory-columns: 1;
  --directory-gap: calc(var(--spacing) * 4);
  display: grid;
  grid-template-columns: repeat(var(--directory-columns), minmax(0, 1fr));
  align-items: start;
  gap: var(--directory-gap);
}

@media (width >= 640px) {
  .directory-columns {
    --directory-columns: 2;
  }
}

@media (width >= 1024px) {
  .directory-columns {
    --directory-columns: 3;
  }
}

@media (width >= 1280px) {
  .directory-columns {
    --directory-columns: 4;
  }
}

.placed {
  --directory-step: calc(
    (100% + var(--directory-gap)) / var(--directory-columns)
  );
  position: absolute;
  left: calc(var(--directory-column) * var(--directory-step));
  width: calc(var(--directory-step) - var(--directory-gap));
}
</style>
