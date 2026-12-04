import { readdirSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";

import {
  defineRule,
  type DiagnosticBasis,
  type DiagnosticLocation,
  type Evidence,
  type Rule,
  type RuleContext,
  type SyntaxNodeResult,
  type SyntaxRef,
  type ValuePropagationPath,
} from "@boringparts/verule";
import ts from "typescript";

const loadingMemberNames = new Set(["initialLoading", "loading"]);
const failureMemberNames = new Set(["blockingError", "refreshError", "failed"]);
const queryHookNames = new Set(["useScreenQuery", "useScreenGroup"]);
const outcomePayloadMemberNames = new Set(["block", "partial"]);
const outcomeSourceFunctionNames = new Set([
  "readLensResult",
  "readLensResults",
  "readNode",
]);
const outcomeTypeNames = new Set([
  "LensCardOutcome",
  "LensResultResponse",
  "LensResultsCollection",
  "NodeSurface",
  "ViewBlock",
  "LensPartial",
]);

const htmlVoidTags = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

type TextLineIndex = {
  readonly lineStarts: readonly number[];
};

type VueScriptBlock = {
  readonly body: string;
  readonly bodyOffset: number;
};

type VForScope = {
  readonly bindings: readonly string[];
  readonly source: string;
};

type VueTemplateExpression = {
  readonly kind: "expr" | "v-for-rhs" | "v-bind-object" | "async-region-state";
  readonly text: string;
  readonly offset: number;
  readonly vForScopes: readonly VForScope[];
};

type VueSfcBlocks = {
  readonly scripts: readonly VueScriptBlock[];
  readonly templateExpressions: readonly VueTemplateExpression[];
  readonly asyncRegionStateExprs: ReadonlyArray<{
    readonly expr: string;
    readonly offset: number;
  }>;
};

function buildLineIndex(content: string): TextLineIndex {
  const lineStarts = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) {
      lineStarts.push(index + 1);
    }
  }
  return { lineStarts };
}

function offsetToLineColumn(
  index: TextLineIndex,
  offset: number,
): { readonly line: number; readonly column: number } {
  const clamped = Math.max(0, offset);
  let low = 0;
  let high = index.lineStarts.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const start = index.lineStarts[mid]!;
    if (start <= clamped) low = mid + 1;
    else high = mid - 1;
  }
  const lineIdx = Math.max(0, high);
  const lineStart = index.lineStarts[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    column: clamped - lineStart + 1,
  };
}

function makeLocation(
  file: string,
  lineIndex: TextLineIndex,
  start: number,
  end: number,
): DiagnosticLocation {
  const startPos = offsetToLineColumn(lineIndex, start);
  const endPos = offsetToLineColumn(lineIndex, Math.max(start, end));
  return {
    file,
    line: startPos.line,
    column: startPos.column,
    endLine: endPos.line,
    endColumn: endPos.column,
    start,
    end,
  };
}

function listProjectVueFiles(ctx: RuleContext): readonly string[] {
  const projectRoot = dirname(ctx.project.configFile);
  const srcRoot = resolve(projectRoot, "src");
  const results: string[] = [];

  function walk(dir: string, relPrefix: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      const abs = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile() && entry.name.endsWith(".vue")) {
        results.push(posix.join("src", rel));
      }
    }
  }

  walk(srcRoot, "");
  return results.toSorted();
}

function skipQuoted(text: string, index: number): number {
  const quote = text[index];
  let cursor = index + 1;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === quote) return cursor + 1;
    cursor += 1;
  }
  return text.length;
}

function findTagEnd(text: string, from: number): number {
  let cursor = from;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === '"' || ch === "'") {
      cursor = skipQuoted(text, cursor);
      continue;
    }
    if (ch === ">") return cursor;
    cursor += 1;
  }
  return -1;
}

function parseAttributes(
  tagContent: string,
  tagContentOffset: number,
): Array<{
  readonly name: string;
  readonly value: string | undefined;
  readonly valueOffset: number;
}> {
  const attrs: Array<{
    readonly name: string;
    readonly value: string | undefined;
    readonly valueOffset: number;
  }> = [];
  let cursor = 0;

  while (cursor < tagContent.length) {
    while (cursor < tagContent.length && /\s/u.test(tagContent[cursor]!)) {
      cursor += 1;
    }
    if (cursor >= tagContent.length || tagContent[cursor] === "/") break;
    const nameStart = cursor;
    while (
      cursor < tagContent.length &&
      !/[\s=/>]/u.test(tagContent[cursor]!)
    ) {
      cursor += 1;
    }
    const name = tagContent.slice(nameStart, cursor);
    if (name === "") {
      cursor += 1;
      continue;
    }
    while (cursor < tagContent.length && /\s/u.test(tagContent[cursor]!)) {
      cursor += 1;
    }
    if (tagContent[cursor] !== "=") {
      attrs.push({ name, value: undefined, valueOffset: -1 });
      continue;
    }
    cursor += 1;
    while (cursor < tagContent.length && /\s/u.test(tagContent[cursor]!)) {
      cursor += 1;
    }
    const quote = tagContent[cursor];
    if (quote === '"' || quote === "'") {
      const valueStart = cursor + 1;
      const after = skipQuoted(tagContent, cursor);
      const valueEnd =
        after > valueStart && tagContent[after - 1] === quote
          ? after - 1
          : after;
      attrs.push({
        name,
        value: tagContent.slice(valueStart, valueEnd),
        valueOffset: tagContentOffset + valueStart,
      });
      cursor = after;
    } else {
      const valueStart = cursor;
      while (
        cursor < tagContent.length &&
        !/[\s>]/u.test(tagContent[cursor]!)
      ) {
        cursor += 1;
      }
      attrs.push({
        name,
        value: tagContent.slice(valueStart, cursor),
        valueOffset: tagContentOffset + valueStart,
      });
    }
  }
  return attrs;
}

