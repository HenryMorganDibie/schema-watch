import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildConsumerIndex,
  computeImpact,
  extractFileEntry,
  matchEndpointPath,
  normalizePathLiteral,
  parseConsumerIndex,
  resolveAliasSpecifier,
  resolveModuleFile,
  resolveRelativeSpecifier,
  type ConsumerIndex,
  type ImpactInput,
} from "./index.js";

const ref = (source: string, path = "src/x.ts") => extractFileEntry(path, source).references;

// ---------------------------------------------------------------------------
// Path matching
// ---------------------------------------------------------------------------

test("matches identical routes and treats :param as the contract's :id", () => {
  assert.equal(matchEndpointPath("/api/users/:param", "/api/users/:id"), "exact");
  assert.equal(matchEndpointPath("/api/users/42", "/api/users/:id"), "exact");
  assert.equal(matchEndpointPath("/api/users", "/api/users/:id"), null);
});

test("a fixed word cannot be a contract id, but an interpolated value might be a fixed word", () => {
  assert.equal(matchEndpointPath("/api/users/me", "/api/users/:id"), null);
  assert.equal(matchEndpointPath("/api/users/:param", "/api/users/me"), "wildcard");
});

test("a base-URL prefix on either side still matches, marked as a suffix match", () => {
  assert.equal(matchEndpointPath("/users/:param", "/api/v2/users/:id"), "suffix");
  assert.equal(matchEndpointPath("/api/v2/users/:param", "/users/:id"), "suffix");
});

test("a prefix is only dropped when it really is a base prefix", () => {
  assert.equal(matchEndpointPath("/users/:param", "/admin/users/:id"), null);
});

test("matching needs a shared literal segment, so /:param cannot claim everything", () => {
  assert.equal(matchEndpointPath("/:param", "/:id"), null);
  assert.equal(matchEndpointPath("/api/:param", "/api/:id"), null);
});

test("route words compare case-insensitively", () => {
  assert.equal(matchEndpointPath("/API/Users/:param", "/api/users/:id"), "exact");
});

// ---------------------------------------------------------------------------
// Path literals
// ---------------------------------------------------------------------------

test("normalizes interpolations from every supported language", () => {
  assert.equal(normalizePathLiteral("/api/users/${id}"), "/api/users/:param");
  assert.equal(normalizePathLiteral("/api/users/$id"), "/api/users/:param");
  assert.equal(normalizePathLiteral("/api/users/\\(id)"), "/api/users/:param");
  assert.equal(normalizePathLiteral("/api/users/{id}"), "/api/users/:param");
});

test("drops base URLs, query strings, hashes and trailing slashes", () => {
  assert.equal(normalizePathLiteral("${API_URL}/api/users"), "/api/users");
  assert.equal(normalizePathLiteral("https://api.example.com/v1/users/?page=2#top"), "/v1/users");
  assert.equal(normalizePathLiteral("https://${host}/api/users"), "/api/users");
});

test("rejects assets, bare roots, prose and fully dynamic strings", () => {
  assert.equal(normalizePathLiteral("/images/logo.png"), null);
  assert.equal(normalizePathLiteral("/"), null);
  assert.equal(normalizePathLiteral("Loading / saving"), null);
  assert.equal(normalizePathLiteral("/${a}/${b}"), null);
  assert.equal(normalizePathLiteral("/api/data.json"), "/api/data.json");
});

test("a segment mixing text and an interpolation becomes a parameter", () => {
  assert.equal(normalizePathLiteral("/api/files/${name}.csv"), "/api/files/:param");
});

// ---------------------------------------------------------------------------
// Extraction: calls
// ---------------------------------------------------------------------------

test("fetch defaults to GET and reads the method from its options", () => {
  const refs = ref(`
    fetch("/api/users/" + id);
    fetch(\`/api/orders/\${orderId}\`, { method: "DELETE" });
    fetch("/api/login", { method: 'POST', body });
  `);
  assert.deepEqual(
    refs.map((r) => `${r.method} ${r.pathTemplate}`).sort(),
    ["DELETE /api/orders/:param", "GET /api/users/:param", "POST /api/login"],
  );
});

