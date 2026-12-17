import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { buildConsumerIndex, isScannablePath, scanSource, type ConsumerIndex, type SourceFile } from "@schema-watch/core";

const IGNORED_DIRS = new Set([
  "node_modules", "dist", "build", "out", "coverage", "vendor", "Pods", "target", "DerivedData",
  ".next", ".nuxt", ".svelte-kit", ".expo", ".dart_tool", ".gradle", ".git", ".idea", ".vscode",
]);
const TEST_DIRS = new Set(["__tests__", "__mocks__", "__fixtures__", "e2e", "cypress", "storybook"]);
const TEST_FILE = /\.(test|spec|stories|story|e2e)\.[^.]+$/i;

const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1_000_000;

export interface IndexRepositoryOptions {
  /** Repository (or sub-directory) to index. */
  dir: string;
  /** Name shown in reports. Defaults to the package.json name, then the directory name. */
  repo?: string;
  /** Extra first path segments that mark a string as an API path, beyond `/api` and `/v1`. */
  apiPrefixes?: string[];
  /** Test, mock and story files are skipped unless this is set: they reference endpoints without consuming them. */
  includeTests?: boolean;
}

export interface IndexRepositoryResult {
  index: ConsumerIndex;
  stats: {
    scanned: number;
    skippedTests: number;
    skippedLarge: number;
    /** True when the file cap was reached, so some files were not indexed. */
    capped: boolean;
    aliases: Record<string, string>;
  };
}

/**
 * Walks a repository and builds its consumer index. The index records file
 * paths, route strings and property names; source text never leaves this
 * function, so the result is safe to attach to a CI run or hand to the team
 * that owns the backend.
 */
export function indexRepository(options: IndexRepositoryOptions): IndexRepositoryResult {
  const root = path.resolve(options.dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`Not a directory: ${options.dir}`);
  }

  const files: SourceFile[] = [];
  const stats = { scanned: 0, skippedTests: 0, skippedLarge: 0, capped: false };

  const walk = (dir: string): void => {
    if (stats.capped) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (stats.capped) return;
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (!options.includeTests && TEST_DIRS.has(entry.name)) {
          stats.skippedTests++;
          continue;
        }
        walk(full);
        continue;
      }
      if (!entry.isFile() || !isScannablePath(entry.name)) continue;
      if (!options.includeTests && TEST_FILE.test(entry.name)) {
        stats.skippedTests++;
        continue;
      }
      if (files.length >= MAX_FILES) {
        stats.capped = true;
        return;
      }
      try {
        if (statSync(full).size > MAX_FILE_BYTES) {
          stats.skippedLarge++;
          continue;
        }
        files.push({ path: path.relative(root, full).split(path.sep).join("/"), source: readFileSync(full, "utf-8") });
        stats.scanned++;
      } catch {
        // Unreadable or removed mid-scan: skip it.
      }
    }
  };
  walk(root);

  const aliases = readPathAliases(root);
  const commit = gitCommit(root);

  const index = buildConsumerIndex(options.repo ?? defaultRepoName(root), files, {
    aliases,
    ...(commit ? { commit } : {}),
    ...(options.apiPrefixes && options.apiPrefixes.length > 0 ? { apiPrefixes: ["api", ...options.apiPrefixes.map((p) => p.replace(/^\/+|\/+$/g, ""))] } : {}),
  });

  return { index, stats: { ...stats, aliases } };
}

function defaultRepoName(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf-8")) as { name?: string };
    if (pkg.name) return pkg.name.replace(/^@[^/]+\//, "");
  } catch {
    // No package.json, or it is not valid JSON: fall back to the folder name.
  }
  return path.basename(root);
}

function gitCommit(root: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    const sha = out.toString().trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

interface LoadedConfig {
  /** Absolute directory `paths` targets resolve against: the defining config's `baseUrl`, else its own folder. */
  pathsBase?: string;
  paths?: Record<string, string[]>;
  /** Absolute `baseUrl`, inherited by configs that extend this one. */
  baseUrl?: string;
  references: string[];
}

const MAX_EXTENDS_DEPTH = 8;

function parseJsonc(text: string): unknown {
  return JSON.parse(scanSource(text).code.replace(/,(\s*[}\]])/g, "$1"));
}