function parseVForClause(expr: string): {
  readonly lhsBindings: readonly string[];
  readonly rhs: string;
  readonly rhsOffsetInExpr: number;
} {
  const match = /^\s*(.+?)\s+(?:in|of)\s+([\s\S]+)$/u.exec(expr);
  if (!match) {
    return { lhsBindings: [], rhs: expr, rhsOffsetInExpr: 0 };
  }
  const lhsRaw = match[1]!;
  const rhs = match[2]!;
  const rhsOffsetInExpr = expr.lastIndexOf(rhs);
  const cleanedLhs = lhsRaw.replace(/^\(|\)$/gu, "");
  const firstPart = cleanedLhs.split(",")[0] ?? "";
  const bindings: string[] = [];
  for (const token of firstPart.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/gu)) {
    bindings.push(token[0]);
  }
  return { lhsBindings: bindings, rhs, rhsOffsetInExpr };
}

function extractVueSfc(content: string): VueSfcBlocks {
  const scripts: VueScriptBlock[] = [];
  const templateExpressions: VueTemplateExpression[] = [];
  const asyncRegionStateExprs: Array<{
    readonly expr: string;
    readonly offset: number;
  }> = [];

  let templateStart = -1;
  let templateEnd = -1;
  let templateDepth = 0;
  let cursor = 0;

  // Scan top-level SFC tags so nested `<template #slot>` blocks never truncate the outer `<template>`.
  while (cursor < content.length) {
    if (content.startsWith("<!--", cursor)) {
      const commentEnd = content.indexOf("-->", cursor + 4);
      cursor = commentEnd === -1 ? content.length : commentEnd + 3;
      continue;
    }
    if (content[cursor] !== "<") {
      cursor += 1;
      continue;
    }

    if (
      templateDepth === 0 &&
      /^<script\b/iu.test(content.slice(cursor, cursor + 8))
    ) {
      const openEnd = findTagEnd(content, cursor);
      if (openEnd === -1) break;
      const closeStart = content.indexOf("</script>", openEnd + 1);
      if (closeStart === -1) break;
      scripts.push({
        body: content.slice(openEnd + 1, closeStart),
        bodyOffset: openEnd + 1,
      });
      cursor = closeStart + "</script>".length;
      continue;
    }

    if (/^<template\b/iu.test(content.slice(cursor, cursor + 10))) {
      const openEnd = findTagEnd(content, cursor);
      if (openEnd === -1) break;
      if (templateDepth === 0) {
        templateStart = openEnd + 1;
      }
      templateDepth += 1;
      cursor = openEnd + 1;
      continue;
    }

    if (/^<\/template\s*>/iu.test(content.slice(cursor, cursor + 12))) {
      const closeEnd = content.indexOf(">", cursor);
      if (closeEnd === -1) break;
      if (templateDepth > 0) {
        templateDepth -= 1;
        if (templateDepth === 0 && templateStart !== -1) {
          templateEnd = cursor;
        }
      }
      cursor = closeEnd + 1;
      continue;
    }

    cursor += 1;
  }

  if (templateStart !== -1 && templateEnd > templateStart) {
    const templateContent = content.slice(templateStart, templateEnd);
    const scopeStack: Array<{
      readonly tagName: string;
      readonly vForScope: VForScope | undefined;
    }> = [];
    let pos = 0;

    function activeVForScopes(): readonly VForScope[] {
      return scopeStack.flatMap((entry) =>
        entry.vForScope === undefined ? [] : [entry.vForScope],
      );
    }

    while (pos < templateContent.length) {
      if (templateContent.startsWith("<!--", pos)) {
        const commentEnd = templateContent.indexOf("-->", pos + 4);
        pos = commentEnd === -1 ? templateContent.length : commentEnd + 3;
        continue;
      }
      if (templateContent.startsWith("{{", pos)) {
        const closeMustache = templateContent.indexOf("}}", pos + 2);
        if (closeMustache !== -1) {
          const expr = templateContent.slice(pos + 2, closeMustache);
          templateExpressions.push({
            kind: "expr",
            text: expr,
            offset: templateStart + pos + 2,
            vForScopes: activeVForScopes(),
          });
          pos = closeMustache + 2;
          continue;
        }
      }
      if (templateContent[pos] !== "<") {
        pos += 1;
        continue;
      }
      if (templateContent[pos + 1] === "/") {
        const closeEnd = templateContent.indexOf(">", pos + 2);
        if (closeEnd === -1) break;
        const closingTag = templateContent
          .slice(pos + 2, closeEnd)
          .trim()
          .toLowerCase();
        for (let idx = scopeStack.length - 1; idx >= 0; idx -= 1) {
          if (scopeStack[idx]!.tagName === closingTag) {
            scopeStack.splice(idx);
            break;
          }
        }
        pos = closeEnd + 1;
        continue;
      }

      const tagEnd = findTagEnd(templateContent, pos + 1);
      if (tagEnd === -1) break;
      const rawTag = templateContent.slice(pos + 1, tagEnd);
      const selfClosing =
        rawTag.trimEnd().endsWith("/") ||
        htmlVoidTags.has(rawTag.trim().split(/[\s/]/u)[0]?.toLowerCase() ?? "");
      const tagMatch = /^([A-Za-z0-9:_-]+)([\s\S]*)$/u.exec(rawTag);
      if (!tagMatch) {
        pos = tagEnd + 1;
        continue;
      }
      const tagNameRaw = tagMatch[1]!;
      const tagName = tagNameRaw.toLowerCase();
      const attrPart = tagMatch[2] ?? "";
      const attrOffset = templateStart + pos + 1 + tagNameRaw.length;
      const attrs = parseAttributes(attrPart, attrOffset);

      let elementVForScope: VForScope | undefined;
      for (const attr of attrs) {
        if (attr.name === "v-for" && attr.value !== undefined) {
          const parsed = parseVForClause(attr.value);
          elementVForScope = {
            bindings: [...parsed.lhsBindings],
            source: parsed.rhs,
          };
          templateExpressions.push({
            kind: "v-for-rhs",
            text: parsed.rhs,
            offset: attr.valueOffset + parsed.rhsOffsetInExpr,
            vForScopes: activeVForScopes(),
          });
        }
      }

      const activeScopes =
        elementVForScope === undefined
          ? activeVForScopes()
          : [...activeVForScopes(), elementVForScope];

      const isAsyncRegionTag =
        tagName === "asyncregion" || tagName === "async-region";

      for (const attr of attrs) {
        if (attr.value === undefined) continue;
        if (attr.name === "v-for") continue;
        const isDirective =
          attr.name.startsWith(":") ||
          attr.name.startsWith("@") ||
          attr.name.startsWith("v-");
        if (!isDirective) continue;

        if (
          isAsyncRegionTag &&
          (attr.name === ":state" || attr.name === "v-bind:state")
        ) {
          asyncRegionStateExprs.push({
            expr: attr.value,
            offset: attr.valueOffset,
          });
        }

        templateExpressions.push({
          kind: attr.name === "v-bind" ? "v-bind-object" : "expr",
          text: attr.value,
          offset: attr.valueOffset,
          vForScopes: activeScopes,
        });
      }

      if (!selfClosing) {
        scopeStack.push({ tagName, vForScope: elementVForScope });
      }
      pos = tagEnd + 1;
    }
  }

  return {
    scripts,
    templateExpressions,
    asyncRegionStateExprs,
  };
}

