/**
 * Path helpers for cross-repository impact analysis. Everything here is pure
 * string work (no `node:path`), so the whole consumers module stays
 * browser-safe like the rest of `@schema-watch/core`.
 */

/** Leading path segments that frequently sit in front of an API but are often
 * configured as a client `baseURL` instead of being written at the call site:
 * `axios.create({ baseURL: "/api/v2" })` then `client.get("/users/42")`. */
export const DEFAULT_BASE_PREFIXES: readonly string[] = ["api", "rest", "public", "internal", "backend"];

const VERSION_SEGMENT = /^v\d+(\.\d+)*$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_RE = /^\d+$/;
const MONGO_ID_RE = /^[0-9a-f]{24}$/i;

export const PARAM = ":param";

export function splitSegments(path: string): string[] {
  return path.split("/").filter((s) => s.length > 0);
}

export function isBasePrefixSegment(segment: string, basePrefixes: readonly string[] = DEFAULT_BASE_PREFIXES): boolean {
  const lower = segment.toLowerCase();
  return basePrefixes.includes(lower) || VERSION_SEGMENT.test(lower);
}

function looksLikeId(segment: string): boolean {
  return UUID_RE.test(segment) || NUMERIC_RE.test(segment) || MONGO_ID_RE.test(segment);
}

/** A segment that stands for "some value" rather than a fixed route word. */
function isParamSegment(segment: string): boolean {
  return segment.startsWith(":");
}

export type PathMatchKind = "exact" | "wildcard" | "suffix";

/**
 * Decides whether a path written in a consumer (`template`) can be the same
 * endpoint as a captured contract `pattern`.
 *
 *  - `exact`    every literal segment is equal and every parameter lines up.
 *  - `wildcard` the consumer interpolates a value where the contract has a
 *               literal word (`/users/${slug}` against `/users/me`), so it
 *               might or might not reach this endpoint.
 *  - `suffix`   one side carries a leading `/api` or `/v2` that the other
 *               leaves to a configured base URL.
 *
 * A match must share at least one literal segment that is not itself a base
 * prefix, otherwise `/:param` would claim every endpoint.
 */
export function matchEndpointPath(
  template: string,
  pattern: string,
  basePrefixes: readonly string[] = DEFAULT_BASE_PREFIXES,
): PathMatchKind | null {
  const t = splitSegments(template);
  const p = splitSegments(pattern);
  if (t.length === 0 || p.length === 0) return null;

  if (t.length === p.length) {
    const result = compareSegments(t, p, basePrefixes);
    if (result) return result;
  }

  // Align after dropping base-prefix segments from the longer side, where the
  // dropped part is *only* base prefixes. Handles `/users/:param` against
  // `/api/v2/users/:id` and the reverse.
  const [longer, shorter] = t.length > p.length ? [t, p] : [p, t];
  const extra = longer.length - shorter.length;
  if (extra > 0) {
    const dropped = longer.slice(0, extra);
    if (dropped.every((s) => isBasePrefixSegment(s, basePrefixes))) {
      const rest = longer.slice(extra);
      const result = t.length > p.length ? compareSegments(rest, p, basePrefixes) : compareSegments(t, rest, basePrefixes);
      if (result) return "suffix";
    }
  }
  return null;
}

function compareSegments(t: string[], p: string[], basePrefixes: readonly string[]): PathMatchKind | null {
  let sharedLiteral = false;
  let wildcard = false;

  for (let i = 0; i < t.length; i++) {
    const ts = t[i]!;
    const ps = p[i]!;

    if (isParamSegment(ps)) {
      // The contract recorded an id here. A consumer must be passing a value
      // (or a literal id); a fixed word cannot be that endpoint.
      if (isParamSegment(ts) || looksLikeId(ts)) continue;
      return null;
    }
    if (isParamSegment(ts)) {
      // Consumer interpolates, contract has a fixed word: possible, not certain.
      wildcard = true;
      continue;
    }
    if (ts.toLowerCase() !== ps.toLowerCase()) return null;
    if (!isBasePrefixSegment(ts, basePrefixes)) sharedLiteral = true;
  }

  if (!sharedLiteral) return null;
  return wildcard ? "wildcard" : "exact";
}

// ---------------------------------------------------------------------------
// Module paths
// ---------------------------------------------------------------------------

export function posixDirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

/** Resolves `.` and `..` segments. Returns null when the path climbs out of the repository root. */
export function normalizePosix(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join("/");
}

/** `./x` and `../x` resolved against the importing file; anything else is not relative. */
export function resolveRelativeSpecifier(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../") && specifier !== "." && specifier !== "..") return null;
  const dir = posixDirname(fromFile);
  return normalizePosix(dir ? `${dir}/${specifier}` : specifier);
}

/**
 * Applies path aliases such as `{ "@/": "src/", "~/": "src/" }`. Longest
 * matching alias wins. Returns null when no alias applies.
 */
export function resolveAliasSpecifier(specifier: string, aliases: Record<string, string>): string | null {
  const keys = Object.keys(aliases).sort((a, b) => b.length - a.length);
  for (const alias of keys) {
    if (specifier === alias.replace(/\/$/, "") || specifier.startsWith(alias)) {
      const rest = specifier.slice(alias.length);
      const target = aliases[alias]!;
      return normalizePosix(`${target}${target.endsWith("/") || rest === "" ? "" : "/"}${rest}`);
    }
  }
  return null;
}

export const MODULE_EXTENSIONS: readonly string[] = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".dart"];

/** Finds the real file a resolved import base points at, trying extensions and `index` files. */
export function resolveModuleFile(base: string, files: ReadonlySet<string>): string | null {
  if (files.has(base)) return base;
  for (const ext of MODULE_EXTENSIONS) {
    if (files.has(base + ext)) return base + ext;
  }
  for (const ext of MODULE_EXTENSIONS) {
    const candidate = `${base}/index${ext}`;
    if (files.has(candidate)) return candidate;
  }
  // TypeScript's NodeNext style: `import "./x.js"` while the file is `x.ts`.
  const jsExt = /\.(m|c)?jsx?$/.exec(base);
  if (jsExt) {
    const stem = base.slice(0, jsExt.index);
    for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
      if (files.has(stem + ext)) return stem + ext;
    }
  }
  return null;
}