function resolveConfigFile(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [base, `${base}.json`, path.join(base, "tsconfig.json")]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not there: try the next spelling.
    }
  }
  return null;
}

/**
 * Loads one tsconfig and the configs it extends, with TypeScript's own rules:
 * the child's `paths` replaces the parent's rather than merging, and `baseUrl`
 * and `paths` are resolved relative to the file that wrote them. Only relative
 * `extends` are followed; a package such as `@tsconfig/node20` carries no
 * aliases worth reading. Cycles and runaway chains stop quietly.
 */
function loadConfig(file: string, seen: Set<string>, depth: number): LoadedConfig {
  const empty: LoadedConfig = { references: [] };
  if (depth > MAX_EXTENDS_DEPTH || seen.has(file)) return empty;
  seen.add(file);

  let raw: { extends?: string | string[]; compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> }; references?: { path?: string }[] };
  try {
    raw = parseJsonc(readFileSync(file, "utf-8")) as typeof raw;
  } catch {
    return empty;
  }

  // Parents first, later entries overriding earlier ones, then this file on top.
  let merged: LoadedConfig = { references: [] };
  const parents = Array.isArray(raw.extends) ? raw.extends : raw.extends ? [raw.extends] : [];
  for (const spec of parents) {
    if (!spec.startsWith(".")) continue;
    const parentFile = resolveConfigFile(file, spec);
    if (!parentFile) continue;
    const parent = loadConfig(parentFile, seen, depth + 1);
    merged = {
      ...merged,
      ...(parent.baseUrl !== undefined ? { baseUrl: parent.baseUrl } : {}),
      ...(parent.paths ? { paths: parent.paths, pathsBase: parent.pathsBase! } : {}),
    };
  }

  const dir = path.dirname(file);
  const options = raw.compilerOptions ?? {};
  if (options.baseUrl !== undefined) merged.baseUrl = path.resolve(dir, options.baseUrl);
  if (options.paths) {
    merged.paths = options.paths;
    merged.pathsBase = merged.baseUrl ?? dir;
  }
  merged.references = (raw.references ?? [])
    .map((r) => r.path)
    .filter((p): p is string => typeof p === "string")
    .map((p) => resolveConfigFile(file, p))
    .filter((p): p is string => p !== null);
  return merged;
}

/**
 * Reads `compilerOptions.paths` so that `import x from "@/lib/api"` resolves to
 * a real file when the import graph is built.
 *
 * Follows `extends` chains and, for a Vite-style solution config with
 * `references`, the referenced configs too. Only the common
 * `"@/*": ["./src/*"]` shape is understood; anything more exotic is ignored,
 * which costs some indirect hits, never a wrong one.
 */
export function readPathAliases(root: string): Record<string, string> {
  const rootAbs = path.resolve(root);
  const aliases: Record<string, string> = {};
  const configs: string[] = [];
  const visited = new Set<string>();

  const queue = ["tsconfig.json", "jsconfig.json"].map((n) => path.join(rootAbs, n)).filter((f) => existsSync(f));
  while (queue.length > 0 && configs.length < 12) {
    const file = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);
    configs.push(file);
    const loaded = loadConfig(file, new Set(), 0);
    queue.push(...loaded.references);

    for (const [key, targets] of Object.entries(loaded.paths ?? {})) {
      const target = targets[0];
      if (!target || key.startsWith(".") || !key.endsWith("/*") || !target.endsWith("/*")) continue;
      const abs = path.resolve(loaded.pathsBase!, target.slice(0, -1));
      const rel = path.relative(rootAbs, abs).split(path.sep).join("/");
      if (rel.startsWith("..")) continue;
      const aliasKey = key.slice(0, -1);
      if (!(aliasKey in aliases)) aliases[aliasKey] = rel === "" ? "" : rel.replace(/\/?$/, "/");
    }
  }
  return aliases;
}
