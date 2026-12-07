import type { RuleDependencies } from "@enoki/core";
import ts from "typescript";

const dependencyKeys = {
  nodeCheckState: "nodeCheckState",
  selfNodeCheckState: "selfNodeCheckState",
  probes: "probes",
  alerts: "alerts",
  nodeIndicator: "nodeIndicator",
} as const;

/**
 * Statically marks cross-layer reads so the host can prepare a pure in-memory
 * snapshot before entering a rule sandbox.
 *
 * Detection is intentionally conservative: a property name that matches a
 * cross-layer surface marks the dependency even when it belongs to an
 * unrelated local object. False positives only make the host precompute a
 * snapshot; false negatives would force a nested sandbox at read time.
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

  function markCheckState(receiver: ts.Node | undefined): void {
    nodeCheckState = true;
    if (!receiver || !isSelfReceiver(receiver)) sawNonSelfCheckState = true;
  }
  function isSelfReceiver(node: ts.Node): boolean {
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === "self") return true;
      return isSelfReceiver(node.expression);
    }
    if (ts.isElementAccessExpression(node))
      return isSelfReceiver(node.expression);
    if (ts.isCallExpression(node)) return isSelfReceiver(node.expression);
    if (ts.isParenthesizedExpression(node))
      return isSelfReceiver(node.expression);
    return ts.isIdentifier(node) && node.text === "self";
  }
  function isNodesAccess(node: ts.Node): boolean {
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === "nodes") return true;
      return isNodesAccess(node.expression);
    }
    if (ts.isElementAccessExpression(node))
      return isNodesAccess(node.expression);
    if (ts.isCallExpression(node)) return isNodesAccess(node.expression);
    if (ts.isParenthesizedExpression(node))
      return isNodesAccess(node.expression);
    return false;
  }
  function markNamedProperty(
    name: string,
    receiver: ts.Node | undefined,
  ): void {
    if (name === dependencyKeys.nodeCheckState) markCheckState(receiver);
    else if (name === "probe" || name === "probes") probes = true;
    else if (
      name === "alert" ||
      name === "alerts" ||
      name === "activeAlerts" ||
      name === "alertState"
    )
      alerts = true;
    else if (name === "nodeIndicator" || name === "indicator")
      nodeIndicator = true;
    if (receiver && isNodesAccess(receiver)) nodesAccessed = true;
  }

  function visit(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node)) {
      markNamedProperty(node.name.text, node.expression);
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression)
    ) {
      markNamedProperty(node.argumentExpression.text, node.expression);
    } else if (ts.isBindingElement(node)) {
      const name = node.propertyName ?? node.name;
      if (
        ts.isIdentifier(name) &&
        name.text === dependencyKeys.nodeCheckState
      ) {
        const pattern = node.parent;
        const initializer =
          ts.isObjectBindingPattern(pattern) &&
          ts.isVariableDeclaration(pattern.parent)
            ? pattern.parent.initializer
            : undefined;
        markCheckState(initializer);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);

  return {
    nodeCheckState,
    selfNodeCheckState:
      nodeCheckState && !sawNonSelfCheckState && !nodesAccessed,
    probes,
    alerts,
    nodeIndicator,
  };
}
