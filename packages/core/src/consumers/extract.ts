import { SYMBOL_AWARE_FILE, exportedSymbolsAt, reexportClauses, staticImportClauses, topLevelDeclarations } from "./symbols.js";
import {
  DEFAULT_BASE_PREFIXES,
  PARAM,
  isBasePrefixSegment,
  resolveAliasSpecifier,
  resolveRelativeSpecifier,
  splitSegments,
} from "./paths.js";
import type { ConsumerIndex, EndpointReference, FileEntry, ReferenceKind } from "./types.js";

/** Languages the extractor understands. Extension to scan mode. */
const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"];
const MOBILE_EXTENSIONS = [".dart", ".kt", ".swift", ".java"];
export const SCANNABLE_EXTENSIONS: readonly string[] = [...SCRIPT_EXTENSIONS, ...MOBILE_EXTENSIONS];

export function isScannablePath(path: string): boolean {
  const lower = path.toLowerCase();
  return SCANNABLE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface ExtractOptions {
  /** First path segments that mark a string as an API path even outside a request call. Default `["api"]` plus any `/v1`-style segment. */
  apiPrefixes?: readonly string[];
  /** Import aliases, e.g. `{ "@/": "src/" }`, usually read from tsconfig `paths`. */
  aliases?: Record<string, string>;
  /** Upper bound on stored field names per file, to keep indexes small. Default 400. */
  maxFieldNames?: number;
}

const DEFAULT_API_PREFIXES: readonly string[] = ["api"];
const MAX_FIELD_NAMES = 400;

// ---------------------------------------------------------------------------
// Scanner: blank out comments and collect string literals
// ---------------------------------------------------------------------------

interface StringLiteral {
  quote: string;
  /** Text between the quotes, escapes left as written. */
  content: string;
  /** Index of the opening quote in the comment-free source. */
  start: number;
  /** Index just past the closing quote. */
  end: number;
  line: number;
}

interface Scanned {
  /** Source with comment bodies replaced by spaces; length and newlines preserved. */
  code: string;
  strings: StringLiteral[];
}

/**
 * One pass that tracks string state so that `"//not a comment"` survives and
 * `// "not a string"` does not produce a phantom literal. Single- and double-
 * quoted strings end at a newline, which bounds the damage when a regex
 * literal containing a quote confuses the scanner; template literals span lines.
 */
export function scanSource(source: string): Scanned {
  const out: string[] = [];
  const strings: StringLiteral[] = [];
  let i = 0;
  let line = 1;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          line++;
          out.push("\n");
        } else {
          out.push(" ");
        }
        i++;
      }
      if (i < n) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const start = i;
      const startLine = line;
      let content = "";
      out.push(ch);
      i++;
      let closed = false;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < n) {
          content += c + source[i + 1];
          out.push(c, source[i + 1]!);
          if (source[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (c === ch) {
          out.push(c);
          i++;
          closed = true;
          break;
        }
        if (c === "\n") {
          line++;
          if (ch !== "`") break; // unterminated '...' or "...": stop at the line end
        }
        content += c;
        out.push(c);
        i++;
      }
      if (closed) strings.push({ quote: ch, content, start, end: i, line: startLine });
      continue;
    }
    if (ch === "\n") line++;
    out.push(ch);
    i++;
  }

  return { code: out.join(""), strings };
}

// ---------------------------------------------------------------------------
// Path literals
// ---------------------------------------------------------------------------

const ASSET_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "ico", "webp", "avif", "css", "scss", "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue",
  "map", "woff", "woff2", "ttf", "otf", "eot", "mp4", "webm", "mp3", "wav", "pdf", "html", "htm", "md", "txt",
]);

/**
 * Turns the text of a string literal into a normalized endpoint path, or null
 * when it does not look like one. Interpolations in every supported syntax
 * (`${x}`, `\(x)`, `$x`, `{x}`) become `:param`; a leading interpolation or
 * absolute URL host is dropped because it is a base URL, not part of the route.
 */
