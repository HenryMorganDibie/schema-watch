import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { buildConsumerIndex, type ConsumerIndex } from "@schema-watch/core";
import { createConsumerRoutes } from "../routes/consumers.js";
import { cloudImpact } from "./ciImpact.js";
import type { CiBreakingChange } from "./ciFindings.js";
import { IndexRejected, MAX_INDEX_FILES, acceptIndex, readStoredIndexes, summarize, type ConsumerStore, type RepoSummary } from "./consumers.js";

const NOW = new Date("2026-12-17T00:00:00Z");

function indexFor(repo: string, files: Record<string, string>): ConsumerIndex {
  return buildConsumerIndex(repo, Object.entries(files).map(([path, source]) => ({ path, source })), { generatedAt: NOW.toISOString(), commit: "abc1234" });
}

const webIndex = () =>
  indexFor("web-app", {
    "src/api.ts": `export const getUser = (id: string) => fetch("/api/users/" + id);\nexport const fmt = (n: number) => n;`,
    "src/Card.tsx": `import { getUser } from "./api";\nexport const Card = () => getUser("1").then((u) => u.userId);`,
    "src/Price.tsx": `import { fmt } from "./api";\nexport const P = () => fmt(1);`,
  });

/** In-memory store with the same contract as the Prisma one. */
function memoryStore(): ConsumerStore & { rows: Map<string, Map<string, ConsumerIndex>> } {
  const rows = new Map<string, Map<string, ConsumerIndex>>();
  const team = (id: string) => rows.get(id) ?? rows.set(id, new Map()).get(id)!;
  return {
    rows,
    async list(teamId): Promise<RepoSummary[]> {
      return [...team(teamId).entries()].sort().map(([name, index]) => ({
        name,
        commit: index.commit ?? null,
        generatedAt: index.generatedAt,
        uploadedAt: NOW.toISOString(),
        ...summarize(index),
      }));
    },
    async exists(teamId, name) {
      return team(teamId).has(name);
    },
    async save(teamId, name, index) {
      team(teamId).set(name, index);
    },
    async remove(teamId, name) {
      return team(teamId).delete(name);
    },
    async loadAll(teamId) {
      return [...team(teamId).entries()].map(([name, data]) => ({ name, data }));
    },
  };
}

function appWith(store: ConsumerStore, mayWrite: Parameters<typeof createConsumerRoutes>[0]["mayWrite"] = async () => ({ allowed: true })) {
  const app = Fastify();
  app.register(
    createConsumerRoutes({
      store,
      mayWrite,
      authenticate: async (req, reply) => {
        const key = req.headers["x-api-key"];
        if (typeof key !== "string" || !key) return reply.code(401).send({ error: "missing X-Api-Key header" });
        req.teamId = key; // the key doubles as the team id in tests
      },
    }),
    { prefix: "/api/consumers" },
  );
  return app;
}

const put = (app: ReturnType<typeof appWith>, team: string, name: string, body: unknown) =>
  app.inject({ method: "PUT", url: `/api/consumers/${encodeURIComponent(name)}/index`, headers: { "x-api-key": team, "content-type": "application/json" }, payload: JSON.stringify(body) });

// ---------------------------------------------------------------------------
// Upload rules
// ---------------------------------------------------------------------------

test("an uploaded index is registered under the URL's name, not whatever the file says", () => {
  assert.equal(acceptIndex("web", { ...webIndex(), repo: "something-else" }).repo, "web");
});

test("repository names are restricted, and malformed or oversized indexes are refused with a reason", () => {
  for (const bad of ["", "has space", "../etc", "-leading", "a/b", "x".repeat(101)]) {
    assert.throws(() => acceptIndex(bad, webIndex()), IndexRejected, bad);
  }
  assert.throws(() => acceptIndex("web", { nonsense: true }), /Not a Schema-Watch consumer index/);
  assert.throws(() => acceptIndex("web", { ...webIndex(), version: 2 }), /unsupported version/);
  const huge = { ...webIndex(), files: Array.from({ length: MAX_INDEX_FILES + 1 }, (_, i) => ({ path: `f${i}.ts`, references: [], fields: [], imports: [] })) };
  assert.throws(() => acceptIndex("web", huge), /limit is/);
});