test("string concatenation is rebuilt as a path with a parameter", () => {
  const refs = ref(`
    fetch("/api/users/" + id);
    fetch("/api/users/" + id + "/orders");
    fetch("/api/search?q=" + query);
  `);
  assert.deepEqual(refs.map((r) => r.pathTemplate).sort(), ["/api/search", "/api/users/:param", "/api/users/:param/orders"]);
});

test("axios and client verbs set the method; generics and optional chaining do not break detection", () => {
  const refs = ref(`
    axios.post("/api/users", body);
    this.http.get<User>(\`/users/\${id}\`);
    client?.put('/api/users/' + id, data);
    api.delete(\`/api/users/\${id}\`);
  `);
  assert.deepEqual(
    refs.map((r) => `${r.method} ${r.pathTemplate}`).sort(),
    ["DELETE /api/users/:param", "GET /users/:param", "POST /api/users", "PUT /api/users/:param"],
  );
  assert.ok(refs.every((r) => r.kind === "call"));
});

test("a base URL variable in front of the path is dropped", () => {
  const refs = ref("fetch(`${API_URL}/api/users/${id}`);");
  assert.equal(refs[0]!.pathTemplate, "/api/users/:param");
});

test("URL wrappers are looked through", () => {
  const refs = ref(`
    const a = await http.get(Uri.parse('https://x.example/api/users/$id'));
    const b = new Request(new URL("/api/orders", base), { method: "POST" });
  `);
  assert.deepEqual(
    refs.map((r) => `${r.method} ${r.pathTemplate}`).sort(),
    ["GET /api/users/:param", "POST /api/orders"],
  );
});

test("server routes and storage lookups are not consumers", () => {
  const refs = ref(`
    app.get("/api/users/:id", handler);
    router.post("/api/users", handler);
    cache.get("/api/users/42");
  `);
  assert.deepEqual(refs, []);
});

test("client-side navigation and links are not consumers", () => {
  const refs = ref(`
    navigate("/users/42");
    router.push(\`/users/\${id}\`);
    <Link to="/users/42">profile</Link>;
  `);
  assert.deepEqual(refs, []);
});

test("an API-prefixed constant or query key counts as a literal reference", () => {
  const refs = ref(`
    const USERS = "/api/users";
    useQuery({ queryKey: ["/api/orders", id] });
  `);
  assert.deepEqual(refs.map((r) => [r.method, r.pathTemplate, r.kind]), [
    [null, "/api/users", "literal"],
    [null, "/api/orders", "literal"],
  ]);
});

test("a single api segment is too thin to be a literal reference", () => {
  assert.deepEqual(ref(`const x = "/api";`), []);
});

test("comments are ignored but strings that look like comments are kept", () => {
  const refs = ref(`
    // fetch("/api/old")
    /* axios.get("/api/older") */
    fetch("/api/real?url=//cdn");
  `);
  assert.deepEqual(refs.map((r) => r.pathTemplate), ["/api/real"]);
});

test("reports the line of each reference", () => {
  const refs = ref(`const a = 1;\n\n\nfetch("/api/users");`);
  assert.equal(refs[0]!.line, 4);
});

test("duplicate references in one file are reported once", () => {
  const refs = ref(`fetch("/api/users"); fetch("/api/users");`);
  assert.equal(refs.length, 1);
});

test("Retrofit annotations carry method and a relative path", () => {
  const refs = ref(
    `interface Api {\n  @GET("users/{id}") suspend fun user(@Path("id") id: String): User\n  @POST("api/orders") suspend fun order(): Order\n}`,
    "app/Api.kt",
  );
  assert.deepEqual(refs.map((r) => `${r.method} ${r.pathTemplate}`).sort(), ["GET /users/:param", "POST /api/orders"]);
});

test("Dart and Swift string interpolation is understood", () => {
  const dart = ref(`final r = await dio.get('https://x.example/api/users/$id');`, "lib/a.dart");
  assert.equal(dart[0]!.pathTemplate, "/api/users/:param");
  const swift = ref(`AF.request("\\(base)/api/users/\\(id)", method: .post)`, "App/Api.swift");
  assert.equal(swift[0]!.method, "POST");
  assert.equal(swift[0]!.pathTemplate, "/api/users/:param");
});