export function normalizePathLiteral(raw: string, options: { allowRelative?: boolean } = {}): string | null {
  let s = raw.trim();
  if (s.length === 0 || s.length > 300) return null;

  s = s
    .replace(/\$\{[^}]{0,300}\}/g, PARAM) // JS/TS/Kotlin
    .replace(/\\\([^)]{0,300}\)/g, PARAM) // Swift
    .replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, PARAM) // Dart, Kotlin, PHP
    .replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, PARAM); // Retrofit, OpenAPI

  // Absolute URL: keep only the pathname.
  const absolute = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?(?:[?#].*)?$/i.exec(s);
  if (absolute) {
    s = absolute[1] ?? "/";
  } else if (s.startsWith(PARAM + "/")) {
    // `${API_URL}/users`: the interpolation is the base URL.
    s = s.slice(PARAM.length);
  } else if (options.allowRelative && !s.startsWith("/") && /^[A-Za-z0-9_:]/.test(s)) {
    s = "/" + s;
  }

  if (!s.startsWith("/")) return null;
  s = s.replace(/[?#].*$/, "");
  if (/[\s<>"'`\\|^]/.test(s)) return null;
  if (!/^[A-Za-z0-9_\-.~:/%@+,=!*()$]+$/.test(s)) return null;

  const segments = splitSegments(s).map((seg) => (seg.includes(PARAM) ? PARAM : seg));
  if (segments.length === 0) return null;
  // Everything dynamic is not a route.
  if (segments.every((seg) => seg === PARAM)) return null;

  const last = segments[segments.length - 1]!;
  const dot = last.lastIndexOf(".");
  if (dot > 0 && ASSET_EXTENSIONS.has(last.slice(dot + 1).toLowerCase())) return null;

  return "/" + segments.join("/");
}

function startsWithApiPrefix(template: string, apiPrefixes: readonly string[]): boolean {
  const first = splitSegments(template)[0];
  if (!first) return false;
  return isBasePrefixSegment(first, apiPrefixes) || /^v\d+$/i.test(first);
}

/**
 * `"/api/users/" + id` and `"/api/users/" + id + "/orders"` build a path from
 * pieces. Rebuild the dynamic part as `:param` so these match the contract's
 * `/api/users/:id` and `/api/users/:id/orders` instead of the prefix alone.
 */
function concatenatedContent(code: string, lit: StringLiteral): string {
  if (!lit.content.endsWith("/")) return lit.content;
  const rest = code.slice(lit.end, lit.end + 160);
  if (!/^\s*\+/.test(rest)) return lit.content;

  const tail = /^\s*\+\s*[^+"'`;]{1,60}?\s*\+\s*(["'`])(\/[^"'`]*)\1/.exec(rest);
  return lit.content + PARAM + (tail ? tail[2]! : "");
}

// ---------------------------------------------------------------------------
// Call context
// ---------------------------------------------------------------------------

const HTTP_VERBS: Record<string, string> = {
  get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE", del: "DELETE", head: "HEAD", options: "OPTIONS",
};

/** Receivers whose `.get("/x")` is routing or storage, not an outbound request. */
const NON_CLIENT_RECEIVERS = new Set([
  "app", "router", "server", "fastify", "express", "route", "routes", "koa", "hono", "map", "cache", "params", "searchparams",
  "headers", "localstorage", "sessionstorage", "store", "cookies", "formdata", "storage", "env", "process", "config",
]);

/** Function names that take a URL and send a request, defaulting to GET. */
const FETCH_LIKE = new Set([
  "fetch", "axios", "$fetch", "ofetch", "usefetch", "uselazyfetch", "ky", "got", "request", "superagent", "xhr",
]);

const WRAPPERS = /^(?:new\s+)?(?:Uri\.(?:parse|https?)|URL|URI\.create|HttpUrl\.parse|URLRequest|Uri)$/;

interface Callee {
  /** Full dotted callee text, e.g. `this.http.get`. */
  text: string;
  /** Index of the callee's first character. */
  start: number;
  /** Index of the call's opening parenthesis. */
  paren: number;
  annotation: boolean;
}

function calleeBefore(code: string, openParen: number): Callee | null {
  const slice = code.slice(Math.max(0, openParen - 140), openParen);
  const match = /(?:new\s+)?(@?)([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*|\s*\[[^\]]*\])*)\s*(?:<[^<>()]*>)?\s*$/.exec(slice);
  if (!match) return null;
  const text = match[0].replace(/\s*<[^<>()]*>\s*$/, "").replace(/\s+/g, " ").replace(/^@/, "").trim();
  const start = openParen - slice.length + match.index;
  return { text, start, paren: openParen, annotation: match[1] === "@" };
}

function previousNonSpace(code: string, index: number): number {
  let i = index - 1;
  while (i >= 0 && /\s/.test(code[i]!)) i--;
  return i;
}

/** Text of a call's arguments, scanned forward with balanced brackets and a hard cap. */
function callArguments(code: string, openParen: number): string {
  let depth = 0;
  const limit = Math.min(code.length, openParen + 900);
  for (let i = openParen; i < limit; i++) {
    const c = code[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return code.slice(openParen, i);
    }
  }
  return code.slice(openParen, limit);
}

function methodFromOptions(args: string): string | null {
  const m = /\bmethod\s*[:=]\s*(?:HttpMethod\.|Method\.|\.)?["']?\s*(get|post|put|patch|delete|head|options)\b/i.exec(args);
  return m ? m[1]!.toUpperCase() : null;
}

interface CallContext {
  method: string | null;
  kind: ReferenceKind;
}

/** `"skip"` means the literal is an argument to something that is not an outbound request (a server route, a map lookup), so no fallback rule should claim it. */
function classifyCall(code: string, literal: StringLiteral): CallContext | "skip" | null {
  const before = previousNonSpace(code, literal.start);
  if (before < 0 || code[before] !== "(") return null;

  let callee = calleeBefore(code, before);
  if (!callee) return null;

  // `http.get(Uri.parse("..."))`, `new Request(new URL("..."))`: look through URL wrappers.
  for (let hops = 0; hops < 2 && callee && WRAPPERS.test(callee.text); hops++) {
    const outerParen = previousNonSpace(code, callee.start);
    if (outerParen < 0 || code[outerParen] !== "(") return null;
    callee = calleeBefore(code, outerParen);
  }
  if (!callee) return null;

  const parts = callee.text.replace(/^new\s+/, "").split(/\s*\??\.\s*/).map((p) => p.trim()).filter(Boolean);
  const last = (parts[parts.length - 1] ?? "").replace(/\[.*\]$/, "").toLowerCase();
  const receiver = (parts.length > 1 ? parts[parts.length - 2]! : "").toLowerCase();
  const root = (parts[0] ?? "").toLowerCase();

  if (callee.annotation) {
    const verb = HTTP_VERBS[last];
    return verb ? { method: verb, kind: "call" } : null;
  }

  if (HTTP_VERBS[last] && parts.length > 1) {
    if (NON_CLIENT_RECEIVERS.has(receiver) || NON_CLIENT_RECEIVERS.has(root)) return "skip";
    return { method: HTTP_VERBS[last]!, kind: "call" };
  }

  if (FETCH_LIKE.has(last) || FETCH_LIKE.has(root)) {
    const method = methodFromOptions(callArguments(code, callee.paren)) ?? methodFromOptions(callArguments(code, before));
    return { method: method ?? "GET", kind: "call" };
  }

  if (last === "request" || last === "send" || last === "call") {
    return { method: methodFromOptions(callArguments(code, callee.paren)), kind: "call" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

const IDENT = /^[A-Za-z_$][\w$]*$/;

/** Words that can sit alone in braces without being a property name. */
const NOT_PROPERTIES = new Set(["return", "break", "continue", "else", "default", "try", "finally", "this", "null", "undefined", "true", "false", "super"]);

function patternKeys(body: string, into: Set<string>): void {
  for (const part of body.split(",")) {
    const cleaned = part.replace(/^\s*\.\.\./, "").trim();
    if (!cleaned) continue;
    const key = cleaned.split(/[:=]/)[0]!.trim().replace(/\?$/, "");
    if (IDENT.test(key)) into.add(key);
  }
}

/**
 * Names this file mentions as properties: `.name`, `["name"]`, destructured
 * keys, and `name:` object keys. A mention is deliberately weak evidence,
 * because it cannot tell which object the property belongs to; the impact
 * engine labels it as such.
 */
export function extractFieldNames(scanned: Scanned, max = MAX_FIELD_NAMES): string[] {
  const { code, strings } = scanned;
  const found = new Set<string>();

  // Property accesses must be read from code with string bodies removed, so
  // that "./module.js" does not look like a field named `js`; but the
  // expressions inside template interpolations are real code and are kept.
  const parts: string[] = [];
  let cursor = 0;
  for (const lit of strings) {
    parts.push(code.slice(cursor, lit.start + 1));
    cursor = lit.end - 1;
    if (lit.quote === "`") {
      for (const m of lit.content.matchAll(/\$\{([^}]{0,300})\}/g)) parts.push(` ${m[1]} `);
    }
  }
  parts.push(code.slice(cursor));
  const bare = parts.join("\n");

  for (const m of bare.matchAll(/\.\s*([A-Za-z_$][\w$]*)/g)) found.add(m[1]!);
  // Every quantifier below is bounded: an unterminated construct repeated through a
  // large file would otherwise be rescanned to the end from each occurrence.
  for (const m of bare.matchAll(/(?:const|let|var|val)\s*\{([^{}]*)\}\s*(?::[^=\n]{1,200})?=(?![=>])/g)) patternKeys(m[1]!, found);
  for (const m of bare.matchAll(/\(\s*\{([^{}]*)\}\s*(?::[^)\n]{0,200})?\)\s*(?:=>|\{|:)/g)) patternKeys(m[1]!, found);
  // The lookbehind keeps a long run of identifier characters (a minified bundle,
  // an unterminated literal) from being rescanned from every offset: linear, not quadratic.
  for (const m of bare.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\??:(?!:)/g)) found.add(m[1]!);

  // Shorthand properties: `{ name, email, tenantId }` sends all three.
  for (const m of bare.matchAll(/\{\s*([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)\s*,?\s*\}/g)) {
    for (const name of m[1]!.split(",")) {
      const trimmed = name.trim();
      if (trimmed && !NOT_PROPERTIES.has(trimmed)) found.add(trimmed);
    }
  }

  // Bracket access and quoted object keys: json["userId"], { "userId": 1 }.
  for (const lit of strings) {
    if (!IDENT.test(lit.content)) continue;
    const before = previousNonSpace(code, lit.start);
    const after = /^\s*(:|\])/.exec(code.slice(lit.end, lit.end + 8));
    if (!after) continue;
    if (after[1] === "]" ? code[before] === "[" : code[before] === "{" || code[before] === ",") found.add(lit.content);
  }

  return [...found].sort().slice(0, max);
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

interface ExtractedImports {
  imports: string[];
  importNames: Record<string, string[]>;
  reexports: string[];
}

function extractImports(path: string, scanned: Scanned, aliases: Record<string, string>): ExtractedImports {
  const isDart = path.toLowerCase().endsWith(".dart");
  const symbolAware = SYMBOL_AWARE_FILE.test(path);
  const staticClauses = symbolAware ? staticImportClauses(scanned.code) : new Map<number, string[]>();
  const reexportNames = symbolAware ? reexportClauses(scanned.code) : new Map<number, string[]>();

  const resolve = (spec: string): string | null => resolveRelativeSpecifier(path, spec) ?? resolveAliasSpecifier(spec, aliases);

  // Per module: the names taken, or "whole" once any usage takes everything.
  const taken = new Map<string, Set<string> | "whole">();
  const reexports = new Set<string>();
  const note = (base: string, names: string[] | undefined) => {
    const current = taken.get(base);
    if (!names || names.includes("*") || current === "whole") {
      taken.set(base, "whole");
      return;
    }
    const set = current ?? new Set<string>();
    for (const n of names) set.add(n);
    taken.set(base, set);
  };

  for (const lit of scanned.strings) {
    const before = scanned.code.slice(Math.max(0, lit.start - 80), lit.start);
    const isImport =
      /(?:\bfrom|\bimport|\bexport\s+(?:\*|\{[^}]*\})\s+from|\brequire\s*\(|\bimport\s*\(|\bexport)\s*$/.test(before) ||
      (isDart && /(?:^|\s)(?:import|export|part)\s*$/.test(before));
    if (!isImport) continue;

    const base = resolve(lit.content);
    if (!base) continue;

    const reexport = reexportNames.get(lit.start);
    if (reexport) {
      reexports.add(base);
      note(base, reexport);
    } else {
      note(base, staticClauses.get(lit.start));
    }
  }

  const imports = [...taken.keys()].sort();
  const importNames: Record<string, string[]> = {};
  for (const base of imports) {
    const names = taken.get(base)!;
    if (names !== "whole") importNames[base] = [...names].sort();
  }
  return { imports, importNames, reexports: [...reexports].sort() };
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

export function extractFileEntry(path: string, source: string, options: ExtractOptions = {}): FileEntry {
  const apiPrefixes = options.apiPrefixes ?? DEFAULT_API_PREFIXES;
  const scanned = scanSource(source);
  const references = new Map<string, EndpointReference>();
  const declarations = SYMBOL_AWARE_FILE.test(path) ? topLevelDeclarations(scanned) : null;

  for (const lit of scanned.strings) {
    const call = classifyCall(scanned.code, lit);
    if (call === "skip") continue;
    const normalized = normalizePathLiteral(concatenatedContent(scanned.code, lit), { allowRelative: isAnnotationLike(scanned.code, lit) });
    if (!normalized) continue;

    let kind: ReferenceKind;
    let method: string | null;
    if (call) {
      kind = "call";
      method = call.method;
    } else if (startsWithApiPrefix(normalized, apiPrefixes) && splitSegments(normalized).length >= 2) {
      kind = "literal";
      method = null;
    } else {
      continue;
    }

    const key = `${method ?? "*"} ${normalized} ${kind}`;
    const symbols = exportedSymbolsAt(declarations, lit.start);
    const existing = references.get(key);
    if (!existing) {
      references.set(key, { method, pathTemplate: normalized, kind, line: lit.line, ...(symbols ? { symbols } : {}) });
    } else if (existing.symbols) {
      // The same call in two places: the endpoint is reachable through every
      // declaration, and through the whole file if either site is unknown.
      if (symbols) existing.symbols = [...new Set([...existing.symbols, ...symbols])].sort();
      else delete existing.symbols;
    }
  }

  const importInfo = extractImports(path, scanned, options.aliases ?? {});

  return {
    path,
    references: [...references.values()].sort((a, b) => a.line - b.line),
    fields: extractFieldNames(scanned, options.maxFieldNames ?? MAX_FIELD_NAMES),
    imports: importInfo.imports,
    ...(Object.keys(importInfo.importNames).length > 0 ? { importNames: importInfo.importNames } : {}),
    ...(importInfo.reexports.length > 0 ? { reexports: importInfo.reexports } : {}),
  };
}

/** Retrofit-style `@GET("users/{id}")` writes paths without a leading slash. */
function isAnnotationLike(code: string, lit: StringLiteral): boolean {
  const before = previousNonSpace(code, lit.start);
  if (before < 0 || code[before] !== "(") return false;
  const callee = calleeBefore(code, before);
  return !!callee && callee.annotation;
}

export interface SourceFile {
  /** Repository-relative, forward slashes. */
  path: string;
  source: string;
}

export interface BuildIndexOptions extends ExtractOptions {
  commit?: string;
  /** ISO timestamp; injectable so tests and reproducible builds do not depend on the clock. */
  generatedAt?: string;
}

/** Builds the per-repository index. Pure: the caller reads the files. */
export function buildConsumerIndex(repo: string, files: readonly SourceFile[], options: BuildIndexOptions = {}): ConsumerIndex {
  const entries = files
    .filter((f) => isScannablePath(f.path))
    .map((f) => extractFileEntry(f.path, f.source, options))
    // Files with nothing to say add size but no information.
    .filter((e) => e.references.length > 0 || e.imports.length > 0 || e.fields.length > 0)
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    version: 1,
    repo,
    ...(options.commit ? { commit: options.commit } : {}),
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    apiPrefixes: [...(options.apiPrefixes ?? DEFAULT_API_PREFIXES)],
    files: entries,
  };
}

/** Validates an index read from disk or the network so a corrupt file fails with a clear message. */
export function parseConsumerIndex(value: unknown): ConsumerIndex {
  const fail = (why: string): never => {
    throw new Error(`Not a Schema-Watch consumer index: ${why}`);
  };
  if (typeof value !== "object" || value === null) return fail("expected a JSON object");
  const v = value as Record<string, unknown>;
  if (v.version !== 1) return fail(`unsupported version ${String(v.version)} (this build reads version 1)`);
  if (typeof v.repo !== "string" || v.repo.length === 0) return fail("missing repo name");
  if (typeof v.generatedAt !== "string" || Number.isNaN(Date.parse(v.generatedAt))) return fail("missing or invalid generatedAt");
  if (!Array.isArray(v.files)) return fail("missing files array");

  for (const file of v.files) {
    const f = file as Record<string, unknown>;
    if (typeof f?.path !== "string" || !Array.isArray(f.references) || !Array.isArray(f.fields) || !Array.isArray(f.imports)) {
      return fail("a file entry is malformed");
    }
    const names = f.importNames;
    if (names !== undefined && (typeof names !== "object" || names === null || Object.values(names).some((v) => !Array.isArray(v)))) {
      return fail("a file entry has malformed importNames");
    }
    if (f.reexports !== undefined && !Array.isArray(f.reexports)) return fail("a file entry has malformed reexports");
  }
  return {
    version: 1,
    repo: v.repo,
    ...(typeof v.commit === "string" ? { commit: v.commit } : {}),
    generatedAt: v.generatedAt,
    apiPrefixes: Array.isArray(v.apiPrefixes) ? (v.apiPrefixes as string[]) : [...DEFAULT_API_PREFIXES],
    files: v.files as FileEntry[],
  };
}

export { DEFAULT_BASE_PREFIXES };
