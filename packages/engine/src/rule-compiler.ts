import { readFileSync } from "node:fs";
import path from "node:path";

import { lensDescriptionSchema } from "@enoki/core";
import ts from "typescript";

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
  | { readonly ok: true; readonly javascript: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly diagnostics: readonly RuleDiagnostic[] };

/**
 * Checks candidate check and lens sources against the server-generated ambient @enoki/sdk
 * definitions and emits CommonJS for the rule runner. Diagnostic positions are one-based.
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
    const match = /^(checks|lenses)\/[^/\\]+\.ts$/u.exec(sourcePath);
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
      match[1] === "checks" ? "CheckDefinition" : "LensDefinition";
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
    if (sourcePath.startsWith("lenses/")) {
      const checker = program.getTypeChecker();
      const diagnostic =
        lensDescriptionDiagnostic(file, checker) ??
        blankUnitSuffixDiagnostic(file, checker);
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

  return { ok: true, javascript };
}

function lensDescriptionDiagnostic(
  file: ts.SourceFile,
  checker: ts.TypeChecker,
): RuleDiagnostic | undefined {
  const module = checker.getSymbolAtLocation(file);
  const definition =
    module &&
    checker.getExportsOfModule(module).find((item) => item.name === "default");
  if (definition === undefined) return undefined;
  const description = checker
    .getTypeOfSymbol(definition)
    .getProperty("description");
  const declaration = description?.valueDeclaration;
  if (declaration === undefined || !ts.isPropertyAssignment(declaration))
    return undefined;
  const { initializer } = declaration;
  const value = staticStringValue(initializer, checker);
  if (value === undefined) return undefined;
  const parsed = lensDescriptionSchema.safeParse(value);
  if (parsed.success) return undefined;
  return diagnosticAt(initializer, parsed.error.issues[0]!.message);
}

function blankUnitSuffixDiagnostic(
  file: ts.SourceFile,
  checker: ts.TypeChecker,
): RuleDiagnostic | undefined {
  function visit(node: ts.Node): RuleDiagnostic | undefined {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      node.name.text === "suffix" &&
      ts.isObjectLiteralExpression(node.parent)
    ) {
      const { initializer } = node;
      if (staticStringValue(initializer, checker)?.trim() === "") {
        const contextualType = checker.getContextualType(node.parent);
        const candidates = contextualType?.isUnion()
          ? contextualType.types
          : contextualType === undefined
            ? []
            : [contextualType];
        // A lens can use its own objects with a suffix property.
        if (
          candidates.some((type) =>
            type
              .getProperty("suffix")
              ?.declarations?.some(
                (declaration) =>
                  declaration.getSourceFile().fileName ===
                  workspacePath(sdkPath),
              ),
          )
        ) {
          return diagnosticAt(
            initializer,
            "UnitFormat suffix must be a non-blank string.",
          );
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
): string | undefined {
  if (ts.isStringLiteralLike(expression)) return expression.text;
  const type = checker.getTypeAtLocation(expression);
  return type.isStringLiteral() ? type.value : undefined;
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
