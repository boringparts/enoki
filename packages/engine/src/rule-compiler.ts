import { readFileSync } from "node:fs";
import path from "node:path";

import {
  alertHeaderSchema,
  lensHeaderSchema,
  probeHeaderSchema,
  type RuleDependencies,
} from "@enoki/core";
import ts from "typescript";

import { detectRuleDependencies } from "./rule-dependencies.ts";

const workspaceDirectory = "/workspace";
const libraryDirectory = "/standard-library";
const sdkPath = ".enoki/sdk.d.ts";
const libraryEntry = "lib.es2024.d.ts";
const compilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2024,
  module: ts.ModuleKind.Node16,
  moduleResolution: ts.ModuleResolutionKind.Node16,
  lib: [libraryEntry],
  libReplacement: false,
  types: [],
  strict: true,
  rootDir: workspaceDirectory,
  outDir: "/javascript",
  noEmitOnError: true,
};

let standardLibrary: ReadonlyMap<string, string> | undefined;

export type RuleDiagnostic = {
  readonly message: string;
  readonly code?: number;
  readonly path?: string;
  readonly line?: number;
  readonly column?: number;
};

/** JavaScript is keyed by the original source paths and is available only for the entire batch. */
export type RuleCompilation =
  | {
      readonly ok: true;
      readonly javascript: ReadonlyMap<string, string>;
      /** Static cross-layer dependencies recorded for each source path. */
      readonly dependencies: ReadonlyMap<string, RuleDependencies>;
    }
  | { readonly ok: false; readonly diagnostics: readonly RuleDiagnostic[] };

/**
 * Validates candidate alert, probe, lens, and notification policy sources against
 * the server-generated ambient @enoki/sdk definitions and emits CommonJS for the
 * rule runner. Diagnostic positions are one-based.
 */