function createExprSourceFile(
  file: string,
  expr: string,
): {
  readonly sf: ts.SourceFile;
  readonly prefixLen: number;
} {
  const trimmed = expr.trimStart();
  const leading = expr.length - trimmed.length;
  // Wrapping in parentheses keeps object literals like `{ state: q }` valid as JS expressions.
  const wrapped = `(${trimmed})`;
  const sf = ts.createSourceFile(
    `${file}#expr.ts`,
    wrapped,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.TS,
  );
  return { sf, prefixLen: 1 - leading };
}

function getCalleeName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

function isDetailQueryCall(call: ts.CallExpression): boolean {
  const optionsArg = call.arguments[2];
  if (optionsArg === undefined || !ts.isObjectLiteralExpression(optionsArg)) {
    return false;
  }
  for (const prop of optionsArg.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ((ts.isIdentifier(prop.name) && prop.name.text === "role") ||
        (ts.isStringLiteral(prop.name) && prop.name.text === "role")) &&
      ts.isStringLiteral(prop.initializer) &&
      prop.initializer.text === "detail"
    ) {
      return true;
    }
  }
  return false;
}

function visitTsAst(node: ts.Node, visitor: (n: ts.Node) => void): void {
  visitor(node);
  ts.forEachChild(node, (child) => visitTsAst(child, visitor));
}

function isRootIdentifier(
  expr: ts.Expression,
  names: ReadonlySet<string>,
): boolean {
  if (ts.isIdentifier(expr)) return names.has(expr.text);
  if (ts.isParenthesizedExpression(expr)) {
    return isRootIdentifier(expr.expression, names);
  }
  if (ts.isNonNullExpression(expr) || ts.isAsExpression(expr)) {
    return isRootIdentifier(expr.expression, names);
  }
  return false;
}

function collectAsyncRegionTargetsFromBinding(
  expr: string,
  out: Set<string>,
): void {
  const { sf } = createExprSourceFile("template", expr);
  visitTsAst(sf, (node) => {
    if (ts.isPropertyAssignment(node)) {
      const propName = ts.isIdentifier(node.name)
        ? node.name.text
        : ts.isStringLiteral(node.name)
          ? node.name.text
          : undefined;
      if (propName === "state" && ts.isIdentifier(node.initializer)) {
        out.add(node.initializer.text);
      }
    }
  });
}

function inspectAliasAndMemberReadsInAst(
  sf: ts.SourceFile,
  baseOffset: number,
  file: string,
  lineIndex: TextLineIndex,
  handleNames: Set<string>,
  summary: {
    readsLoading: boolean;
    readsFailure: boolean;
    readsDataOnlyEvidence: Evidence[];
  },
): void {
  // Expand local identifier aliases (`const alias = handle`) once in source order.
  visitTsAst(sf, (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isRootIdentifier(node.initializer, handleNames)
    ) {
      handleNames.add(node.name.text);
    }
  });

  visitTsAst(sf, (node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      isRootIdentifier(node.expression, handleNames)
    ) {
      const prop = node.name.text;
      if (loadingMemberNames.has(prop)) {
        summary.readsLoading = true;
      } else if (failureMemberNames.has(prop)) {
        summary.readsFailure = true;
      } else if (prop === "data") {
        summary.readsDataOnlyEvidence.push({
          kind: "source",
          message: `Reads '.${prop}' without consuming loading/failure state`,
          at: makeLocation(
            file,
            lineIndex,
            baseOffset + node.getStart(sf),
            baseOffset + node.getEnd(),
          ),
        });
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      isRootIdentifier(node.initializer, handleNames)
    ) {
      for (const element of node.name.elements) {
        const key = element.propertyName
          ? ts.isIdentifier(element.propertyName)
            ? element.propertyName.text
            : undefined
          : ts.isIdentifier(element.name)
            ? element.name.text
            : undefined;
        if (key === undefined) continue;
        if (loadingMemberNames.has(key)) summary.readsLoading = true;
        else if (failureMemberNames.has(key)) summary.readsFailure = true;
        else if (key === "data") {
          summary.readsDataOnlyEvidence.push({
            kind: "source",
            message: "Destructures 'data' from query handle",
            at: makeLocation(
              file,
              lineIndex,
              baseOffset + element.getStart(sf),
              baseOffset + element.getEnd(),
            ),
          });
        }
      }
    }
  });
}

