import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConsumerIndex, computeImpact, inferSchema } from "@schema-watch/core";
import type { ContractEntry } from "../export.js";
import { compareContracts } from "./compare.js";
import { COMMENT_MARKER, renderConsoleReport, renderMarkdownReport } from "./format.js";
import { renderImpactConsole, renderImpactMarkdown } from "./impact.js";

const NOW = new Date("2026-12-10T00:00:00.000Z");

const entry = (body: unknown): ContractEntry => ({
  method: "GET",
  pathPattern: "/api/users/:id",
  target: "response",
  statusCode: 200,
  schema: inferSchema(body as never),
});

function scenario() {
  const web = buildConsumerIndex(
    "web-app",
    [
      { path: "src/api/users.ts", source: `export const getUser = (id) => fetch(\`/api/users/\${id}\`);` },
      { path: "src/ui/Card.tsx", source: `import { getUser } from "../api/users";\nexport const Card = () => getUser(1).then((u) => u.userId);` },
    ],
    { generatedAt: "2026-12-08T00:00:00.000Z", commit: "abcdef1234567890" },
  );
  const mobile = buildConsumerIndex(
    "mobile-app",
    [{ path: "lib/users.dart", source: `final r = await http.get(Uri.parse('https://x.example/api/users/$id'));` }],
    { generatedAt: "2026-10-01T00:00:00.000Z" },
  );
  const result = compareContracts([entry({ userId: "a1", name: "Ada" })], [entry({ userId: 7, name: "Ada" })]);
  result.impact = computeImpact(result.findings, [web, mobile], { now: NOW });
  return result;
}

test("console report lists each affected repository with its strongest files", () => {
  const text = renderConsoleReport(scenario());
  assert.match(text, /Cross-repository impact: 2 of 2 indexed repositories affected, 3 files, 1 with high confidence/);
  assert.match(text, /web-app: 2 files, high confidence/);
  assert.match(text, /src\/ui\/Card\.tsx {2}\(via users\.ts; reads `userId`\)/);
  assert.match(text, /mobile-app: 1 file/);
  assert.match(text, /web-app @ abcdef1/);
  assert.doesNotMatch(text, /undefined|NaN/);
});

test("stale indexes are labelled and explained", () => {
  const text = renderImpactConsole(scenario().impact!, NOW);
  assert.match(text, /mobile-app: .*index is stale/);
  assert.match(text, /warning: The index for "mobile-app" is 70 days old/);
});

test("markdown report has a table, collapsible reasons and the evidence caveat", () => {
  const md = renderImpactMarkdown(scenario().impact!, NOW);
  assert.match(md, /### 🌐 Cross-repository impact/);
  assert.match(md, /\| Repository \| Files \| Confidence \| Strongest evidence \|/);
  assert.match(md, /\| web-app \| 2 \| 🔴 high/);
  assert.match(md, /<details><summary>web-app: 2 files<\/summary>/);
  assert.match(md, /mentions changed field `userId`/);
  assert.match(md, /static analysis of route strings and imports/);
});

test("the PR comment keeps its marker and includes impact before the footer", () => {
  const md = renderMarkdownReport(scenario());
  assert.ok(md.startsWith(COMMENT_MARKER));
  assert.ok(md.indexOf("Cross-repository impact") < md.indexOf("Shape-only diff"));
});

test("a report without indexes is unchanged", () => {
  const result = compareContracts([entry({ userId: "a1" })], [entry({ userId: 7 })]);
  assert.ok(!renderMarkdownReport(result).includes("Cross-repository impact"));
  assert.ok(!renderConsoleReport(result).includes("Cross-repository impact"));
});

test("an endpoint with no consumers says so instead of printing an empty table", () => {
  const index = buildConsumerIndex("web", [{ path: "a.ts", source: `fetch("/api/other")` }], { generatedAt: "2026-12-08T00:00:00.000Z" });
  const result = compareContracts([entry({ userId: "a1" })], [entry({ userId: 7 })]);
  result.impact = computeImpact(result.findings, [index], { now: NOW });
  const md = renderImpactMarkdown(result.impact, NOW);
  assert.match(md, /No known consumers across 1 indexed repository/);
  assert.match(md, /No references found in the indexed repositories/);
  assert.doesNotMatch(md, /\| Repository \|/);
});

test("repository names with pipes cannot break the table", () => {
  const index = buildConsumerIndex("a|b", [{ path: "a.ts", source: `fetch("/api/users/" + id)` }], { generatedAt: "2026-12-08T00:00:00.000Z" });
  const result = compareContracts([entry({ userId: "a1" })], [entry({ userId: 7 })]);
  result.impact = computeImpact(result.findings, [index], { now: NOW });
  assert.match(renderImpactMarkdown(result.impact, NOW), /\| a\\\|b \|/);
});
