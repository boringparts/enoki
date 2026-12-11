<script setup lang="ts">
import {
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
  NavigationMenuRoot,
  TooltipProvider,
} from "reka-ui";
import { computed, onMounted, ref } from "vue";
import { RouterLink, RouterView, useRoute } from "vue-router";

import { views } from "./router.ts";
import {
  checkSession,
  sessionErrorMessage,
  sessionStatus,
  unlockSession,
} from "./state/api.ts";
import { useObservationTime } from "./state/observation-time.ts";
import ContentState from "./ui/ContentState.vue";
import CasesSkeleton from "./ui/skeletons/CasesSkeleton.vue";
import GlobalSkeleton from "./ui/skeletons/GlobalSkeleton.vue";
import NodeDirectorySkeleton from "./ui/skeletons/NodeDirectorySkeleton.vue";
import NodeSkeleton from "./ui/skeletons/NodeSkeleton.vue";
import ThemeControl from "./ui/ThemeControl.vue";
import ToastHost from "./ui/ToastHost.vue";
import TimelineControl from "./views/TimelineControl.vue";
import TopologyCanvas from "./views/TopologyCanvas.vue";
import UnlockDialog from "./views/UnlockDialog.vue";

const pending = ref(false);
const invalidKey = ref(false);
const unlockError = ref("");
const { at, replayLink } = useObservationTime();
const route = useRoute();
const fullCanvas = computed(
  () => route.name === "topology" && sessionStatus.value !== "locked",
);
const routeSkeleton = computed(() => {
  switch (route.name) {
    case "global":
      return GlobalSkeleton;
    case "nodes":
      return NodeDirectorySkeleton;
    case "node":
      return NodeSkeleton;
    case "cases":
      return CasesSkeleton;
    default:
      return undefined;
  }
});

onMounted(checkSession);

async function unlock(token: string): Promise<void> {
  if (pending.value) return;
  pending.value = true;
  invalidKey.value = false;
  unlockError.value = "";
  try {
    const result = await unlockSession(token);
    if (result === "rejected") invalidKey.value = true;
    if (typeof result === "object") unlockError.value = result.message;
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <TooltipProvider>
    <div
      class="flex min-h-dvh flex-col bg-paper text-ink antialiased"
      :class="{ 'h-dvh': fullCanvas }"
    >
      <header
        class="sticky top-0 shrink-0 border-b border-line bg-panel"
        :class="sessionStatus === 'locked' ? 'z-30' : 'z-5'"
      >
        <div
          class="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center px-2 sm:px-4 lg:px-8"
        >
          <div class="col-start-1 row-start-1 justify-self-start">
            <ThemeControl />
          </div>
          <NavigationMenuRoot
            aria-label="主导航"
            :inert="sessionStatus === 'locked'"
            class="col-start-2 row-start-1"
          >
            <NavigationMenuList class="flex h-14 items-stretch gap-1 sm:gap-5">
              <NavigationMenuItem
                v-for="view in views"
                :key="view.name"
                class="flex"
              >
                <RouterLink
                  v-slot="{ href, navigate, isExactActive }"
                  :to="replayLink({ name: view.name })"
                  custom
                >
                  <NavigationMenuLink
                    :href="href"
                    :active="isExactActive"
                    class="inline-flex items-center border-b-2 border-transparent px-1 text-sm font-medium whitespace-nowrap text-muted outline-none hover:text-action focus-visible:ring-2 focus-visible:ring-action/50 data-active:border-action data-active:text-action sm:px-1.5"
                    @click="navigate"
                    >{{ view.title }}</NavigationMenuLink
                  >
                </RouterLink>
              </NavigationMenuItem>
            </NavigationMenuList>
          </NavigationMenuRoot>
          <div
            v-if="sessionStatus === 'unlocked' || sessionStatus === 'checking'"
            :inert="sessionStatus === 'checking'"
            class="col-span-full row-start-2 mb-2 flex items-center justify-self-end"
            :class="
              at === undefined
                ? 'min-[360px]:col-span-1 min-[360px]:col-start-3 min-[360px]:row-start-1 min-[360px]:mb-0'
                : 'md:col-span-1 md:col-start-3 md:row-start-1 md:mb-0'
            "
          >
            <TimelineControl />
          </div>
        </div>
      </header>
      <main
        :class="
          fullCanvas
            ? 'relative flex min-h-0 flex-1 flex-col overflow-hidden'
            : 'mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 py-6 sm:px-8 sm:py-8'
        "
      >
        <RouterView v-if="sessionStatus === 'unlocked'" />
        <TopologyCanvas
          v-else-if="sessionStatus === 'checking' && fullCanvas"
          network-loading
          :selected="undefined"
        />
        <div
          v-else-if="sessionStatus === 'checking' && routeSkeleton"
          role="status"
          aria-busy="true"
          aria-label="正在检查会话"
          class="w-full min-w-0"
        >
          <component :is="routeSkeleton" />
        </div>
        <ContentState
          v-else-if="sessionStatus === 'unavailable'"
          kind="error"
          title="暂时无法检查会话"
          :message="sessionErrorMessage"
          :retry="checkSession"
          class="min-h-[50dvh]"
        />
      </main>
      <UnlockDialog
        v-if="sessionStatus === 'locked'"
        :pending="pending"
        :invalid-key="invalidKey"
        :error="unlockError"
        @submit="unlock"
      />
      <ToastHost />
    </div>
  </TooltipProvider>
</template>
