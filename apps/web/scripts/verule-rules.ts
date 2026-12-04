import { readdirSync, readFileSync } from "node:fs";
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
  type TypeRef,
  type ValuePropagationPath,
} from "@boringparts/verule";
import ts from "typescript";

const loadingMemberNames = new Set(["initialLoading", "loading"]);
const failureMemberNames = new Set(["blockingError", "refreshError", "failed"]);
const outcomePayloadMemberNames = new Set(["block", "partial"]);
const builtinOutcomeSourceFunctions = new Set([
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

const collectionItemCallbackMethods = new Set([
  "map",
  "forEach",
  "filter",
  "flatMap",
  "find",
  "findLast",
  "some",
  "every",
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

type DestructuredPayloadRef = {
  readonly key: "block" | "partial";
  readonly startOffset: number;
  readonly endOffset: number;
};

type VForScope = {
  readonly bindings: readonly string[];
  readonly source: string;
  readonly destructuredPayloads: readonly DestructuredPayloadRef[];
  readonly attrOffset: number;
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

type HookKind = "group" | "handle";

type DiscoveredProjectFunctions = {
  readonly wrapperHookKinds: ReadonlyMap<string, HookKind>;
  readonly outcomeSourceFunctions: ReadonlySet<string>;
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

function getStaticStringKey(
  node: ts.Expression | ts.PropertyName | undefined,
): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isComputedPropertyName(node)) {
    return getStaticStringKey(node.expression);
  }
  return undefined;
}

function getBindingPropertyKey(el: ts.BindingElement): string | undefined {
  if (el.propertyName !== undefined) {
    return getStaticStringKey(el.propertyName);
  }
  return ts.isIdentifier(el.name) ? el.name.text : undefined;
}

function isBindingPatternName(
  node: ts.BindingName,
): node is ts.ObjectBindingPattern | ts.ArrayBindingPattern {
  return ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node);
}

function collectBindingIdentifiers(
  binding: ts.BindingName,
  out: Set<string>,
): void {
  if (ts.isIdentifier(binding)) {
    out.add(binding.text);
    return;
  }
  for (const el of binding.elements) {
    if (ts.isOmittedExpression(el)) continue;
    collectBindingIdentifiers(el.name, out);
  }
}

function collectDestructuredPayloadKeys(
  binding: ts.BindingName,
  sf: ts.SourceFile,
  offsetAdjust: number,
  out: DestructuredPayloadRef[],
): void {
  if (ts.isIdentifier(binding)) return;
  for (const el of binding.elements) {
    if (ts.isOmittedExpression(el)) continue;
    const key = getBindingPropertyKey(el);
    if (key === "block" || key === "partial") {
      out.push({
        key,
        startOffset: Math.max(0, el.getStart(sf) + offsetAdjust),
        endOffset: Math.max(0, el.getEnd() + offsetAdjust),
      });
    }
    collectDestructuredPayloadKeys(el.name, sf, offsetAdjust, out);
  }
}

function parseVForClause(expr: string): {
  readonly lhsBindings: readonly string[];
  readonly destructuredPayloads: readonly DestructuredPayloadRef[];
  readonly rhs: string;
  readonly rhsOffsetInExpr: number;
} {
  const match = /^(\s*)([\s\S]+?)\s+(?:in|of)\s+([\s\S]+)$/u.exec(expr);
  if (!match) {
    return {
      lhsBindings: [],
      destructuredPayloads: [],
      rhs: expr,
      rhsOffsetInExpr: 0,
    };
  }
  const leadingWs = match[1]!;
  const lhsRaw = match[2]!;
  const rhs = match[3]!;
  const rhsOffsetInExpr = expr.lastIndexOf(rhs);
  const lhsTrimmed = lhsRaw.trim();
  const lhsTrimStart =
    leadingWs.length + (lhsRaw.length - lhsRaw.trimStart().length);

  const isParenthesizedTuple =
    lhsTrimmed.startsWith("(") && lhsTrimmed.endsWith(")");
  const prefix = isParenthesizedTuple ? "const [" : "const ";
  const inner = isParenthesizedTuple ? lhsTrimmed.slice(1, -1) : lhsTrimmed;
  const suffix = isParenthesizedTuple
    ? "] = [] as any;"
    : " = undefined as any;";
  const synthetic = `${prefix}${inner}${suffix}`;
  const sf = ts.createSourceFile(
    "v-for-lhs.ts",
    synthetic,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.TS,
  );
  // Map synthetic offsets back to `expr` offsets.
  const offsetAdjust =
    lhsTrimStart + (isParenthesizedTuple ? 1 : 0) - prefix.length;

  const bindings = new Set<string>();
  const destructuredPayloads: DestructuredPayloadRef[] = [];
  const stmt = sf.statements[0];
  if (stmt && ts.isVariableStatement(stmt)) {
    const decl = stmt.declarationList.declarations[0];
    if (decl !== undefined) {
      let itemBinding: ts.BindingName | undefined = decl.name;
      if (isParenthesizedTuple && ts.isArrayBindingPattern(decl.name)) {
        const firstEl = decl.name.elements[0];
        itemBinding =
          firstEl && !ts.isOmittedExpression(firstEl)
            ? firstEl.name
            : undefined;
      }
      if (itemBinding !== undefined) {
        collectBindingIdentifiers(itemBinding, bindings);
        collectDestructuredPayloadKeys(
          itemBinding,
          sf,
          offsetAdjust,
          destructuredPayloads,
        );
      }
    }
  }

  return {
    lhsBindings: [...bindings],
    destructuredPayloads,
    rhs,
    rhsOffsetInExpr,
  };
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
            destructuredPayloads: parsed.destructuredPayloads,
            attrOffset: attr.valueOffset,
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

function extractFunctionReturnTypeText(typeText: string): string | undefined {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  for (let i = 0; i < typeText.length - 1; i += 1) {
    const ch = typeText[i]!;
    const next = typeText[i + 1]!;
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "<") angleDepth += 1;
    else if (ch === ">" && (i === 0 || typeText[i - 1] !== "=")) {
      angleDepth = Math.max(0, angleDepth - 1);
    } else if (
      ch === "=" &&
      next === ">" &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      angleDepth === 0
    ) {
      return typeText.slice(i + 2).trim();
    }
  }
  return undefined;
}

function isQueryHandleTypeText(typeText: string): boolean {
  return (
    typeText.includes("ScreenQueryHandle") ||
    typeText.includes("ScreenGroup") ||
    typeText.includes("AsyncSurfaceHandle")
  );
}

function textMentionsOutcomeType(typeText: string): boolean {
  for (const name of outcomeTypeNames) {
    if (typeText.includes(name)) return true;
  }
  return false;
}

async function discoverProjectFunctions(
  ctx: RuleContext,
): Promise<DiscoveredProjectFunctions> {
  const wrapperHookKinds = new Map<string, HookKind>();
  const outcomeSourceFunctions = new Set(builtinOutcomeSourceFunctions);

  const tsFiles = ctx.project.sourceFiles.filter(
    (file) =>
      file.startsWith("src/") &&
      file !== "src/state/use-surface.ts" &&
      !file.endsWith(".d.ts"),
  );
  if (tsFiles.length === 0) {
    return { wrapperHookKinds, outcomeSourceFunctions };
  }

  const [fnDecls, varDecls] = await Promise.all([
    ctx.findSyntax({ kinds: ["FunctionDeclaration"], files: tsFiles }),
    ctx.findSyntax({ kinds: ["VariableDeclaration"], files: tsFiles }),
  ]);

  const candidates: Array<{ readonly name: string; readonly ref: SyntaxRef }> =
    [];
  for (const fn of fnDecls) {
    const match =
      /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
        fn.text,
      );
    if (match) {
      candidates.push({ name: match[1]!, ref: fn.ref });
    }
  }
  for (const decl of varDecls) {
    if (decl.initializer === undefined) continue;
    const match = /^([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(decl.text.trimStart());
    if (match) {
      candidates.push({ name: match[1]!, ref: decl.initializer });
    }
  }

  if (candidates.length === 0) {
    return { wrapperHookKinds, outcomeSourceFunctions };
  }

  const types = await ctx.typeAt(candidates.map((c) => c.ref));
  const typeByHandle = new Map(
    types.map((entry) => [entry.target.handleId, entry.typeText]),
  );

  for (const candidate of candidates) {
    const typeText = typeByHandle.get(candidate.ref.handleId);
    if (typeText === undefined) continue;
    const returnType = extractFunctionReturnTypeText(typeText);
    if (returnType === undefined) continue;
    if (returnType.includes("ScreenGroup")) {
      wrapperHookKinds.set(candidate.name, "group");
    } else if (isQueryHandleTypeText(returnType)) {
      wrapperHookKinds.set(candidate.name, "handle");
    }
    if (textMentionsOutcomeType(returnType)) {
      outcomeSourceFunctions.add(candidate.name);
    }
  }

  return { wrapperHookKinds, outcomeSourceFunctions };
}

function collectOutputStateIdentifiers(
  expr: ts.Expression,
  out: Set<string>,
): void {
  if (ts.isIdentifier(expr)) {
    out.add(expr.text);
    return;
  }
  if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isTypeAssertionExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    collectOutputStateIdentifiers(expr.expression, out);
    return;
  }
  if (ts.isConditionalExpression(expr)) {
    // Only the yielded handle branches are passed as `:state`; the condition is not consumed.
    collectOutputStateIdentifiers(expr.whenTrue, out);
    collectOutputStateIdentifiers(expr.whenFalse, out);
    return;
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    ) {
      collectOutputStateIdentifiers(expr.left, out);
      collectOutputStateIdentifiers(expr.right, out);
    } else if (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.CommaToken
    ) {
      collectOutputStateIdentifiers(expr.right, out);
    }
  }
}

function collectAsyncRegionTargetsFromBinding(
  expr: string,
  out: Set<string>,
): void {
  const { sf } = createExprSourceFile("template", expr);
  visitTsAst(sf, (node) => {
    if (ts.isPropertyAssignment(node)) {
      const propName = getStaticStringKey(node.name);
      if (propName === "state") {
        collectOutputStateIdentifiers(node.initializer, out);
      }
    } else if (
      ts.isShorthandPropertyAssignment(node) &&
      node.name.text === "state"
    ) {
      out.add("state");
    }
  });
}

function collectLocalAliasesInAst(
  sf: ts.SourceFile,
  handleNames: Set<string>,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    visitTsAst(sf, (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        isRootIdentifier(node.initializer, handleNames) &&
        !handleNames.has(node.name.text)
      ) {
        handleNames.add(node.name.text);
        changed = true;
      }
    });
  }
}

