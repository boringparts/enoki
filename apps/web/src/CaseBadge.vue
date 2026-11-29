<script setup lang="ts">
import { RouterLink } from "vue-router";

import { useObservationTime } from "./observation-time.ts";

defineProps<{ count: number; nodeId?: string | undefined }>();
const { replayLink } = useObservationTime();
</script>

<template>
  <RouterLink
    :to="
      replayLink(
        { path: '/cases' },
        nodeId === undefined ? {} : { node: nodeId },
      )
    "
    class="shrink-0 rounded-md border border-action/25 bg-action/5 px-2.5 py-1 text-sm font-medium text-action outline-none hover:bg-action/10 focus-visible:ring-2 focus-visible:ring-action/50"
    >{{ count }} 件在查案卷</RouterLink
  >
</template>
