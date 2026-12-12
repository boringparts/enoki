<script setup lang="ts">
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "reka-ui";
import { computed } from "vue";
import { RouterLink, useRoute } from "vue-router";

import AlertInspector from "../alerts/AlertInspector.vue";
import ProbeInspector from "../probes/ProbeInspector.vue";
import { readCases } from "../state/api.ts";
import { formatLocalTimestamp } from "../state/local-time.ts";
import { useObservationTime } from "../state/observation-time.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import { resolveGuardRuleTarget } from "../ui/guard-rule.ts";
import GuardRuleInspector from "../ui/GuardRuleInspector.vue";
import CasesSkeleton from "../ui/skeletons/CasesSkeleton.vue";

const route = useRoute();
const { at, replayLink } = useObservationTime();
const casesQuery = useScreenQuery(
  () => ({
    node: typeof route.query.node === "string" ? route.query.node : undefined,
  }),
  readCases,
  { syncLiveClock: true, sourceKey: "screen:cases" },
);
const data = casesQuery.data;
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

function guardRuleEntries(ruleIds: readonly string[]) {
  return ruleIds.map((ruleId) => ({
    ruleId,
    target: resolveGuardRuleTarget(ruleId),
  }));
}
</script>

<template>
  <RouterLink
    v-if="typeof route.query.node === 'string'"
    :to="replayLink({ path: '/cases' })"
    class="mb-4 inline-block text-sm font-medium text-action hover:underline"
    >查看全部案卷</RouterLink
  >
  <AsyncRegion
    :state="casesQuery"
    :empty-title="data?.cases.length === 0 ? '暂无案卷' : undefined"
  >
    <template #skeleton>
      <CasesSkeleton />
    </template>
    <div v-if="data" class="min-w-0 space-y-6">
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
                {{ formatLocalTimestamp(file.archivedAt ?? file.updatedAt) }}
              </time>
            </div>
            <div class="flex flex-wrap items-baseline gap-2">
              <p class="text-sm wrap-anywhere">{{ file.verdict }}</p>
              <span
                v-if="at !== undefined && file.verdictScope === 'current'"
                class="rounded-full border border-line bg-paper px-2 py-0.5 text-xs font-medium text-muted"
                >当前保存结论</span
              >
            </div>
            <ul
              v-if="file.nodeIds.length"
              aria-label="关联节点"
              class="flex flex-wrap gap-x-4 gap-y-1 text-sm"
            >
              <li v-for="nodeId in file.nodeIds" :key="nodeId">
                <RouterLink
                  v-if="nodes.get(nodeId)"
                  :to="replayLink({ path: nodes.get(nodeId)!.href })"
                  class="font-medium text-action hover:underline"
                >
                  {{ nodes.get(nodeId)!.title }}
                </RouterLink>
              </li>
            </ul>
            <p
              v-if="file.resolution && 'exemption' in file.resolution"
              class="text-sm text-muted"
            >
              免测（{{ file.resolution.exemption }}）
            </p>
            <div
              v-if="file.resolution && 'ruleIds' in file.resolution"
              class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm"
            >
              <span class="text-muted">守护规则</span>
              <template
                v-for="entry in guardRuleEntries(file.resolution.ruleIds)"
                :key="entry.ruleId"
              >
                <AlertInspector
                  v-if="entry.target.kind === 'alert'"
                  :alert-id="entry.target.alertId"
                  :alert-key="entry.target.alertKey"
                  :title="entry.ruleId"
                  :description="entry.target.description"
                  :kind="entry.target.alertKind"
                />
                <ProbeInspector
                  v-else-if="entry.target.kind === 'probe'"
                  :probe-id="entry.target.probeId"
                  :name="entry.ruleId"
                />
                <GuardRuleInspector v-else :rule-id="entry.target.ruleId" />
              </template>
            </div>
            <CollapsibleRoot
              v-if="file.entries.length"
              unmount-on-hide
              class="text-sm text-muted"
            >
              <CollapsibleTrigger
                class="cursor-pointer outline-none hover:text-action focus-visible:ring-2 focus-visible:ring-action/50"
              >
                排障过程
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ol class="mt-2 space-y-2 border-l border-line pl-3">
                  <li
                    v-for="entry in file.entries"
                    :key="entry.entryId"
                    class="wrap-anywhere"
                  >
                    <span class="mr-2">{{ entryLabels[entry.kind] }}</span>
                    <span class="text-ink">{{ entry.text }}</span>
                    <time
                      class="ml-2 text-xs tabular-nums"
                      :datetime="new Date(entry.at).toISOString()"
                      >{{ formatLocalTimestamp(entry.at) }}</time
                    >
                  </li>
                </ol>
              </CollapsibleContent>
            </CollapsibleRoot>
          </article>
        </div>
      </section>
    </div>
  </AsyncRegion>
</template>
