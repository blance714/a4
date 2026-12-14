export type A4UiAllowedModuleId =
  | "react"
  | "react/jsx-runtime"
  | "react/jsx-dev-runtime"
  | "@a4/ui"
  | "lucide-react";

export const A4_UI_ALLOWED_MODULES: ReadonlySet<string> = new Set<A4UiAllowedModuleId>([
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "@a4/ui",
  "lucide-react",
]);

export const A4_WORKER_RUNTIME_GLOBAL = "__A4_WORKER_RUNTIME__";

const EXPR_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") count += 1;
  }
  return count;
}

function preserveLineCount(original: string, replacement = ""): string {
  const nl = countNewlines(original);
  return nl > 0 ? `${replacement}${"\n".repeat(nl)}` : replacement;
}

function skipStringLiteral(source: string, startIndex: number): { end: number; value: string } {
  const quote = source[startIndex]!;
  let i = startIndex + 1;
  let value = "";
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\\") {
      const next = source[i + 1] ?? "";
      if (next === "n") value += "\n";
      else if (next === "r") value += "\r";
      else if (next === "t") value += "\t";
      else value += next;
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { end: i + 1, value };
    }
    value += ch;
    i += 1;
  }
  throw new Error("[A4 UI] Unterminated string literal in plugin UI bundle.");
}

function skipRegexLiteral(source: string, startIndex: number): number {
  let i = startIndex + 1;
  let inCharClass = false;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (ch === "]" && inCharClass) {
      inCharClass = false;
      i += 1;
      continue;
    }
    if (ch === "/" && !inCharClass) {
      i += 1;
      while (i < source.length && isIdentChar(source[i]!)) {
        i += 1;
      }
      return i;
    }
    if (ch === "\n" || ch === "\r") {
      return startIndex + 1;
    }
    i += 1;
  }
  return i;
}

function skipWhitespaceAndComments(source: string, startIndex: number): number {
  let i = startIndex;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(source.length, i + 2);
      continue;
    }
    break;
  }
  return i;
}

function stripComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function assertAllowedModuleSpecifier(specifier: string): void {
  if (!A4_UI_ALLOWED_MODULES.has(specifier)) {
    throw new Error(
      `[A4 UI] Unsupported import "${specifier}" in plugin UI bundle. Bundle helper libraries into ui.mjs and keep only "react", "@a4/ui", and "lucide-react" external.`,
    );
  }
}

function compileImportClauseToBindings(rawClause: string, specifier: string): string {
  assertAllowedModuleSpecifier(specifier);
  const modExpr = `__a4GetModule(${JSON.stringify(specifier)})`;
  const clause = stripComments(rawClause).trim();
  if (clause.length === 0) {
    return `${modExpr};`;
  }

  const statements: string[] = [];
  let remaining = clause;

  const braceStart = remaining.indexOf("{");
  if (braceStart !== -1) {
    const braceEnd = remaining.lastIndexOf("}");
    if (braceEnd === -1 || braceEnd < braceStart) {
      throw new Error(`[A4 UI] Malformed named import clause in plugin UI bundle: ${clause}`);
    }
    const namedBody = remaining.slice(braceStart + 1, braceEnd);
    const before = remaining.slice(0, braceStart).trim().replace(/,$/u, "").trim();
    const after = remaining
      .slice(braceEnd + 1)
      .trim()
      .replace(/^,/u, "")
      .trim();
    remaining = [before, after].filter((part) => part.length > 0).join(", ");

    const bindings: string[] = [];
    for (const rawEntry of namedBody.split(",")) {
      const entry = rawEntry.trim();
      if (entry.length === 0) continue;
      const aliasMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(
        entry,
      );
      if (aliasMatch) {
        bindings.push(`${aliasMatch[1]}: ${aliasMatch[2]}`);
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(entry)) {
        bindings.push(entry);
      } else {
        throw new Error(`[A4 UI] Unsupported import specifier "${entry}" in plugin UI bundle.`);
      }
    }
    if (bindings.length > 0) {
      statements.push(`const { ${bindings.join(", ")} } = ${modExpr};`);
    }
  }

  if (remaining.length > 0) {
    for (const rawPart of remaining.split(",")) {
      const part = rawPart.trim();
      if (part.length === 0) continue;
      const nsMatch = /^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(part);
      if (nsMatch) {
        statements.push(`const ${nsMatch[1]} = ${modExpr};`);
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(part)) {
        statements.push(`const ${part} = ${modExpr}.default ?? ${modExpr};`);
      } else {
        throw new Error(`[A4 UI] Unsupported import binding "${part}" in plugin UI bundle.`);
      }
    }
  }

  return statements.join(" ");
}

