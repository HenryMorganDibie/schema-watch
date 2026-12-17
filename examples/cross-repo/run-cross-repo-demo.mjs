import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Cross-repository impact, end to end, with no server, account or network.
 *
 * A backend ships a contract change. Three other repositories (a React web
 * app, a Dart mobile app and a Vue admin portal) consume it. This script
 * indexes each repository, runs `schema-watch check --index` against the
 * backend's baseline, prints the report, and then asserts on what it found.
 * It exits non-zero if the report is wrong, so it doubles as an acceptance test.
 *
 *   npm run build --workspace packages/core && npm run build --workspace packages/agent
 *   node examples/cross-repo/run-cross-repo-demo.mjs
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const cli = path.join(repoRoot, "packages", "agent", "dist", "main.js");
const coreEntry = path.join(repoRoot, "packages", "core", "dist", "index.js");

if (!existsSync(cli) || !existsSync(coreEntry)) {
  console.error("Core and agent are not built. Run:\n\n  npm run build --workspace packages/core && npm run build --workspace packages/agent\n");
  process.exit(1);
}

const { inferSchema } = await import(coreEntry);
const work = mkdtempSync(path.join(tmpdir(), "schema-watch-cross-repo-"));

// ---------------------------------------------------------------------------
// The backend's contract, before and after the change
// ---------------------------------------------------------------------------

const entry = (method, pathPattern, target, body) => ({ method, pathPattern, target, statusCode: 200, schema: inferSchema(body) });

const baseline = [
  entry("GET", "/api/users/:id", "response", { userId: "u_1", displayName: "Ada", profile: { avatarUrl: "https://cdn.example/a.png" } }),
  entry("GET", "/api/orders/:id", "response", { id: "o_9", total: 19.99 }),
  entry("PUT", "/api/users/:id", "request", { name: "Ada", email: "ada@example.com" }),
  entry("GET", "/api/reports/:id", "response", { id: 1, title: "Q3", rows: [{ a: 1 }] }),
];
const current = [
  entry("GET", "/api/users/:id", "response", { userId: 1, displayName: "Ada", profile: {} }), // userId string -> number, avatarUrl removed
  entry("GET", "/api/orders/:id", "response", { id: "o_9", total: "19.99" }), // total number -> string
  entry("PUT", "/api/users/:id", "request", { name: "Ada", email: "ada@example.com", tenantId: "t_1" }), // new required field
  entry("GET", "/api/reports/:id", "response", { id: 1, title: "Q3" }), // rows removed; nobody consumes this
];
writeFileSync(path.join(work, "baseline.json"), JSON.stringify(baseline));
writeFileSync(path.join(work, "contract.json"), JSON.stringify(current));

// ---------------------------------------------------------------------------
// Run the real CLI
// ---------------------------------------------------------------------------

const run = (args, options = {}) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: "utf-8", cwd: work, env: { ...process.env, DO_NOT_TRACK: "1" }, ...options });

const repos = ["web-app", "mobile-app", "admin-portal"];
console.log("1. Index each consuming repository\n");
for (const name of repos) {
  const result = run(["index", path.join(here, "repos", name), "--out", path.join(work, `${name}.consumers.json`)]);
  process.stdout.write(result.stdout);
  if (result.status !== 0) {
    console.error(result.stderr);
    process.exit(1);
  }
  console.log("");
}

console.log("2. Check the backend change against the baseline, with every index\n");
const checkArgs = [
  "check",
  "--contract", path.join(work, "contract.json"),
  "--baseline", path.join(work, "baseline.json"),
  "--impact-json", path.join(work, "impact.json"),
  ...repos.flatMap((name) => ["--index", path.join(work, `${name}.consumers.json`)]),
];
const check = run(checkArgs);
process.stdout.write(check.stdout);
process.stdout.write(check.stderr);

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

const failures = [];
let passed = 0;
const expect = (label, condition) => {
  if (condition) passed++;
  else failures.push(label);
};