function inspectVueHandleConsumption(
  vueFile: string,
  content: string,
  sfc: VueSfcBlocks,
  ctx: RuleContext,
): void {
  const lineIndex = buildLineIndex(content);
  const asyncRegionStates = new Set<string>();
  for (const stateBinding of sfc.asyncRegionStateExprs) {
    const { sf } = createExprSourceFile(vueFile, stateBinding.expr);
    visitTsAst(sf, (node) => {
      if (ts.isIdentifier(node)) asyncRegionStates.add(node.text);
    });
  }
  for (const tplExpr of sfc.templateExpressions) {
    if (tplExpr.kind === "v-bind-object") {
      collectAsyncRegionTargetsFromBinding(tplExpr.text, asyncRegionStates);
    }
  }

  for (const script of sfc.scripts) {
    const sf = ts.createSourceFile(
      `${vueFile}.script.ts`,
      script.body,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TS,
    );

    const groupVars = new Set<string>();
    const trackedHandles: Array<{
      readonly call: ts.CallExpression;
      readonly label: string;
      readonly bindingNames: Set<string>;
      readonly destructuredKeys: readonly string[];
      readonly discarded: boolean;
    }> = [];

    visitTsAst(sf, (node) => {
      if (!ts.isCallExpression(node)) return;
      const calleeName = getCalleeName(node.expression);
      const isDirectHook =
        calleeName !== undefined && queryHookNames.has(calleeName);
      const isGroupQuery =
        calleeName === "query" &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        groupVars.has(node.expression.expression.text);

      if (!isDirectHook && !isGroupQuery) return;
      if (isGroupQuery && !isDetailQueryCall(node)) return;

      const label = isGroupQuery ? "screen.query(detail)" : calleeName!;
      const parent = node.parent;
      if (
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        ts.isIdentifier(parent.name)
      ) {
        if (calleeName === "useScreenGroup") {
          groupVars.add(parent.name.text);
        }
        trackedHandles.push({
          call: node,
          label,
          bindingNames: new Set([parent.name.text]),
          destructuredKeys: [],
          discarded: false,
        });
        return;
      }

      if (
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        ts.isObjectBindingPattern(parent.name)
      ) {
        const keys: string[] = [];
        for (const el of parent.name.elements) {
          const prop = el.propertyName
            ? ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : undefined
            : ts.isIdentifier(el.name)
              ? el.name.text
              : undefined;
          if (prop !== undefined) keys.push(prop);
        }
        trackedHandles.push({
          call: node,
          label,
          bindingNames: new Set(),
          destructuredKeys: keys,
          discarded: false,
        });
        return;
      }

      trackedHandles.push({
        call: node,
        label,
        bindingNames: new Set(),
        destructuredKeys: [],
        discarded: true,
      });
    });

    for (const entry of trackedHandles) {
      const callLoc = makeLocation(
        vueFile,
        lineIndex,
        script.bodyOffset + entry.call.getStart(sf),
        script.bodyOffset + entry.call.getEnd(),
      );
      ctx.checkpoint("query-handle-candidate", callLoc, "info", () => ({
        label: entry.label,
        bindings: [...entry.bindingNames],
        destructuredKeys: entry.destructuredKeys,
      }));

      if (entry.discarded) {
        ctx.report({
          at: callLoc,
          message: `Query handle returned by ${entry.label}() is not bound to AsyncRegion or explicit loading/failure states.`,
          basis: [
            {
              kind: "source",
              message: `${entry.label}() return value is discarded or bypassed without AsyncRegion / error handling.`,
              at: callLoc,
            },
          ],
        });
        continue;
      }

      if (entry.destructuredKeys.length > 0) {
        const hasLoading = entry.destructuredKeys.some((k) =>
          loadingMemberNames.has(k),
        );
        const hasFailure = entry.destructuredKeys.some((k) =>
          failureMemberNames.has(k),
        );
        if (!hasLoading || !hasFailure) {
          ctx.report({
            at: callLoc,
            message: `Destructuring ${entry.label}() drops loading/failure state (${entry.destructuredKeys.join(", ")}); pass the handle to AsyncRegion or consume both loading and failure states.`,
            basis: [
              {
                kind: "source",
                message: `Destructured keys [${entry.destructuredKeys.join(", ")}] omit ${!hasLoading && !hasFailure ? "loading and failure" : !hasLoading ? "loading" : "failure"} state.`,
                at: callLoc,
              },
            ],
          });
        }
        continue;
      }

      const handleNames = new Set(entry.bindingNames);
      const passedToAsyncRegion = [...handleNames].some((name) =>
        asyncRegionStates.has(name),
      );
      if (passedToAsyncRegion) continue;

      const summary: {
        readsLoading: boolean;
        readsFailure: boolean;
        readsDataOnlyEvidence: Evidence[];
      } = {
        readsLoading: false,
        readsFailure: false,
        readsDataOnlyEvidence: [],
      };

      inspectAliasAndMemberReadsInAst(
        sf,
        script.bodyOffset,
        vueFile,
        lineIndex,
        handleNames,
        summary,
      );

      for (const tplExpr of sfc.templateExpressions) {
        const { sf: exprSf, prefixLen } = createExprSourceFile(
          vueFile,
          tplExpr.text,
        );
        inspectAliasAndMemberReadsInAst(
          exprSf,
          tplExpr.offset - prefixLen,
          vueFile,
          lineIndex,
          handleNames,
          summary,
        );
      }

      if (!(summary.readsLoading && summary.readsFailure)) {
        const missing =
          !summary.readsLoading && !summary.readsFailure
            ? "loading and failure states"
            : !summary.readsLoading
              ? "loading state (initialLoading/loading)"
              : "failure state (blockingError/refreshError/failed)";
        ctx.report({
          at: callLoc,
          message: `Query handle '${[...entry.bindingNames].join(", ")}' from ${entry.label}() is not passed to AsyncRegion and does not consume ${missing}.`,
          basis: [
            {
              kind: "source",
              message: `Handle created by ${entry.label}() is never passed to <AsyncRegion :state="..."> and omits ${missing}.`,
              at: callLoc,
            },
            ...summary.readsDataOnlyEvidence,
          ],
        });
      }
    }
  }
}