// ---------------------------------------------------------------------------
// Extraction: fields and imports
// ---------------------------------------------------------------------------

test("collects property names from access, destructuring, brackets and interpolations", () => {
  const entry = extractFileEntry(
    "src/UserCard.tsx",
    `
    const { userId, profile: p } = await res.json();
    const email = data.contact.email;
    const legacy = data["legacyId"];
    const label = \`\${user.displayName}\`;
    function Card({ title, subtitle }) { return null; }
    import x from "./module.js";
  `,
  );
  for (const name of ["userId", "profile", "contact", "email", "legacyId", "displayName", "title", "subtitle"]) {
    assert.ok(entry.fields.includes(name), `expected field ${name}`);
  }
  assert.ok(!entry.fields.includes("js"), "file extensions in import strings are not fields");
});

test("collects relative and aliased imports, re-exports, require and dynamic import", () => {
  const entry = extractFileEntry(
    "src/hooks/useUser.ts",
    `
    import { getUser } from "../api/users";
    import { other } from '@/lib/other';
    export * from "./barrel";
    const a = require("../legacy");
    const b = await import("./lazy");
    import React from "react";
  `,
    { aliases: { "@/": "src/" } },
  );
  assert.deepEqual(entry.imports, ["src/api/users", "src/hooks/barrel", "src/hooks/lazy", "src/legacy", "src/lib/other"]);
});

test("module resolution tries extensions, index files and the NodeNext .js convention", () => {
  const files = new Set(["src/a.ts", "src/b/index.tsx", "src/c.ts"]);
  assert.equal(resolveModuleFile("src/a", files), "src/a.ts");
  assert.equal(resolveModuleFile("src/b", files), "src/b/index.tsx");
  assert.equal(resolveModuleFile("src/c.js", files), "src/c.ts");
  assert.equal(resolveModuleFile("src/missing", files), null);
  assert.equal(resolveRelativeSpecifier("src/a/b.ts", "../c"), "src/c");
  assert.equal(resolveRelativeSpecifier("a.ts", "../c"), null);
  assert.equal(resolveAliasSpecifier("@/x/y", { "@/": "src/" }), "src/x/y");
});

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

test("buildConsumerIndex skips unsupported files and is deterministic", () => {
  const index = buildConsumerIndex(
    "web",
    [
      { path: "src/b.ts", source: `fetch("/api/b")` },
      { path: "src/a.ts", source: `fetch("/api/a")` },
      { path: "README.md", source: `fetch("/api/readme")` },
    ],
    { generatedAt: "2026-12-01T00:00:00.000Z", commit: "abc123" },
  );
  assert.deepEqual(index.files.map((f) => f.path), ["src/a.ts", "src/b.ts"]);
  assert.equal(index.commit, "abc123");
  assert.equal(index.version, 1);
});

test("parseConsumerIndex accepts a built index and rejects malformed input with a clear message", () => {
  const index = buildConsumerIndex("web", [{ path: "a.ts", source: `fetch("/api/a")` }]);
  assert.equal(parseConsumerIndex(JSON.parse(JSON.stringify(index))).repo, "web");
  assert.throws(() => parseConsumerIndex(null), /expected a JSON object/);
  assert.throws(() => parseConsumerIndex({ version: 2 }), /unsupported version 2/);
  assert.throws(() => parseConsumerIndex({ version: 1, repo: "x", generatedAt: "nope", files: [] }), /generatedAt/);
  assert.throws(() => parseConsumerIndex({ version: 1, repo: "x", generatedAt: "2026-01-01", files: [{}] }), /malformed/);
});

// ---------------------------------------------------------------------------
// Impact
// ---------------------------------------------------------------------------

const NOW = new Date("2026-12-10T00:00:00.000Z");
const FRESH = "2026-12-08T00:00:00.000Z";