const out = check.stdout;
const impact = JSON.parse(readFileSync(path.join(work, "impact.json"), "utf-8"));
const endpoint = (method, pattern, target) => impact.endpoints.find((e) => e.method === method && e.pathPattern === pattern && e.target === target);
const repoOf = (e, name) => e?.repos.find((r) => r.repo === name);
const hitFiles = (e, name) => (repoOf(e, name)?.hits ?? []).map((h) => h.file);

const user = endpoint("GET", "/api/users/:id", "response");
const order = endpoint("GET", "/api/orders/:id", "response");
const save = endpoint("PUT", "/api/users/:id", "request");
const report = endpoint("GET", "/api/reports/:id", "response");

expect("the check fails the build on a breaking change", check.status === 1);
expect("all three indexes were used", impact.indexed.length === 3);

// Response change: found through an alias, a hook and a base URL.
expect("web-app: the component reaches the endpoint through hook and api client", hitFiles(user, "web-app").includes("src/components/UserCard.tsx"));
expect("web-app: the axios baseURL client still matches /users/:id", hitFiles(user, "web-app").includes("src/api/users.ts"));
// Two import hops and a base-URL match lower confidence, correctly: this stays "medium" while the mobile app's direct read is "high".
expect(
  "web-app: the component reading both changed fields ranks first",
  repoOf(user, "web-app")?.hits[0]?.file === "src/components/UserCard.tsx" &&
    repoOf(user, "web-app").hits[0].fields.filter((f) => f.status === "mentioned").length === 2,
);
expect("web-app: ranks below the mobile app's direct read of userId", repoOf(user, "web-app").maxScore < repoOf(user, "mobile-app").maxScore);
expect("web-app: navigation links and test mocks are not consumers", !hitFiles(user, "web-app").some((f) => f.includes("Breadcrumb") || f.includes(".test.")));
expect("web-app: an unrelated page is not listed", !hitFiles(user, "web-app").includes("src/pages/Billing.tsx"));
expect(
  "web-app: a file importing only an unrelated export of the API module is not listed",
  !hitFiles(user, "web-app").includes("src/components/UserName.tsx"),
);
expect("mobile-app: the Dart service is found", hitFiles(user, "mobile-app").includes("lib/services/user_service.dart"));
expect("mobile-app: the order service does not appear for the users endpoint", !hitFiles(user, "mobile-app").includes("lib/services/order_service.dart"));
expect("admin-portal: a PUT does not count as a consumer of a GET change", !repoOf(user, "admin-portal"));

// Second endpoint, different field.
expect("orders: `total` is not discounted as a common word", repoOf(order, "mobile-app")?.hits[0]?.fields[0]?.status === "mentioned");
expect("orders: web and mobile both consume it", hitFiles(order, "web-app").includes("src/components/OrderBadge.tsx") && hitFiles(order, "mobile-app").includes("lib/services/order_service.dart"));

// Request change: the file that does NOT send tenantId is the risky one.
const adminHits = repoOf(save, "admin-portal")?.hits ?? [];
const edit = adminHits.find((h) => h.file === "src/views/UserEdit.vue");
const roles = adminHits.find((h) => h.file === "src/views/UserRoles.vue");
expect("admin-portal: both Vue views call PUT /users/:id", !!edit && !!roles);
expect("admin-portal: the view that never sends tenantId outranks the one that does", !!edit && !!roles && edit.score > roles.score);
expect("admin-portal: the view that sends tenantId says so", !!roles && roles.reasons.some((r) => r.includes("already mentions `tenantId`")));
expect("admin-portal: the reason says there is no sign it sends tenantId", !!edit && edit.reasons.some((r) => r.includes("no sign it sends the new required field `tenantId`")));
expect("web-app is not listed for the request change", !repoOf(save, "web-app"));

// Absence is reported, not hidden.
expect("an endpoint with no consumers is reported as such", report && report.repos.length === 0);
expect("the report says so in plain words", /no references found in 3 indexed repositories/.test(out));
expect("the summary counts repositories and files", /3 of 3 indexed repositories affected/.test(out));

console.log("\n3. Assertions\n");
if (failures.length > 0) {
  for (const f of failures) console.error(`  FAIL  ${f}`);
  console.error(`\n${failures.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`  ${passed} checks passed`);
