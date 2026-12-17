import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConsumerIndex, computeImpact, extractFileEntry, type ImpactInput } from "./index.js";
import { parseImportClause, topLevelDeclarations } from "./symbols.js";
import { scanSource } from "./extract.js";

const NOW = new Date("2026-12-17T00:00:00Z");

const change: ImpactInput = {
  method: "GET",
  pathPattern: "/api/users/:id",
  target: "response",
  severity: "BREAKING",
  changes: [{ kind: "type-changed", path: "userId", severity: "BREAKING", before: "string", after: "number" }],
};

function consumers(files: Record<string, string>, maxDepth = 3): string[] {
  const index = buildConsumerIndex(
    "app",
    Object.entries(files).map(([path, source]) => ({ path, source })),
    { generatedAt: NOW.toISOString() },
  );
  const report = computeImpact([change], [index], { now: NOW, maxDepth });
  return report.endpoints[0]!.repos.flatMap((r) => r.hits.map((h) => h.file)).sort();
}

const API = `
export const getUser = (id: string) => fetch("/api/users/" + id);
export function formatPrice(n: number) { return n.toFixed(2); }
`;

test("import clauses: named, default, aliased, type-only and namespace", () => {
  assert.deepEqual(parseImportClause("{ a, b as c, type d }"), ["a", "b", "d"]);
  assert.deepEqual(parseImportClause("Foo, { bar }"), ["default", "bar"]);
  assert.deepEqual(parseImportClause("* as api"), ["*"]);
  assert.deepEqual(parseImportClause("Foo"), ["default"]);
  assert.equal(parseImportClause(""), null);
});

test("a file that imports only an unrelated export of an API client is not a consumer", () => {
  const hits = consumers({
    "src/api.ts": API,
    "src/UserCard.tsx": `import { getUser } from "./api";\nexport const Card = () => getUser("1");`,
    "src/Price.tsx": `import { formatPrice } from "./api";\nexport const Price = () => formatPrice(1);`,
  });
  assert.deepEqual(hits, ["src/UserCard.tsx", "src/api.ts"]);
});

test("default, namespace and aliased imports are followed", () => {
  const hits = consumers({
    "src/api.ts": `export default function load(id: string) { return fetch("/api/users/" + id); }\nexport const other = 1;`,
    "src/A.tsx": `import load from "./api";\nexport const A = () => load("1");`,
    "src/B.tsx": `import * as api from "./api";\nexport const B = () => api.default("1");`,
    "src/C.tsx": `import { other } from "./api";\nexport const C = other;`,
  });
  assert.deepEqual(hits, ["src/A.tsx", "src/B.tsx", "src/api.ts"]);

  const renamed = consumers({
    "src/api.ts": `function load() { return fetch("/api/users/1"); }\nexport { load as fetchUser };\nexport const other = 1;`,
    "src/A.tsx": `import { fetchUser as get } from "./api";\nexport const A = () => get();`,
    "src/B.tsx": `import { other } from "./api";\nexport const B = other;`,
  });
  assert.deepEqual(renamed, ["src/A.tsx", "src/api.ts"]);
});

test("unknown is conservative: a call inside a private helper keeps every importer", () => {
  const hits = consumers({
    "src/api.ts": `async function request(path: string) { return fetch("/api/users/1"); }\nexport const getUser = () => request("x");\nexport const other = 1;`,
    "src/A.tsx": `import { getUser } from "./api";\nexport const A = getUser;`,
    "src/B.tsx": `import { other } from "./api";\nexport const B = other;`,
  });
  assert.deepEqual(hits, ["src/A.tsx", "src/B.tsx", "src/api.ts"]);
});

test("CommonJS exports and require() keep every importer", () => {
  const hits = consumers({
    "src/api.js": `module.exports = { getUser: (id) => fetch("/api/users/" + id), other: 1 };`,
    "src/A.js": `const { other } = require("./api");\nmodule.exports = other;`,
  });
  assert.deepEqual(hits, ["src/A.js", "src/api.js"]);
});

test("barrel files pass the carrying symbols through, and only those", () => {
  const files = {
    "src/api/users.ts": API,
    "src/api/index.ts": `export { getUser, formatPrice } from "./users";`,
    "src/A.tsx": `import { getUser } from "./api";\nexport const A = getUser;`,
    "src/B.tsx": `import { formatPrice } from "./api";\nexport const B = formatPrice;`,
  };
  assert.deepEqual(consumers(files), ["src/A.tsx", "src/api/index.ts", "src/api/users.ts"]);

  const star = consumers({
    "src/api/users.ts": API,
    "src/api/index.ts": `export * from "./users";`,
    "src/A.tsx": `import { getUser } from "./api";\nexport const A = getUser;`,
    "src/B.tsx": `import { formatPrice } from "./api";\nexport const B = formatPrice;`,
  });
  assert.deepEqual(star, ["src/A.tsx", "src/api/index.ts", "src/api/users.ts"]);
});