function isQueryHandleTypeText(typeText: string): boolean {
  return (
    typeText.includes("ScreenQueryHandle") ||
    typeText.includes("ScreenGroup") ||
    typeText.includes("AsyncSurfaceHandle")
  );
}

function checkQueryHandlePathSummary(
  paths: readonly ValuePropagationPath[],
  returnTypesByLocation: ReadonlyMap<string, string>,
  asyncRegionRanges: ReadonlyArray<{
    readonly file: string;
    readonly start: number;
    readonly end: number;
  }>,
): {
  readonly consumedByContainerOrReturned: boolean;
  readonly readsLoading: boolean;
  readonly readsFailure: boolean;
  readonly dataEvidencePaths: readonly ValuePropagationPath[];
} {
  let consumedByContainerOrReturned = false;
  let readsLoading = false;
  let readsFailure = false;
  const dataEvidencePaths: ValuePropagationPath[] = [];

  for (const path of paths) {
    const head = path.sourcePath[0];
    if (head !== undefined) {
      if (loadingMemberNames.has(head)) readsLoading = true;
      else if (failureMemberNames.has(head)) readsFailure = true;
      else if (head === "data") dataEvidencePaths.push(path);
      continue;
    }

    const lastStep = path.steps.at(-1);
    if (lastStep === undefined) continue;
    if (lastStep.kind === "returnValue") {
      const retKey = `${lastStep.toLocation.file}:${lastStep.toLocation.start}`;
      const retType = returnTypesByLocation.get(retKey);
      if (retType !== undefined && isQueryHandleTypeText(retType)) {
        consumedByContainerOrReturned = true;
      }
    }
    if (
      lastStep.kind === "callArgument" &&
      asyncRegionRanges.some(
        (range) =>
          range.file === lastStep.toLocation.file &&
          lastStep.toLocation.start >= range.start &&
          lastStep.toLocation.end <= range.end,
      )
    ) {
      consumedByContainerOrReturned = true;
    }
  }

  return {
    consumedByContainerOrReturned,
    readsLoading,
    readsFailure,
    dataEvidencePaths,
  };
}

