<script setup lang="ts">
import { caseSurfaceSchema } from "@enoki/core";
import { computed } from "vue";
import { RouterLink, useRoute } from "vue-router";

import CheckInspector from "./CheckInspector.vue";
import {
  displayObservationTime,
  useObservationTime,
} from "./observation-time.ts";
import SectionView from "./SectionView.vue";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurface } from "./use-surface.ts";

const route = useRoute();
const { replayLink } = useObservationTime();
const { data, failed, reload } = useSurface(
  () =>
    typeof route.query.node === "string"
      ? `/api/cases?node=${encodeURIComponent(route.query.node)}`
      : "/api/cases",
  (value) => caseSurfaceSchema.parse(value),
);
const groups = computed(() => [
  {
    title: "在查",
    cases:
      data.value?.cases.filter(({ archivedAt }) => archivedAt === undefined) ??
      [],
  },
  {
    title: "已归档",
    cases:
      data.value?.cases.filter(({ archivedAt }) => archivedAt !== undefined) ??
      [],
  },
]);
const nodes = computed(
  () => new Map(data.value?.nodes.map((node) => [node.nodeId, node])),
);
const entryLabels = {
  hypothesis_rejected: "证伪",
  finding: "发现",
  decision: "决策",
};
</script>

<template>
  <SectionView title="案卷">
    <RouterLink
      v-if="typeof route.query.node === 'string'"
      :to="replayLink({ path: '/cases' })"
      class="text-sm font-medium text-forest hover:underline"
      >查看全部案卷</RouterLink
    >
  </SectionView>
  <SurfaceStatus :failed="failed" :loading="data === undefined" @retry="reload">
    <div v-if="data" class="mt-5 max-w-4xl space-y-6">
      <section
        v-for="group in groups"
        v-show="group.cases.length"
        :key="group.title"
        class="space-y-2"
      >
        <h2 class="text-sm font-semibold text-muted">{{ group.title }}</h2>
        <div
          class="divide-y divide-line rounded-xl border border-line bg-panel px-4"
        >
          <article
            v-for="file in group.cases"
            :id="file.caseId"
            :key="file.caseId"
            class="space-y-2 py-4"
          >
            <div
              class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"
            >
              <h3 class="text-lg font-semibold wrap-anywhere">
                {{ file.title }}
              </h3>
              <time
                class="text-xs tabular-nums text-muted"
                :datetime="
                  new Date(file.archivedAt ?? file.updatedAt).toISOString()
                "
              >
                {{ displayObservationTime(file.archivedAt ?? file.updatedAt) }}
              </time>
            </div>
            <p class="text-sm wrap-anywhere">{{ file.verdict }}</p>
            <ul
              v-if="file.nodeIds.length"
              aria-label="关联节点"
              class="flex flex-wrap gap-x-4 gap-y-1 text-sm"
            >
              <li v-for="nodeId in file.nodeIds" :key="nodeId">
                <RouterLink
                  v-if="nodes.get(nodeId)"
                  :to="replayLink({ path: nodes.get(nodeId)!.href })"
                  class="font-medium text-forest hover:underline"
                >
                  {{ nodes.get(nodeId)!.title }}
                </RouterLink>
              </li>
            </ul>
            <p
              v-if="file.resolution && 'exemption' in file.resolution"
              class="text-sm text-muted"
            >
              免测 · {{ file.resolution.exemption }}
            </p>
            <div
              v-if="file.resolution && 'checkIds' in file.resolution"
              class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm"
            >
              <span class="text-muted">守护检查</span>
              <CheckInspector
                v-for="checkId in file.resolution.checkIds"
                :key="checkId"
                :check-id="checkId"
                :name="checkId"
              />
            </div>
            <details v-if="file.entries.length" class="text-sm text-muted">
              <summary class="cursor-pointer">排障过程</summary>
              <ol class="mt-2 space-y-2 border-l border-line pl-3">
                <li
                  v-for="(entry, index) in file.entries"
                  :key="index"
                  class="wrap-anywhere"
                >
                  <span>{{ entryLabels[entry.kind] }} · </span>
                  <span class="text-ink">{{ entry.text }}</span>
                  <time
                    class="ml-2 text-xs tabular-nums"
                    :datetime="new Date(entry.at).toISOString()"
                    >{{ displayObservationTime(entry.at) }}</time
                  >
                </li>
              </ol>
            </details>
          </article>
        </div>
      </section>
    </div>
  </SurfaceStatus>
</template>
