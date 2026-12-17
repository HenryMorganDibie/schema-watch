import { parseConsumerIndex, type ConsumerIndex } from "@schema-watch/core";

/** Upper bound for an uploaded index. A large monorepo's index is a few MB; this leaves room without inviting abuse. */
export const MAX_INDEX_BYTES = 16 * 1024 * 1024;
export const MAX_INDEX_FILES = 50_000;

/** Repository names are path segments in URLs, so keep them to a safe alphabet. */
export const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface RepoSummary {
  name: string;
  commit: string | null;
  generatedAt: string;
  uploadedAt: string;
  files: number;
  references: number;
}

/**
 * Where indexes live. The Prisma implementation is in `consumersStore.ts`; the
 * tests use an in-memory one, so the rules below are exercised without a
 * database.
 */
export interface ConsumerStore {
  list(teamId: string): Promise<RepoSummary[]>;
  exists(teamId: string, name: string): Promise<boolean>;
  /** Creates the repository if needed and replaces its stored index. */
  save(teamId: string, name: string, index: ConsumerIndex): Promise<void>;
  remove(teamId: string, name: string): Promise<boolean>;
  /** Raw stored indexes, parsed defensively by the caller. */
  loadAll(teamId: string): Promise<{ name: string; data: unknown }[]>;
}

export class IndexRejected extends Error {}

/** Validates an uploaded body and pins the repository name to the URL's, so a team cannot register two repositories under one name. */
export function acceptIndex(name: string, body: unknown): ConsumerIndex {
  if (!REPO_NAME.test(name)) throw new IndexRejected("repository names may use letters, digits, '.', '_' and '-', up to 100 characters");
  let parsed: ConsumerIndex;
  try {
    parsed = parseConsumerIndex(body);
  } catch (err) {
    throw new IndexRejected((err as Error).message);
  }
  if (parsed.files.length > MAX_INDEX_FILES) {
    throw new IndexRejected(`the index lists ${parsed.files.length} files; the limit is ${MAX_INDEX_FILES}. Index a narrower directory.`);
  }
  return { ...parsed, repo: name };
}

export function summarize(index: ConsumerIndex): { files: number; references: number } {
  return {
    files: index.files.length,
    references: index.files.reduce((n, f) => n + f.references.length, 0),
  };
}

/** Stored indexes that still parse. A row that no longer does is reported, not fatal: one bad repository must not hide the rest. */
export function readStoredIndexes(rows: { name: string; data: unknown }[]): { indexes: ConsumerIndex[]; skipped: string[] } {
  const indexes: ConsumerIndex[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    try {
      indexes.push({ ...parseConsumerIndex(row.data), repo: row.name });
    } catch {
      skipped.push(row.name);
    }
  }
  return { indexes, skipped };
}