async function checkTsQueryHandles(ctx: RuleContext): Promise<void> {
  const tsFiles = ctx.project.sourceFiles.filter(
    (file) =>
      file.startsWith("src/") &&
      file !== "src/state/use-surface.ts" &&
      !file.endsWith(".d.ts"),
  );
  if (tsFiles.length === 0) return;

  const calls = await ctx.findSyntax({
    kinds: ["CallExpression"],
    files: tsFiles,
    calleeNames: ["useScreenQuery", "useScreenGroup", "query"],
  });
  if (calls.length === 0) return;

  const callTypes = await ctx.typeAt(calls.map((c) => c.ref));
  const typeByTarget = new Map(
    callTypes.map((entry) => [entry.target.handleId, entry]),
  );
  const resolvedCalls = await ctx.resolveCalls(
    calls.map((c) => c.ref),
    { select: { calleeDeclaration: true, arguments: true } },
  );
  const resolvedByCall = new Map(
    resolvedCalls.map((entry) => [entry.target.handleId, entry]),
  );

  const trackedCalls: SyntaxNodeResult[] = [];
  for (const call of calls) {
    const typeInfo = typeByTarget.get(call.ref.handleId);
    if (typeInfo === undefined || !isQueryHandleTypeText(typeInfo.typeText)) {
      continue;
    }
    const resolved = resolvedByCall.get(call.ref.handleId);
    const isGroupSlotQuery =
      call.text.includes(".query(") &&
      !call.text.includes("useScreenQuery") &&
      !call.text.includes("useScreenGroup");
    if (
      isGroupSlotQuery &&
      !/role\s*:\s*["']detail["']/u.test(call.text) &&
      resolved !== undefined
    ) {
      continue;
    }
    trackedCalls.push(call);
  }
  if (trackedCalls.length === 0) return;

  const [propReads, varDecls, returnStmts, callArgs] = await Promise.all([
    ctx.findSyntax({ kinds: ["PropertyAccessExpression"], files: tsFiles }),
    ctx.findSyntax({ kinds: ["VariableDeclaration"], files: tsFiles }),
    ctx.findSyntax({ kinds: ["ReturnStatement"], files: tsFiles }),
    ctx.findSyntax({ kinds: ["CallExpression"], files: tsFiles }),
  ]);

  const asyncRegionRanges: Array<{
    readonly file: string;
    readonly start: number;
    readonly end: number;
  }> = [];
  for (const call of callArgs) {
    if (call.text.includes("AsyncRegion")) {
      asyncRegionRanges.push({
        file: call.location.file,
        start: call.location.start,
        end: call.location.end,
      });
    }
  }

  const returnWithExpr = returnStmts.filter(
    (stmt): stmt is SyntaxNodeResult & { readonly expression: SyntaxRef } =>
      stmt.expression !== undefined,
  );
  const returnTypes =
    returnWithExpr.length > 0
      ? await ctx.typeAt(returnWithExpr.map((stmt) => stmt.expression))
      : [];
  const returnTypesByLocation = new Map<string, string>();
  for (const stmt of returnWithExpr) {
    const found = returnTypes.find(
      (r) => r.target.handleId === stmt.expression.handleId,
    );
    if (found !== undefined) {
      returnTypesByLocation.set(
        `${stmt.location.file}:${stmt.location.start}`,
        found.typeText,
      );
    }
  }

  const directReturnRanges = returnWithExpr
    .filter((stmt) => {
      const t = returnTypesByLocation.get(
        `${stmt.location.file}:${stmt.location.start}`,
      );
      return t !== undefined && isQueryHandleTypeText(t);
    })
    .map((stmt) => stmt.location);

  const targetRefs: SyntaxRef[] = [
    ...propReads.map((node) => node.ref),
    ...varDecls.map((node) => node.ref),
    ...returnStmts.map((node) => node.ref),
    ...callArgs.flatMap((node) => node.arguments ?? []),
  ];

  for (const call of trackedCalls) {
    ctx.checkpoint("ts-query-handle-candidate", call.ref, "info", () => ({
      text: call.text,
    }));
    if (
      directReturnRanges.some(
        (loc) =>
          loc.file === call.location.file &&
          call.location.start > loc.start &&
          call.location.end <= loc.end,
      )
    ) {
      continue;
    }
    const propagation = await ctx.valuePropagation({
      from: [call.ref],
      to: targetRefs,
      includeMemberAccess: true,
      lookupFiles: tsFiles,
    });
    const provedPaths: ValuePropagationPath[] = [];
    for (const res of propagation.results) {
      if (res.status === "proved") {
        provedPaths.push(...res.paths);
      }
    }
    const summary = checkQueryHandlePathSummary(
      provedPaths,
      returnTypesByLocation,
      asyncRegionRanges,
    );
    if (
      summary.consumedByContainerOrReturned ||
      (summary.readsLoading && summary.readsFailure)
    ) {
      continue;
    }

    const missing =
      !summary.readsLoading && !summary.readsFailure
        ? "loading and failure states"
        : !summary.readsLoading
          ? "loading state (initialLoading/loading)"
          : "failure state (blockingError/refreshError/failed)";
    const basis: DiagnosticBasis[] = [
      call,
      ...summary.dataEvidencePaths,
      {
        kind: "note",
        message: `Query handle is never handed to AsyncRegion or returned intact, and omits ${missing}.`,
        at: call.location,
      },
    ];
    ctx.report({
      at: call.location,
      message: `Query handle created here is not handed to AsyncRegion and does not consume ${missing}.`,
      basis,
    });
  }
}

export const queryHandleStatusConsumedRule: Rule = defineRule({
  id: "web/query-handle-status-consumed",
  description:
    "Query handles from useScreenQuery/useScreenGroup (and detail slots) must be consumed by AsyncRegion or read both loading and failure states.",
  async run(ctx) {
    await checkTsQueryHandles(ctx);

    for (const vueFile of listProjectVueFiles(ctx)) {
      if (vueFile === "src/ui/AsyncRegion.vue") continue;
      const content = ctx.readAdditionalInput(vueFile);
      const sfc = extractVueSfc(content);
      inspectVueHandleConsumption(vueFile, content, sfc, ctx);
    }
  },
});

function isOutcomeRuleExemptFile(file: string): boolean {
  return (
    file.startsWith("src/ui/") ||
    file.startsWith("src/blocks/") ||
    file === "src/state/api.ts"
  );
}

function isLensCardOutcomeShape(
  typeText: string,
  propertyNames: readonly string[],
): boolean {
  if (typeText.includes("LensCardOutcome")) return true;
  const hasCoreIdentity =
    propertyNames.includes("lensId") &&
    propertyNames.includes("blockId") &&
    propertyNames.includes("status");
  const hasPayloadField =
    propertyNames.includes("block") || propertyNames.includes("partial");
  return hasCoreIdentity && hasPayloadField;
}

async function checkTsOutcomeBypass(ctx: RuleContext): Promise<void> {
  const tsFiles = ctx.project.sourceFiles.filter(
    (file) =>
      file.startsWith("src/") &&
      !file.endsWith(".d.ts") &&
      !isOutcomeRuleExemptFile(file),
  );
  if (tsFiles.length === 0) return;

  const [propReads, varDecls, params] = await Promise.all([
    ctx.findSyntax({
      kinds: ["PropertyAccessExpression"],
      files: tsFiles,
      textIncludes: [".block", ".partial"],
    }),
    ctx.findSyntax({
      kinds: ["VariableDeclaration"],
      files: tsFiles,
      textIncludes: ["block", "partial"],
    }),
    ctx.findSyntax({
      kinds: ["Parameter"],
      files: tsFiles,
      textIncludes: ["block", "partial"],
    }),
  ]);

  const candidates: Array<{
    readonly node: SyntaxNodeResult;
    readonly typeTarget: SyntaxRef;
    readonly member: string;
    readonly description: string;
  }> = [];

  for (const prop of propReads) {
    const match = /\.(block|partial)$/u.exec(prop.text);
    if (!match || prop.expression === undefined) continue;
    candidates.push({
      node: prop,
      typeTarget: prop.expression,
      member: match[1]!,
      description: `Direct property read '.${match[1]!}'`,
    });
  }

  for (const decl of varDecls) {
    if (!decl.text.trimStart().startsWith("{")) continue;
    const match = /\b(block|partial)\b/u.exec(decl.text.split("=")[0] ?? "");
    if (!match || decl.initializer === undefined) continue;
    candidates.push({
      node: decl,
      typeTarget: decl.initializer,
      member: match[1]!,
      description: `Object destructuring of '${match[1]!}'`,
    });
  }

  for (const param of params) {
    if (!param.text.trimStart().startsWith("{")) continue;
    const match = /\b(block|partial)\b/u.exec(param.text.split(":")[0] ?? "");
    if (!match) continue;
    candidates.push({
      node: param,
      typeTarget: param.ref,
      member: match[1]!,
      description: `Parameter destructuring of '${match[1]!}'`,
    });
  }

  if (candidates.length === 0) return;

  const targetTypes = await ctx.typeAt(candidates.map((c) => c.typeTarget));
  const typeRefByTarget = new Map(
    targetTypes.map((entry) => [entry.target.handleId, entry]),
  );
  const uniqueTypeRefs = [
    ...new Map(
      targetTypes.map((entry) => [entry.ref.handleId, entry.ref]),
    ).values(),
  ];
  const projectedTypes =
    uniqueTypeRefs.length > 0
      ? await ctx.projectTypes(uniqueTypeRefs, {
          select: {
            typeText: true,
            properties: true,
            unionMemberTypes: true,
          },
        })
      : [];
  const typeMetaById = new Map(
    projectedTypes.map((row) => [row.type.handleId, row]),
  );

  for (const candidate of candidates) {
    const typeAtResult = typeRefByTarget.get(candidate.typeTarget.handleId);
    if (typeAtResult === undefined) continue;
    const typeMeta = typeMetaById.get(typeAtResult.ref.handleId);
    const propNames = typeMeta?.properties.map((p) => p.name) ?? [];
    let isOutcome = isLensCardOutcomeShape(typeAtResult.typeText, propNames);
    if (!isOutcome && typeMeta?.unionMemberTypes.length) {
      const unionRows = await ctx.projectTypes(typeMeta.unionMemberTypes, {
        select: { typeText: true, properties: true },
      });
      isOutcome = unionRows.some((member) =>
        isLensCardOutcomeShape(
          member.typeText,
          member.properties.map((p) => p.name),
        ),
      );
    }

    ctx.checkpoint("ts-outcome-access", candidate.node.ref, "info", () => ({
      member: candidate.member,
      typeText: typeAtResult.typeText,
      isOutcome,
    }));

    if (!isOutcome) continue;

    ctx.report({
      at: candidate.node.location,
      message: `${candidate.description} on LensCardOutcome outside src/ui/** and src/blocks/** bypasses BlockFrame/CompactBlockFrame.`,
      basis: [
        candidate.node,
        {
          kind: "type",
          message: `Expression has LensCardOutcome type (${typeAtResult.typeText}).`,
          at: candidate.node.location,
        },
      ],
    });
  }
}

function expressionContainsOutcomeSource(
  node: ts.Node,
  taintedNames: ReadonlySet<string>,
): boolean {
  let matched = false;
  visitTsAst(node, (child) => {
    if (matched) return;
    if (ts.isIdentifier(child) && taintedNames.has(child.text)) {
      matched = true;
      return;
    }
    if (
      ts.isPropertyAccessExpression(child) &&
      (child.name.text === "lensOutcomes" || child.name.text === "lensResults")
    ) {
      matched = true;
      return;
    }
    if (ts.isCallExpression(child)) {
      const callee = getCalleeName(child.expression);
      if (callee !== undefined && outcomeSourceFunctionNames.has(callee)) {
        matched = true;
      }
    }
  });
  return matched;
}

function typeNodeMentionsOutcome(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return false;
  const text = typeNode.getText();
  for (const name of outcomeTypeNames) {
    if (text.includes(name)) return true;
  }
  return false;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isAwaitExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isOutcomePayloadExpression(
  expr: ts.Expression,
  taintedNames: ReadonlySet<string>,
): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) {
    return taintedNames.has(inner.text);
  }
  if (ts.isElementAccessExpression(inner)) {
    return isOutcomePayloadExpression(inner.expression, taintedNames);
  }
  if (ts.isPropertyAccessExpression(inner)) {
    const prop = inner.name.text;
    if (
      ts.isIdentifier(inner.expression) &&
      taintedNames.has(`${inner.expression.text}.${prop}`)
    ) {
      return true;
    }
    if (
      prop === "lensOutcomes" ||
      prop === "lensResults" ||
      (prop === "items" &&
        isOutcomePayloadExpression(inner.expression, taintedNames)) ||
      (prop === "item" &&
        isOutcomePayloadExpression(inner.expression, taintedNames)) ||
      (prop === "value" &&
        isOutcomePayloadExpression(inner.expression, taintedNames)) ||
      (prop === "data" &&
        isOutcomePayloadExpression(inner.expression, taintedNames))
    ) {
      return true;
    }
    return isOutcomePayloadExpression(inner.expression, taintedNames);
  }
  if (ts.isCallExpression(inner)) {
    const callee = getCalleeName(inner.expression);
    if (callee !== undefined && outcomeSourceFunctionNames.has(callee)) {
      return true;
    }
    if (
      ts.isPropertyAccessExpression(inner.expression) &&
      isOutcomePayloadExpression(inner.expression.expression, taintedNames)
    ) {
      return true;
    }
  }
  return false;
}

