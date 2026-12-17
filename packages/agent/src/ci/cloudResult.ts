import type { BodyTarget, ImpactReport, SchemaChange } from "@schema-watch/core";
import type { ComparisonResult } from "./compare.js";

/** What the Cloud gate (`POST /api/ci/check`) answers with. */
export interface CloudGateBody {
  pass: boolean;
  breakingChanges: {
    endpointId: string;
    /** Present on servers that return the endpoint's identity; absent on older ones. */
    method?: string;
    pathPattern?: string;
    target?: BodyTarget;
    changes: SchemaChange[];
    affectedFiles: string[];
  }[];
  /** Present when the team's plan includes cross-repository impact and it has registered repositories. */
  impact?: ImpactReport;
}

/**
 * Turns the Cloud answer into the same shape a local comparison produces, so
 * the reports, SARIF and PR comment need no second code path. A finding from
 * an older server carries only an endpoint id; it still gates, but impact
 * cannot be computed for it.
 */
export function cloudBodyToResult(body: CloudGateBody): ComparisonResult {
  return {
    pass: body.pass,
    newEndpoints: [],
    findings: body.breakingChanges.map((b) => ({
      method: b.method ?? "",
      pathPattern: b.pathPattern ?? b.endpointId,
      target: b.target ?? ("response" as const),
      severity: "BREAKING" as const,
      changes: b.changes,
      affectedFiles: b.affectedFiles,
    })),
    ...(body.impact ? { impact: body.impact } : {}),
  };
}
