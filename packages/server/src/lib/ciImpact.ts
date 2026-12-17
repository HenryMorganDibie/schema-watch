import { computeImpact, type ImpactReport } from "@schema-watch/core";
import type { CiBreakingChange } from "./ciFindings.js";
import { readStoredIndexes, type ConsumerStore } from "./consumers.js";

export interface CloudImpact {
  impact?: ImpactReport;
}

/**
 * Impact of this check's breaking changes on every repository the team has
 * registered. Returns nothing when there is nothing to report or the plan does
 * not include the feature, and never throws: the contract verdict is the
 * product, and a problem with a stored index must not stop it being delivered.
 */
export async function cloudImpact(
  teamId: string,
  breaking: CiBreakingChange[],
  deps: { store: ConsumerStore; planIncludesImpact: (teamId: string) => Promise<boolean>; now?: Date; log?: (message: string) => void },
): Promise<CloudImpact> {
  if (breaking.length === 0) return {};
  try {
    if (!(await deps.planIncludesImpact(teamId))) return {};

    const { indexes, skipped } = readStoredIndexes(await deps.store.loadAll(teamId));
    if (indexes.length === 0 && skipped.length === 0) return {};

    const report = computeImpact(
      breaking.map((b) => ({ method: b.method, pathPattern: b.pathPattern, target: b.target, severity: "BREAKING" as const, changes: b.changes })),
      indexes,
      { ...(deps.now ? { now: deps.now } : {}) },
    );
    for (const name of skipped) {
      report.warnings.push(`The stored index for "${name}" could not be read and was skipped. Upload it again with \`schema-watch index --upload\`.`);
    }
    return { impact: report };
  } catch (err) {
    deps.log?.(`cross-repository impact failed: ${(err as Error).message}`);
    return {};
  }
}