function scanOutcomeReadsInAst(
  sf: ts.SourceFile,
  baseOffset: number,
  file: string,
  lineIndex: TextLineIndex,
  taintedNames: Set<string>,
  ctx: RuleContext,
): void {
  // Propagate taint from typed variables, API callers, array callbacks, and `for..of` loops.
  visitTsAst(sf, (node) => {
    if (ts.isVariableDeclaration(node)) {
      if (typeNodeMentionsOutcome(node.type) && ts.isIdentifier(node.name)) {
        taintedNames.add(node.name.text);
      } else if (
        node.initializer !== undefined &&
        expressionContainsOutcomeSource(node.initializer, taintedNames)
      ) {
        if (ts.isIdentifier(node.name)) {
          taintedNames.add(node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (ts.isIdentifier(el.name)) taintedNames.add(el.name.text);
          }
        }
      }
    } else if (ts.isParameter(node)) {
      if (typeNodeMentionsOutcome(node.type) && ts.isIdentifier(node.name)) {
        taintedNames.add(node.name.text);
      } else if (
        ts.isArrowFunction(node.parent) ||
        ts.isFunctionExpression(node.parent)
      ) {
        const call = node.parent.parent;
        if (
          ts.isCallExpression(call) &&
          ts.isPropertyAccessExpression(call.expression) &&
          isOutcomePayloadExpression(
            call.expression.expression,
            taintedNames,
          ) &&
          ts.isIdentifier(node.name)
        ) {
          taintedNames.add(node.name.text);
        }
      }
    } else if (
      ts.isForOfStatement(node) &&
      expressionContainsOutcomeSource(node.expression, taintedNames) &&
      ts.isVariableDeclarationList(node.initializer)
    ) {
      for (const decl of node.initializer.declarations) {
        if (ts.isIdentifier(decl.name)) taintedNames.add(decl.name.text);
      }
    } else if (ts.isTypeLiteralNode(node)) {
      // Catch `defineProps<{ outcome: LensCardOutcome }>()` prop names and `props.outcome`.
      let propsHolder: string | undefined;
      let cursor: ts.Node | undefined = node.parent;
      while (cursor !== undefined) {
        if (ts.isVariableDeclaration(cursor) && ts.isIdentifier(cursor.name)) {
          propsHolder = cursor.name.text;
          break;
        }
        cursor = cursor.parent;
      }
      for (const member of node.members) {
        if (
          ts.isPropertySignature(member) &&
          typeNodeMentionsOutcome(member.type) &&
          ts.isIdentifier(member.name)
        ) {
          taintedNames.add(member.name.text);
          if (propsHolder !== undefined) {
            taintedNames.add(`${propsHolder}.${member.name.text}`);
          }
        }
      }
    }
  });

  visitTsAst(sf, (node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      outcomePayloadMemberNames.has(node.name.text) &&
      isOutcomePayloadExpression(node.expression, taintedNames)
    ) {
      const loc = makeLocation(
        file,
        lineIndex,
        baseOffset + node.getStart(sf),
        baseOffset + node.getEnd(),
      );
      ctx.report({
        at: loc,
        message: `Direct read of '.${node.name.text}' on LensCardOutcome outside src/ui/** and src/blocks/** bypasses BlockFrame/CompactBlockFrame.`,
        basis: [
          {
            kind: "source",
            message: `Reads '.${node.name.text}' from outcome-derived expression '${node.expression.getText(sf)}'.`,
            at: loc,
          },
        ],
      });
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression) &&
      outcomePayloadMemberNames.has(node.argumentExpression.text) &&
      isOutcomePayloadExpression(node.expression, taintedNames)
    ) {
      const key = node.argumentExpression.text;
      const loc = makeLocation(
        file,
        lineIndex,
        baseOffset + node.getStart(sf),
        baseOffset + node.getEnd(),
      );
      ctx.report({
        at: loc,
        message: `Direct read of '["${key}"]' on LensCardOutcome outside src/ui/** and src/blocks/** bypasses BlockFrame/CompactBlockFrame.`,
        basis: [
          {
            kind: "source",
            message: `Reads '["${key}"]' from outcome-derived expression '${node.expression.getText(sf)}'.`,
            at: loc,
          },
        ],
      });
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      isOutcomePayloadExpression(node.initializer, taintedNames)
    ) {
      for (const el of node.name.elements) {
        const key = el.propertyName
          ? ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : undefined
          : ts.isIdentifier(el.name)
            ? el.name.text
            : undefined;
        if (key !== undefined && outcomePayloadMemberNames.has(key)) {
          const loc = makeLocation(
            file,
            lineIndex,
            baseOffset + el.getStart(sf),
            baseOffset + el.getEnd(),
          );
          ctx.report({
            at: loc,
            message: `Destructuring '${key}' from LensCardOutcome outside src/ui/** and src/blocks/** bypasses BlockFrame/CompactBlockFrame.`,
            basis: [
              {
                kind: "source",
                message: `Destructures '${key}' from outcome-derived expression '${node.initializer.getText(sf)}'.`,
                at: loc,
              },
            ],
          });
        }
      }
    }
  });
}