function inspectMemberReadsInAst(
  sf: ts.SourceFile,
  baseOffset: number,
  file: string,
  lineIndex: TextLineIndex,
  handleNames: ReadonlySet<string>,
  summary: {
    readsLoading: boolean;
    readsFailure: boolean;
    readsDataOnlyEvidence: Evidence[];
  },
): void {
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
        const key = getBindingPropertyKey(element);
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

function collectVueHookAliases(
  sf: ts.SourceFile,
  baseHookKinds: ReadonlyMap<string, HookKind>,
): Map<string, HookKind> {
  const effective = new Map<string, HookKind>(baseHookKinds);
  visitTsAst(sf, (node) => {
    if (!ts.isImportDeclaration(node) || node.importClause === undefined)
      return;
    const bindings = node.importClause.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) return;
    for (const spec of bindings.elements) {
      const imported = spec.propertyName?.text ?? spec.name.text;
      const kind = baseHookKinds.get(imported);
      if (kind !== undefined) {
        effective.set(spec.name.text, kind);
      }
    }
  });
  return effective;
}

function inspectVueHandleConsumption(
  vueFile: string,
  content: string,
  sfc: VueSfcBlocks,
  wrapperHookKinds: ReadonlyMap<string, HookKind>,
  ctx: RuleContext,
): void {
  const lineIndex = buildLineIndex(content);
  const asyncRegionStates = new Set<string>();
  for (const stateBinding of sfc.asyncRegionStateExprs) {
    const { sf } = createExprSourceFile(vueFile, stateBinding.expr);
    if (sf.statements[0] && ts.isExpressionStatement(sf.statements[0])) {
      collectOutputStateIdentifiers(
        sf.statements[0].expression,
        asyncRegionStates,
      );
    }
  }
  for (const tplExpr of sfc.templateExpressions) {
    if (tplExpr.kind === "v-bind-object") {
      collectAsyncRegionTargetsFromBinding(tplExpr.text, asyncRegionStates);
    }
  }

  const baseHooks = new Map<string, HookKind>([
    ["useScreenGroup", "group"],
    ["useScreenQuery", "handle"],
    ...wrapperHookKinds,
  ]);

  for (const script of sfc.scripts) {
    const sf = ts.createSourceFile(
      `${vueFile}.script.ts`,
      script.body,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TS,
    );
    const effectiveHooks = collectVueHookAliases(sf, baseHooks);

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
      const hookKind =
        calleeName !== undefined ? effectiveHooks.get(calleeName) : undefined;
      const isDirectHook = hookKind !== undefined;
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
        if (hookKind === "group") {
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
          const prop = getBindingPropertyKey(el);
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
      collectLocalAliasesInAst(sf, handleNames);
      for (const tplExpr of sfc.templateExpressions) {
        const { sf: exprSf } = createExprSourceFile(vueFile, tplExpr.text);
        collectLocalAliasesInAst(exprSf, handleNames);
      }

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

      inspectMemberReadsInAst(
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
        inspectMemberReadsInAst(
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

async function checkTsQueryHandles(
  ctx: RuleContext,
  wrapperHookKinds: ReadonlyMap<string, HookKind>,
): Promise<void> {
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
    calleeNames: [
      "useScreenQuery",
      "useScreenGroup",
      "query",
      ...wrapperHookKinds.keys(),
    ],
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
    "Query handles from useScreenQuery/useScreenGroup (and detail slots or wrapper composables) must be consumed by AsyncRegion or read both loading and failure states.",
  async run(ctx) {
    const { wrapperHookKinds } = await discoverProjectFunctions(ctx);
    await checkTsQueryHandles(ctx, wrapperHookKinds);

    for (const vueFile of listProjectVueFiles(ctx)) {
      if (vueFile === "src/ui/AsyncRegion.vue") continue;
      const content = ctx.readAdditionalInput(vueFile);
      const sfc = extractVueSfc(content);
      inspectVueHandleConsumption(vueFile, content, sfc, wrapperHookKinds, ctx);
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

async function isLensCardOutcomeTypeRef(
  ctx: RuleContext,
  typeRef: TypeRef,
  typeText: string,
): Promise<boolean> {
  if (typeText.includes("LensCardOutcome")) return true;
  const [meta] = await ctx.projectTypes([typeRef], {
    select: {
      typeText: true,
      properties: true,
      unionMemberTypes: true,
    },
  });
  if (meta === undefined) return false;
  if (
    isLensCardOutcomeShape(
      meta.typeText,
      meta.properties.map((p) => p.name),
    )
  ) {
    return true;
  }
  if (meta.unionMemberTypes.length > 0) {
    const members = await ctx.projectTypes(meta.unionMemberTypes, {
      select: { typeText: true, properties: true },
    });
    return members.some((m) =>
      isLensCardOutcomeShape(
        m.typeText,
        m.properties.map((p) => p.name),
      ),
    );
  }
  return false;
}

async function checkTsOutcomeBypass(ctx: RuleContext): Promise<void> {
  const tsFiles = ctx.project.sourceFiles.filter(
    (file) =>
      file.startsWith("src/") &&
      !file.endsWith(".d.ts") &&
      !isOutcomeRuleExemptFile(file),
  );
  if (tsFiles.length === 0) return;

  const projectRoot = dirname(ctx.project.configFile);
  type RawTsCandidate = {
    readonly file: string;
    readonly loc: DiagnosticLocation;
    readonly targetStart: number;
    readonly targetEnd: number;
    readonly preferredKind: string | undefined;
    readonly member: string;
    readonly description: string;
  };
  const rawCandidates: RawTsCandidate[] = [];

  for (const file of tsFiles) {
    const content = readFileSync(resolve(projectRoot, file), "utf8");
    if (!content.includes("block") && !content.includes("partial")) continue;
    const lineIndex = buildLineIndex(content);
    const sf = ts.createSourceFile(
      file,
      content,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TS,
    );

    visitTsAst(sf, (node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        outcomePayloadMemberNames.has(node.name.text)
      ) {
        rawCandidates.push({
          file,
          loc: makeLocation(file, lineIndex, node.getStart(sf), node.getEnd()),
          targetStart: node.expression.getStart(sf),
          targetEnd: node.expression.getEnd(),
          preferredKind: undefined,
          member: node.name.text,
          description: `Direct property read '.${node.name.text}'`,
        });
        return;
      }

      if (ts.isElementAccessExpression(node)) {
        const key = getStaticStringKey(node.argumentExpression);
        if (key !== undefined && outcomePayloadMemberNames.has(key)) {
          rawCandidates.push({
            file,
            loc: makeLocation(
              file,
              lineIndex,
              node.getStart(sf),
              node.getEnd(),
            ),
            targetStart: node.expression.getStart(sf),
            targetEnd: node.expression.getEnd(),
            preferredKind: undefined,
            member: key,
            description: `Element access '["${key}"]'`,
          });
        }
        return;
      }

      if (ts.isBindingElement(node)) {
        const key = getBindingPropertyKey(node);
        if (key === undefined || !outcomePayloadMemberNames.has(key)) return;
        // Querying the enclosing ObjectBindingPattern gives TypeScript's exact resolved object type at any nesting depth.
        rawCandidates.push({
          file,
          loc: makeLocation(file, lineIndex, node.getStart(sf), node.getEnd()),
          targetStart: node.parent.getStart(sf),
          targetEnd: node.parent.getEnd(),
          preferredKind: "ObjectBindingPattern",
          member: key,
          description: `Object destructuring of '${key}'`,
        });
      }
    });
  }

  if (rawCandidates.length === 0) return;

  const rangeLookups = await Promise.all(
    rawCandidates.map((candidate) =>
      ctx.findSyntax({
        files: [candidate.file],
        range: {
          file: candidate.file,
          start: candidate.targetStart,
          end: candidate.targetEnd,
          match: "within",
        },
      }),
    ),
  );

  const matchedCandidates: Array<
    RawTsCandidate & { readonly targetRef: SyntaxRef }
  > = [];
  for (let i = 0; i < rawCandidates.length; i += 1) {
    const candidate = rawCandidates[i]!;
    const spanNodes = rangeLookups[i]!.filter(
      (n) =>
        n.location.start === candidate.targetStart &&
        n.location.end === candidate.targetEnd,
    );
    const targetNode =
      (candidate.preferredKind !== undefined
        ? spanNodes.find((n) => n.kind === candidate.preferredKind)
        : undefined) ?? spanNodes[0];
    if (targetNode !== undefined) {
      matchedCandidates.push({ ...candidate, targetRef: targetNode.ref });
    }
  }

  if (matchedCandidates.length === 0) return;

  const uniqueRefs = [
    ...new Map(
      matchedCandidates.map((c) => [c.targetRef.handleId, c.targetRef]),
    ).values(),
  ];
  const targetTypes = await ctx.typeAt(uniqueRefs);
  const typeByHandle = new Map(
    targetTypes.map((entry) => [entry.target.handleId, entry]),
  );

  for (const candidate of matchedCandidates) {
    const typeAtResult = typeByHandle.get(candidate.targetRef.handleId);
    if (typeAtResult === undefined) continue;
    const isOutcome = await isLensCardOutcomeTypeRef(
      ctx,
      typeAtResult.ref,
      typeAtResult.typeText,
    );

    ctx.checkpoint("ts-outcome-access", candidate.loc, "info", () => ({
      member: candidate.member,
      typeText: typeAtResult.typeText,
      isOutcome,
    }));

    if (!isOutcome) continue;

    ctx.report({
      at: candidate.loc,
      message: `${candidate.description} on LensCardOutcome outside src/ui/** and src/blocks/** bypasses BlockFrame/CompactBlockFrame.`,
      basis: [
        {
          kind: "type",
          message: `Expression has LensCardOutcome type (${typeAtResult.typeText}).`,
          at: candidate.loc,
        },
      ],
    });
  }
}

function expressionContainsOutcomeSource(
  node: ts.Node,
  taintedNames: ReadonlySet<string>,
  outcomeSourceFunctions: ReadonlySet<string>,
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
      if (callee !== undefined && outcomeSourceFunctions.has(callee)) {
        matched = true;
        return;
      }
      // Passing a reader function by reference (e.g., `useScreenQuery(() => "global", readLensResults)`).
      for (const arg of child.arguments) {
        const argName = ts.isIdentifier(arg)
          ? arg.text
          : ts.isPropertyAccessExpression(arg)
            ? arg.name.text
            : undefined;
        if (argName !== undefined && outcomeSourceFunctions.has(argName)) {
          matched = true;
          return;
        }
      }
    }
  });
  return matched;
}

function typeNodeMentionsOutcome(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return false;
  return textMentionsOutcomeType(typeNode.getText());
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isAwaitExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isOutcomePayloadExpression(
  expr: ts.Expression,
  taintedNames: ReadonlySet<string>,
  outcomeSourceFunctions: ReadonlySet<string>,
): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) {
    return taintedNames.has(inner.text);
  }
  if (ts.isElementAccessExpression(inner)) {
    return isOutcomePayloadExpression(
      inner.expression,
      taintedNames,
      outcomeSourceFunctions,
    );
  }
  if (ts.isPropertyAccessExpression(inner)) {
    const prop = inner.name.text;
    if (
      ts.isIdentifier(inner.expression) &&
      taintedNames.has(`${inner.expression.text}.${prop}`)
    ) {
      return true;
    }
    if (prop === "lensOutcomes" || prop === "lensResults") {
      return true;
    }
    return isOutcomePayloadExpression(
      inner.expression,
      taintedNames,
      outcomeSourceFunctions,
    );
  }
  if (ts.isCallExpression(inner)) {
    const callee = getCalleeName(inner.expression);
    if (callee !== undefined && outcomeSourceFunctions.has(callee)) {
      return true;
    }
    if (
      ts.isPropertyAccessExpression(inner.expression) &&
      isOutcomePayloadExpression(
        inner.expression.expression,
        taintedNames,
        outcomeSourceFunctions,
      )
    ) {
      return true;
    }
    for (const arg of inner.arguments) {
      const argName = ts.isIdentifier(arg)
        ? arg.text
        : ts.isPropertyAccessExpression(arg)
          ? arg.name.text
          : undefined;
      if (argName !== undefined && outcomeSourceFunctions.has(argName)) {
        return true;
      }
    }
  }
  return false;
}

function isCallbackItemParameter(
  param: ts.ParameterDeclaration,
  taintedNames: ReadonlySet<string>,
  outcomeSourceFunctions: ReadonlySet<string>,
): boolean {
  if (
    !ts.isArrowFunction(param.parent) &&
    !ts.isFunctionExpression(param.parent)
  ) {
    return false;
  }
  const fn = param.parent;
  const paramIdx = fn.parameters.indexOf(param);
  const call = fn.parent;
  if (
    !ts.isCallExpression(call) ||
    !ts.isPropertyAccessExpression(call.expression)
  ) {
    return false;
  }
  const method = call.expression.name.text;
  const expectedParamIdx =
    method === "reduce" || method === "reduceRight" ? 1 : 0;
  if (
    !collectionItemCallbackMethods.has(method) &&
    method !== "reduce" &&
    method !== "reduceRight"
  ) {
    return false;
  }
  if (paramIdx !== expectedParamIdx) return false;
  return isOutcomePayloadExpression(
    call.expression.expression,
    taintedNames,
    outcomeSourceFunctions,
  );
}

function reportNestedDestructuredPayloads(
  binding: ts.BindingName,
  sf: ts.SourceFile,
  baseOffset: number,
  file: string,
  lineIndex: TextLineIndex,
  sourceDesc: string,
  reportedSpans: Set<string>,
  ctx: RuleContext,
): void {
  const refs: DestructuredPayloadRef[] = [];
  collectDestructuredPayloadKeys(binding, sf, 0, refs);
  for (const ref of refs) {
    const absStart = baseOffset + ref.startOffset;
    const absEnd = baseOffset + ref.endOffset;
    const spanKey = `${file}:${absStart}:${absEnd}:${ref.key}`;
    if (reportedSpans.has(spanKey)) continue;
    reportedSpans.add(spanKey);
    const loc = makeLocation(file, lineIndex, absStart, absEnd);
    ctx.report({
      at: loc,
      message: `Destructuring '${ref.key}' from LensCardOutcome outside src/ui/** and src/blocks/** bypasses BlockFrame/CompactBlockFrame.`,
      basis: [
        {
          kind: "source",
          message: `Destructures '${ref.key}' from outcome-derived ${sourceDesc}.`,
          at: loc,
        },
      ],
    });
  }
}

function scanOutcomeReadsInAst(
  sf: ts.SourceFile,
  baseOffset: number,
  file: string,
  lineIndex: TextLineIndex,
  taintedNames: Set<string>,
  outcomeSourceFunctions: ReadonlySet<string>,
  reportedSpans: Set<string>,
  ctx: RuleContext,
): void {
  // Collect local type aliases / interfaces that mention LensCardOutcome for `defineProps<Props>()`.
  const outcomeTypeAliases = new Set<string>(outcomeTypeNames);
  visitTsAst(sf, (node) => {
    if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      if (textMentionsOutcomeType(node.getText(sf))) {
        outcomeTypeAliases.add(node.name.text);
      }
    }
  });

  // Fixed-point taint propagation across declarations, callbacks, `for..of`, and props.
  let changed = true;
  while (changed) {
    changed = false;
    const addTaint = (name: string): void => {
      if (!taintedNames.has(name)) {
        taintedNames.add(name);
        changed = true;
      }
    };
    const addBindingTaint = (binding: ts.BindingName): void => {
      const names = new Set<string>();
      collectBindingIdentifiers(binding, names);
      for (const n of names) addTaint(n);
    };

    visitTsAst(sf, (node) => {
      if (ts.isVariableDeclaration(node)) {
        if (
          typeNodeMentionsOutcome(node.type) ||
          (node.initializer !== undefined &&
            expressionContainsOutcomeSource(
              node.initializer,
              taintedNames,
              outcomeSourceFunctions,
            ))
        ) {
          addBindingTaint(node.name);
        }
      } else if (ts.isParameter(node)) {
        if (
          typeNodeMentionsOutcome(node.type) ||
          isCallbackItemParameter(node, taintedNames, outcomeSourceFunctions)
        ) {
          addBindingTaint(node.name);
        }
      } else if (
        ts.isForOfStatement(node) &&
        expressionContainsOutcomeSource(
          node.expression,
          taintedNames,
          outcomeSourceFunctions,
        ) &&
        ts.isVariableDeclarationList(node.initializer)
      ) {
        for (const decl of node.initializer.declarations) {
          addBindingTaint(decl.name);
        }
      } else if (ts.isTypeLiteralNode(node)) {
        let propsHolder: string | undefined;
        let cursor: ts.Node | undefined = node.parent;
        while (cursor !== undefined) {
          if (
            ts.isVariableDeclaration(cursor) &&
            ts.isIdentifier(cursor.name)
          ) {
            propsHolder = cursor.name.text;
            break;
          }
          cursor = cursor.parent;
        }
        for (const member of node.members) {
          if (
            ts.isPropertySignature(member) &&
            member.type !== undefined &&
            [...outcomeTypeAliases].some((t) =>
              member.type!.getText(sf).includes(t),
            ) &&
            ts.isIdentifier(member.name)
          ) {
            addTaint(member.name.text);
            if (propsHolder !== undefined) {
              addTaint(`${propsHolder}.${member.name.text}`);
            }
          }
        }
      }
    });
  }

  visitTsAst(sf, (node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      outcomePayloadMemberNames.has(node.name.text) &&
      isOutcomePayloadExpression(
        node.expression,
        taintedNames,
        outcomeSourceFunctions,
      )
    ) {
      const absStart = baseOffset + node.getStart(sf);
      const absEnd = baseOffset + node.getEnd();
      const spanKey = `${file}:${absStart}:${absEnd}:prop:${node.name.text}`;
      if (!reportedSpans.has(spanKey)) {
        reportedSpans.add(spanKey);
        const loc = makeLocation(file, lineIndex, absStart, absEnd);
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
      }
    } else if (ts.isElementAccessExpression(node)) {
      const key = getStaticStringKey(node.argumentExpression);
      if (
        key !== undefined &&
        outcomePayloadMemberNames.has(key) &&
        isOutcomePayloadExpression(
          node.expression,
          taintedNames,
          outcomeSourceFunctions,
        )
      ) {
        const absStart = baseOffset + node.getStart(sf);
        const absEnd = baseOffset + node.getEnd();
        const spanKey = `${file}:${absStart}:${absEnd}:elem:${key}`;
        if (!reportedSpans.has(spanKey)) {
          reportedSpans.add(spanKey);
          const loc = makeLocation(file, lineIndex, absStart, absEnd);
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
        }
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      isBindingPatternName(node.name)
    ) {
      if (
        node.initializer !== undefined &&
        (typeNodeMentionsOutcome(node.type) ||
          expressionContainsOutcomeSource(
            node.initializer,
            taintedNames,
            outcomeSourceFunctions,
          ))
      ) {
        reportNestedDestructuredPayloads(
          node.name,
          sf,
          baseOffset,
          file,
          lineIndex,
          `expression '${node.initializer.getText(sf)}'`,
          reportedSpans,
          ctx,
        );
      } else if (
        ts.isVariableDeclarationList(node.parent) &&
        ts.isForOfStatement(node.parent.parent) &&
        expressionContainsOutcomeSource(
          node.parent.parent.expression,
          taintedNames,
          outcomeSourceFunctions,
        )
      ) {
        reportNestedDestructuredPayloads(
          node.name,
          sf,
          baseOffset,
          file,
          lineIndex,
          `for..of iterable '${node.parent.parent.expression.getText(sf)}'`,
          reportedSpans,
          ctx,
        );
      }
    } else if (ts.isParameter(node) && isBindingPatternName(node.name)) {
      if (
        typeNodeMentionsOutcome(node.type) ||
        isCallbackItemParameter(node, taintedNames, outcomeSourceFunctions)
      ) {
        reportNestedDestructuredPayloads(
          node.name,
          sf,
          baseOffset,
          file,
          lineIndex,
          `parameter '${node.name.getText(sf)}'`,
          reportedSpans,
          ctx,
        );
      }
    }
  });
}

export const outcomeViaBlockFrameRule: Rule = defineRule({
  id: "web/outcome-via-block-frame",
  description:
    "Code outside src/ui/**, src/blocks/**, and src/state/api.ts must not read LensCardOutcome.block or .partial directly.",
  async run(ctx) {
    const { outcomeSourceFunctions } = await discoverProjectFunctions(ctx);
    await checkTsOutcomeBypass(ctx);

    for (const vueFile of listProjectVueFiles(ctx)) {
      if (isOutcomeRuleExemptFile(vueFile)) continue;
      const content = ctx.readAdditionalInput(vueFile);
      const sfc = extractVueSfc(content);
      const lineIndex = buildLineIndex(content);
      const taintedNames = new Set<string>();
      const reportedSpans = new Set<string>();
      const effectiveSourceFunctions = new Set<string>(outcomeSourceFunctions);

      for (const script of sfc.scripts) {
        const sf = ts.createSourceFile(
          `${vueFile}.script.ts`,
          script.body,
          ts.ScriptTarget.ESNext,
          true,
          ts.ScriptKind.TS,
        );
        // Track aliased imports of outcome readers (`import { readLensResults as fetchLenses }`).
        visitTsAst(sf, (node) => {
          if (
            !ts.isImportDeclaration(node) ||
            node.importClause === undefined
          ) {
            return;
          }
          const bindings = node.importClause.namedBindings;
          if (bindings === undefined || !ts.isNamedImports(bindings)) return;
          for (const spec of bindings.elements) {
            const imported = spec.propertyName?.text ?? spec.name.text;
            if (outcomeSourceFunctions.has(imported)) {
              effectiveSourceFunctions.add(spec.name.text);
            }
          }
        });
        scanOutcomeReadsInAst(
          sf,
          script.bodyOffset,
          vueFile,
          lineIndex,
          taintedNames,
          effectiveSourceFunctions,
          reportedSpans,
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
          if (
            expressionContainsOutcomeSource(
              sourceSf,
              exprTainted,
              effectiveSourceFunctions,
            )
          ) {
            for (const ref of vForScope.destructuredPayloads) {
              const absStart = vForScope.attrOffset + ref.startOffset;
              const absEnd = vForScope.attrOffset + ref.endOffset;
              const spanKey = `${vueFile}:${absStart}:${absEnd}:vfor:${ref.key}`;
              if (!reportedSpans.has(spanKey)) {
                reportedSpans.add(spanKey);
                const loc = makeLocation(vueFile, lineIndex, absStart, absEnd);
                ctx.report({
                  at: loc,
                  message: `Destructuring '${ref.key}' in v-for on LensCardOutcome outside src/ui/** and src/blocks/** bypasses BlockFrame/CompactBlockFrame.`,
                  basis: [
                    {
                      kind: "source",
                      message: `v-for destructures '${ref.key}' from outcome-derived collection '${vForScope.source}'.`,
                      at: loc,
                    },
                  ],
                });
              }
            }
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
          effectiveSourceFunctions,
          reportedSpans,
          ctx,
        );
      }
    }
  },
});