export function compileRuleWorkspace(
  sdkDeclaration: string,
  sources: ReadonlyMap<string, string>,
): RuleCompilation {
  const files = new Map(loadStandardLibrary());
  const workspaceSdk = workspacePath(sdkPath);
  const rootNames = [workspaceSdk];
  const witnesses = new Map<string, string>();
  files.set(workspaceSdk, sdkDeclaration);

  for (const [sourcePath, source] of sources) {
    const match =
      /^(alerts|probes|lenses)\/[^/\\]+\.ts$/u.exec(sourcePath) ??
      (sourcePath === "notifications.ts"
        ? ([sourcePath, "notifications"] as const)
        : null);
    if (!match || sourcePath.includes("\0")) {
      return {
        ok: false,
        diagnostics: [
          { path: sourcePath, message: "Invalid rule source path." },
        ],
      };
    }

    const fileName = workspacePath(sourcePath);
    const witness = workspacePath(`.enoki/rule-${witnesses.size}.ts`);
    const definition =
      match[1] === "alerts"
        ? "AlertDefinition"
        : match[1] === "probes"
          ? "ProbeDefinition"
          : match[1] === "notifications"
            ? "NotificationPolicyDefinition"
            : "LensDefinition";
    const moduleSpecifier = JSON.stringify(`../${sourcePath.slice(0, -3)}.js`);

    // A type-only witness verifies defaults that have no annotation or satisfies clause.
    files.set(
      witness,
      [
        `import type { ${definition} } from "@enoki/sdk";`,
        `type Verify<T extends ${definition}> = T;`,
        `type Rule = Verify<typeof import(${moduleSpecifier}).default>;`,
      ].join("\n"),
    );
    witnesses.set(witness, fileName);
    files.set(fileName, source);
    rootNames.push(fileName, witness);
  }

  const javascript = new Map<string, string>();
  const dependencies = new Map<string, RuleDependencies>();
  const host: ts.CompilerHost = {
    getSourceFile(fileName, languageVersion) {
      const source = files.get(fileName);
      return source === undefined
        ? undefined
        : ts.createSourceFile(fileName, source, languageVersion);
    },
    getDefaultLibFileName: () => `${libraryDirectory}/${libraryEntry}`,
    getDefaultLibLocation: () => libraryDirectory,
    getCurrentDirectory: () => workspaceDirectory,
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (fileName) => files.has(fileName),
    readFile: (fileName) => files.get(fileName),
    writeFile(_fileName, output, _bom, _onError, sourceFiles) {
      const file = sourceFiles?.[0];
      if (file) {
        const sourcePath = relativeWorkspacePath(file.fileName);
        if (sources.has(sourcePath)) javascript.set(sourcePath, output);
      }
    },
  };
  const program = ts.createProgram({
    rootNames,
    options: compilerOptions,
    host,
  });
  for (const [sourcePath] of sources) {
    const file = program.getSourceFile(workspacePath(sourcePath));
    if (file === undefined) continue;
    dependencies.set(sourcePath, detectRuleDependencies(file));
    const asynchronous = asynchronousSyntax(file);
    if (asynchronous !== undefined) {
      const { line, character } = file.getLineAndCharacterOfPosition(
        asynchronous.getStart(file),
      );
      return {
        ok: false,
        diagnostics: [
          {
            path: sourcePath,
            line: line + 1,
            column: character + 1,
            message: "Rules must use synchronous JavaScript.",
          },
        ],
      };
    }
    const reserved = reservedIdentifier(file);
    if (reserved !== undefined) {
      const { line, character } = file.getLineAndCharacterOfPosition(
        reserved.getStart(file),
      );
      return {
        ok: false,
        diagnostics: [
          {
            path: sourcePath,
            line: line + 1,
            column: character + 1,
            message: 'Identifiers starting with "__enoki" are reserved.',
          },
        ],
      };
    }
    if (sourcePath.startsWith("lenses/")) {
      const checker = program.getTypeChecker();
      const diagnostic = lensHeaderTextDiagnostic(file, checker);
      if (diagnostic !== undefined)
        return { ok: false, diagnostics: [diagnostic] };
    } else if (sourcePath.startsWith("probes/")) {
      const checker = program.getTypeChecker();
      const diagnostic = probeHeaderDiagnostic(file, checker);
      if (diagnostic !== undefined)
        return { ok: false, diagnostics: [diagnostic] };
    } else if (sourcePath.startsWith("alerts/")) {
      const checker = program.getTypeChecker();
      const diagnostic = alertHeaderDiagnostic(file, checker);
      if (diagnostic !== undefined)
        return { ok: false, diagnostics: [diagnostic] };
    }
  }
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length > 0) {
    return {
      ok: false,
      diagnostics: describeDiagnostics(diagnostics, program, witnesses),
    };
  }

  const checker = program.getTypeChecker();
  for (const sourcePath of sources.keys()) {
    if (
      !sourcePath.startsWith("lenses/") &&
      !sourcePath.startsWith("probes/") &&
      !sourcePath.startsWith("alerts/")
    )
      continue;
    const file = program.getSourceFile(workspacePath(sourcePath));
    const diagnostic = file && lensInputDiagnostic(file, checker, workspaceSdk);
    if (diagnostic !== undefined)
      return { ok: false, diagnostics: [diagnostic] };
  }

  const emission = program.emit();
  if (emission.diagnostics.length > 0) {
    return {
      ok: false,
      diagnostics: describeDiagnostics(
        emission.diagnostics,
        program,
        witnesses,
      ),
    };
  }

  for (const sourcePath of sources.keys()) {
    if (!javascript.has(sourcePath)) {
      return {
        ok: false,
        diagnostics: [
          {
            path: sourcePath,
            message: "Rule produced no executable JavaScript.",
          },
        ],
      };
    }
  }

  return { ok: true, javascript, dependencies };
}

function defaultExportExpression(
  file: ts.SourceFile,
  checker: ts.TypeChecker,
): ts.Expression | undefined {
  const module = checker.getSymbolAtLocation(file);
  const declaration =
    module &&
    checker.getExportsOfModule(module).find((item) => item.name === "default")
      ?.declarations?.[0];
  if (!declaration) return undefined;
  return ts.isExportAssignment(declaration)
    ? declaration.expression
    : ts.isExportSpecifier(declaration)
      ? declaration.propertyName
      : undefined;
}