test("a stored index that no longer parses is reported, and the others still load", () => {
  const { indexes, skipped } = readStoredIndexes([
    { name: "good", data: webIndex() },
    { name: "rotten", data: { version: 99 } },
  ]);
  assert.deepEqual(indexes.map((i) => i.repo), ["good"]);
  assert.deepEqual(skipped, ["rotten"]);
});

// ---------------------------------------------------------------------------
// HTTP behaviour
// ---------------------------------------------------------------------------

test("PUT registers a repository (201), replaces it (200), and the list reports it", async () => {
  const app = appWith(memoryStore());
  const first = await put(app, "team-a", "web-app", webIndex());
  assert.equal(first.statusCode, 201);
  assert.equal(first.json().replaced, false);
  assert.equal(first.json().files, 3);

  const second = await put(app, "team-a", "web-app", webIndex());
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().replaced, true);

  const list = await app.inject({ method: "GET", url: "/api/consumers", headers: { "x-api-key": "team-a" } });
  assert.deepEqual(list.json().repos.map((r: RepoSummary) => [r.name, r.commit, r.files]), [["web-app", "abc1234", 3]]);
});

test("requests without a key are refused, and nothing is stored", async () => {
  const store = memoryStore();
  const app = appWith(store);
  const res = await app.inject({ method: "PUT", url: "/api/consumers/web/index", headers: { "content-type": "application/json" }, payload: JSON.stringify(webIndex()) });
  assert.equal(res.statusCode, 401);
  assert.equal(store.rows.size, 0);
});

test("a bad name or a malformed index is a 400 with the reason, and nothing is stored", async () => {
  const store = memoryStore();
  const app = appWith(store);
  const badName = await put(app, "team-a", "has space", webIndex());
  assert.equal(badName.statusCode, 400);
  assert.match(badName.json().error, /repository names/);

  const badBody = await put(app, "team-a", "web", { hello: "world" });
  assert.equal(badBody.statusCode, 400);
  assert.match(badBody.json().error, /Not a Schema-Watch consumer index/);
  assert.equal([...store.rows.values()].reduce((n, t) => n + t.size, 0), 0);
});

test("teams cannot see, replace or delete each other's repositories", async () => {
  const app = appWith(memoryStore());
  await put(app, "team-a", "web-app", webIndex());

  const otherList = await app.inject({ method: "GET", url: "/api/consumers", headers: { "x-api-key": "team-b" } });
  assert.deepEqual(otherList.json().repos, []);

  const otherDelete = await app.inject({ method: "DELETE", url: "/api/consumers/web-app", headers: { "x-api-key": "team-b" } });
  assert.equal(otherDelete.statusCode, 404);

  // Same name under another team is a different repository, so it is created, not replaced.
  const otherPut = await put(app, "team-b", "web-app", webIndex());
  assert.equal(otherPut.statusCode, 201);

  const del = await app.inject({ method: "DELETE", url: "/api/consumers/web-app", headers: { "x-api-key": "team-a" } });
  assert.equal(del.statusCode, 204);
  const again = await app.inject({ method: "DELETE", url: "/api/consumers/web-app", headers: { "x-api-key": "team-a" } });
  assert.equal(again.statusCode, 404);
});

test("plan gating: a plan without the feature is refused with a machine-readable 402 and stores nothing", async () => {
  const store = memoryStore();
  const body = { error: "You have reached your consumerRepos limit on the FREE plan.", code: "USAGE_LIMIT_REACHED" };
  const app = appWith(store, async () => ({ allowed: false, status: 402, body }));
  const res = await put(app, "team-a", "web-app", webIndex());
  assert.equal(res.statusCode, 402);
  assert.equal(res.json().code, "USAGE_LIMIT_REACHED");
  assert.equal(await store.exists("team-a", "web-app"), false);
});

