import ts from "typescript";

/**
 * Recursive calls consume several steps each so runaway recursion reaches the
 * deterministic budget before the native call stack overflows. Loop iterations
 * charge one step each.
 */
const functionEntryCost = 16;

type Insertion = {
  readonly position: number;
  readonly kind: "close" | "open";
  readonly order: number;
  readonly text: string;
};

function findReservedIdentifier(node: ts.Node): ts.Identifier | undefined {
  if (ts.isIdentifier(node) && node.text.startsWith("__enoki")) return node;
  return ts.forEachChild(node, findReservedIdentifier);
}

/**
 * Injects shared step-counter charges into loop iterations and function entries
 * of the emitted rule JavaScript.
 *
 * Instrumentation is applied unconditionally at the VM compilation boundary so
 * user code strings or comments can never suppress it. User identifiers starting
 * with `__enoki` are rejected before insertion, and same-offset insertions are
 * ordered by AST nesting so innermost closing tokens precede outer ones.
 */
export function instrumentRuleJavaScript(javascript: string): string {
  const file = ts.createSourceFile(
    "rule.js",
    javascript,
    ts.ScriptTarget.ES2024,
    true,
    ts.ScriptKind.JS,
  );
  const reserved = findReservedIdentifier(file);
  if (reserved !== undefined) {
    throw new Error('Identifiers starting with "__enoki" are reserved.');
  }

  const insertions = new Map<number, Insertion[]>();
  let nextOrder = 0;

  function insert(
    position: number,
    kind: Insertion["kind"],
    order: number,
    text: string,
  ): void {
    const entry: Insertion = { position, kind, order, text };
    const existing = insertions.get(position);
    if (existing === undefined) insertions.set(position, [entry]);
    else existing.push(entry);
  }

  function bodyStart(block: ts.Block): number {
    let position = block.getStart(file) + 1;
    for (const statement of block.statements) {
      if (
        !ts.isExpressionStatement(statement) ||
        !ts.isStringLiteral(statement.expression)
      )
        break;
      position = statement.getEnd();
    }
    return position;
  }

  function instrumentBlock(block: ts.Block, order: number, cost = 1): void {
    insert(bodyStart(block), "open", order, `\n__enokiCharge(${cost});`);
  }

  function instrumentLoopBody(statement: ts.Statement, order: number): void {
    if (ts.isBlock(statement)) instrumentBlock(statement, order);
    else {
      insert(statement.getStart(file), "open", order, "{__enokiCharge();");
      insert(statement.getEnd(), "close", order, "}");
    }
  }

  function visit(node: ts.Node): void {
    const order = nextOrder++;
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isConstructorDeclaration(node)) &&
      node.body !== undefined
    ) {
      if (ts.isBlock(node.body))
        instrumentBlock(node.body, order, functionEntryCost);
      else {
        // An expression-bodied arrow becomes a block that charges and returns.
        insert(
          node.body.getStart(file),
          "open",
          order,
          `{__enokiCharge(${functionEntryCost});return (`,
        );
        insert(node.body.getEnd(), "close", order, ");}");
      }
    } else if (ts.isClassStaticBlockDeclaration(node)) {
      instrumentBlock(node.body, order);
    } else if (ts.isForStatement(node) || ts.isForInStatement(node)) {
      instrumentLoopBody(node.statement, order);
    } else if (ts.isForOfStatement(node)) {
      instrumentLoopBody(node.statement, order);
    } else if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      instrumentLoopBody(node.statement, order);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);

  const positions = [...insertions.keys()].sort((left, right) => right - left);
  let output = javascript;
  for (const position of positions) {
    const entries = insertions.get(position)!;
    entries.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === "close" ? -1 : 1;
      return left.kind === "close"
        ? right.order - left.order
        : left.order - right.order;
    });
    output =
      output.slice(0, position) +
      entries.map(({ text }) => text).join("") +
      output.slice(position);
  }
  return output;
}