function staticNumberValue(
  expression: ts.Expression,
  checker: ts.TypeChecker,
): number | undefined {
  while (isTypeWrapper(expression)) expression = expression.expression;
  if (ts.isNumericLiteral(expression)) return Number(expression.text);
  if (
    ts.isPrefixUnaryExpression(expression) &&
    ts.isNumericLiteral(expression.operand)
  ) {
    const value = Number(expression.operand.text);
    if (expression.operator === ts.SyntaxKind.MinusToken) return -value;
    if (expression.operator === ts.SyntaxKind.PlusToken) return value;
  }
  const type = checker.getTypeAtLocation(expression);
  if (type.isNumberLiteral()) return type.value;
  return undefined;
}

function alertHeaderDiagnostic(
  file: ts.SourceFile,
  checker: ts.TypeChecker,
): RuleDiagnostic | undefined {
  const definition = defaultExportExpression(file, checker);
  if (!definition) return undefined;
  let scopeValue: string | undefined;
  const scopeReading = staticObjectString(definition, "scope", checker);
  if (scopeReading) {
    scopeValue = scopeReading.value;
    const parsed = alertHeaderSchema.shape.scope.safeParse(scopeReading.value);
    if (!parsed.success) {
      return diagnosticAt(
        scopeReading.property,
        parsed.error.issues[0]!.message,
      );
    }
  }
  for (const field of ["title", "description", "subject"] as const) {
    const reading = staticObjectString(definition, field, checker);
    if (!reading) continue;
    const schema =
      field === "title"
        ? alertHeaderSchema.shape.title
        : field === "description"
          ? alertHeaderSchema.shape.description
          : alertHeaderSchema.shape.subject;
    const parsed = schema.safeParse(reading.value);
    if (!parsed.success) {
      return diagnosticAt(reading.property, parsed.error.issues[0]!.message);
    }
    if (field === "subject" && scopeValue === "node") {
      return diagnosticAt(
        reading.property,
        'Node-scoped alerts cannot define a static "subject".',
      );
    }
  }
  let unwrapped = definition;
  while (isTypeWrapper(unwrapped)) unwrapped = unwrapped.expression;
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const property of unwrapped.properties.toReversed()) {
      if (
        !property.name ||
        (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))
      )
        continue;
      const field = property.name.text;
      if (field === "subject" && scopeValue === "node") {
        return diagnosticAt(
          property,
          'Node-scoped alerts cannot define a static "subject".',
        );
      }
      if (field === "ttlSeconds" || field === "debounce") {
        if (ts.isPropertyAssignment(property)) {
          const numeric = staticNumberValue(property.initializer, checker);
          if (numeric !== undefined) {
            const parsed =
              field === "ttlSeconds"
                ? alertHeaderSchema.shape.ttlSeconds.safeParse(numeric)
                : alertHeaderSchema.shape.debounce.safeParse(numeric);
            if (!parsed.success) {
              return diagnosticAt(
                property,
                `Alert ${field} must be a positive integer.`,
              );
            }
          }
        }
      }
    }
  }
  return undefined;
}

function probeHeaderDiagnostic(
  file: ts.SourceFile,
  checker: ts.TypeChecker,
): RuleDiagnostic | undefined {
  const definition = defaultExportExpression(file, checker);
  if (!definition) return undefined;
  for (const field of ["name", "source"] as const) {
    const reading = staticObjectString(definition, field, checker);
    if (!reading) continue;
    const parsed = probeHeaderSchema.shape[field].safeParse(reading.value);
    if (!parsed.success) {
      return diagnosticAt(reading.property, parsed.error.issues[0]!.message);
    }
  }
  let unwrapped = definition;
  while (isTypeWrapper(unwrapped)) unwrapped = unwrapped.expression;
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const property of unwrapped.properties.toReversed()) {
      if (
        !property.name ||
        (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))
      )
        break;
      if (property.name.text === "ttlSeconds") {
        if (ts.isPropertyAssignment(property)) {
          const ttl = staticNumberValue(property.initializer, checker);
          if (ttl !== undefined) {
            const parsed = probeHeaderSchema.shape.ttlSeconds.safeParse(ttl);
            if (!parsed.success) {
              return diagnosticAt(
                property,
                "Probe ttlSeconds must be a positive integer.",
              );
            }
          }
        }
        break;
      }
    }
  }
  return undefined;
}