test("the gate is told whether the upload replaces a repository, so a full plan can still refresh what it has", async () => {
  const store = memoryStore();
  const seen: boolean[] = [];
  const app = appWith(store, async (_team, replacing) => {
    seen.push(replacing);
    return replacing ? { allowed: true } : { allowed: false, status: 402, body: { code: "USAGE_LIMIT_REACHED" } };
  });
  await store.save("team-a", "web-app", webIndex());
  assert.equal((await put(app, "team-a", "web-app", webIndex())).statusCode, 200);
  assert.equal((await put(app, "team-a", "mobile-app", webIndex())).statusCode, 402);
  assert.deepEqual(seen, [true, false]);
});

test("an index larger than the route's body limit is refused before it is parsed", async () => {
  const app = appWith(memoryStore());
  const res = await app.inject({
    method: "PUT",
    url: "/api/consumers/web/index",
    headers: { "x-api-key": "team-a", "content-type": "application/json" },
    payload: JSON.stringify({ pad: "x".repeat(17 * 1024 * 1024) }),
  });
  assert.equal(res.statusCode, 413);
});

// ---------------------------------------------------------------------------
// Cloud CI impact
// ---------------------------------------------------------------------------

const breaking: CiBreakingChange[] = [
  {
    endpointId: "e1",
    method: "GET",
    pathPattern: "/api/users/:id",
    target: "response",
    changes: [{ kind: "type-changed", path: "userId", severity: "BREAKING", before: "string", after: "number" }],
    affectedFiles: [],
  },
];

const allowed = async () => true;

test("Cloud CI reports the files in every registered repository a breaking change reaches", async () => {
  const store = memoryStore();
  await store.save("team-a", "web-app", webIndex());
  const { impact } = await cloudImpact("team-a", breaking, { store, planIncludesImpact: allowed, now: NOW });
  const hits = impact!.endpoints[0]!.repos.flatMap((r) => r.hits.map((h) => `${r.repo}:${h.file}`)).sort();
  // Symbol narrowing applies here too: Price.tsx imports only the unrelated `fmt`.
  assert.deepEqual(hits, ["web-app:src/Card.tsx", "web-app:src/api.ts"]);
});

test("Cloud CI says nothing when the plan lacks the feature, nothing is registered, or nothing broke", async () => {
  const store = memoryStore();
  await store.save("team-a", "web-app", webIndex());
  assert.deepEqual(await cloudImpact("team-a", breaking, { store, planIncludesImpact: async () => false, now: NOW }), {});
  assert.deepEqual(await cloudImpact("team-empty", breaking, { store, planIncludesImpact: allowed, now: NOW }), {});
  assert.deepEqual(await cloudImpact("team-a", [], { store, planIncludesImpact: allowed, now: NOW }), {});
});

test("one unreadable stored index is reported as a warning and the rest still produce impact", async () => {
  const store = memoryStore();
  await store.save("team-a", "web-app", webIndex());
  store.rows.get("team-a")!.set("rotten", { version: 99 } as unknown as ConsumerIndex);
  const { impact } = await cloudImpact("team-a", breaking, { store, planIncludesImpact: allowed, now: NOW });
  assert.ok(impact!.warnings.some((w) => w.includes('"rotten"')));
  assert.equal(impact!.endpoints[0]!.repos.length, 1);
});

test("a failure while computing impact never fails the contract check", async () => {
  const messages: string[] = [];
  const broken: ConsumerStore = { ...memoryStore(), loadAll: async () => { throw new Error("database is down"); } };
  const result = await cloudImpact("team-a", breaking, { store: broken, planIncludesImpact: allowed, now: NOW, log: (m) => messages.push(m) });
  assert.deepEqual(result, {});
  assert.match(messages[0]!, /database is down/);
});

test("a stale stored index is flagged in the Cloud report like a local one", async () => {
  const store = memoryStore();
  await store.save("team-a", "web-app", { ...webIndex(), generatedAt: "2026-10-01T00:00:00.000Z" });
  const { impact } = await cloudImpact("team-a", breaking, { store, planIncludesImpact: allowed, now: NOW });
  assert.ok(impact!.warnings.some((w) => /days old/.test(w)));
});
