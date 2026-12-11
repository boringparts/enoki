<script setup lang="ts">
import { Check, Monitor, Moon, Sun } from "@lucide/vue";
import {
  DropdownMenuContent,
  DropdownMenuItemIndicator,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from "reka-ui";
import { onBeforeUnmount, onMounted, ref } from "vue";

const choices = {
  system: { label: "跟随系统", icon: Monitor },
  light: { label: "亮色", icon: Sun },
  dark: { label: "暗色", icon: Moon },
};

const root = document.documentElement;
const initial = root.dataset.themeChoice;
const choice = ref<keyof typeof choices>(
  initial === "light" || initial === "dark" ? initial : "system",
);
const system = matchMedia("(prefers-color-scheme: dark)");

function apply() {
  root.dataset.themeChoice = choice.value;
  root.dataset.theme =
    choice.value === "system"
      ? system.matches
        ? "dark"
        : "light"
      : choice.value;
}

function change(value: unknown) {
  if (value !== "light" && value !== "dark" && value !== "system") return;
  choice.value = value;
  apply();
  try {
    localStorage.setItem("enoki.theme", value);
  } catch {
    // The current page can still use the selected theme.
  }
}

onMounted(() => {
  apply();
  system.addEventListener("change", apply);
});
onBeforeUnmount(() => system.removeEventListener("change", apply));
</script>

<template>
  <DropdownMenuRoot :modal="false">
    <DropdownMenuTrigger as-child>
      <button
        type="button"
        aria-label="主题"
        class="inline-grid size-8 cursor-pointer place-items-center rounded-lg text-muted outline-none hover:bg-paper hover:text-ink focus-visible:ring-2 focus-visible:ring-action/50 sm:size-9"
      >
        <component :is="choices[choice].icon" :size="16" aria-hidden="true" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent
        align="start"
        :side-offset="6"
        class="z-40 min-w-32 rounded-lg border border-line bg-panel p-1 text-sm text-ink shadow-lg"
      >
        <DropdownMenuRadioGroup
          :model-value="choice"
          @update:model-value="change"
        >
          <DropdownMenuRadioItem
            v-for="(option, value) in choices"
            :key="value"
            :value="value"
            class="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 outline-none data-[highlighted]:bg-paper"
          >
            <component :is="option.icon" :size="15" aria-hidden="true" />
            <span class="flex-1">{{ option.label }}</span>
            <DropdownMenuItemIndicator>
              <Check :size="15" aria-hidden="true" />
            </DropdownMenuItemIndicator>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
