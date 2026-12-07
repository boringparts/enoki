<script setup lang="ts">
import {
  formatUnitValue,
  lensUnits,
  type ActiveAlert,
  type AlertSeverity,
} from "@enoki/core";
import { RouterLink } from "vue-router";

import { formatProgrammaticReading } from "../blocks/unit-format.ts";
import {
  displayObservationTime,
  useObservationTime,
} from "../state/observation-time.ts";
import AlertInspector from "./AlertInspector.vue";

const {
  alerts,
  observationAt,
  showNode = false,
} = defineProps<{
  alerts: readonly ActiveAlert[];
  observationAt?: number | undefined;
  showNode?: boolean | undefined;
}>();

const { effectiveAt, replayLink } = useObservationTime();
const resolvedAt = () => observationAt ?? effectiveAt.value;

const severityLabels: Record<AlertSeverity, string> = {
  critical: "严重",
  warning: "预警",
};

const severityClasses: Record<AlertSeverity, string> = {
  critical: "border-rose-200 bg-rose-50 text-rose-800",
  warning: "border-amber-200 bg-amber-50 text-amber-800",
};

function formatDuration(activeSince: number): string {
  const deltaMs = Math.max(0, resolvedAt() - activeSince);
  return formatUnitValue(deltaMs, lensUnits.duration);
}
</script>

<template>
  <section
    v-if="alerts.length > 0"
    aria-label="活跃告警"
    class="rounded-xl border border-line bg-panel px-4 sm:px-5"
  >
    <ul class="divide-y divide-line">
      <li
        v-for="alert in alerts"
        :key="`${alert.alertKey}:${alert.subjectNodeId ?? 'global'}`"
        class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2.5 text-sm"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-2.5">
          <span
            class="inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-semibold"
            :class="severityClasses[alert.severity]"
          >
            {{ severityLabels[alert.severity] }}
          </span>
          <template v-if="showNode && alert.subjectNodeId">
            <RouterLink
              :to="
                replayLink({
                  path: `/nodes/${encodeURIComponent(alert.subjectNodeId)}`,
                })
              "
              class="font-semibold text-ink whitespace-nowrap hover:text-action hover:underline"
            >
              {{ alert.subjectTitle ?? alert.subjectNodeId }}
            </RouterLink>
            <span class="text-muted select-none" aria-hidden="true">·</span>
          </template>
          <AlertInspector
            :alert-id="alert.alertId"
            :alert-key="alert.alertKey"
            :title="alert.title"
            :description="alert.description"
            :kind="alert.kind"
            :revision-id="alert.revisionId"
          />
        </div>
        <div
          class="flex shrink-0 items-baseline gap-3 tabular-nums whitespace-nowrap"
        >
          <span
            v-if="alert.reading !== undefined"
            class="font-semibold text-ink"
            :title="
              formatProgrammaticReading(alert.reading, resolvedAt())?.title
            "
          >
            {{ formatProgrammaticReading(alert.reading, resolvedAt())?.text }}
          </span>
          <span
            class="text-xs text-muted"
            :title="displayObservationTime(alert.activeSince)"
          >
            {{ formatDuration(alert.activeSince) }}
          </span>
        </div>
      </li>
    </ul>
  </section>
</template>