function lensHeaderTextDiagnostic(
  file: ts.SourceFile,
  checker: ts.TypeChecker,
): RuleDiagnostic | undefined {
  const definition = defaultExportExpression(file, checker);
  if (!definition) return undefined;
  for (const field of ["title", "description"] as const) {
    const reading = staticObjectString(definition, field, checker);
    if (!reading) continue;
    const { value, property } = reading;
    const parsed = lensHeaderSchema.shape[field].safeParse(value);
    if (!parsed.success)
      return diagnosticAt(property, parsed.error.issues[0]!.message);
  }
  return undefined;
}

function lensInputDiagnostic(
  file: ts.SourceFile,
  checker: ts.TypeChecker,
  sdkFile: string,
): RuleDiagnostic | undefined {
  const blankSuffix = "UnitFormat suffix must be a non-blank string.";
  const invalidReadingValue =
    "A reading value must be a non-blank single line.";
  const isSdkSuffix = (type: ts.Type) =>
    type
      .getProperty("suffix")
      ?.declarations?.some(
        (declaration) => declaration.getSourceFile().fileName === sdkFile,
      );
  const isSdkReading = (type: ts.Type) =>
    type
      .getProperty("value")
      ?.declarations?.some(
        (declaration) =>
          declaration.getSourceFile().fileName === sdkFile &&
          ts.findAncestor(
            declaration,
            (parent) =>
              ts.isTypeAliasDeclaration(parent) &&
              parent.name.text === "ProgrammaticReading",
          ) !== undefined,
      );
  function includesBlankString(type: ts.Type): boolean {
    return type.isUnion()
      ? type.types.some(includesBlankString)
      : type.isStringLiteral() && type.value.trim() === "";
  }
  function includesInvalidReadingString(type: ts.Type): boolean {
    return type.isUnion()
      ? type.types.some(includesInvalidReadingString)
      : type.isStringLiteral() &&
          (type.value.trim() === "" || /[\r\n]/u.test(type.value));
  }

  function sdkInput(call: ts.CallExpression) {
    const signature = checker.getResolvedSignature(call);
    const declaration = signature?.getDeclaration();
    if (
      !signature ||
      declaration?.getSourceFile().fileName !== sdkFile ||
      !ts.findAncestor(
        declaration,
        (parent) =>
          (ts.isInterfaceDeclaration(parent) &&
            (parent.name.text === "LensProjectContext" ||
              parent.name.text === "ProbeEvalContext" ||
              parent.name.text === "AlertEvalContext")) ||
          (ts.isTypeAliasDeclaration(parent) &&
            parent.name.text === "LensUnits"),
      )
    )
      return undefined;
    const name = ts.isPropertySignature(declaration.parent)
      ? declaration.parent.name
      : declaration.name;
    return {
      signature,
      method: name && ts.isIdentifier(name) ? name.text : undefined,
    };
  }

  function isReadOnlySdkInput(reference: ts.Identifier): boolean {
    const argument = outsideTypeWrappers(reference);
    const call = argument.parent;
    if (
      !ts.isCallExpression(call) ||
      call.arguments[0] !== argument ||
      !ts.isPropertyAccessExpression(call.expression)
    )
      return false;
    const method = sdkInput(call)?.method;
    if (
      method !== "stat" &&
      method !== "insufficient" &&
      method !== "up" &&
      method !== "down" &&
      method !== "warning" &&
      method !== "critical" &&
      method !== "custom"
    )
      return false;

    // The projection's actual context supplies these methods. Typed copies can be user functions.
    const receiver = call.expression.expression;
    const context =
      method === "custom"
        ? ts.isPropertyAccessExpression(receiver) &&
          receiver.name.text === "units" &&
          receiver.expression
        : receiver;
    if (!context || !ts.isIdentifier(context)) return false;
    const parameter = checker.getSymbolAtLocation(context)?.valueDeclaration;
    if (
      !parameter ||
      !ts.isParameter(parameter) ||
      !ts.isFunctionLike(parameter.parent) ||
      parameter.parent.parameters[0] !== parameter
    )
      return false;
    const entrypoint = ts.isMethodDeclaration(parameter.parent)
      ? parameter.parent
      : parameter.parent.parent;
    return (
      (ts.isMethodDeclaration(entrypoint) ||
        ts.isPropertyAssignment(entrypoint)) &&
      ts.isIdentifier(entrypoint.name) &&
      (entrypoint.name.text === "project" ||
        entrypoint.name.text === "evaluate")
    );
  }

  function inspectBlankProperty(
    argument: ts.Expression,
    field: "value" | "suffix",
    message: string,
    rejectMultiline = false,
  ): RuleDiagnostic | undefined {
    const reading = staticObjectString(
      argument,
      field,
      checker,
      isReadOnlySdkInput,
    );
    if (reading === undefined) return undefined;
    if (
      reading.value.trim() === "" ||
      (rejectMultiline && /[\r\n]/u.test(reading.value))
    ) {
      return diagnosticAt(reading.property, message);
    }
    return undefined;
  }

  // Use TypeScript's resolved SDK shape to check properties that ordinary
  // assignability ignores once a lens input has been stored in a variable.
  function inspect(
    actual: ts.Type,
    expected: ts.Type,
    path: string,
    propertyLabel = "lens input property",
  ): string | undefined {
    if (actual === expected) return undefined;
    if (actual.flags & ts.TypeFlags.TypeParameter) {
      const constraint = checker.getBaseConstraintOfType(actual);
      return constraint && inspect(constraint, expected, path, propertyLabel);
    }
    if (actual.isUnion()) {
      for (const member of actual.types) {
        const problem = inspect(member, expected, path, propertyLabel);
        if (problem) return problem;
      }
      return undefined;
    }
    const object = ts.TypeFlags.Object | ts.TypeFlags.Intersection;
    if (!(actual.flags & object)) return undefined;
    if (expected.isUnion()) {
      let firstProblem: string | undefined;
      for (const candidate of expected.types) {
        if (!checker.isTypeAssignableTo(actual, candidate)) continue;
        const problem = inspect(actual, candidate, path, propertyLabel);
        if (!problem) return undefined;
        firstProblem ??= problem;
      }
      return firstProblem;
    }
    if (!(expected.flags & object)) return undefined;

    if (checker.isArrayType(expected) || checker.isTupleType(expected)) {
      const actualElement = checker.getIndexTypeOfType(
        actual,
        ts.IndexKind.Number,
      );
      const expectedElement = checker.getIndexTypeOfType(
        expected,
        ts.IndexKind.Number,
      );
      return (
        actualElement &&
        expectedElement &&
        inspect(actualElement, expectedElement, `${path}[]`, propertyLabel)
      );
    }

    const indexType = checker.getIndexTypeOfType(expected, ts.IndexKind.String);
    for (const field of actual.getProperties()) {
      const name = field.getName();
      const fieldPath = path ? `${path}.${name}` : name;
      const allowed = expected.getProperty(name);
      const expectedType = allowed
        ? checker.getTypeOfSymbol(allowed)
        : indexType;
      if (!expectedType) return `Unexpected ${propertyLabel} "${fieldPath}".`;
      const fieldType = checker.getTypeOfSymbol(field);
      if (
        name === "suffix" &&
        isSdkSuffix(expected) &&
        includesBlankString(fieldType)
      )
        return blankSuffix;
      const problem = inspect(
        fieldType,
        expectedType,
        fieldPath,
        propertyLabel,
      );
      if (problem) return problem;
    }
    return undefined;
  }

  function visit(node: ts.Node): RuleDiagnostic | undefined {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const sdk = sdkInput(node);
      if (sdk) {
        const argument = node.arguments[0]!;
        const blank =
          sdk.method === "custom"
            ? inspectBlankProperty(argument, "suffix", blankSuffix)
            : sdk.method === "stat" ||
                sdk.method === "insufficient" ||
                sdk.method === "up" ||
                sdk.method === "down" ||
                sdk.method === "warning" ||
                sdk.method === "critical"
              ? inspectBlankProperty(
                  argument,
                  "value",
                  sdk.method === "up" ||
                    sdk.method === "down" ||
                    sdk.method === "warning" ||
                    sdk.method === "critical"
                    ? invalidReadingValue
                    : "A stat value must be a non-blank string.",
                  sdk.method === "up" ||
                    sdk.method === "down" ||
                    sdk.method === "warning" ||
                    sdk.method === "critical",
                )
              : undefined;
        if (blank) return blank;
        const parameter = sdk.signature.parameters[0];
        if (parameter) {
          const spread = ts.isSpreadElement(argument);
          const type = checker.getTypeAtLocation(
            spread ? argument.expression : argument,
          );
          const actual = spread
            ? checker.getIndexTypeOfType(type, ts.IndexKind.Number)
            : type;
          if (actual) {
            const propertyLabel =
              sdk.method === "custom"
                ? "unit format property"
                : sdk.method === "up" || sdk.method === "down"
                  ? "probe reading property"
                  : sdk.method === "warning" || sdk.method === "critical"
                    ? "alert reading property"
                    : "lens input property";
            const problem = inspect(
              actual,
              checker.getTypeOfSymbolAtLocation(parameter, argument),
              "",
              propertyLabel,
            );
            if (problem) return diagnosticAt(argument, problem);
          }
        }
      }
    }
    if (
      (ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node)) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      node.name.text === "value" &&
      ts.isObjectLiteralExpression(node.parent)
    ) {
      const contextual = checker.getContextualType(node.parent);
      if (
        contextual &&
        (contextual.isUnion()
          ? contextual.types.some(isSdkReading)
          : isSdkReading(contextual))
      ) {
        if (ts.isPropertyAssignment(node)) {
          const { initializer } = node;
          if (
            ts.isStringLiteralLike(initializer)
              ? initializer.text.trim() === "" ||
                /[\r\n]/u.test(initializer.text)
              : includesInvalidReadingString(
                  checker.getTypeAtLocation(initializer),
                )
          )
            return diagnosticAt(initializer, invalidReadingValue);
        } else {
          const symbol = checker.getShorthandAssignmentValueSymbol(node);
          if (
            symbol &&
            includesInvalidReadingString(
              checker.getTypeOfSymbolAtLocation(symbol, node.name),
            )
          )
            return diagnosticAt(node, invalidReadingValue);
        }
      }
    }
    if (
      (ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node)) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      node.name.text === "suffix" &&
      ts.isObjectLiteralExpression(node.parent)
    ) {
      const contextual = checker.getContextualType(node.parent);
      if (
        contextual &&
        (contextual.isUnion()
          ? contextual.types.some(isSdkSuffix)
          : isSdkSuffix(contextual))
      ) {
        if (ts.isPropertyAssignment(node)) {
          const { initializer } = node;
          if (
            ts.isStringLiteralLike(initializer)
              ? initializer.text.trim() === ""
              : includesBlankString(checker.getTypeAtLocation(initializer))
          )
            return diagnosticAt(initializer, blankSuffix);
        } else {
          const symbol = checker.getShorthandAssignmentValueSymbol(node);
          if (
            symbol &&
            includesBlankString(
              checker.getTypeOfSymbolAtLocation(symbol, node.name),
            )
          )
            return diagnosticAt(node, blankSuffix);
        }
      }
    }
    return ts.forEachChild(node, visit);
  }
  return visit(file);
}

