import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { McpReference } from "./toolDrift.js";

const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".json", ".yaml", ".yml", ".toml", ".md", ".mdx", ".go", ".rs", ".java", ".kt", ".swift", ".dart"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", "__pycache__", ".venv", "venv", "target", ".turbo"]);
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 1_000_000;
const MIN_NAME = 3;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface ScanResult {
  references: McpReference[];
  skippedAmbiguous: string[];
  truncated: boolean;
}

/**
 * Finds where a repository refers to the given tools. Two forms count:
 *  - the namespaced form agents use, `mcp__<server>__<tool>` (high confidence)
 *  - the tool name as an exact quoted string, as in an allow-list or a call (medium)
 * Bare words are ignored on purpose, and very short names are skipped, because
 * they match too much ordinary code. This is a string search, not a call graph.
 */
export function findToolReferences(repoDir: string, tools: string[], repoName = path.basename(path.resolve(repoDir))): ScanResult {
  const root = path.resolve(repoDir);
  const usable = tools.filter((name) => name.length >= MIN_NAME);
  const skippedAmbiguous = tools.filter((name) => name.length < MIN_NAME);
  const matchers = usable.map((tool) => ({
    tool,
    namespaced: new RegExp(`mcp__[A-Za-z0-9_-]{1,64}__${escapeRegExp(tool)}(?![A-Za-z0-9_])`),
    quoted: new RegExp(`(["'\`])${escapeRegExp(tool)}\\1`),
  }));

  const files: string[] = [];
  let truncated = false;
  const visit = (dir: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(full);
      } else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        try {
          if (statSync(full).size <= MAX_FILE_BYTES) files.push(full);
        } catch {
          /* unreadable */
        }
      }
    }
  };
  visit(root);

  const references: McpReference[] = [];
  for (const file of files) {
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const lines = source.split("\n");
    const relative = path.relative(root, file).split(path.sep).join("/");
    for (const { tool, namespaced, quoted } of matchers) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].length > 2000 ? lines[i].slice(0, 2000) : lines[i];
        if (namespaced.test(line)) references.push({ tool, repo: repoName, file: relative, line: i + 1, confidence: "high" });
        else if (quoted.test(line)) references.push({ tool, repo: repoName, file: relative, line: i + 1, confidence: "medium" });
      }
    }
  }
  references.sort((a, b) => a.tool.localeCompare(b.tool) || (a.confidence === b.confidence ? 0 : a.confidence === "high" ? -1 : 1) || a.file.localeCompare(b.file) || a.line - b.line);
  return { references, skippedAmbiguous, truncated };
}