function webRepo(): ConsumerIndex {
  return buildConsumerIndex(
    "web-app",
    [
      { path: "src/api/users.ts", source: `export const getUser = (id) => fetch(\`/api/users/\${id}\`).then((r) => r.json());` },
      {
        path: "src/hooks/useUser.ts",
        source: `import { getUser } from "../api/users";\nexport const useUser = (id) => useQuery(["u", id], () => getUser(id));`,
      },
      {
        path: "src/components/UserCard.tsx",
        source: `import { useUser } from "../hooks/useUser";\nexport function UserCard({ id }) { const user = useUser(id); return user.userId; }`,
      },
      {
        path: "src/components/Unrelated.tsx",
        source: `export function Unrelated() { return null; }`,
      },
    ],
    { generatedAt: FRESH, commit: "web111" },
  );
}

function mobileRepo(): ConsumerIndex {
  return buildConsumerIndex(
    "mobile-app",
    [
      { path: "lib/user_service.dart", source: `final r = await http.get(Uri.parse('https://x.example/api/users/$id'));\nfinal v = json['legacyName'];` },
      { path: "lib/orders.dart", source: `final r = await http.post(Uri.parse('https://x.example/api/users/$id'));` },
    ],
    { generatedAt: FRESH },
  );
}

const typeChange = (path = "userId"): ImpactInput => ({
  method: "GET",
  pathPattern: "/api/users/:id",
  target: "response",
  severity: "BREAKING",
  changes: [{ kind: "type-changed", path, severity: "BREAKING", before: "string", after: "number" }],
});

test("finds direct and indirect consumers across repositories and ranks them", () => {
  const report = computeImpact([typeChange()], [webRepo(), mobileRepo()], { now: NOW });
  const endpoint = report.endpoints[0]!;
  const web = endpoint.repos.find((r) => r.repo === "web-app")!;

  assert.deepEqual(
    web.hits.map((h) => `${h.via}:${h.file}`).sort(),
    ["direct:src/api/users.ts", "indirect:src/components/UserCard.tsx", "indirect:src/hooks/useUser.ts"],
  );
  assert.ok(!web.hits.some((h) => h.file.endsWith("Unrelated.tsx")));

  // The component that actually reads `userId` is where the break lands, so it
  // outranks the fetch wrapper that never mentions the field.
  assert.equal(web.hits[0]!.file, "src/components/UserCard.tsx");

  const card = web.hits.find((h) => h.file.endsWith("UserCard.tsx"))!;
  assert.deepEqual(card.chain, ["src/hooks/useUser.ts", "src/api/users.ts"]);
  assert.equal(card.reference.file, "src/api/users.ts");
  assert.equal(card.fields[0]!.status, "mentioned");
});

test("an HTTP verb that differs from the changed endpoint is not a consumer", () => {
  const report = computeImpact([typeChange()], [mobileRepo()], { now: NOW });
  const mobile = report.endpoints[0]!.repos.find((r) => r.repo === "mobile-app")!;
  assert.deepEqual(mobile.hits.map((h) => h.file), ["lib/user_service.dart"]);
});

test("the depth limit stops the walk through imports", () => {
  const shallow = computeImpact([typeChange()], [webRepo()], { now: NOW, maxDepth: 1 });
  assert.deepEqual(
    shallow.endpoints[0]!.repos[0]!.hits.map((h) => h.file),
    ["src/api/users.ts", "src/hooks/useUser.ts"],
  );
  const direct = computeImpact([typeChange()], [webRepo()], { now: NOW, maxDepth: 0 });
  assert.deepEqual(direct.endpoints[0]!.repos[0]!.hits.map((h) => h.file), ["src/api/users.ts"]);
});

test("field evidence moves the score: a file that reads the field outranks one that never mentions it", () => {
  const present = computeImpact([typeChange("userId")], [webRepo()], { now: NOW });
  const absent = computeImpact([typeChange("accountTier")], [webRepo()], { now: NOW });
  const presentScore = present.endpoints[0]!.repos[0]!.hits.find((h) => h.file.endsWith("UserCard.tsx"))!.score;
  const absentHit = absent.endpoints[0]!.repos[0]!.hits.find((h) => h.file.endsWith("UserCard.tsx"))!;
  assert.ok(presentScore > absentHit.score);
  assert.equal(absentHit.fields[0]!.status, "not-found");
  assert.ok(absentHit.reasons.some((r) => r.includes("does not mention")));
});

