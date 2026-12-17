import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { computeImpact } from "@schema-watch/core";
import { indexRepository, readPathAliases } from "./indexRepo.js";

function makeRepo(files: Record<string, string>): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "sw-index-"));
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("indexes a repository, names it from package.json and resolves tsconfig aliases", () => {
  const repo = makeRepo({
    "package.json": JSON.stringify({ name: "@acme/web-app" }),
    "tsconfig.json": `{
      // comments and trailing commas are legal in tsconfig
      "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"], }, },
    }`,
    "src/api/users.ts": `export const getUser = (id: string) => fetch(\`/api/users/\${id}\`);`,
    "src/ui/Card.tsx": `import { getUser } from "@/api/users";\nexport const Card = () => getUser("1").then((u) => u.userId);`,
  });
  try {
    const { index, stats } = indexRepository({ dir: repo.dir });
    assert.equal(index.repo, "web-app");
    assert.deepEqual(stats.aliases, { "@/": "src/" });
    assert.deepEqual(index.files.map((f) => f.path), ["src/api/users.ts", "src/ui/Card.tsx"]);
    assert.deepEqual(index.files[1]!.imports, ["src/api/users"]);

    // The alias is what makes the component an indirect consumer.
    const report = computeImpact(
      [{ method: "GET", pathPattern: "/api/users/:id", target: "response", severity: "BREAKING", changes: [{ kind: "type-changed", path: "userId", severity: "BREAKING" }] }],
      [index],
    );
    assert.deepEqual(report.endpoints[0]!.repos[0]!.hits.map((h) => `${h.via}:${h.file}`), ["indirect:src/ui/Card.tsx", "direct:src/api/users.ts"]);
  } finally {
    repo.cleanup();
  }
});

test("skips dependency folders, hidden folders, tests and mocks unless asked", () => {
  const repo = makeRepo({
    "src/real.ts": `fetch("/api/real")`,
    "node_modules/pkg/index.js": `fetch("/api/vendor")`,
    ".cache/x.ts": `fetch("/api/hidden")`,
    "src/real.test.ts": `fetch("/api/in-test")`,
    "src/__mocks__/api.ts": `fetch("/api/mocked")`,
  });
  try {
    const paths = (r: ReturnType<typeof indexRepository>) => r.index.files.map((f) => f.path);
    const normal = indexRepository({ dir: repo.dir, repo: "r" });
    assert.deepEqual(paths(normal), ["src/real.ts"]);
    assert.equal(normal.stats.skippedTests, 2);

    const withTests = indexRepository({ dir: repo.dir, repo: "r", includeTests: true });
    assert.deepEqual(paths(withTests), ["src/__mocks__/api.ts", "src/real.test.ts", "src/real.ts"]);
  } finally {
    repo.cleanup();
  }
});

test("the index holds routes, fields and imports, never source text", () => {
  const repo = makeRepo({
    "src/secret.ts": `const apiKey = "sk_live_DO_NOT_LEAK";\n// internal note: rotate before launch\nexport const f = () => fetch("/api/users/" + id, { headers: { Authorization: apiKey } });`,
  });
  try {
    const json = JSON.stringify(indexRepository({ dir: repo.dir, repo: "r" }).index);
    assert.ok(json.includes("/api/users"));
    assert.ok(!json.includes("sk_live_DO_NOT_LEAK"));
    assert.ok(!json.includes("rotate before launch"));
  } finally {
    repo.cleanup();
  }
});

test("extra API prefixes widen what counts as a path constant", () => {
  const repo = makeRepo({ "src/a.ts": `export const U = "/gateway/users";` });
  try {
    assert.equal(indexRepository({ dir: repo.dir, repo: "r" }).index.files.length, 0);
    const widened = indexRepository({ dir: repo.dir, repo: "r", apiPrefixes: ["/gateway"] });
    assert.equal(widened.index.files[0]!.references[0]!.pathTemplate, "/gateway/users");
    assert.deepEqual(widened.index.apiPrefixes, ["api", "gateway"]);
  } finally {
    repo.cleanup();
  }
});

test("rejects a path that is not a directory", () => {
  assert.throws(() => indexRepository({ dir: "/definitely/not/here" }), /Not a directory/);
});

test("path aliases: baseUrl is honoured, unsupported shapes are ignored", () => {
  const repo = makeRepo({
    "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "src", paths: { "~/*": ["./*"], "lib": ["./lib/index.ts"], "../*": ["../x/*"] } } }),
  });
  try {
    assert.deepEqual(readPathAliases(repo.dir), { "~/": "src/" });
  } finally {
    repo.cleanup();
  }
  const none = makeRepo({ "tsconfig.json": "{ not json" });
  try {
    assert.deepEqual(readPathAliases(none.dir), {});
  } finally {
    none.cleanup();
  }
});

test("tsconfig extends: aliases come from the parent, and a child's paths replace them", () => {
  const inherit = makeRepo({
    "tsconfig.base.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }`,
    "tsconfig.json": `{ "extends": "./tsconfig.base.json" }`,
  });
  const override = makeRepo({
    "tsconfig.base.json": `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`,
    "tsconfig.json": `{ "extends": "./tsconfig.base", "compilerOptions": { "paths": { "~/*": ["./app/*"] } } }`,
  });
  try {
    assert.deepEqual(readPathAliases(inherit.dir), { "@/": "src/" });
    // TypeScript replaces `paths` rather than merging, so the parent's alias is gone.
    assert.deepEqual(readPathAliases(override.dir), { "~/": "app/" });
  } finally {
    inherit.cleanup();
    override.cleanup();
  }
});

test("tsconfig extends: paths resolve from the file that defines them, not the child", () => {
  const repo = makeRepo({
    "configs/base.json": `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`,
    "tsconfig.json": `{ "extends": "./configs/base.json" }`,
  });
  try {
    // No baseUrl anywhere: `./src/*` is relative to configs/, so the alias targets configs/src/.
    assert.deepEqual(readPathAliases(repo.dir), { "@/": "configs/src/" });
  } finally {
    repo.cleanup();
  }
});

test("tsconfig extends: arrays, comments, cycles, package parents and missing parents are tolerated", () => {
  const repo = makeRepo({
    "a.json": `{ // comment\n "extends": "./tsconfig.json", "compilerOptions": { "paths": { "x/*": ["./x/*"] } }, }`,
    "tsconfig.json": `{ "extends": ["@tsconfig/node20/tsconfig.json", "./missing.json", "./a.json"], "compilerOptions": { "baseUrl": "." } }`,
  });
  try {
    assert.deepEqual(readPathAliases(repo.dir), { "x/": "x/" });
  } finally {
    repo.cleanup();
  }
});

test("a Vite-style solution tsconfig is followed through its references", () => {
  const repo = makeRepo({
    "tsconfig.json": `{ "files": [], "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" }] }`,
    "tsconfig.app.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }`,
    "tsconfig.node.json": `{ "compilerOptions": {} }`,
  });
  try {
    assert.deepEqual(readPathAliases(repo.dir), { "@/": "src/" });
  } finally {
    repo.cleanup();
  }
});

test("an alias that escapes the repository is ignored", () => {
  const repo = makeRepo({ "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@shared/*": ["../shared/*"] } } }` });
  try {
    assert.deepEqual(readPathAliases(repo.dir), {});
  } finally {
    repo.cleanup();
  }
});
