import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { diffSchemas, inferSchema, mergeSchema, summarizeChange, worstSeverity, type JsonValue, type SchemaChange, type SchemaNode } from "@schema-watch/core";

export interface OutputEntry {
  name: string;
  samples: number;
  /** Samples that were not valid JSON. For a model that should return JSON, this is a signal in itself. */
  invalid: number;
  schema: SchemaNode | null;
}

export interface OutputSnapshot {
  version: 1;
  capturedAt: string;
  outputs: OutputEntry[];
}

export interface OutputDiff {
  name: string;
  baselineSamples: number;
  currentSamples: number;
  changes: SchemaChange[];
  notes: string[];
}

export interface OutputCheckReport {
  diffs: OutputDiff[];
  missingFromCurrent: string[];
  newInCurrent: string[];
  worst: SchemaChange["severity"] | null;
  generatedAt: string;
}

const MAX_SAMPLES = 10_000;
const MAX_FILES = 500;
const MAX_FILE_BYTES = 20_000_000;
const SMALL_BASELINE = 5;

export interface LoadedSamples {
  values: JsonValue[];
  invalid: number;
}

/**
 * Reads samples of a model's JSON output.
 *  - a .jsonl file is one sample per line
 *  - a .json file is one sample (the whole document)
 *  - a directory contributes every .json and .jsonl file under it
 */
export function loadSamples(target: string): LoadedSamples {
  const values: JsonValue[] = [];
  let invalid = 0;
  const files: string[] = [];
  const collect = (p: string): void => {
    if (files.length >= MAX_FILES) return;
    const stat = statSync(p);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        collect(path.join(p, entry.name));
      }
    } else if (stat.isFile() && /\.jsonl?$/i.test(p) && stat.size <= MAX_FILE_BYTES) {
      files.push(p);
    }
  };
  collect(target);
  if (files.length === 0) throw new Error(`No .json or .jsonl samples found at ${target}.`);
  files.sort();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const pieces = /\.jsonl$/i.test(file) ? text.split(/\r?\n/).filter((line) => line.trim()) : [text];
    for (const piece of pieces) {
      if (values.length + invalid >= MAX_SAMPLES) break;
      try {
        values.push(JSON.parse(piece) as JsonValue);
      } catch {
        invalid++;
      }
    }
  }
  return { values, invalid };
}

export function buildOutputEntry(name: string, loaded: LoadedSamples): OutputEntry {
  let schema: SchemaNode | null = null;
  for (const value of loaded.values) {
    const next = inferSchema(value);
    schema = schema ? mergeSchema(schema, next) : next;
  }
  return { name, samples: loaded.values.length, invalid: loaded.invalid, schema };
}

export function buildOutputSnapshot(groups: Record<string, LoadedSamples>, now: Date = new Date()): OutputSnapshot {
  return {
    version: 1,
    capturedAt: now.toISOString(),
    outputs: Object.entries(groups).map(([name, loaded]) => buildOutputEntry(name, loaded)).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function parseOutputSnapshot(text: string): OutputSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The baseline is not valid JSON.");
  }
  const snapshot = parsed as Partial<OutputSnapshot> | null;
  if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.outputs)) throw new Error("The baseline is not a Schema-Watch outputs snapshot (expected version 1 with an outputs array).");
  return snapshot as OutputSnapshot;
}

export function checkOutputs(baseline: OutputSnapshot, current: OutputSnapshot): OutputCheckReport {
  const currentByName = new Map(current.outputs.map((o) => [o.name, o] as const));
  const baselineNames = new Set(baseline.outputs.map((o) => o.name));
  const diffs: OutputDiff[] = [];
  for (const before of baseline.outputs) {
    const after = currentByName.get(before.name);
    if (!after) continue;
    const notes: string[] = [];
    const changes = before.schema && after.schema ? diffSchemas(before.schema, after.schema, "response") : [];
    if (!before.schema || !after.schema) notes.push("One side has no valid samples, so no structural comparison was possible.");
    if (before.samples < SMALL_BASELINE) notes.push(`The baseline has only ${before.samples} sample(s). Fields seen in every sample count as required, so a small baseline can report drift that is just variation. Use more samples.`);
    if (after.samples < SMALL_BASELINE) notes.push(`The current run has only ${after.samples} sample(s), so a field the model sometimes omits may look removed.`);
    const baseRate = before.invalid / Math.max(1, before.samples + before.invalid);
    const nowRate = after.invalid / Math.max(1, after.samples + after.invalid);
    if (after.invalid > 0 && nowRate > baseRate) {
      changes.push({ kind: "type-changed", path: "(whole output)", severity: "WARNING", before: `${before.invalid} unparseable of ${before.samples + before.invalid}`, after: `${after.invalid} unparseable of ${after.samples + after.invalid}` });
    }
    diffs.push({ name: before.name, baselineSamples: before.samples, currentSamples: after.samples, changes, notes });
  }
  const all = diffs.flatMap((d) => d.changes);
  return {
    diffs,
    missingFromCurrent: [...baselineNames].filter((name) => !currentByName.has(name)),
    newInCurrent: current.outputs.filter((o) => !baselineNames.has(o.name)).map((o) => o.name),
    worst: worstSeverity(all),
    generatedAt: new Date().toISOString(),
  };
}

export function failsOutputs(report: OutputCheckReport, failOn: "breaking" | "warning" | "none"): boolean {
  if (failOn === "none") return false;
  if (report.missingFromCurrent.length > 0) return true;
  return report.worst === "BREAKING" || (failOn === "warning" && report.worst === "WARNING");
}

export function renderOutputsConsole(report: OutputCheckReport): string {
  const lines = ["Schema Watch structured-output check", ""];
  for (const diff of report.diffs) {
    lines.push(`${diff.name}  (${diff.baselineSamples} baseline samples, ${diff.currentSamples} now)`);
    if (diff.changes.length === 0) lines.push("    no structural change");
    for (const change of diff.changes) {
      lines.push(`    ${change.severity.padEnd(8)} ${change.kind === "type-changed" && change.path === "(whole output)" ? `unparseable outputs rose: ${change.before} -> ${change.after}` : summarizeChange(change)}`);
    }
    for (const note of diff.notes) lines.push(`    note: ${note}`);
    lines.push("");
  }
  for (const name of report.missingFromCurrent) lines.push(`MISSING  ${name} is in the baseline but was not given this time.`);
  for (const name of report.newInCurrent) lines.push(`NEW      ${name} is not in the baseline.`);
  lines.push("This compares the shape of model output between two sets of samples. It cannot tell you whether the content is correct.");
  return lines.join("\n");
}