function staticStringValue(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  seen = new Set<ts.Symbol>(),
): string | undefined {
  while (ts.isParenthesizedExpression(expression))
    expression = expression.expression;
  if (ts.isStringLiteralLike(expression)) return expression.text;
  const symbol = valueSymbol(expression, checker);
  const type = symbol
    ? checker.getTypeOfSymbolAtLocation(symbol, expression)
    : checker.getTypeAtLocation(expression);
  if (type.isStringLiteral()) return type.value;
  // A const annotation may widen a literal initializer to string.
  const declaration = symbol?.valueDeclaration;
  if (
    symbol &&
    !seen.has(symbol) &&
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    declaration.initializer &&
    declaration.parent.flags & ts.NodeFlags.Const
  ) {
    seen.add(symbol);
    return staticStringValue(declaration.initializer, checker, seen);
  }
  return undefined;
}

function valueSymbol(node: ts.Node, checker: ts.TypeChecker) {
  return ts.isShorthandPropertyAssignment(node.parent) &&
    node === node.parent.name
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
}

function staticPropertyString(
  declaration: ts.Declaration,
  checker: ts.TypeChecker,
): string | undefined {
  if (ts.isPropertyAssignment(declaration))
    return staticStringValue(declaration.initializer, checker);
  if (ts.isShorthandPropertyAssignment(declaration))
    return staticStringValue(declaration.name, checker);
  return undefined;
}

