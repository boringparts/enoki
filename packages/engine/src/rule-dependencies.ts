import type { RuleDependencies } from "@enoki/core";
import ts from "typescript";

const dependencyKeys = {
  nodeCheckState: "nodeCheckState",
  selfNodeCheckState: "selfNodeCheckState",
  probes: "probes",
  alerts: "alerts",
  nodeIndicator: "nodeIndicator",
} as const;

type BindingRole = "ctx" | "ctx_self" | "other";
type Scope = Map<string, BindingRole>;

type BindingKey =
  | { readonly kind: "static"; readonly text: string }
  | { readonly kind: "numeric" }
  | { readonly kind: "dynamic" };

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function staticKey(expression: ts.Expression): BindingKey {
  const inner = unwrapExpression(expression);
  if (ts.isStringLiteralLike(inner))
    return { kind: "static", text: inner.text };
  if (ts.isNumericLiteral(inner)) return { kind: "numeric" };
  return { kind: "dynamic" };
}

function bindingPropertyKey(element: ts.BindingElement): BindingKey {
  if (element.propertyName === undefined) {
    return ts.isIdentifier(element.name)
      ? { kind: "static", text: element.name.text }
      : { kind: "dynamic" };
  }
  if (ts.isIdentifier(element.propertyName)) {
    return { kind: "static", text: element.propertyName.text };
  }
  if (ts.isStringLiteralLike(element.propertyName)) {
    return { kind: "static", text: element.propertyName.text };
  }
  if (ts.isNumericLiteral(element.propertyName)) {
    return { kind: "numeric" };
  }
  if (ts.isComputedPropertyName(element.propertyName)) {
    return staticKey(element.propertyName.expression);
  }
  return { kind: "dynamic" };
}

function isRuleEntrypointFunction(
  node: ts.FunctionLikeDeclaration,
  parent: ts.Node | undefined,
): boolean {
  const name = ts.isMethodDeclaration(node)
    ? node.name
    : parent !== undefined && ts.isPropertyAssignment(parent)
      ? parent.name
      : undefined;
  return (
    name !== undefined &&
    ts.isIdentifier(name) &&
    (name.text === "project" ||
      name.text === "evaluate" ||
      name.text === "route")
  );
}

function bindPatternOther(pattern: ts.BindingName, scope: Scope): void {
  if (ts.isIdentifier(pattern)) {
    scope.set(pattern.text, "other");
    return;
  }
  for (const element of pattern.elements) {
    if (ts.isOmittedExpression(element)) continue;
    bindPatternOther(element.name, scope);
  }
}

/**
 * Statically marks cross-layer reads so the host can prepare a pure in-memory
 * snapshot before entering a rule sandbox.
 *
 * Detection is intentionally conservative: matching property names and dynamic
 * bracket reads mark the relevant cross-layer dependencies so pre-evaluation is
 * never falsely skipped. `selfNodeCheckState` is enabled only when `nodes` is
 * never accessed and every `nodeCheckState` read targets `ctx.self`.
 */
