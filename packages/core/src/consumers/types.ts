import type { BodyTarget, ChangeSeverity, SchemaChange } from "../types.js";

/** How strongly a string in the source suggests the file consumes an endpoint. */
export type ReferenceKind =
  /** The path is the first argument of an HTTP call (`fetch`, `axios.get`, `@GET`, ...). */
  | "call"
  /** An API-prefixed path in a constant, query key or similar, with no visible call. */
  | "literal";

export interface EndpointReference {
  /** Upper-case verb, or null when the source does not say (a bare path constant). */
  method: string | null;
  /** Normalized path, interpolations written as `:param`, e.g. `/api/users/:param`. */
  pathTemplate: string;
  kind: ReferenceKind;
  line: number;
  /**
   * Names the enclosing top-level declaration is exported under (`getUser`,
   * `default`). Absent when it cannot be established, which makes the import
   * graph treat the whole file as the consumer, as it did before symbols.
   */
  symbols?: string[];
}

export interface FileEntry {
  /** Repository-relative, forward slashes. */
  path: string;
  references: EndpointReference[];
  /** Property names the file mentions. Weak evidence: see `FieldEvidence`. */
  fields: string[];
  /** Repository-relative module paths this file imports, extension not resolved. */
  imports: string[];
  /**
   * For a module in `imports` that this file takes specific names from: those
   * names (`default` for a default import). A module absent here is imported
   * as a whole (namespace import, `require`, side effect, or not analysed).
   */
  importNames?: Record<string, string[]>;
  /** Modules this file re-exports from. Barrel files pass symbols straight through. */
  reexports?: string[];
}

/**
 * What `schema-watch index` writes for one repository. It contains file paths,
 * route strings and property names, never source code, so it is safe to attach
 * to a CI run or share with the backend team.
 */
export interface ConsumerIndex {
  version: 1;
  repo: string;
  commit?: string;
  generatedAt: string;
  apiPrefixes: string[];
  files: FileEntry[];
}

// ---------------------------------------------------------------------------
// Impact report
// ---------------------------------------------------------------------------

export type ConfidenceBand = "high" | "medium" | "low";

/** Whether a changed field appears in the consuming file. */
export type FieldStatus =
  /** The exact property name is mentioned. */
  | "mentioned"
  /** Mentioned, but the name (`id`, `name`, `data`) is too common to mean much. */
  | "common-name"
  /** Never mentioned in this file. */
  | "not-found";

export interface FieldEvidence {
  /** Changed field path from the diff, e.g. `user.roles[].id`. */
  path: string;
  name: string;
  status: FieldStatus;
  /**
   * How to read `status`. For most changes a consumer that mentions the field
   * is the one affected (`present-means-affected`). A newly required request
   * field is the opposite: a consumer that never mentions it is not sending it
   * and will start failing (`absent-means-affected`).
   */
  role: "present-means-affected" | "absent-means-affected";
}

export interface ConsumerHit {
  file: string;
  /** Line of the reference in this file; 0 for an indirect hit, where the call site is in `reference.file`. */
  line: number;
  via: "direct" | "indirect";
  /** For an indirect hit: the files from this one down to the file that makes the call, e.g. `[hook, api client]`. */
  chain: string[];
  /** The call site that connects this hit to the endpoint. */
  reference: { method: string | null; pathTemplate: string; kind: ReferenceKind; file: string; line: number };
  pathMatch: "exact" | "wildcard" | "suffix";
  fields: FieldEvidence[];
  score: number;
  band: ConfidenceBand;
  /** Plain-language reasons behind the score, for the report. */
  reasons: string[];
}

export interface RepoImpact {
  repo: string;
  commit?: string;
  generatedAt: string;
  stale: boolean;
  hits: ConsumerHit[];
  /** Hits dropped to keep the report readable. */
  truncated: number;
  filesAffected: number;
  maxScore: number;
  band: ConfidenceBand;
}

export interface EndpointImpact {
  method: string;
  pathPattern: string;
  target: BodyTarget;
  severity: ChangeSeverity;
  changes: SchemaChange[];
  repos: RepoImpact[];
}

export interface IndexedRepoSummary {
  repo: string;
  commit?: string;
  generatedAt: string;
  files: number;
  references: number;
  stale: boolean;
}

export interface ImpactReport {
  endpoints: EndpointImpact[];
  indexed: IndexedRepoSummary[];
  summary: {
    repositories: number;
    repositoriesAffected: number;
    filesAffected: number;
    highConfidenceFiles: number;
    /** Changed endpoints for which no indexed repository references them. */
    endpointsWithoutConsumers: number;
  };
  warnings: string[];
}
