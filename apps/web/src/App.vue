<script setup lang="ts">
import { AlertCircle } from "@lucide/vue";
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
import { checkSession, sessionStatus, unlockSession } from "./state/api.ts";
import { useObservationTime } from "./state/observation-time.ts";
import SessionSkeleton from "./ui/skeletons/SessionSkeleton.vue";
import ThemeControl from "./ui/ThemeControl.vue";
import ToastHost from "./ui/ToastHost.vue";
import TimelineControl from "./views/TimelineControl.vue";
import UnlockDialog from "./views/UnlockDialog.vue";

const pending = ref(false);
const unlockError = ref("");
const { at, replayLink } = useObservationTime();
const route = useRoute();
const fullCanvas = computed(
  () => route.name === "topology" && sessionStatus.value === "unlocked",
);

onMounted(checkSession);

async function unlock(token: string): Promise<void> {
  if (pending.value) return;
  pending.value = true;
  unlockError.value = "";
  try {
    const result = await unlockSession(token);
    if (result === "rejected") unlockError.value = "密钥无效，请重试。";
    if (result === "unavailable")
      unlockError.value = "暂时无法连接中心，请重试。";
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
            v-if="sessionStatus === 'unlocked'"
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
            ? 'relative min-h-0 flex-1 overflow-hidden'
            : 'mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 py-6 sm:px-8 sm:py-8'
        "
      >
        <RouterView v-if="sessionStatus === 'unlocked'" />
        <div
          v-else-if="sessionStatus === 'checking'"
          role="status"
          aria-busy="true"
          aria-label="正在检查会话"
          class="w-full min-w-0"
        >
          <SessionSkeleton />
        </div>
        <div
          v-else-if="sessionStatus === 'unavailable'"
          role="alert"
          class="flex min-h-[50dvh] w-full flex-1 items-center justify-center p-4"
        >
          <div
            class="w-full max-w-md rounded-xl border border-line bg-panel p-6 text-center shadow-sm"
          >
            <div
              class="mx-auto mb-3 inline-grid size-10 place-items-center rounded-full border border-line bg-paper text-muted"
              aria-hidden="true"
            >
              <AlertCircle :size="18" />
            </div>
            <h2 class="text-base font-semibold text-ink">暂时无法连接中心</h2>
            <p class="mt-1.5 text-sm text-muted">
              中心服务当前不可达，请确认服务已启动或网络连接正常后重试。
            </p>
            <button
              type="button"
              class="mt-4 inline-flex h-9 cursor-pointer items-center justify-center rounded-lg bg-action px-4 text-sm font-medium text-on-action outline-none hover:bg-ink focus-visible:ring-2 focus-visible:ring-action/50"
              @click="checkSession"
            >
              重试
            </button>
          </div>
        </div>
      </main>
      <UnlockDialog
        v-if="sessionStatus === 'locked'"
        :pending="pending"
        :error="unlockError"
        @submit="unlock"
      />
      <ToastHost />
    </div>
  </TooltipProvider>
</template>
