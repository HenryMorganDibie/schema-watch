import type { ChangeSeverity, SchemaChange } from "../types.js";
import { DEFAULT_BASE_PREFIXES, matchEndpointPath, resolveModuleFile, type PathMatchKind } from "./paths.js";
import type {
  ConfidenceBand,
  ConsumerHit,
  ConsumerIndex,
  EndpointImpact,
  EndpointReference,
  FieldEvidence,
  FieldStatus,
  FileEntry,
  ImpactReport,
  IndexedRepoSummary,
  RepoImpact,
} from "./types.js";
import type { BodyTarget } from "../types.js";

/** A diff result for one endpoint, in the shape `check` already produces. */
export interface ImpactInput {
  method: string;
  pathPattern: string;
  target: BodyTarget;
  severity: ChangeSeverity;
  changes: SchemaChange[];
}

export interface ImpactOptions {
  /** How many import hops to follow from a file that calls the endpoint. Default 2. */
  maxDepth?: number;
  /** An index older than this is reported as stale. Default 14 days. */
  maxAgeDays?: number;
  /** Clock, injectable for tests. */
  now?: Date;
  /** Leading path segments that may be supplied by a client base URL. */
  basePrefixes?: readonly string[];
  /** Keep at most this many hits per repository and endpoint. Default 25. */
  maxHitsPerRepo?: number;
  /** Findings below this severity are ignored. Default `WARNING`. */
  minSeverity?: ChangeSeverity;
}

const SEVERITY_RANK: Record<ChangeSeverity, number> = { BREAKING: 0, WARNING: 1, INFO: 2 };

/** Property names so common that seeing them in a file says almost nothing. */
const COMMON_FIELD_NAMES = new Set([
  "id", "name", "type", "data", "value", "key", "status", "items", "error", "message", "result", "results", "title", "label",
  "text", "index", "list", "body", "children", "props", "state", "meta", "response", "request", "payload", "content", "length",
]);

/** Change kinds whose field name is worth looking for in a consumer. */
const FIELD_LEVEL_KINDS = new Set<SchemaChange["kind"]>([
  "field-removed", "type-changed", "became-nullable", "required-to-optional", "optional-to-required", "field-added",
]);

// ---------------------------------------------------------------------------
// Repository graph
// ---------------------------------------------------------------------------

/** One `importer` -> `target` edge, with what the importer takes from the target. */
interface ImportEdge {
  file: string;
  /** Names imported from the target; undefined when the whole module is taken or not analysed. */
  names: string[] | undefined;
  /** The importer is a barrel that re-exports the target, so symbols pass through it unchanged. */
  transparent: boolean;
}

interface RepoGraph {
  index: ConsumerIndex;
  byPath: Map<string, FileEntry>;
  /** file -> the files that import it. */
  importers: Map<string, ImportEdge[]>;
}

function buildGraph(index: ConsumerIndex): RepoGraph {
  const byPath = new Map(index.files.map((f) => [f.path, f]));
  const paths = new Set(byPath.keys());
  const importers = new Map<string, ImportEdge[]>();

  for (const file of index.files) {
    for (const base of file.imports) {
      const target = resolveModuleFile(base, paths);
      if (!target || target === file.path) continue;
      const names = file.importNames?.[base];
      const edge: ImportEdge = { file: file.path, names: names && names.length > 0 ? names : undefined, transparent: !!file.reexports?.includes(base) };
      const list = importers.get(target);
      if (list) list.push(edge);
      else importers.set(target, [edge]);
    }
  }
  for (const list of importers.values()) list.sort((a, b) => a.file.localeCompare(b.file));
  return { index, byPath, importers };
}

// ---------------------------------------------------------------------------
// Matching and scoring
// ---------------------------------------------------------------------------

interface DirectMatch {
  ref: EndpointReference;
  pathMatch: PathMatchKind;
}

function bestDirectMatch(
  file: FileEntry,
  input: ImpactInput,
  basePrefixes: readonly string[],
): DirectMatch | null {
  let best: (DirectMatch & { rank: number }) | null = null;

  for (const ref of file.references) {
    // Two known, different verbs are different endpoints.
    if (ref.method && input.method && ref.method !== input.method.toUpperCase()) continue;
    const pathMatch = matchEndpointPath(ref.pathTemplate, input.pathPattern, basePrefixes);
    if (!pathMatch) continue;

    const rank =
      (ref.kind === "call" ? 20 : 0) +
      (ref.method && ref.method === input.method.toUpperCase() ? 10 : 0) +
      (pathMatch === "exact" ? 5 : pathMatch === "suffix" ? 2 : 0);
    if (!best || rank > best.rank) best = { ref, pathMatch, rank };
  }
  return best ? { ref: best.ref, pathMatch: best.pathMatch } : null;
}