function consumeOptionalSemicolon(source: string, index: number): number {
  let i = index;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) {
    i += 1;
  }
  if (source[i] === ";") {
    return i + 1;
  }
  return index;
}

function parseStaticImportStatement(
  source: string,
  importStart: number,
): { readonly end: number; readonly hoistedCode: string } {
  const afterImport = skipWhitespaceAndComments(source, importStart + "import".length);
  const firstChar = source[afterImport];

  if (firstChar === '"' || firstChar === "'") {
    const specLit = skipStringLiteral(source, afterImport);
    assertAllowedModuleSpecifier(specLit.value);
    const end = consumeOptionalSemicolon(source, specLit.end);
    return {
      end,
      hoistedCode: `__a4GetModule(${JSON.stringify(specLit.value)});`,
    };
  }

  let cursor = afterImport;
  let localBraceDepth = 0;
  while (cursor < source.length) {
    cursor = skipWhitespaceAndComments(source, cursor);
    const ch = source[cursor];
    if (!ch) break;
    if (ch === "{") {
      localBraceDepth += 1;
      cursor += 1;
      continue;
    }
    if (ch === "}") {
      localBraceDepth = Math.max(0, localBraceDepth - 1);
      cursor += 1;
      continue;
    }
    if (
      localBraceDepth === 0 &&
      source.startsWith("from", cursor) &&
      !isIdentChar(source[cursor - 1] ?? "") &&
      !isIdentChar(source[cursor + 4] ?? "")
    ) {
      const afterFrom = skipWhitespaceAndComments(source, cursor + 4);
      if (source[afterFrom] === '"' || source[afterFrom] === "'") {
        const clause = source.slice(afterImport, cursor);
        const specLit = skipStringLiteral(source, afterFrom);
        const end = consumeOptionalSemicolon(source, specLit.end);
        return {
          end,
          hoistedCode: compileImportClauseToBindings(clause, specLit.value),
        };
      }
    }
    cursor += 1;
  }

  throw new Error("[A4 UI] Malformed top-level import statement in plugin UI bundle.");
}

function parseTopLevelExportStatement(
  source: string,
  exportStart: number,
): { readonly end: number; readonly replacement: string } | null {
  const afterExport = skipWhitespaceAndComments(source, exportStart + "export".length);

  if (
    source.startsWith("default", afterExport) &&
    !isIdentChar(source[afterExport + "default".length] ?? "")
  ) {
    const defaultEnd = afterExport + "default".length;
    const rawHeader = source.slice(exportStart, defaultEnd);
    return {
      end: defaultEnd,
      replacement: preserveLineCount(rawHeader, "__a4DefaultPanel ="),
    };
  }

  if (source[afterExport] === "{") {
    let cursor = afterExport + 1;
    while (cursor < source.length && source[cursor] !== "}") {
      cursor = skipWhitespaceAndComments(source, cursor);
      if (source[cursor] === "}") break;
      cursor += 1;
    }
    if (source[cursor] !== "}") {
      throw new Error("[A4 UI] Unterminated export { ... } block in plugin UI bundle.");
    }
    const rawList = stripComments(source.slice(afterExport + 1, cursor));
    const afterBrace = skipWhitespaceAndComments(source, cursor + 1);

    let reexportSpecifier: string | null = null;
    let stmtEnd = consumeOptionalSemicolon(source, cursor + 1);

    if (source.startsWith("from", afterBrace) && !isIdentChar(source[afterBrace + 4] ?? "")) {
      const afterFrom = skipWhitespaceAndComments(source, afterBrace + 4);
      if (source[afterFrom] === '"' || source[afterFrom] === "'") {
        const specLit = skipStringLiteral(source, afterFrom);
        assertAllowedModuleSpecifier(specLit.value);
        reexportSpecifier = specLit.value;
        stmtEnd = consumeOptionalSemicolon(source, specLit.end);
      }
    }

    let defaultBindingExpr: string | null = null;
    for (const rawEntry of rawList.split(",")) {
      const entry = rawEntry.trim();
      if (entry.length === 0) continue;
      const aliasMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(
        entry,
      );
      if (aliasMatch) {
        const [, localName, exportedName] = aliasMatch;
        if (exportedName === "default" && localName) {
          defaultBindingExpr = reexportSpecifier
            ? `__a4GetModule(${JSON.stringify(reexportSpecifier)})[${JSON.stringify(localName)}]`
            : localName;
        }
      } else if (entry === "default" && reexportSpecifier) {
        defaultBindingExpr = `__a4GetModule(${JSON.stringify(reexportSpecifier)}).default`;
      }
    }

    if (reexportSpecifier !== null) {
      const rawStmt = source.slice(exportStart, stmtEnd);
      const assign = defaultBindingExpr ? `__a4DefaultPanel = ${defaultBindingExpr};` : "";
      return {
        end: stmtEnd,
        replacement: preserveLineCount(rawStmt, assign),
      };
    }

    if (defaultBindingExpr !== null) {
      const rawStmt = source.slice(exportStart, stmtEnd);
      const cleanedStmt = rawStmt.trimEnd().endsWith(";") ? rawStmt.trimEnd() : `${rawStmt};`;
      return {
        end: stmtEnd,
        replacement: `${cleanedStmt} __a4DefaultPanel = ${defaultBindingExpr};`,
      };
    }
  }

  return null;
}