function staticObjectString(
  expression: ts.Expression,
  field: string,
  checker: ts.TypeChecker,
  isReadOnlyReference?: (reference: ts.Identifier) => boolean,
): { value: string; property: ts.ObjectLiteralElementLike } | undefined {
  function unwrap(input: ts.Expression) {
    while (
      isTypeWrapper(input) &&
      !(
        (ts.isAsExpression(input) || ts.isTypeAssertionExpression(input)) &&
        input.type.kind === ts.SyntaxKind.NeverKeyword
      )
    )
      input = input.expression;
    return input;
  }

  const reference = unwrap(expression);
  const symbol = ts.isIdentifier(reference)
    ? checker.getSymbolAtLocation(reference)
    : undefined;
  const declaration = symbol?.valueDeclaration;
  const binding =
    declaration &&
    ts.isVariableDeclaration(declaration) &&
    declaration.parent.flags & ts.NodeFlags.Const
      ? declaration
      : undefined;
  const input = binding?.initializer ? unwrap(binding.initializer) : reference;
  if (!ts.isObjectLiteralExpression(input)) return undefined;

  // A later computed property or spread can replace a previously set field.
  for (const property of input.properties.toReversed()) {
    if (
      !property.name ||
      (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))
    )
      return undefined;
    if (property.name.text !== field) continue;
    const value = staticPropertyString(property, checker);
    if (value === undefined) return undefined;

    // Plain reads expose only the string. A write or an alias can invalidate the initializer.
    function hasWriteOrEscape(node: ts.Node): boolean | undefined {
      if (
        ts.isIdentifier(node) &&
        node !== reference &&
        node !== binding?.name &&
        valueSymbol(node, checker) === symbol &&
        !isStringPropertyRead(node, field) &&
        !isReadOnlyReference?.(node)
      )
        return true;
      return ts.forEachChild(node, hasWriteOrEscape);
    }
    if (binding && ts.forEachChild(reference.getSourceFile(), hasWriteOrEscape))
      return undefined;
    return { value, property };
  }
  return undefined;
}

