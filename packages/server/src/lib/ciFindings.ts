import type { BodyTarget, ChangeSeverity, SchemaChange } from "@schema-watch/core";

export interface CiEntryRef {
  method: string;
  pathPattern: string;
  target: BodyTarget;
}

export interface CiResultRef {
  endpointId: string;
  change: { severity: ChangeSeverity; changes: SchemaChange[]; affectedFiles: string[] } | null;
}

export interface CiBreakingChange {
  endpointId: string;
  /** Added so a client can match the change to its consumers; older clients ignore them. */
  method: string;
  pathPattern: string;
  target: BodyTarget;
  changes: SchemaChange[];
  affectedFiles: string[];
}

/**
 * `results[i]` is the outcome of `entries[i]`. Pairing them here keeps the
 * method, path and target next to the endpoint id, which is what lets a CLI
 * run cross-repository impact on a Cloud-gate finding.
 */
export function buildBreakingChanges(entries: CiEntryRef[], results: CiResultRef[]): CiBreakingChange[] {
  const out: CiBreakingChange[] = [];
  results.forEach((result, i) => {
    const entry = entries[i];
    if (!entry || result.change?.severity !== "BREAKING") return;
    out.push({
      endpointId: result.endpointId,
      method: entry.method,
      pathPattern: entry.pathPattern,
      target: entry.target,
      changes: result.change.changes,
      affectedFiles: result.change.affectedFiles,
    });
  });
  return out;
}
