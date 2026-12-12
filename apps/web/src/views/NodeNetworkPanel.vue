<script setup lang="ts">
import type { ScopedAddress } from "@enoki/core";
import { ChevronDown } from "@lucide/vue";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "reka-ui";
import { computed, ref } from "vue";

const props = defineProps<{
  addresses: readonly ScopedAddress[];
}>();

const hostOpen = ref(false);

const globalAddresses = computed(() =>
  props.addresses.filter((entry) => entry.scope === "global"),
);
const lanAddresses = computed(() =>
  props.addresses.filter((entry) => entry.scope === "lan"),
);
const hostAddresses = computed(() =>
  props.addresses.filter((entry) => entry.scope === "host"),
);

function addressKey(entry: ScopedAddress): string {
  return `${entry.scope}:${entry.scopeKey}:${entry.addressRole}:${entry.claimAuthority}:${entry.address}`;
}
</script>

<template>
  <div class="space-y-5">
    <section v-if="addresses.length" class="space-y-3">
      <h2 class="font-semibold">受管地址</h2>
      <div
        class="divide-y divide-line rounded-lg border border-line bg-panel px-3 text-sm"
      >
        <div v-if="globalAddresses.length" class="space-y-2 py-3">
          <h3 class="text-xs font-medium text-muted">全局</h3>
          <ul class="space-y-1.5">
            <li
              v-for="entry in globalAddresses"
              :key="addressKey(entry)"
              class="flex flex-wrap items-center gap-2"
            >
              <span class="min-w-0 font-mono text-xs wrap-anywhere sm:text-sm">
                {{ entry.address }}
              </span>
              <span
                v-if="entry.addressRole === 'egress'"
                class="shrink-0 rounded border border-line bg-paper px-1.5 py-0.5 text-xs text-muted"
              >
                全局出口
              </span>
            </li>
          </ul>
        </div>
        <div v-if="lanAddresses.length" class="space-y-2 py-3">
          <h3 class="text-xs font-medium text-muted">局域网</h3>
          <ul class="space-y-1.5">
            <li
              v-for="entry in lanAddresses"
              :key="addressKey(entry)"
              class="font-mono text-xs wrap-anywhere sm:text-sm"
            >
              {{ entry.address }}
            </li>
          </ul>
        </div>
        <div v-if="hostAddresses.length" class="py-3">
          <CollapsibleRoot v-model:open="hostOpen" unmount-on-hide>
            <CollapsibleTrigger
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded text-left text-xs font-medium text-muted outline-none hover:text-action focus-visible:ring-2 focus-visible:ring-action/50"
            >
              <span>本机内部（{{ hostAddresses.length }}）</span>
              <ChevronDown
                :size="16"
                aria-hidden="true"
                class="shrink-0 transition-transform duration-150"
                :class="hostOpen ? 'rotate-180' : ''"
              />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ul class="mt-2 space-y-1.5">
                <li
                  v-for="entry in hostAddresses"
                  :key="addressKey(entry)"
                  class="font-mono text-xs wrap-anywhere sm:text-sm"
                >
                  {{ entry.address }}
                </li>
              </ul>
            </CollapsibleContent>
          </CollapsibleRoot>
        </div>
      </div>
    </section>
    <slot name="adjacent-nodes" />
  </div>
</template>
