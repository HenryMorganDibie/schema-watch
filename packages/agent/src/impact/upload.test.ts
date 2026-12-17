import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { buildConsumerIndex } from "@schema-watch/core";
import { uploadIndex } from "./upload.js";

const index = (repo = "web-app") =>
  buildConsumerIndex(repo, [{ path: "src/a.ts", source: `fetch("/api/users/" + id)` }], { generatedAt: "2026-12-17T00:00:00.000Z" });

const reply = (status: number, body: unknown): typeof fetch => async () => new Response(JSON.stringify(body), { status });

test("a created repository is reported as registered", async () => {
  const result = await uploadIndex({ cloudUrl: "https://cloud.example", apiKey: "k", index: index(), fetchImpl: reply(201, { files: 1, references: 1 }) });
  assert.deepEqual(result, { ok: true, created: true, files: 1, references: 1 });
});

test("a refresh (200) is reported as such", async () => {
  const result = await uploadIndex({ cloudUrl: "https://cloud.example", apiKey: "k", index: index(), fetchImpl: reply(200, { replaced: true, files: 1, references: 1 }) });
  assert.equal(result.ok && result.created, false);
});

test("failures come back as plain-language results, never exceptions", async () => {
  const cases: [number, unknown, RegExp][] = [
    [401, { error: "invalid API key" }, /API key was not accepted/],
    [402, { error: "You have reached your consumerRepos limit on the FREE plan." }, /consumerRepos limit.*needs no plan/s],
    [413, {}, /too large/],
    [400, { error: "the index lists 99999 files" }, /Upload failed \(400\): the index lists 99999 files/],
    [500, {}, /Upload failed \(500\): no details/],
  ];
  for (const [status, body, expected] of cases) {
    const result = await uploadIndex({ cloudUrl: "https://cloud.example", apiKey: "k", index: index(), fetchImpl: reply(status, body) });
    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.message : "", expected, String(status));
  }
});

test("an unreachable server and a non-JSON error page are handled", async () => {
  const down = await uploadIndex({ cloudUrl: "https://cloud.example", apiKey: "k", index: index(), fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
  assert.match(!down.ok ? down.message : "", /Could not reach https:\/\/cloud.example: ECONNREFUSED/);

  const html = await uploadIndex({ cloudUrl: "https://cloud.example", apiKey: "k", index: index(), fetchImpl: async () => new Response("<html>bad gateway</html>", { status: 502 }) });
  assert.match(!html.ok ? html.message : "", /Upload failed \(502\)/);
});

test("a repository name the server would refuse is caught first, with advice", async () => {
  let called = false;
  const result = await uploadIndex({ cloudUrl: "https://cloud.example", apiKey: "k", index: index("my app"), fetchImpl: async () => ((called = true), new Response("{}")) });
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.message : "", /--repo/);
  assert.equal(called, false);
});

test("over real HTTP: PUT to the right path with the key and the whole index, trailing slash tolerated, name encoded", async () => {
  let seen: { method?: string; url?: string; key?: string; type?: string; body?: string } = {};
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen = { method: req.method, url: req.url, key: String(req.headers["x-api-key"]), type: String(req.headers["content-type"]), body: Buffer.concat(chunks).toString() };
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ files: 1, references: 1 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const sent = index("web.app-1");
    const result = await uploadIndex({ cloudUrl: `http://127.0.0.1:${port}/`, apiKey: "secret-key", index: sent });
    assert.equal(result.ok, true);
    assert.equal(seen.method, "PUT");
    assert.equal(seen.url, "/api/consumers/web.app-1/index");
    assert.equal(seen.key, "secret-key");
    assert.match(seen.type!, /application\/json/);
    assert.deepEqual(JSON.parse(seen.body!), sent);
  } finally {
    server.close();
  }
});