export function detectRuleDependencies(
  source: string | ts.SourceFile,
): RuleDependencies {
  const file =
    typeof source === "string"
      ? ts.createSourceFile(
          "rule.ts",
          source,
          ts.ScriptTarget.ES2024,
          true,
          ts.ScriptKind.TS,
        )
      : source;
  let nodeCheckState = false;
  let sawNonSelfCheckState = false;
  let nodesAccessed = false;
  let probes = false;
  let alerts = false;
  let nodeIndicator = false;

  function markNamedProperty(
    name: string,
    role: BindingRole | undefined,
  ): void {
    if (name === dependencyKeys.nodeCheckState) {
      nodeCheckState = true;
      if (role !== "ctx_self") sawNonSelfCheckState = true;
    } else if (name === "probe" || name === "probes") {
      probes = true;
    } else if (
      name === "alert" ||
      name === "alerts" ||
      name === "activeAlerts" ||
      name === "alertState"
    ) {
      alerts = true;
    } else if (name === "nodeIndicator" || name === "indicator") {
      nodeIndicator = true;
    } else if (name === "nodes") {
      nodesAccessed = true;
    }
  }

  function markDynamicAccess(role: BindingRole | undefined): void {
    nodeCheckState = true;
    probes = true;
    alerts = true;
    nodeIndicator = true;
    if (role !== "ctx_self") sawNonSelfCheckState = true;
    if (role === "ctx") nodesAccessed = true;
  }

  function markSpread(role: BindingRole | undefined): void {
    if (role === "ctx_self") {
      nodeCheckState = true;
      nodeIndicator = true;
      alerts = true;
    } else if (role === "ctx") {
      markDynamicAccess("ctx");
    }
  }

  function resolveRole(
    expression: ts.Expression,
    scope: Scope,
  ): BindingRole | undefined {
    const inner = unwrapExpression(expression);
    if (ts.isIdentifier(inner)) {
      const bound = scope.get(inner.text);
      if (bound !== undefined) return bound;
      return inner.text === "ctx" ? "ctx" : undefined;
    }
    if (ts.isPropertyAccessExpression(inner)) {
      return inner.name.text === "self" &&
        resolveRole(inner.expression, scope) === "ctx"
        ? "ctx_self"
        : "other";
    }
    if (ts.isElementAccessExpression(inner)) {
      const key = staticKey(inner.argumentExpression);
      return key.kind === "static" &&
        key.text === "self" &&
        resolveRole(inner.expression, scope) === "ctx"
        ? "ctx_self"
        : "other";
    }
    return undefined;
  }

  function processObjectBinding(
    pattern: ts.ObjectBindingPattern,
    receiverRole: BindingRole | undefined,
    isConst: boolean,
    scope: Scope,
  ): void {
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) continue;
      if (element.dotDotDotToken !== undefined) {
        markSpread(receiverRole);
        bindPatternOther(element.name, scope);
        continue;
      }
      const key = bindingPropertyKey(element);
      if (key.kind === "dynamic") {
        markDynamicAccess(receiverRole);
        bindPatternOther(element.name, scope);
        continue;
      }
      if (key.kind === "numeric") {
        bindPatternOther(element.name, scope);
        continue;
      }
      markNamedProperty(key.text, receiverRole);
      const nestedRole: BindingRole =
        receiverRole === "ctx" && key.text === "self" ? "ctx_self" : "other";
      if (ts.isIdentifier(element.name)) {
        scope.set(element.name.text, isConst ? nestedRole : "other");
      } else if (ts.isObjectBindingPattern(element.name)) {
        processObjectBinding(element.name, nestedRole, isConst, scope);
      } else {
        processArrayBinding(element.name, scope);
      }
    }
  }

  function processArrayBinding(
    pattern: ts.ArrayBindingPattern,
    scope: Scope,
  ): void {
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) continue;
      if (ts.isIdentifier(element.name)) {
        scope.set(element.name.text, "other");
      } else if (ts.isObjectBindingPattern(element.name)) {
        processObjectBinding(element.name, "other", false, scope);
      } else {
        processArrayBinding(element.name, scope);
      }
    }
  }

  function visit(
    node: ts.Node,
    scope: Scope,
    parent: ts.Node | undefined,
  ): void {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      const childScope = new Map(scope);
      const isEntrypoint = isRuleEntrypointFunction(node, parent);
      node.parameters.forEach((param, index) => {
        if (isEntrypoint && index === 0) {
          if (ts.isIdentifier(param.name)) {
            childScope.set(param.name.text, "ctx");
          } else if (ts.isObjectBindingPattern(param.name)) {
            processObjectBinding(param.name, "ctx", true, childScope);
          } else {
            processArrayBinding(param.name, childScope);
          }
        } else if (ts.isIdentifier(param.name)) {
          childScope.set(param.name.text, "other");
        } else if (ts.isObjectBindingPattern(param.name)) {
          processObjectBinding(param.name, "other", false, childScope);
        } else {
          processArrayBinding(param.name, childScope);
        }
        if (param.initializer) visit(param.initializer, childScope, param);
      });
      if (node.body) visit(node.body, childScope, node);
      return;
    }

    if (
      ts.isBlock(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isCatchClause(node)
    ) {
      const childScope = new Map(scope);
      ts.forEachChild(node, (child) => visit(child, childScope, node));
      return;
    }

    if (ts.isVariableDeclaration(node)) {
      if (node.initializer) visit(node.initializer, scope, node);
      const isConst =
        parent !== undefined &&
        ts.isVariableDeclarationList(parent) &&
        (parent.flags & ts.NodeFlags.Const) !== 0;
      const initRole =
        node.initializer === undefined
          ? undefined
          : resolveRole(node.initializer, scope);
      if (ts.isIdentifier(node.name)) {
        scope.set(
          node.name.text,
          isConst && initRole !== undefined ? initRole : "other",
        );
      } else if (ts.isObjectBindingPattern(node.name)) {
        processObjectBinding(node.name, initRole, isConst, scope);
      } else {
        processArrayBinding(node.name, scope);
      }
      return;
    }

    if (ts.isPropertyAccessExpression(node)) {
      markNamedProperty(node.name.text, resolveRole(node.expression, scope));
    } else if (ts.isElementAccessExpression(node)) {
      const role = resolveRole(node.expression, scope);
      const key = staticKey(node.argumentExpression);
      if (key.kind === "static") markNamedProperty(key.text, role);
      else if (key.kind === "dynamic") markDynamicAccess(role);
    } else if (ts.isSpreadAssignment(node)) {
      markSpread(resolveRole(node.expression, scope));
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression)
    ) {
      const receiverName = node.expression.expression.text;
      const methodName = node.expression.name.text;
      if (
        (receiverName === "Reflect" && methodName === "get") ||
        (receiverName === "Object" && methodName === "getOwnPropertyDescriptor")
      ) {
        const [targetArg, keyArg] = node.arguments;
        if (targetArg !== undefined && keyArg !== undefined) {
          const role = resolveRole(targetArg, scope);
          const key = staticKey(keyArg);
          if (key.kind === "static") markNamedProperty(key.text, role);
          else if (key.kind === "dynamic") markDynamicAccess(role);
        }
      } else if (
        receiverName === "Object" &&
        (methodName === "entries" ||
          methodName === "values" ||
          methodName === "assign")
      ) {
        const sources =
          methodName === "assign"
            ? node.arguments.slice(1)
            : node.arguments.slice(0, 1);
        for (const sourceArg of sources) {
          markSpread(resolveRole(sourceArg, scope));
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, scope, node));
  }

  visit(file, new Map(), undefined);

  return {
    nodeCheckState,
    selfNodeCheckState:
      nodeCheckState && !sawNonSelfCheckState && !nodesAccessed,
    probes,
    alerts,
    nodeIndicator,
  };
}
