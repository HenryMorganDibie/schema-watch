import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConsumerIndex, computeImpact } from "@schema-watch/core";
import { cloudBodyToResult } from "./cloudResult.js";

const change = { kind: "type-changed" as const, path: "userId", severity: "BREAKING" as const, before: "string", after: "number" };

test("a finding from a current server keeps its method, path and target, so impact can be computed on it", () => {
  const result = cloudBodyToResult({
    pass: false,
    breakingChanges: [{ endpointId: "e1", method: "PUT", pathPattern: "/api/users/:id", target: "request", changes: [change], affectedFiles: ["a.ts"] }],
  });
  const f = result.findings[0]!;
  assert.deepEqual([f.method, f.pathPattern, f.target], ["PUT", "/api/users/:id", "request"]);

  const index = buildConsumerIndex("web", [{ path: "src/a.ts", source: `fetch("/api/users/" + id, { method: "PUT" })` }]);
  const report = computeImpact(result.findings, [index]);
  assert.equal(report.endpoints[0]!.repos[0]!.hits.length, 1);
});

test("a finding from an older server still gates, with the endpoint id as its path", () => {
  const result = cloudBodyToResult({ pass: false, breakingChanges: [{ endpointId: "ep_123", changes: [change], affectedFiles: [] }] });
  assert.equal(result.pass, false);
  assert.deepEqual([result.findings[0]!.method, result.findings[0]!.pathPattern, result.findings[0]!.target], ["", "ep_123", "response"]);
});

test("impact computed by Cloud is carried through, and absent when the server sent none", () => {
  const impact = computeImpact([], []);
  assert.equal(cloudBodyToResult({ pass: true, breakingChanges: [], impact }).impact, impact);
  assert.equal("impact" in cloudBodyToResult({ pass: true, breakingChanges: [] }), false);
});
