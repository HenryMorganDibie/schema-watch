import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildOutputSnapshot, checkOutputs, failsOutputs, loadSamples, parseOutputSnapshot, renderOutputsConsole } from "./outputDrift.js";

const jsonl = (rows: unknown[]): string => rows.map((r) => JSON.stringify(r)).join("\n");
const tmp = (): string => mkdtempSync(path.join(os.tmpdir(), "schema-watch-out-"));
const groupFrom = (dir: string, file: string, rows: unknown[]) => {
  writeFileSync(path.join(dir, file), jsonl(rows));
  return loadSamples(path.join(dir, file));
};
const ticket = (n: number, extra: object = {}) => ({ category: "billing", priority: n % 3, summary: `s${n}`, ...extra });

test("an unchanged output shape reports nothing", () => {
  const dir = tmp();
  try {
    const rows = Array.from({ length: 8 }, (_, i) => ticket(i));
    const base = buildOutputSnapshot({ ticket: groupFrom(dir, "a.jsonl", rows) });
    const report = checkOutputs(base, buildOutputSnapshot({ ticket: groupFrom(dir, "b.jsonl", rows) }));
    assert.equal(report.worst, null);
    assert.equal(failsOutputs(report, "breaking"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a prompt change that renames a field and changes a type is BREAKING", () => {
  const dir = tmp();
  try {
    const before = Array.from({ length: 8 }, (_, i) => ticket(i));
    const after = Array.from({ length: 8 }, (_, i) => ({ category: "billing", priority: "high", title: `s${i}` }));
    const report = checkOutputs(
      buildOutputSnapshot({ ticket: groupFrom(dir, "a.jsonl", before) }),
      buildOutputSnapshot({ ticket: groupFrom(dir, "b.jsonl", after) }),
    );
    const kinds = report.diffs[0].changes.map((c) => `${c.kind}:${c.path}`).sort();
    assert.ok(kinds.includes("field-removed:summary"), kinds.join());
    assert.ok(kinds.includes("type-changed:priority"), kinds.join());
    assert.equal(report.worst, "BREAKING");
    assert.equal(failsOutputs(report, "breaking"), true);
    assert.match(renderOutputsConsole(report), /summary/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rising rate of unparseable output is a warning on its own", () => {
  const dir = tmp();
  try {
    const rows = Array.from({ length: 8 }, (_, i) => ticket(i));
    const base = buildOutputSnapshot({ ticket: groupFrom(dir, "a.jsonl", rows) });
    writeFileSync(path.join(dir, "b.jsonl"), jsonl(rows) + "\nSure! Here is the JSON you asked for:\n{ broken");
    const now = buildOutputSnapshot({ ticket: loadSamples(path.join(dir, "b.jsonl")) });
    assert.equal(now.outputs[0].invalid, 2);
    const report = checkOutputs(base, now);
    assert.equal(report.worst, "WARNING");
    assert.equal(failsOutputs(report, "breaking"), false);
    assert.equal(failsOutputs(report, "warning"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a small baseline is called out instead of trusted silently", () => {
  const dir = tmp();
  try {
    const base = buildOutputSnapshot({ t: groupFrom(dir, "a.jsonl", [ticket(1), ticket(2)]) });
    const report = checkOutputs(base, buildOutputSnapshot({ t: groupFrom(dir, "b.jsonl", [ticket(3)]) }));
    assert.match(report.diffs[0].notes.join(" "), /only 2 sample/);
    assert.match(report.diffs[0].notes.join(" "), /only 1 sample/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a baseline output that was not supplied fails the check; a new one is only noted", () => {
  const dir = tmp();
  try {
    const rows = Array.from({ length: 6 }, (_, i) => ticket(i));
    const g = groupFrom(dir, "a.jsonl", rows);
    const report = checkOutputs(buildOutputSnapshot({ a: g, b: g }), buildOutputSnapshot({ a: g, c: g }));
    assert.deepEqual(report.missingFromCurrent, ["b"]);
    assert.deepEqual(report.newInCurrent, ["c"]);
    assert.equal(failsOutputs(report, "breaking"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadSamples reads .json as one sample, directories recursively, and rejects empty targets", () => {
  const dir = tmp();
  try {
    mkdirSync(path.join(dir, "sub"));
    writeFileSync(path.join(dir, "one.json"), JSON.stringify({ a: 1 }));
    writeFileSync(path.join(dir, "sub/many.jsonl"), jsonl([{ a: 2 }, { a: 3 }]));
    writeFileSync(path.join(dir, "notes.txt"), "ignored");
    assert.equal(loadSamples(dir).values.length, 3);
    mkdirSync(path.join(dir, "empty"));
    assert.throws(() => loadSamples(path.join(dir, "empty")), /No .json or .jsonl/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseOutputSnapshot rejects other files", () => {
  assert.throws(() => parseOutputSnapshot("{}"), /not a Schema-Watch outputs snapshot/);
  assert.throws(() => parseOutputSnapshot("nope"), /not valid JSON/);
});
