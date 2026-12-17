/**
 * Symbol-level facts for the JavaScript/TypeScript family, used to narrow the
 * import graph: which exported declaration a call site lives in, and which
 * names a file imports from each module.
 *
 * Everything here is deliberately conservative. When a fact cannot be
 * established (CommonJS exports, minified code, a call site outside any
 * exported declaration) the answer is "unknown", and unknown means the walk
 * follows the edge as it would at file level. Narrowing may remove a false
 * positive; it must never remove a real consumer on a guess.
 */

interface ScannedLike {
  code: string;
  strings: readonly { start: number; end: number }[];
}

const IDENT = /^[A-Za-z_$][\w$]*$/;

/** Files whose `import`/`export` syntax these functions understand. */
export const SYMBOL_AWARE_FILE = /\.(?:[cm]?[jt]sx?)$/i;

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

export interface ImportClause {
  /** Original exported names: `a`, `default`, or `*` for a namespace import. */
  names: string[];
}

/** `{ a, b as c, type d }` / `Default, { a }` / `* as ns` -> the names taken from the module. */
export function parseImportClause(clause: string): string[] | null {
  const c = clause.trim();
  if (!c) return null;
  if (c.includes("*")) return ["*"];

  const names: string[] = [];
  const brace = /\{([^}]*)\}/.exec(c);
  const head = (brace ? c.slice(0, brace.index) : c).replace(/,/g, " ").trim();
  if (head && IDENT.test(head.replace(/^type\s+/, ""))) names.push("default");
  if (brace) {
    for (const part of brace[1]!.split(",")) {
      const original = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
      if (IDENT.test(original)) names.push(original);
    }
  }
  return names.length > 0 ? names : null;
}

const WS = /\s/;
/** Longest import clause read; a longer one is left unanalysed, which keeps the whole module as the consumer. */
const MAX_CLAUSE = 400;
const MAX_SPACE_RUN = 64;

/**
 * Static imports keyed by the index of the module specifier's opening quote,
 * so the caller can match each one to the string literal it already found.
 *
 * A hand-written scan, not a regex: `import\s+(.+?)\s+from` can split a long
 * run of whitespace in quadratically many ways, and this runs on any file.
 */
export function staticImportClauses(code: string): Map<number, string[]> {
  const out = new Map<number, string[]>();
  let from = 0;
  for (let i = code.indexOf("import", from); i !== -1; i = code.indexOf("import", from)) {
    from = i + 6;
    if (i > 0 && /[\w$.]/.test(code[i - 1]!)) continue;
    if (!WS.test(code[i + 6] ?? "")) continue;

    const limit = Math.min(code.length, i + 6 + MAX_CLAUSE + 8);
    for (let j = i + 7; j < limit; j++) {
      const ch = code[j]!;
      if (ch === "'" || ch === '"' || ch === "`" || ch === ";") break;
      if (ch !== "f" || !code.startsWith("from", j) || !WS.test(code[j - 1]!)) continue;

      let k = j + 4;
      const spaceLimit = Math.min(code.length, k + MAX_SPACE_RUN);
      while (k < spaceLimit && WS.test(code[k]!)) k++;
      const quote = code[k];
      if (quote !== '"' && quote !== "'") continue;

      const clause = code.slice(i + 6, j);
      const names = clause.length <= MAX_CLAUSE ? parseImportClause(clause) : null;
      if (names) out.set(k, names);
      break;
    }
  }
  return out;
}