function isStringPropertyRead(
  reference: ts.Identifier,
  field: string,
): boolean {
  const access = reference.parent;
  if (
    ts.isPropertyAccessExpression(access) &&
    access.expression === reference
  ) {
    if (access.name.text !== field) return false;
  } else if (
    ts.isElementAccessExpression(access) &&
    access.expression === reference
  ) {
    if (
      !ts.isStringLiteralLike(access.argumentExpression) ||
      access.argumentExpression.text !== field
    )
      return false;
  } else {
    return false;
  }

  const target = outsideTypeWrappers(access);
  const { parent } = target;
  if (ts.isBinaryExpression(parent)) {
    return (
      parent.left !== target ||
      parent.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
      parent.operatorToken.kind > ts.SyntaxKind.LastAssignment
    );
  }
  // Array and object elements can be destructuring targets.
  return (
    !ts.isDeleteExpression(parent) &&
    !ts.isPrefixUnaryExpression(parent) &&
    !ts.isPostfixUnaryExpression(parent) &&
    !ts.isForOfStatement(parent) &&
    !ts.isForInStatement(parent) &&
    !ts.isArrayLiteralExpression(parent) &&
    !ts.isPropertyAssignment(parent) &&
    !ts.isSpreadAssignment(parent) &&
    !ts.isSpreadElement(parent)
  );
}

function isTypeWrapper(
  node: ts.Node,
): node is
  | ts.ParenthesizedExpression
  | ts.AsExpression
  | ts.SatisfiesExpression
  | ts.TypeAssertion
  | ts.NonNullExpression {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node)
  );
}