test("a hook that wraps the client narrows at the next hop too", () => {
  const hits = consumers({
    "src/api.ts": API,
    "src/useUser.ts": `import { getUser } from "./api";\nexport function useUser() { return getUser("1"); }\nexport const unrelated = 1;`,
    "src/Card.tsx": `import { useUser } from "./useUser";\nexport const Card = () => useUser();`,
    "src/Other.tsx": `import { unrelated } from "./useUser";\nexport const Other = unrelated;`,
  });
  // The hook file is a consumer; whatever it exports is treated as possibly carrying the call.
  assert.deepEqual(hits, ["src/Card.tsx", "src/Other.tsx", "src/api.ts", "src/useUser.ts"]);
});

test("the same endpoint called from two declarations keeps both names", () => {
  const entry = extractFileEntry(
    "src/api.ts",
    `export const a = () => fetch("/api/users/1");\nexport const b = () => fetch("/api/users/1");\nexport const c = () => 1;`,
  );
  assert.deepEqual(entry.references[0]!.symbols, ["a", "b"]);
});

test("one unknown call site makes the whole file the carrier", () => {
  const entry = extractFileEntry(
    "src/api.ts",
    `export const a = () => fetch("/api/users/1");\nconst x = fetch("/api/users/1");`,
  );
  assert.equal(entry.references[0]!.symbols, undefined);
});

test("an index without symbol data behaves as file-level, so older indexes still work", () => {
  const index = buildConsumerIndex(
    "app",
    [
      { path: "src/api.ts", source: API },
      { path: "src/Price.tsx", source: `import { formatPrice } from "./api";\nexport const P = formatPrice;` },
    ],
    { generatedAt: NOW.toISOString() },
  );
  for (const file of index.files) {
    delete file.importNames;
    delete file.reexports;
    for (const r of file.references) delete r.symbols;
  }
  const report = computeImpact([change], [index], { now: NOW });
  assert.deepEqual(report.endpoints[0]!.repos[0]!.hits.map((h) => h.file).sort(), ["src/Price.tsx", "src/api.ts"]);
});

test("export syntax inside strings and comments is not read as a declaration", () => {
  const decls = topLevelDeclarations(
    scanSource(`const note = "export const fake = 1";\n// export const alsoFake = 2\nexport const real = () => fetch("/api/users/1");`),
  )!;
  assert.deepEqual(decls.map((d) => d.exported), [[], ["real"]]);
});

test("declaration scanning is linear on a large module", () => {
  const source = "export const a = 1\n".repeat(60_000) + "export function f() {\n".repeat(1);
  const started = performance.now();
  extractFileEntry("big.ts", source);
  assert.ok(performance.now() - started < 3000, "took too long");
});

test("indirect hits explain which import connected them", () => {
  const index = buildConsumerIndex(
    "app",
    [
      { path: "src/api.ts", source: API },
      { path: "src/UserCard.tsx", source: `import { getUser } from "./api";\nexport const Card = () => getUser("1");` },
    ],
    { generatedAt: NOW.toISOString() },
  );
  const report = computeImpact([change], [index], { now: NOW });
  const hit = report.endpoints[0]!.repos[0]!.hits.find((h) => h.file === "src/UserCard.tsx")!;
  assert.ok(hit.reasons.some((r) => r.includes("imports `getUser` from api.ts")), hit.reasons.join(" | "));
});

test("fuzz: no token mix makes extraction slow or throw (guards every regex against backtracking)", () => {
  const vocabulary = [
    "import ", "export ", "{", "}", "(", ")", "[", "]", '"', "'", "`", "${", "\\(", "=", ":", ",", " from ", "fetch", " ", "\n",
    "a", "b", ".", "/api/x", "*", " as ", "default ", "const ", "function ", ";", "=>", "async ", "?", "$", "{a, b}", "axios.get(",
    "'/api/u/'", " + id", "//", "/*", "*/", "class ", "module.exports", "require(", "@GET(", "<T>", "\t",
  ];
  const extensions = ["a.ts", "a.tsx", "a.dart", "a.vue", "a.kt"];
  let seed = 12345;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

  for (let round = 0; round < 24; round++) {
    // A few tokens repeated many times is what provokes backtracking.
    const focus = Array.from({ length: 4 }, () => vocabulary[Math.floor(random() * vocabulary.length)]!);
    const parts: string[] = [];
    let length = 0;
    while (length < 120_000) {
      const token = random() < 0.7 ? focus[Math.floor(random() * focus.length)]! : vocabulary[Math.floor(random() * vocabulary.length)]!;
      parts.push(token);
      length += token.length;
    }
    const started = performance.now();
    extractFileEntry(extensions[round % extensions.length]!, parts.join(""));
    const ms = performance.now() - started;
    assert.ok(ms < 1500, `round ${round} took ${ms.toFixed(0)} ms with focus ${JSON.stringify(focus)}`);
  }
});

test("targeted worst cases stay linear", () => {
  const cases = [
    "`" + "${a".repeat(100_000) + "`",
    "const {a}: ".repeat(40_000),
    "({a}: ".repeat(60_000),
    "export { a, ".repeat(40_000),
    "import ".repeat(40_000) + "\t".repeat(200_000),
    "import\t".repeat(40_000) + "from ".repeat(10_000),
  ];
  for (const source of cases) {
    const started = performance.now();
    extractFileEntry("x.ts", source);
    const ms = performance.now() - started;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms on ${source.slice(0, 20).replace(/\n/g, " ")}`);
  }
});