test("very common property names are flagged as weak evidence", () => {
  const index = buildConsumerIndex(
    "web",
    [{ path: "a.ts", source: `const v = fetch("/api/users/1").then((r) => r.json()).then((d) => d.id);` }],
    { generatedAt: FRESH },
  );
  const report = computeImpact([typeChange("id")], [index], { now: NOW });
  assert.equal(report.endpoints[0]!.repos[0]!.hits[0]!.fields[0]!.status, "common-name");
});

test("a request call outranks a bare literal, and both outrank an indirect hit", () => {
  const index = buildConsumerIndex(
    "web",
    [
      { path: "call.ts", source: `fetch("/api/users/" + id)` },
      { path: "lit.ts", source: `export const U = "/api/users/:id";` },
    ],
    { generatedAt: FRESH },
  );
  const hits = computeImpact([typeChange()], [index], { now: NOW }).endpoints[0]!.repos[0]!.hits;
  assert.deepEqual(hits.map((h) => h.file), ["call.ts", "lit.ts"]);
  assert.ok(hits[0]!.score > hits[1]!.score);
});

test("a consumer using a base URL still matches, with a lower score than an exact path", () => {
  const index = buildConsumerIndex(
    "web",
    [
      { path: "exact.ts", source: `axios.get(\`/api/users/\${id}\`)` },
      { path: "based.ts", source: `client.get(\`/users/\${id}\`)` },
    ],
    { generatedAt: FRESH },
  );
  const hits = computeImpact([typeChange()], [index], { now: NOW }).endpoints[0]!.repos[0]!.hits;
  const exact = hits.find((h) => h.file === "exact.ts")!;
  const based = hits.find((h) => h.file === "based.ts")!;
  assert.equal(based.pathMatch, "suffix");
  assert.ok(exact.score > based.score);
});

test("reports an endpoint nobody references and counts it", () => {
  const report = computeImpact(
    [{ ...typeChange(), pathPattern: "/api/billing/invoices" }],
    [webRepo(), mobileRepo()],
    { now: NOW },
  );
  assert.equal(report.endpoints[0]!.repos.length, 0);
  assert.equal(report.summary.endpointsWithoutConsumers, 1);
  assert.equal(report.summary.repositoriesAffected, 0);
});

test("warns about stale and empty indexes", () => {
  const stale = { ...webRepo(), generatedAt: "2026-10-01T00:00:00.000Z" };
  const empty = buildConsumerIndex("empty", [{ path: "a.ts", source: "const a = 1;" }], { generatedAt: FRESH });
  const report = computeImpact([typeChange()], [stale, empty], { now: NOW });
  assert.ok(report.warnings.some((w) => w.includes("web-app") && w.includes("days old")));
  assert.ok(report.warnings.some((w) => w.includes("empty") && w.includes("no endpoint references")));
  assert.equal(report.endpoints[0]!.repos.find((r) => r.repo === "web-app")!.stale, true);
});

test("ignores INFO findings by default and cloud findings that carry no method or path", () => {
  const info: ImpactInput = { ...typeChange(), severity: "INFO" };
  const cloud: ImpactInput = { ...typeChange(), method: "", pathPattern: "endpoint_cuid_123" };
  const report = computeImpact([info, cloud], [webRepo()], { now: NOW });
  assert.equal(report.endpoints.length, 0);
  assert.ok(report.warnings.some((w) => w.includes("no method or path")));

  const withInfo = computeImpact([info], [webRepo()], { now: NOW, minSeverity: "INFO" });
  assert.equal(withInfo.endpoints.length, 1);
});

test("caps hits per repository and says how many were dropped", () => {
  const files = Array.from({ length: 8 }, (_, i) => ({ path: `f${i}.ts`, source: `fetch("/api/users/" + id)` }));
  const index = buildConsumerIndex("big", files, { generatedAt: FRESH });
  const repo = computeImpact([typeChange()], [index], { now: NOW, maxHitsPerRepo: 3 }).endpoints[0]!.repos[0]!;
  assert.equal(repo.hits.length, 3);
  assert.equal(repo.truncated, 5);
  assert.equal(repo.filesAffected, 8);
});