/**
 * Which exported names of `file` carry this endpoint: the union over every
 * reference that matches it, or "all" when any matching call site's enclosing
 * declaration is unknown. "all" is the file-level behaviour.
 */
function carryingSymbols(file: FileEntry, input: ImportInputLike, basePrefixes: readonly string[]): Set<string> | "all" {
  const symbols = new Set<string>();
  for (const ref of file.references) {
    if (ref.method && input.method && ref.method !== input.method.toUpperCase()) continue;
    if (!matchEndpointPath(ref.pathTemplate, input.pathPattern, basePrefixes)) continue;
    if (!ref.symbols || ref.symbols.length === 0) return "all";
    for (const name of ref.symbols) symbols.add(name);
  }
  return symbols.size === 0 ? "all" : symbols;
}

type ImportInputLike = Pick<ImpactInput, "method" | "pathPattern">;

/** Whether an importer taking `names` can reach a module whose carrying symbols are `symbols`. */
function followsEdge(symbols: Set<string> | "all", names: string[] | undefined): boolean {
  if (symbols === "all" || !names || names.includes("*")) return true;
  return names.some((n) => symbols.has(n));
}

/** `user.roles[].id` -> `id`; the property a consumer would actually read. */
function leafName(path: string): string | null {
  if (!path || path === "(root)") return null;
  const last = path.split(".").pop()!.replace(/\[\]$/, "");
  return last && last !== "(root)" ? last : null;
}

function fieldEvidence(file: FileEntry, changes: SchemaChange[], target: BodyTarget): FieldEvidence[] {
  const fields = new Set(file.fields);
  const seen = new Set<string>();
  const out: FieldEvidence[] = [];

  for (const change of changes) {
    if (!FIELD_LEVEL_KINDS.has(change.kind) || change.severity === "INFO") continue;
    const name = leafName(change.path);
    if (!name || seen.has(change.path)) continue;
    seen.add(change.path);
    const status: FieldStatus = !fields.has(name) ? "not-found" : COMMON_FIELD_NAMES.has(name.toLowerCase()) ? "common-name" : "mentioned";
    const mustSend = target === "request" && (change.kind === "field-added" || change.kind === "optional-to-required");
    out.push({ path: change.path, name, status, role: mustSend ? "absent-means-affected" : "present-means-affected" });
  }
  return out;
}

export function bandFor(score: number): ConfidenceBand {
  return score >= 70 ? "high" : score >= 40 ? "medium" : "low";
}

interface ScoreParts {
  score: number;
  reasons: string[];
}