export const outcomeViaBlockFrameRule: Rule = defineRule({
  id: "web/outcome-via-block-frame",
  description:
    "Code outside src/ui/**, src/blocks/**, and src/state/api.ts must not read LensCardOutcome.block or .partial directly.",
  async run(ctx) {
    await checkTsOutcomeBypass(ctx);

    for (const vueFile of listProjectVueFiles(ctx)) {
      if (isOutcomeRuleExemptFile(vueFile)) continue;
      const content = ctx.readAdditionalInput(vueFile);
      const sfc = extractVueSfc(content);
      const lineIndex = buildLineIndex(content);
      const taintedNames = new Set<string>();

      for (const script of sfc.scripts) {
        const sf = ts.createSourceFile(
          `${vueFile}.script.ts`,
          script.body,
          ts.ScriptTarget.ESNext,
          true,
          ts.ScriptKind.TS,
        );
        scanOutcomeReadsInAst(
          sf,
          script.bodyOffset,
          vueFile,
          lineIndex,
          taintedNames,
          ctx,
        );
      }

      for (const tplExpr of sfc.templateExpressions) {
        const exprTainted = new Set(taintedNames);
        for (const vForScope of tplExpr.vForScopes) {
          const { sf: sourceSf } = createExprSourceFile(
            vueFile,
            vForScope.source,
          );
          if (expressionContainsOutcomeSource(sourceSf, exprTainted)) {
            for (const binding of vForScope.bindings) {
              exprTainted.add(binding);
            }
          }
        }
        const { sf, prefixLen } = createExprSourceFile(vueFile, tplExpr.text);
        scanOutcomeReadsInAst(
          sf,
          tplExpr.offset - prefixLen,
          vueFile,
          lineIndex,
          exprTainted,
          ctx,
        );
      }
    }
  },
});
