import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findToolReferences } from "./references.js";
import { loadToolsFromCommand, loadToolsFromFile, loadToolsFromUrl, splitCommand } from "./source.js";

const tmp = (): string => mkdtempSync(path.join(os.tmpdir(), "schema-watch-mcp-"));

/** A tiny MCP server over stdio. `mode` picks a behaviour. */
const FAKE_SERVER = `
const mode = process.argv[2] || "ok";
if (mode === "crash") { process.stderr.write("boom: missing API key\\n"); process.exit(3); }
if (mode === "hang") { setInterval(() => {}, 1000); }
else {
  console.log("fake-server v1 ready (this banner is not JSON)");
  const tools = [{ name: "alpha", description: "First tool.", inputSchema: { type: "object" } }, { name: "beta", description: "Second tool." }];
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "fake-files" }, capabilities: { tools: {} } } }));
      else if (m.method === "tools/list") {
        const page2 = m.params && m.params.cursor === "p2";
        console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: page2 ? { tools: [tools[1]] } : { tools: [tools[0]], nextCursor: "p2" } }));
      }
    }
  });
}
`;

test("splitCommand honours quotes and rejects unclosed ones", () => {
  assert.deepEqual(splitCommand(`node "my server.js" --flag 'a b'`), ["node", "my server.js", "--flag", "a b"]);
  assert.deepEqual(splitCommand("  npx   -y   pkg "), ["npx", "-y", "pkg"]);
  assert.throws(() => splitCommand('node "oops'));
});

test("loadToolsFromFile reads a tools/list response", () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "files.json");
    writeFileSync(file, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a", description: "x" }] } }));
    const loaded = loadToolsFromFile(file);
    assert.equal(loaded.server, "files");
    assert.equal(loaded.tools[0].name, "a");
    assert.throws(() => loadToolsFromFile(path.join(dir, "missing.json")), /Could not read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdio: initialises, follows pagination, ignores a non-JSON banner and names the server", async () => {
  const dir = tmp();
  try {
    const script = path.join(dir, "server.mjs");
    writeFileSync(script, FAKE_SERVER);
    const loaded = await loadToolsFromCommand(`${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ok`, { timeoutMs: 10_000 });
    assert.equal(loaded.server, "fake-files");
    assert.deepEqual(loaded.tools.map((t) => t.name), ["alpha", "beta"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdio: a server that crashes gives an error that includes its stderr", async () => {
  const dir = tmp();
  try {
    const script = path.join(dir, "server.mjs");
    writeFileSync(script, FAKE_SERVER);
    await assert.rejects(loadToolsFromCommand(`${JSON.stringify(process.execPath)} ${JSON.stringify(script)} crash`, { timeoutMs: 10_000 }), /missing API key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdio: a server that never answers times out and is stopped", async () => {
  const dir = tmp();
  try {
    const script = path.join(dir, "server.mjs");
    writeFileSync(script, FAKE_SERVER);
    const started = Date.now();
    await assert.rejects(loadToolsFromCommand(`${JSON.stringify(process.execPath)} ${JSON.stringify(script)} hang`, { timeoutMs: 600 }), /Timed out/);
    assert.ok(Date.now() - started < 5000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdio: a command that does not exist fails clearly", async () => {
  await assert.rejects(loadToolsFromCommand("definitely-not-a-real-binary-xyz", { timeoutMs: 5000 }), /Could not start|exited/);
});

function startHttpServer(mode: "json" | "sse"): Promise<{ url: string; seen: { auth: string | undefined; sessions: (string | undefined)[] }; close: () => Promise<void> }> {
  const seen = { auth: undefined as string | undefined, sessions: [] as (string | undefined)[] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.auth = req.headers.authorization;
      seen.sessions.push(req.headers["mcp-session-id"] as string | undefined);
      const message = JSON.parse(body);
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown;
      const headers: Record<string, string> = {};
      if (message.method === "initialize") {
        result = { protocolVersion: "2025-06-18", serverInfo: { name: "remote-docs" }, capabilities: {} };
        headers["mcp-session-id"] = "sess-123";
      } else {
        result = { tools: [{ name: "search_docs", description: "Searches the docs." }] };
      }
      const payload = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
      if (mode === "sse") {
        res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`);
        res.write(`event: message\ndata: ${payload}\n\n`); // the stream stays open, as some servers do
      } else {
        res.writeHead(200, { ...headers, "content-type": "application/json" });
        res.end(payload);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        seen,
        close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }),
      });
    });
  });
}

test("http: JSON responses, session id carried through, custom header sent", async () => {
  const server = await startHttpServer("json");
  try {
    const loaded = await loadToolsFromUrl(server.url, { headers: { Authorization: "Bearer test-token" }, timeoutMs: 5000 });
    assert.equal(loaded.server, "remote-docs");
    assert.equal(loaded.tools[0].name, "search_docs");
    assert.equal(server.seen.auth, "Bearer test-token");
    assert.ok(server.seen.sessions.includes("sess-123"), "later requests carry the session id");
  } finally {
    await server.close();
  }
});

test("http: event-stream responses are read until the matching reply, even if the stream stays open", async () => {
  const server = await startHttpServer("sse");
  try {
    const loaded = await loadToolsFromUrl(server.url, { timeoutMs: 5000 });
    assert.equal(loaded.tools[0].name, "search_docs");
  } finally {
    await server.close();
  }
});

test("http: a non-http URL and an HTTP error are rejected", async () => {
  await assert.rejects(loadToolsFromUrl("file:///etc/passwd"), /http/);
  const server = http.createServer((_req, res) => res.writeHead(401, "Unauthorized").end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(loadToolsFromUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { timeoutMs: 3000 }), /401/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("references: finds namespaced and quoted use, ignores bare words, short names and vendored code", () => {
  const dir = tmp();
  try {
    mkdirSync(path.join(dir, "src"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules/x"), { recursive: true });
    writeFileSync(path.join(dir, ".claude-settings.json"), '{ "allowedTools": ["mcp__files__read_file", "other"] }');
    writeFileSync(path.join(dir, "src/agent.ts"), 'const tools = ["read_file"];\n// read_file is great\nconst x = run("ls");');
    writeFileSync(path.join(dir, "node_modules/x/index.js"), 'call("read_file")');
    const result = findToolReferences(dir, ["read_file", "ls"], "demo");
    const forRead = result.references.filter((r) => r.tool === "read_file");
    assert.equal(forRead.length, 2, JSON.stringify(forRead));
    assert.equal(forRead[0].confidence, "high");
    assert.equal(forRead[0].file, ".claude-settings.json");
    assert.equal(forRead[1].confidence, "medium");
    assert.equal(forRead[1].line, 1);
    assert.deepEqual(result.skippedAmbiguous, ["ls"]);
    assert.ok(!result.references.some((r) => r.file.includes("node_modules")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