function outsideTypeWrappers(expression: ts.Expression): ts.Expression {
  while (
    isTypeWrapper(expression.parent) &&
    expression.parent.expression === expression
  )
    expression = expression.parent;
  return expression;
}

function diagnosticAt(node: ts.Node, message: string): RuleDiagnostic {
  const source = node.getSourceFile();
  const { line, character } = source.getLineAndCharacterOfPosition(
    node.getStart(source),
  );
  return {
    path: relativeWorkspacePath(source.fileName),
    line: line + 1,
    column: character + 1,
    message,
  };
}

function reservedIdentifier(node: ts.Node): ts.Identifier | undefined {
  if (ts.isIdentifier(node) && node.text.startsWith("__enoki")) return node;
  return ts.forEachChild(node, reservedIdentifier);
}

function asynchronousSyntax(node: ts.Node): ts.Node | undefined {
  if (
    ts.isAwaitExpression(node) ||
    (ts.isForOfStatement(node) && node.awaitModifier !== undefined) ||
    (ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
    (ts.canHaveModifiers(node) &&
      ts
        .getModifiers(node)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword))
  )
    return node;
  return ts.forEachChild(node, asynchronousSyntax);
}

function workspacePath(fileName: string): string {
  return `${workspaceDirectory}/${fileName}`;
}

function relativeWorkspacePath(fileName: string): string {
  return fileName.startsWith(`${workspaceDirectory}/`)
    ? fileName.slice(workspaceDirectory.length + 1)
    : fileName;
}

function loadStandardLibrary(): ReadonlyMap<string, string> {
  if (standardLibrary) return standardLibrary;

  // The host can resolve only the selected ES library and its bundled references.
  const installed = path.dirname(ts.getDefaultLibFilePath(compilerOptions));
  const files = new Map<string, string>();
  const pending = [libraryEntry];
  for (const fileName of pending) {
    const virtualPath = `${libraryDirectory}/${fileName}`;
    if (files.has(virtualPath)) continue;

    const source = readFileSync(path.join(installed, fileName), "utf8");
    files.set(virtualPath, source);
    for (const reference of ts.preProcessFile(source).libReferenceDirectives) {
      pending.push(`lib.${reference.fileName}.d.ts`);
    }
  }

  standardLibrary = files;
  return files;
}

function describeDiagnostics(
  diagnostics: readonly ts.Diagnostic[],
  program: ts.Program,
  witnesses: ReadonlyMap<string, string>,
): RuleDiagnostic[] {
  const filesWithDiagnostics = new Set(
    diagnostics.map((diagnostic) => diagnostic.file?.fileName),
  );
  const result: RuleDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const rule = diagnostic.file && witnesses.get(diagnostic.file.fileName);
    // Prefer diagnostics in the author's source when the witness also detects a mismatch.
    if (rule && filesWithDiagnostics.has(rule)) continue;
    result.push(describeDiagnostic(diagnostic, program, rule));
  }
  return result;
}

function describeDiagnostic(
  diagnostic: ts.Diagnostic,
  program: ts.Program,
  witnessedRule: string | undefined,
): RuleDiagnostic {
  const message = ts
    .flattenDiagnosticMessageText(diagnostic.messageText, "\n")
    .replaceAll(`${workspaceDirectory}/`, "")
    .replaceAll(`${libraryDirectory}/`, "");
  const { code } = diagnostic;
  let { file, start } = diagnostic;
  if (witnessedRule) {
    file = program.getSourceFile(witnessedRule);
    start = 0;
    if (file) {
      const checker = program.getTypeChecker();
      const module = checker.getSymbolAtLocation(file);
      const exported =
        module &&
        checker
          .getExportsOfModule(module)
          .find((symbol) => symbol.name === "default");
      const declaration = exported?.declarations?.[0];
      if (declaration) start = declaration.getStart(file);
    }
  }

  if (!file) return { code, message };

  const sourcePath = relativeWorkspacePath(file.fileName);
  if (start === undefined) return { path: sourcePath, code, message };

  const { line, character } = file.getLineAndCharacterOfPosition(start);
  return {
    path: sourcePath,
    line: line + 1,
    column: character + 1,
    code,
    message,
  };
}
