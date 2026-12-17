import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Fastify from "fastify";
import { diffSchemas, inferSchema, worstSeverity, type BodyTarget, type SchemaNode } from "@schema-watch/core";
import { buildBreakingChanges, type CiResultRef } from "./ciFindings.js";
import { cloudImpact } from "./ciImpact.js";
import type { ConsumerIndex } from "@schema-watch/core";
import { summarize, type ConsumerStore } from "./consumers.js";
import { createConsumerRoutes } from "../routes/consumers.js";

/**
 * End to end across the real boundary: the real CLI process talks HTTP to a
 * real server running the real consumer routes and the real Cloud impact
 * code. Only persistence is replaced (memory instead of Postgres), because a
 * database engine is not available to every contributor.
 */
const run = promisify(execFile);
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../agent/dist/cli.js");
const KEY = "test-key";
const TEAM = "team-1";

test("CLI uploads an index, then the cloud gate reports impact on it", { skip: existsSync(cli) ? false : "build the agent first: npm run build --workspace packages/agent" }, async () => {
  const indexes = new Map<string, ConsumerIndex>();
  const store: ConsumerStore = {
    list: async () => [...indexes].map(([name, i]) => ({ name, commit: i.commit ?? null, generatedAt: i.generatedAt, uploadedAt: i.generatedAt, ...summarize(i) })),
    exists: async (_t, name) => indexes.has(name),
    save: async (_t, name, index) => void indexes.set(name, index),
    remove: async (_t, name) => indexes.delete(name),
    loadAll: async () => [...indexes].map(([name, data]) => ({ name, data })),
  };
  const authenticate = async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
    if (req.headers["x-api-key"] !== KEY) return reply.code(401).send({ error: "invalid API key" });
    req.teamId = TEAM;
  };

  const app = Fastify();
  app.register(createConsumerRoutes({ store, authenticate, mayWrite: async () => ({ allowed: true }) }), { prefix: "/api/consumers" });

  // The cloud gate, with an in-memory stand-in for ingestSnapshot's database diff.
  const baselines = new Map<string, SchemaNode>();
  app.post<{ Body: { entries: { method: string; pathPattern: string; target: BodyTarget; schema: SchemaNode }[] } }>("/api/ci/check", async (req, reply) => {
    if (req.headers["x-api-key"] !== KEY) return reply.code(401).send({ error: "invalid API key" });
    const { entries } = req.body;
    const results: CiResultRef[] = entries.map((e, i) => {
      const key = `${e.method} ${e.pathPattern} ${e.target}`;
      const previous = baselines.get(key);
      baselines.set(key, e.schema);
      const changes = previous ? diffSchemas(previous, e.schema, e.target) : [];
      return { endpointId: `ep${i}`, change: changes.length > 0 ? { severity: worstSeverity(changes)!, changes, affectedFiles: [] } : null };
    });
    const breakingChanges = buildBreakingChanges(entries, results);
    const { impact } = await cloudImpact(TEAM, breakingChanges, { store, planIncludesImpact: async () => true });
    return reply.send({ pass: breakingChanges.length === 0, breakingChanges, ...(impact ? { impact } : {}) });
  });

  await app.listen({ port: 0, host: "127.0.0.1" });
  const url = `http://127.0.0.1:${(app.server.address() as import("node:net").AddressInfo).port}`;
  const work = mkdtempSync(path.join(tmpdir(), "sw-e2e-"));

  try {
    // A consuming repository.
    const repo = path.join(work, "web-app");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "web-app" }));
    writeFileSync(path.join(repo, "src/api.ts"), `export const getUser = (id: string) => fetch("/api/users/" + id).then((r) => r.json());\nexport const fmt = (n: number) => n;`);
    writeFileSync(path.join(repo, "src/Card.tsx"), `import { getUser } from "./api";\nexport const Card = () => getUser("1").then((u) => u.userId);`);
    writeFileSync(path.join(repo, "src/Price.tsx"), `import { fmt } from "./api";\nexport const P = () => fmt(1);`);

    // 1. The consuming repo's CI registers itself.
    const uploaded = await run("node", [cli, "index", repo, "--upload", "--cloud-url", url, "--api-key", KEY, "--out", path.join(work, "idx.json")]);
    assert.match(uploaded.stdout, /Registered web-app in Cloud/);
    assert.deepEqual([...indexes.keys()], ["web-app"]);

    // Uploading again refreshes rather than duplicating.
    const again = await run("node", [cli, "index", repo, "--upload", "--cloud-url", url, "--api-key", KEY, "--out", path.join(work, "idx.json")]);
    assert.match(again.stdout, /Refreshed web-app in Cloud/);
    assert.equal(indexes.size, 1);

    // A wrong key is a clear failure with a non-zero exit.
    await assert.rejects(run("node", [cli, "index", repo, "--upload", "--cloud-url", url, "--api-key", "wrong", "--out", path.join(work, "idx.json")]), (err: { code?: number; stderr?: string }) => err.code === 2 && /API key was not accepted/.test(err.stderr ?? ""));

    // 2. The backend's CI runs the cloud gate twice: baseline, then a breaking change.
    const contract = (userId: string | number) => [{ method: "GET", pathPattern: "/api/users/:id", target: "response", schema: inferSchema({ userId, name: "x" }) }];
    const baseline = path.join(work, "c1.json");
    const changed = path.join(work, "c2.json");
    writeFileSync(baseline, JSON.stringify(contract("u1")));
    writeFileSync(changed, JSON.stringify(contract(1)));
    const gate = (file: string) => run("node", [cli, "check", "--contract", file, "--project", "p1", "--api-key", KEY, "--cloud-url", url]);

    await gate(baseline);
    const failed = await gate(changed).then(
      () => assert.fail("a breaking change must fail the gate"),
      (err: { code?: number; stdout?: string }) => err,
    );
    assert.equal(failed.code, 1);
    assert.match(failed.stdout!, /Cross-repository impact/);
    assert.match(failed.stdout!, /web-app/);
    assert.match(failed.stdout!, /src\/Card\.tsx/);
    assert.match(failed.stdout!, /src\/api\.ts/);
    // Symbol narrowing carried through the whole path: Price.tsx imports only the unrelated `fmt`.
    assert.doesNotMatch(failed.stdout!, /Price\.tsx/);
  } finally {
    await app.close();
    rmSync(work, { recursive: true, force: true });
  }
});
