<script setup lang="ts">
import { LockKeyhole } from "@lucide/vue";
import {
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
  NavigationMenuRoot,
} from "reka-ui";
import { computed, onMounted, ref } from "vue";
import { RouterLink, RouterView, useRoute } from "vue-router";

import {
  checkSession,
  lockSession,
  sessionStatus,
  unlockSession,
} from "./api.ts";
import { useObservationTime } from "./observation-time.ts";
import { views } from "./router.ts";
import TimelineControl from "./TimelineControl.vue";
import UnlockDialog from "./UnlockDialog.vue";

const pending = ref(false);
const unlockError = ref("");
const { at, replayLink } = useObservationTime();
const route = useRoute();
const fullCanvas = computed(
  () => route.name === "topology" && sessionStatus.value === "unlocked",
);

onMounted(checkSession);

function clearToken(): void {
  unlockError.value = "";
  lockSession();
}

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
  <div
    class="flex min-h-dvh flex-col bg-paper text-ink antialiased"
    :class="{ 'h-dvh': fullCanvas }"
  >
    <header class="sticky top-0 z-5 shrink-0 border-b border-line bg-panel">
      <div
        class="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center px-2 sm:px-4 lg:px-8"
      >
        <NavigationMenuRoot aria-label="主导航" class="col-start-2 row-start-1">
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
          class="col-span-full row-start-2 mb-2 flex items-center justify-self-end gap-1 sm:gap-2"
          :class="
            at === undefined
              ? 'min-[360px]:col-span-1 min-[360px]:col-start-3 min-[360px]:row-start-1 min-[360px]:mb-0'
              : 'md:col-span-1 md:col-start-3 md:row-start-1 md:mb-0'
          "
        >
          <TimelineControl />
          <button
            type="button"
            aria-label="清除密钥"
            title="清除密钥"
            class="icon-button"
            @click="clearToken"
          >
            <LockKeyhole :size="18" />
          </button>
        </div>
      </div>
    </header>
    <main
      :class="
        fullCanvas
          ? 'relative min-h-0 flex-1 overflow-hidden'
          : 'mx-auto w-full max-w-7xl px-4 py-6 sm:px-8 sm:py-8'
      "
    >
      <RouterView v-if="sessionStatus === 'unlocked'" />
      <div
        v-else-if="sessionStatus === 'unavailable'"
        class="flex flex-wrap items-center gap-4 text-sm"
        role="status"
      >
        <p>暂时无法连接中心。</p>
        <button
          type="button"
          class="font-medium text-action underline underline-offset-4"
          @click="checkSession"
        >
          重试
        </button>
      </div>
    </main>
    <UnlockDialog
      :open="sessionStatus === 'locked'"
      :pending="pending"
      :error="unlockError"
      @submit="unlock"
    />
  </div>
</template>