function scoreHit(
  match: DirectMatch,
  depth: number,
  evidence: FieldEvidence[],
  input: ImpactInput,
): ScoreParts {
  const reasons: string[] = [];
  const verb = match.ref.method ?? "(method not visible)";
  let score: number;

  if (depth === 0) {
    score = match.ref.kind === "call" ? 55 : 35;
    reasons.push(
      match.ref.kind === "call"
        ? `calls ${verb} ${match.ref.pathTemplate}`
        : `refers to ${match.ref.pathTemplate} (no request call visible)`,
    );
  } else {
    const base = match.ref.kind === "call" ? 30 : 18;
    score = Math.max(5, base - 7 * (depth - 1));
    reasons.push(`reaches ${verb} ${match.ref.pathTemplate} through ${depth} import${depth === 1 ? "" : "s"}`);
  }

  if (match.ref.method && match.ref.method === input.method.toUpperCase()) {
    score += 10;
    reasons.push("HTTP method matches");
  }
  if (match.pathMatch === "wildcard") {
    score -= 10;
    reasons.push("path is built from a variable where the contract has a fixed word");
  } else if (match.pathMatch === "suffix") {
    score -= 10;
    reasons.push("matched after ignoring a base-URL prefix such as /api");
  }

  const present = evidence.filter((e) => e.role === "present-means-affected");
  if (present.length > 0) {
    const mentioned = present.filter((e) => e.status === "mentioned");
    const common = present.filter((e) => e.status === "common-name");
    const names = (list: FieldEvidence[]) => list.map((e) => `\`${e.name}\``).join(", ");
    if (mentioned.length > 0) {
      score += 30;
      reasons.push(`mentions changed ${mentioned.length === 1 ? "field" : "fields"} ${names(mentioned)}`);
    } else if (common.length > 0) {
      score += 5;
      reasons.push(`mentions ${names(common)}, but the name is too common to be conclusive`);
    } else {
      score -= 20;
      reasons.push(`does not mention the changed ${present.length === 1 ? "field" : "fields"} ${names(present)}`);
    }
  }

  const absent = evidence.filter((e) => e.role === "absent-means-affected");
  if (absent.length > 0) {
    const names = (list: FieldEvidence[]) => list.map((e) => `\`${e.name}\``).join(", ");
    const missing = absent.filter((e) => e.status === "not-found");
    if (missing.length > 0) {
      score += 20;
      reasons.push(`no sign it sends the new required ${missing.length === 1 ? "field" : "fields"} ${names(missing)}`);
    } else if (absent.every((e) => e.status === "mentioned")) {
      score -= 10;
      reasons.push(`already mentions ${names(absent)}, so it may already send ${absent.length === 1 ? "it" : "them"}`);
    }
  }

  return { score: Math.max(0, Math.min(100, score)), reasons };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Answers "if this backend contract change ships, which files in which other
 * repositories feel it?" from per-repository indexes.
 *
 * Direct hits are files with a reference to the endpoint. Indirect hits are
 * files that import (up to `maxDepth` hops) a file that has one, which is how
 * a component using `useUser()` is connected to the `fetch` inside `api/users.ts`.
 * Each hit carries a score and the reasons behind it; the score is a ranking
 * aid, not a probability, and the reasons are the part to read.
 */
export function computeImpact(inputs: readonly ImpactInput[], indexes: readonly ConsumerIndex[], options: ImpactOptions = {}): ImpactReport {
  const maxDepth = options.maxDepth ?? 2;
  const maxAgeMs = (options.maxAgeDays ?? 14) * 86_400_000;
  const now = (options.now ?? new Date()).getTime();
  const basePrefixes = options.basePrefixes ?? DEFAULT_BASE_PREFIXES;
  const maxHits = options.maxHitsPerRepo ?? 25;
  const minRank = SEVERITY_RANK[options.minSeverity ?? "WARNING"];

  const warnings: string[] = [];
  const graphs = indexes.map(buildGraph);

  const seenRepos = new Set<string>();
  for (const index of indexes) {
    if (seenRepos.has(index.repo)) warnings.push(`Repository "${index.repo}" appears in more than one index; results are listed once per index.`);
    seenRepos.add(index.repo);
  }

  const indexed: IndexedRepoSummary[] = indexes.map((index) => {
    const stale = now - Date.parse(index.generatedAt) > maxAgeMs;
    if (stale) {
      const days = Math.floor((now - Date.parse(index.generatedAt)) / 86_400_000);
      warnings.push(`The index for "${index.repo}" is ${days} days old; re-run \`schema-watch index\` so new call sites are included.`);
    }
    if (index.files.every((f) => f.references.length === 0)) {
      warnings.push(`The index for "${index.repo}" contains no endpoint references. Check the indexed directory and --api-prefix.`);
    }
    return {
      repo: index.repo,
      ...(index.commit ? { commit: index.commit } : {}),
      generatedAt: index.generatedAt,
      files: index.files.length,
      references: index.files.reduce((n, f) => n + f.references.length, 0),
      stale,
    };
  });
  const staleRepos = new Set(indexed.filter((i) => i.stale).map((i) => i.repo));

  const usable = inputs.filter((i) => SEVERITY_RANK[i.severity] <= minRank);
  const unmatchable = usable.filter((i) => !i.method || !i.pathPattern.startsWith("/"));
  if (unmatchable.length > 0) {
    warnings.push(
      `${unmatchable.length} finding${unmatchable.length === 1 ? " has" : "s have"} no method or path (the cloud gate returns endpoint ids), so repository impact was not computed for ${unmatchable.length === 1 ? "it" : "them"}.`,
    );
  }

  const endpoints: EndpointImpact[] = [];
  for (const input of usable) {
    if (!input.method || !input.pathPattern.startsWith("/")) continue;

    const repos: RepoImpact[] = [];
    for (const graph of graphs) {
      const hits = hitsForRepo(graph, input, maxDepth, basePrefixes);
      if (hits.length === 0) continue;

      hits.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
      const kept = hits.slice(0, maxHits);
      const maxScore = kept[0]!.score;
      repos.push({
        repo: graph.index.repo,
        ...(graph.index.commit ? { commit: graph.index.commit } : {}),
        generatedAt: graph.index.generatedAt,
        stale: staleRepos.has(graph.index.repo),
        hits: kept,
        truncated: hits.length - kept.length,
        filesAffected: hits.length,
        maxScore,
        band: bandFor(maxScore),
      });
    }
    repos.sort((a, b) => b.maxScore - a.maxScore || a.repo.localeCompare(b.repo));
    endpoints.push({ method: input.method, pathPattern: input.pathPattern, target: input.target, severity: input.severity, changes: input.changes, repos });
  }

  endpoints.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (b.repos[0]?.maxScore ?? -1) - (a.repos[0]?.maxScore ?? -1) ||
      `${a.method} ${a.pathPattern}`.localeCompare(`${b.method} ${b.pathPattern}`),
  );

  const affectedRepos = new Set<string>();
  let filesAffected = 0;
  let highConfidence = 0;
  for (const endpoint of endpoints) {
    for (const repo of endpoint.repos) {
      affectedRepos.add(repo.repo);
      filesAffected += repo.filesAffected;
      highConfidence += repo.hits.filter((h) => h.band === "high").length;
    }
  }

  return {
    endpoints,
    indexed,
    summary: {
      repositories: indexes.length,
      repositoriesAffected: affectedRepos.size,
      filesAffected,
      highConfidenceFiles: highConfidence,
      endpointsWithoutConsumers: endpoints.filter((e) => e.repos.length === 0).length,
    },
    warnings,
  };
}

