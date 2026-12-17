import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBreakingChanges } from "./ciFindings.js";

const change = (severity: "BREAKING" | "WARNING") => ({ severity, changes: [], affectedFiles: ["a.ts"] });

test("breaking results carry the method, path and target of their own entry", () => {
  const out = buildBreakingChanges(
    [
      { method: "GET", pathPattern: "/api/users/:id", target: "response" },
      { method: "PUT", pathPattern: "/api/users/:id", target: "request" },
      { method: "GET", pathPattern: "/api/orders", target: "response" },
    ],
    [
      { endpointId: "e1", change: change("BREAKING") },
      { endpointId: "e2", change: change("BREAKING") },
      { endpointId: "e3", change: null },
    ],
  );
  assert.deepEqual(out.map((b) => [b.endpointId, b.method, b.pathPattern, b.target]), [
    ["e1", "GET", "/api/users/:id", "response"],
    ["e2", "PUT", "/api/users/:id", "request"],
  ]);
});

test("non-breaking changes and missing entries are not reported", () => {
  const out = buildBreakingChanges(
    [{ method: "GET", pathPattern: "/a", target: "response" }],
    [
      { endpointId: "w", change: change("WARNING") },
      { endpointId: "orphan", change: change("BREAKING") },
    ],
  );
  assert.equal(out.length, 0);
});
