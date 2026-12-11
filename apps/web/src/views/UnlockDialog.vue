<script setup lang="ts">
import { onMounted, ref, useTemplateRef } from "vue";

defineProps<{ pending: boolean; invalidKey: boolean; error: string }>();
const emit = defineEmits<{ submit: [token: string] }>();
const value = ref("");
const keyInput = useTemplateRef<HTMLInputElement>("keyInput");
const title = document.title || "enoki";

onMounted(() => keyInput.value?.focus({ preventScroll: true }));

function submit(): void {
  const token = value.value.trim();
  if (!token) return;
  value.value = "";
  emit("submit", token);
}
</script>

<template>
  <Teleport to="body">
    <div
      aria-hidden="true"
      class="fixed inset-0 z-10 bg-scrim/20 backdrop-blur-sm"
    />
    <div
      class="pointer-events-none fixed inset-x-0 top-14 bottom-0 z-20 grid place-items-center p-4"
    >
      <section
        role="dialog"
        aria-labelledby="enoki-unlock-title"
        class="pointer-events-auto max-h-full w-full max-w-sm overflow-y-auto rounded-2xl border border-line bg-panel p-7 shadow-2xl shadow-action/15 sm:p-9"
      >
        <h2
          id="enoki-unlock-title"
          class="mb-7 text-2xl font-semibold tracking-tight wrap-anywhere text-ink"
        >
          解锁 {{ title }}
        </h2>
        <form
          class="space-y-4"
          :aria-describedby="error ? 'enoki-unlock-error' : undefined"
          @submit.prevent="submit"
        >
          <div>
            <label
              class="mb-2 block text-sm font-medium text-ink"
              for="enoki-key"
              >访问密钥</label
            >
            <input
              id="enoki-key"
              ref="keyInput"
              v-model="value"
              type="password"
              autocomplete="off"
              required
              :disabled="pending"
              :aria-invalid="invalidKey ? 'true' : undefined"
              :aria-describedby="invalidKey ? 'enoki-key-error' : undefined"
              class="h-11 w-full rounded-lg border border-line bg-paper px-3.5 font-mono text-sm text-ink outline-none focus:border-action focus:ring-3 focus:ring-action/15 disabled:opacity-60"
            />
            <p
              v-if="invalidKey"
              id="enoki-key-error"
              role="alert"
              class="mt-2 text-sm text-red-800"
            >
              密钥无效，请重试。
            </p>
          </div>
          <button
            type="submit"
            :disabled="pending || value.trim().length === 0"
            class="h-11 w-full rounded-lg bg-action px-4 text-sm font-semibold text-on-action outline-none hover:bg-ink focus-visible:ring-3 focus-visible:ring-action/35 disabled:opacity-60"
          >
            {{ pending ? "验证中…" : "解锁" }}
          </button>
          <p
            v-if="error"
            id="enoki-unlock-error"
            role="alert"
            class="text-sm text-red-800"
          >
            {{ error }}
          </p>
        </form>
      </section>
    </div>
  </Teleport>
</template>