test("circular imports terminate", () => {
  const index = buildConsumerIndex(
    "cyc",
    [
      { path: "a.ts", source: `import "./b";\nfetch("/api/users/" + id)` },
      { path: "b.ts", source: `import "./a";` },
    ],
    { generatedAt: FRESH },
  );
  const hits = computeImpact([typeChange()], [index], { now: NOW, maxDepth: 5 }).endpoints[0]!.repos[0]!.hits;
  assert.deepEqual(hits.map((h) => h.file).sort(), ["a.ts", "b.ts"]);
});

test("a file that both calls the endpoint and imports a caller keeps its direct hit", () => {
  const index = buildConsumerIndex(
    "both",
    [
      { path: "a.ts", source: `fetch("/api/users/" + id)` },
      { path: "b.ts", source: `import "./a";\nfetch("/api/users/" + id)` },
    ],
    { generatedAt: FRESH },
  );
  const hits = computeImpact([typeChange()], [index], { now: NOW }).endpoints[0]!.repos[0]!.hits;
  assert.ok(hits.every((h) => h.via === "direct"));
});

// ---------------------------------------------------------------------------
// Request-side semantics
// ---------------------------------------------------------------------------

const newRequiredField: ImpactInput = {
  method: "PUT",
  pathPattern: "/api/users/:id",
  target: "request",
  severity: "BREAKING",
  changes: [{ kind: "field-added", path: "tenantId", severity: "BREAKING", after: "string" }],
};

test("a consumer that never mentions a newly required request field is the one that breaks", () => {
  const index = buildConsumerIndex(
    "admin",
    [
      { path: "old.ts", source: `axios.put(\`/api/users/\${id}\`, { name, email });` },
      { path: "new.ts", source: `axios.put(\`/api/users/\${id}\`, { name, email, tenantId });` },
    ],
    { generatedAt: FRESH },
  );
  const hits = computeImpact([newRequiredField], [index], { now: NOW }).endpoints[0]!.repos[0]!.hits;
  const oldHit = hits.find((h) => h.file === "old.ts")!;
  const newHit = hits.find((h) => h.file === "new.ts")!;

  assert.equal(oldHit.fields[0]!.role, "absent-means-affected");
  assert.ok(oldHit.score > newHit.score);
  assert.ok(oldHit.reasons.some((r) => r.includes("no sign it sends the new required field `tenantId`")));
  assert.ok(newHit.reasons.some((r) => r.includes("already mentions `tenantId`")));
});

test("a removed request field is still read the normal way: mentioning it means the consumer is affected", () => {
  const removed: ImpactInput = {
    ...newRequiredField,
    changes: [{ kind: "field-removed", path: "nickname", severity: "BREAKING" }],
  };
  const index = buildConsumerIndex(
    "admin",
    [{ path: "a.ts", source: `axios.put(\`/api/users/\${id}\`, { nickname });` }],
    { generatedAt: FRESH },
  );
  const hit = computeImpact([removed], [index], { now: NOW }).endpoints[0]!.repos[0]!.hits[0]!;
  assert.equal(hit.fields[0]!.role, "present-means-affected");
  assert.equal(hit.fields[0]!.status, "mentioned");
});

test("shorthand object properties count as mentions", () => {
  const entry = extractFileEntry("a.ts", `axios.put(url, { name, email, tenantId });\nconst x = () => { return };`);
  for (const name of ["name", "email", "tenantId"]) assert.ok(entry.fields.includes(name), name);
  assert.ok(!entry.fields.includes("return"));
});

test("pathological input stays linear: long identifier runs, unterminated literals, deep braces", () => {
  const cases = [
    "`" + "x".repeat(400_000), // unterminated template literal: one huge identifier-like run
    "a".repeat(400_000), // minified-style single token
    "{".repeat(100_000) + "}".repeat(100_000),
    "{ " + "a, ".repeat(50_000) + "}",
    'fetch("/api/x"); '.repeat(20_000),
  ];
  for (const src of cases) {
    const started = performance.now();
    extractFileEntry("x.ts", src);
    const ms = performance.now() - started;
    assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms on ${src.length} chars`);
  }
});

test("object keys are still found after the linear-time rewrite", () => {
  const entry = extractFileEntry("a.ts", `const body = { userId: 1, tenantId: 2, a?: 3 };`);
  for (const name of ["userId", "tenantId"]) assert.ok(entry.fields.includes(name), name);
});
