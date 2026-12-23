import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The one-minute version of cross-repository impact: a backend renames one
 * response field, and Schema-Watch names the consumer files that read it.
 *
 * SCENARIO, NOT A CUSTOMER: the three "repositories" are fixtures in
 * examples/cross-repo/repos. They are indexed in place, so every index
 * reports the commit of this repository. A real run indexes your own repos.
 *
 * Two things to know when you read the output:
 *  - A rename is reported as one field removed and one field added. Schema-Watch
 *    does not label it a rename.
 *  - web-app scores "medium" because two of its three files call the endpoint
 *    without reading the changed field. That is the score working as intended.
 *
 *   npm run demo:rename
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const cli = path.join(repoRoot, "packages", "agent", "dist", "main.js");
const coreEntry = path.join(repoRoot, "packages", "core", "dist", "index.js");
if (!existsSync(cli) || !existsSync(coreEntry)) {
  console.error("Core and agent are not built. Run: npm run build --workspace packages/core && npm run build --workspace packages/agent");
  process.exit(1);
}

const { inferSchema } = await import(coreEntry);
const work = mkdtempSync(path.join(tmpdir(), "schema-watch-rename-"));
const users = (body) => [{ method: "GET", pathPattern: "/api/users/:id", target: "response", statusCode: 200, schema: inferSchema(body) }];
writeFileSync(path.join(work, "baseline.json"), JSON.stringify(users({ userId: "u_1", displayName: "Ada" })));
writeFileSync(path.join(work, "contract.json"), JSON.stringify(users({ user_id: "u_1", displayName: "Ada" })));

const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf-8", cwd: work, env: { ...process.env, DO_NOT_TRACK: "1" } });
const repos = ["web-app", "mobile-app", "admin-portal"];
console.log("Scenario: GET /api/users/:id renames userId to user_id. Fixture repositories, not customers.\n");
for (const name of repos) {
  const r = run(["index", path.join(here, "repos", name), "--out", path.join(work, `${name}.json`)]);
  if (r.status !== 0) { console.error(r.stderr); process.exit(1); }
  console.log(`$ schema-watch index repos/${name}`);
}
console.log("");
const check = run([
  "check", "--contract", path.join(work, "contract.json"), "--baseline", path.join(work, "baseline.json"),
  "--impact-json", path.join(work, "impact.json"),
  ...repos.flatMap((name) => ["--index", path.join(work, `${name}.json`)]),
]);
process.stdout.write(check.stdout + check.stderr);

const out = check.stdout;
const checks = [
  ["the check fails on a breaking change", check.status === 1],
  ["a rename is reported as removed plus added", /userId was removed/.test(out) && /user_id was added/.test(out)],
  ["2 of 3 repositories are affected", /2 of 3 indexed repositories affected/.test(out)],
  ["the Dart mobile service is found with high confidence", /mobile-app: 1 file, high confidence/.test(out) && /user_service\.dart:8/.test(out)],
  ["the web app is found with medium confidence", /web-app: 3 files, medium confidence/.test(out)],
  ["the admin portal is left out", !/admin-portal:/.test(out.split("Indexes used")[0])],
];
const failed = checks.filter(([, ok]) => !ok);
console.log("\nAssertions\n");
for (const [label, ok] of checks) console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}`);
if (failed.length) process.exit(1);