// Emits a single-'self'-import Worker module so Desktop CSP (`script-src 'self'`,
// `worker-src 'self' blob:`) stays strict without `blob:` or `'unsafe-eval'` in `script-src`.
export function compileA4UiWorkerBootstrapSource(
  sourceCode: string,
  harnessModuleUrl: string,
): string {
  const hoistedImports: string[] = [];
  const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];

  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const templateBraceStack: number[] = [];
  let lastTokenKind: "exprStart" | "exprEnd" = "exprStart";

  const scanTemplateTail = (startAfterBacktickOrBrace: number): number => {
    let cursor = startAfterBacktickOrBrace;
    while (cursor < sourceCode.length) {
      const ch = sourceCode[cursor]!;
      if (ch === "\\") {
        cursor += 2;
        continue;
      }
      if (ch === "`") {
        lastTokenKind = "exprEnd";
        return cursor + 1;
      }
      if (ch === "$" && sourceCode[cursor + 1] === "{") {
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        lastTokenKind = "exprStart";
        return cursor + 2;
      }
      cursor += 1;
    }
    throw new Error("[A4 UI] Unterminated template literal in plugin UI bundle.");
  };

  while (i < sourceCode.length) {
    const ch = sourceCode[i]!;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }

    if (ch === "/" && sourceCode[i + 1] === "/") {
      i += 2;
      while (i < sourceCode.length && sourceCode[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && sourceCode[i + 1] === "*") {
      i += 2;
      while (i < sourceCode.length && !(sourceCode[i] === "*" && sourceCode[i + 1] === "/")) {
        i += 1;
      }
      i = Math.min(sourceCode.length, i + 2);
      continue;
    }

    if (ch === '"' || ch === "'") {
      const lit = skipStringLiteral(sourceCode, i);
      lastTokenKind = "exprEnd";
      i = lit.end;
      continue;
    }

    if (ch === "`") {
      i = scanTemplateTail(i + 1);
      continue;
    }

    if (ch === "/" && lastTokenKind === "exprStart") {
      i = skipRegexLiteral(sourceCode, i);
      lastTokenKind = "exprEnd";
      continue;
    }

    if (ch === "{") {
      braceDepth += 1;
      lastTokenKind = "exprStart";
      i += 1;
      continue;
    }

    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (
        templateBraceStack.length > 0 &&
        templateBraceStack[templateBraceStack.length - 1] === braceDepth
      ) {
        templateBraceStack.pop();
        i = scanTemplateTail(i + 1);
        continue;
      }
      lastTokenKind = "exprStart";
      i += 1;
      continue;
    }

    if (ch === "(") {
      parenDepth += 1;
      lastTokenKind = "exprStart";
      i += 1;
      continue;
    }

    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      lastTokenKind = "exprEnd";
      i += 1;
      continue;
    }

    if (ch === "[") {
      bracketDepth += 1;
      lastTokenKind = "exprStart";
      i += 1;
      continue;
    }

    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      lastTokenKind = "exprEnd";
      i += 1;
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      i += 1;
      while (i < sourceCode.length && (isIdentChar(sourceCode[i]!) || sourceCode[i] === ".")) {
        i += 1;
      }
      lastTokenKind = "exprEnd";
      continue;
    }

    if (isIdentStart(ch)) {
      const prevNonWs = (() => {
        let p = i - 1;
        while (
          p >= 0 &&
          (sourceCode[p] === " " ||
            sourceCode[p] === "\t" ||
            sourceCode[p] === "\r" ||
            sourceCode[p] === "\n")
        ) {
          p -= 1;
        }
        return sourceCode[p] ?? "";
      })();

      let end = i + 1;
      while (end < sourceCode.length && isIdentChar(sourceCode[end]!)) {
        end += 1;
      }
      const word = sourceCode.slice(i, end);
      const isPropertyAccess = prevNonWs === ".";
      const isTopLevel =
        !isPropertyAccess &&
        braceDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        templateBraceStack.length === 0;

      if (!isPropertyAccess && word === "import") {
        const afterImport = skipWhitespaceAndComments(sourceCode, end);
        const nextCh = sourceCode[afterImport];

        if (nextCh === ".") {
          lastTokenKind = "exprEnd";
          i = end;
          continue;
        }

        if (nextCh === "(") {
          const argStart = skipWhitespaceAndComments(sourceCode, afterImport + 1);
          if (sourceCode[argStart] !== '"' && sourceCode[argStart] !== "'") {
            throw new Error(
              "[A4 UI] Dynamic import() with arbitrary URLs is not allowed in the Web Worker sandbox.",
            );
          }
          const specLit = skipStringLiteral(sourceCode, argStart);
          assertAllowedModuleSpecifier(specLit.value);
          const afterArg = skipWhitespaceAndComments(sourceCode, specLit.end);
          const closeParen =
            sourceCode[afterArg] === "," ? -1 : sourceCode[afterArg] === ")" ? afterArg + 1 : -1;
          if (closeParen === -1) {
            throw new Error("[A4 UI] Unsupported dynamic import() options in plugin UI bundle.");
          }
          const rawExpr = sourceCode.slice(i, closeParen);
          edits.push({
            start: i,
            end: closeParen,
            text: preserveLineCount(
              rawExpr,
              `Promise.resolve(__a4GetModule(${JSON.stringify(specLit.value)}))`,
            ),
          });
          lastTokenKind = "exprEnd";
          i = closeParen;
          continue;
        }

        if (isTopLevel) {
          const parsed = parseStaticImportStatement(sourceCode, i);
          hoistedImports.push(parsed.hoistedCode);
          edits.push({
            start: i,
            end: parsed.end,
            text: preserveLineCount(sourceCode.slice(i, parsed.end)),
          });
          lastTokenKind = "exprStart";
          i = parsed.end;
          continue;
        }
      }

      if (isTopLevel && word === "export") {
        const parsedExport = parseTopLevelExportStatement(sourceCode, i);
        if (parsedExport) {
          edits.push({
            start: i,
            end: parsedExport.end,
            text: parsedExport.replacement,
          });
          lastTokenKind = "exprStart";
          i = parsedExport.end;
          continue;
        }
      }

      lastTokenKind = EXPR_PREFIX_KEYWORDS.has(word) ? "exprStart" : "exprEnd";
      i = end;
      continue;
    }

    if ((ch === "+" && sourceCode[i + 1] === "+") || (ch === "-" && sourceCode[i + 1] === "-")) {
      i += 2;
      continue;
    }

    lastTokenKind = "exprStart";
    i += 1;
  }

  let transformedBody = "";
  let cursor = 0;
  for (const edit of edits) {
    transformedBody += sourceCode.slice(cursor, edit.start);
    transformedBody += edit.text;
    cursor = edit.end;
  }
  transformedBody += sourceCode.slice(cursor);

  // Single-line prelude keeps line numbers aligned (+1 line offset) with the original ui.mjs.
  const prelude = [
    `import ${JSON.stringify(harnessModuleUrl)};`,
    `const { getModule: __a4GetModule, bootPanel: __a4BootWorkerPanel } = globalThis[${JSON.stringify(A4_WORKER_RUNTIME_GLOBAL)}];`,
    "let __a4DefaultPanel;",
    ...hoistedImports,
  ].join(" ");

  return `${prelude}\n${transformedBody}\n__a4BootWorkerPanel(__a4DefaultPanel);\n`;
}
