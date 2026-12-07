import ts from "typescript";

export const instrumentationMarker = "/*@enoki:instrumented*/";

/**
 * Recursive calls consume several steps each so runaway recursion reaches the
 * deterministic budget before the native call stack overflows. Loop iterations
 * charge one step each.
 */
const functionEntryCost = 16;

/**
 * Injects shared step-counter charges into loop iterations and function entries
 * of the emitted rule JavaScript.
 *
 * The charge function is supplied as a parameter of the module wrapper created
 * by `rule-vm.ts`, so a charge never crosses the host boundary. Instrumentation
 * is textual on a parsed JavaScript AST: declarations are preserved and only
 * statements are inserted.
 */
export function instrumentRuleJavaScript(javascript: string): string {
  if (javascript.includes(instrumentationMarker)) return javascript;
  const file = ts.createSourceFile(
    "rule.js",
    javascript,
    ts.ScriptTarget.ES2024,
    true,
    ts.ScriptKind.JS,
  );
  const insertions = new Map<number, string[]>();
  function insert(position: number, text: string): void {
    const existing = insertions.get(position);
    if (existing === undefined) insertions.set(position, [text]);
    else existing.push(text);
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
  function instrumentBlock(block: ts.Block, cost = 1): void {
    insert(bodyStart(block), `\n__enokiCharge(${cost});`);
  }
  function instrumentLoopBody(statement: ts.Statement): void {
    if (ts.isBlock(statement)) instrumentBlock(statement);
    else {
      insert(statement.getStart(file), "{__enokiCharge();");
      insert(statement.getEnd(), "}");
    }
  }
  function visit(node: ts.Node): void {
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
      if (ts.isBlock(node.body)) instrumentBlock(node.body, functionEntryCost);
      else {
        // An expression-bodied arrow becomes a block that charges and returns.
        insert(
          node.body.getStart(file),
          `{__enokiCharge(${functionEntryCost});return (`,
        );
        insert(node.body.getEnd(), ");}");
      }
    } else if (ts.isClassStaticBlockDeclaration(node)) {
      instrumentBlock(node.body);
    } else if (ts.isForStatement(node) || ts.isForInStatement(node)) {
      instrumentLoopBody(node.statement);
    } else if (ts.isForOfStatement(node)) {
      instrumentLoopBody(node.statement);
    } else if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      instrumentLoopBody(node.statement);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);

  const positions = [...insertions.keys()].sort((left, right) => right - left);
  let output = javascript;
  for (const position of positions) {
    output =
      output.slice(0, position) +
      insertions.get(position)!.join("") +
      output.slice(position);
  }
  return `${instrumentationMarker}\n${output}`;
}