function hitsForRepo(graph: RepoGraph, input: ImpactInput, maxDepth: number, basePrefixes: readonly string[]): ConsumerHit[] {
  const hits = new Map<string, ConsumerHit>();

  const directFiles: { file: FileEntry; match: DirectMatch }[] = [];
  for (const file of graph.index.files) {
    const match = bestDirectMatch(file, input, basePrefixes);
    if (match) directFiles.push({ file, match });
  }

  for (const { file, match } of directFiles) {
    const evidence = fieldEvidence(file, input.changes, input.target);
    const { score, reasons } = scoreHit(match, 0, evidence, input);
    hits.set(file.path, {
      file: file.path,
      line: match.ref.line,
      via: "direct",
      chain: [],
      reference: { method: match.ref.method, pathTemplate: match.ref.pathTemplate, kind: match.ref.kind, file: file.path, line: match.ref.line },
      pathMatch: match.pathMatch,
      fields: evidence,
      score,
      band: bandFor(score),
      reasons,
    });
  }

  // Walk the reverse import graph outwards from every direct file. Breadth
  // first, so each file is reported along its shortest chain. An edge is only
  // followed when the importer takes a name that actually carries the endpoint
  // (a component importing `formatPrice` from an API client is not a consumer
  // of the user endpoint that client also happens to call).
  interface Frontier {
    path: string;
    chain: string[];
    symbols: Set<string> | "all";
  }
  for (const { file: origin, match } of directFiles) {
    let frontier: Frontier[] = [{ path: origin.path, chain: [origin.path], symbols: carryingSymbols(origin, input, basePrefixes) }];
    const visited = new Set<string>([origin.path]);

    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
      const nextFrontier: Frontier[] = [];
      for (const node of frontier) {
        for (const edge of graph.importers.get(node.path) ?? []) {
          const importer = edge.file;
          if (visited.has(importer)) continue;
          if (!followsEdge(node.symbols, edge.names)) continue;
          visited.add(importer);
          const chain = [importer, ...node.chain];

          let carried: Set<string> | "all" = "all";
          if (edge.transparent) {
            carried =
              node.symbols === "all" || !edge.names || edge.names.includes("*")
                ? node.symbols
                : new Set(edge.names.filter((n) => node.symbols !== "all" && node.symbols.has(n)));
          }
          nextFrontier.push({ path: importer, chain, symbols: carried });

          const entry = graph.byPath.get(importer);
          if (!entry) continue;
          const existing = hits.get(importer);
          const evidence = fieldEvidence(entry, input.changes, input.target);
          const { score, reasons } = scoreHit(match, depth, evidence, input);
          if (existing && existing.score >= score) continue;
          // A file that is itself a direct caller keeps its own, stronger, hit.
          if (existing && existing.via === "direct") continue;

          if (edge.names && !edge.names.includes("*") && !edge.transparent) {
            reasons.push(`imports ${edge.names.map((n) => `\`${n}\``).join(", ")} from ${node.path.split("/").pop()}`);
          }

          hits.set(importer, {
            file: importer,
            line: 0,
            via: "indirect",
            chain: chain.slice(1),
            reference: { method: match.ref.method, pathTemplate: match.ref.pathTemplate, kind: match.ref.kind, file: origin.path, line: match.ref.line },
            pathMatch: match.pathMatch,
            fields: evidence,
            score,
            band: bandFor(score),
            reasons,
          });
        }
      }
      frontier = nextFrontier;
    }
  }

  return [...hits.values()];
}
