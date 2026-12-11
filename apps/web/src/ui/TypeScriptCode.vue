<script setup lang="ts">
import { refractor } from "refractor/core";
import typescript from "refractor/typescript";
import { computed } from "vue";

const props = defineProps<{
  source: string;
  previous?: string | undefined;
}>();

refractor.register(typescript);

type Token = { readonly text: string; readonly className: string };
type SyntaxNode = ReturnType<typeof refractor.highlight>["children"][number];

function highlightLines(source: string): Token[][] {
  const lines: Token[][] = [[]];
  function append(nodes: readonly SyntaxNode[], className: string) {
    for (const node of nodes) {
      if (node.type === "text") {
        const parts = node.value.split("\n");
        for (const [index, text] of parts.entries()) {
          if (index > 0) lines.push([]);
          if (text) lines.at(-1)!.push({ text, className });
        }
      } else if (node.type === "element") {
        const classes = node.properties.className;
        const name = Array.isArray(classes) ? classes.join(" ") : "";
        append(node.children, `${className} ${name}`);
      }
    }
  }
  append(refractor.highlight(source, "typescript").children, "");
  return lines;
}

const rows = computed(() => {
  const current = highlightLines(props.source);
  if (props.previous === undefined)
    return current.map((tokens) => ({ tokens, prefix: "", kind: "source" }));

  const old = highlightLines(props.previous);
  const before = props.previous.split("\n");
  const after = props.source.split("\n");
  let start = 0;
  while (
    start < before.length &&
    start < after.length &&
    before[start] === after[start]
  )
    start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - end - 1] === after[after.length - end - 1]
  )
    end++;
  return [
    ...current
      .slice(0, start)
      .map((tokens) => ({ tokens, prefix: "  ", kind: "context" })),
    ...old
      .slice(start, before.length - end)
      .map((tokens) => ({ tokens, prefix: "- ", kind: "removed" })),
    ...current
      .slice(start, after.length - end)
      .map((tokens) => ({ tokens, prefix: "+ ", kind: "added" })),
    ...current
      .slice(after.length - end)
      .map((tokens) => ({ tokens, prefix: "  ", kind: "context" })),
  ];
});

function copyCode(event: ClipboardEvent): void {
  const selection = window.getSelection();
  if (
    selection?.rangeCount !== 1 ||
    selection.isCollapsed ||
    !event.clipboardData
  )
    return;
  const range = selection.getRangeAt(0);
  if (
    !(event.currentTarget instanceof HTMLElement) ||
    !event.currentTarget.contains(range.commonAncestorContainer)
  ) {
    return;
  }
  event.clipboardData.setData("text/plain", range.toString());
  event.preventDefault();
}
</script>

<template>
  <pre
    class="source max-h-[60dvh] overflow-auto rounded-md border border-line bg-paper p-3 text-xs text-ink"
    @copy="copyCode"
  ><code><template v-for="(row, index) in rows" :key="index"><span
    :class="{
      'inline-block min-w-full align-top': previous !== undefined,
      'bg-emerald-50 text-emerald-800': row.kind === 'added',
      'bg-rose-50 text-rose-800': row.kind === 'removed',
    }"
  >{{ row.prefix }}<span
    v-for="(token, i) in row.tokens" :key="i" :class="token.className"
  >{{ token.text }}</span></span>{{ index + 1 < rows.length ? "\n" : "" }}</template></code></pre>
</template>

<style scoped>
.source {
  --syntax-comment: #575757;
  --syntax-keyword: #673485;
  --syntax-string: #225e39;
  --syntax-number: #884516;
  --syntax-name: #195b77;
}

:root[data-theme="dark"] .source {
  --syntax-comment: #adadad;
  --syntax-keyword: #d8b8ef;
  --syntax-string: #a5d6ac;
  --syntax-number: #e6bf93;
  --syntax-name: #a0d0e2;
}

.comment,
.prolog {
  color: var(--syntax-comment);
}

.keyword,
.operator {
  color: var(--syntax-keyword);
}

.string,
.regex {
  color: var(--syntax-string);
}

.number,
.boolean,
.constant {
  color: var(--syntax-number);
}

.function,
.class-name,
.builtin {
  color: var(--syntax-name);
}
</style>