/** `export { a } from "./x"` and `export * from "./x"`, keyed the same way. */
export function reexportClauses(code: string): Map<number, string[]> {
  const out = new Map<number, string[]>();
  // Bounded: an unterminated `export { a, b, ...` must not be rescanned to the end of the file from every brace.
  const re = /\bexport\s+(\*(?:\s+as\s+[\w$]+)?|\{[^}]{0,1500}\})\s*from\s*(['"])([^'"\n]+)\2/g;
  for (const m of code.matchAll(re)) {
    const clause = m[1]!;
    let names: string[];
    if (clause.startsWith("*")) {
      names = ["*"];
    } else {
      names = clause
        .slice(1, -1)
        .split(",")
        .map((part) => part.trim().split(/\s+as\s+/)[0]!.trim())
        .filter((n) => IDENT.test(n));
      if (names.length === 0) names = ["*"];
    }
    out.set(m.index! + m[0].length - 1 - m[3]!.length - 1, names);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Declarations
// ---------------------------------------------------------------------------

export interface Declaration {
  start: number;
  end: number;
  /** Names other modules import this declaration under. Empty when it is not exported. */
  exported: string[];
}

/** Source with string and template contents blanked, so brackets inside them are not counted. */
function maskStrings(scanned: ScannedLike): string {
  const { code, strings } = scanned;
  if (strings.length === 0) return code;
  const parts: string[] = [];
  let cursor = 0;
  for (const lit of strings) {
    parts.push(code.slice(cursor, lit.start));
    parts.push(code.slice(lit.start, lit.end).replace(/[^\n]/g, " "));
    cursor = lit.end;
  }
  parts.push(code.slice(cursor));
  return parts.join("");
}

const CONTINUES = /[=,.>+\-*/&|?:<(\[{]/;
const LEADS_CONTINUATION = /^[.,?:+\-*/&|=)\]}<>]/;

function statementEnd(m: string, dep: Int32Array, start: number, limit: number): number {
  let sawBody = false;
  for (let j = start; j < limit; j++) {
    const ch = m[j]!;
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
      if (j > start + 1 && dep[j] === 0 && (ch === "=" || ch === ">" || ch === "{" || ch === "(")) sawBody = true;
      else if (j > start) sawBody = sawBody || dep[j]! > 0;
    }
    if (dep[j] !== 0) continue;
    if (ch === ";") return j + 1;
    if (ch === "\n" && sawBody) {
      let back = j - 1;
      while (back > start && /\s/.test(m[back]!)) back--;
      let fwd = j + 1;
      while (fwd < limit && /\s/.test(m[fwd]!)) fwd++;
      if (CONTINUES.test(m[back]!) && !(m[back] === ")" || m[back] === "}")) continue;
      if (fwd < limit && LEADS_CONTINUATION.test(m[fwd]!) && !(m[fwd] === "<" && /^<[A-Za-z]/.test(m.slice(fwd, fwd + 3)))) continue;
      return j;
    }
  }
  return limit;
}

/**
 * Top-level declarations with the names they are exported as. Returns null for
 * a module that exports through `module.exports` or `exports.x =`, where the
 * exported names cannot be read from declarations.
 */
export function topLevelDeclarations(scanned: ScannedLike): Declaration[] | null {
  const m = maskStrings(scanned);
  if (/\bmodule\s*\.\s*exports\b|\bexports\s*\.\s*[\w$]+\s*=/.test(m)) return null;

  const dep = new Int32Array(m.length + 1);
  let d = 0;
  for (let i = 0; i < m.length; i++) {
    dep[i] = d;
    const ch = m[i];
    if (ch === "(" || ch === "[" || ch === "{") d++;
    else if ((ch === ")" || ch === "]" || ch === "}") && d > 0) d--;
  }
  dep[m.length] = d;

  type Found = { start: number; name: string | null; exportKw: boolean; isDefault: boolean };
  const found: Found[] = [];

  const named =
    /(^|[\n;}])[ \t]*(export\s+(default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:(?:function\s*\*?|class)\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=)/g;
  for (const match of m.matchAll(named)) {
    const start = match.index! + match[1]!.length;
    if (dep[start] !== 0) continue;
    found.push({ start, name: (match[4] ?? match[5])!, exportKw: !!match[2], isDefault: !!match[3] });
  }

  const anonymous = /(^|[\n;}])[ \t]*export\s+default\s+(?!(?:async\s+)?(?:function|class)\s+[A-Za-z_$])/g;
  const aliasOfLocal = new Map<string, string[]>();
  const addExport = (local: string, as: string) => {
    const list = aliasOfLocal.get(local);
    if (list) list.push(as);
    else aliasOfLocal.set(local, [as]);
  };
  for (const match of m.matchAll(anonymous)) {
    const start = match.index! + match[1]!.length;
    if (dep[start] !== 0) continue;
    const rest = m.slice(start, start + 200);
    const alias = /^export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*(?:\n|$)/.exec(rest);
    if (alias) addExport(alias[1]!, "default");
    else found.push({ start, name: null, exportKw: true, isDefault: true });
  }

  for (const match of m.matchAll(/\bexport\s*\{([^{}]*)\}(?!\s*from\b)/g)) {
    if (dep[match.index!] !== 0) continue;
    for (const part of match[1]!.split(",")) {
      const [local, as] = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      if (local && IDENT.test(local.trim())) addExport(local.trim(), (as ?? local).trim());
    }
  }

  found.sort((a, b) => a.start - b.start);
  const decls: Declaration[] = [];
  for (let i = 0; i < found.length; i++) {
    const f = found[i]!;
    const limit = i + 1 < found.length ? found[i + 1]!.start : m.length;
    const end = statementEnd(m, dep, f.start, limit);
    const exported: string[] = [];
    if (f.exportKw) exported.push(f.isDefault ? "default" : f.name!);
    if (f.name) exported.push(...(aliasOfLocal.get(f.name) ?? []));
    decls.push({ start: f.start, end, exported: [...new Set(exported)] });
  }
  return decls;
}

/** The names a call site at `pos` is exported under, or undefined when that cannot be established. */
export function exportedSymbolsAt(decls: readonly Declaration[] | null, pos: number): string[] | undefined {
  if (!decls) return undefined;
  for (const decl of decls) {
    if (pos >= decl.start && pos < decl.end) return decl.exported.length > 0 ? decl.exported : undefined;
  }
  return undefined;
}
