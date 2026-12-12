import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";

export interface WorkHandoff {
  version: 1;
  updatedAt: string;
  agent: string;
  branch?: string;
  commit?: string;
  summary: string;
  completed: string[];
  inProgress: string[];
  decisions: string[];
  blockers: string[];
  nextSteps: string[];
  filesChanged: string[];
  tests: string[];
}

export interface WorkHandoffInput {
  agent: string;
  branch?: string;
  commit?: string;
  summary: string;
  completed?: string[];
  inProgress?: string[];
  decisions?: string[];
  blockers?: string[];
  nextSteps?: string[];
  filesChanged?: string[];
  tests?: string[];
}

export const HANDOFF_FILENAME = "schema-watch.handoff.json";
const MAX_HANDOFF_BYTES = 64 * 1024;
const MAX_ITEMS = 40;
const MAX_ITEM_LENGTH = 2_000;

function cleanList(value: string[] | undefined, field: string): string[] {
  const items = value ?? [];
  if (items.length > MAX_ITEMS) throw new Error(`${field} may contain at most ${MAX_ITEMS} items.`);
  return items.map((item) => {
    const cleaned = item.trim();
    if (!cleaned || cleaned.length > MAX_ITEM_LENGTH) {
      throw new Error(`${field} items must be non-empty and no longer than ${MAX_ITEM_LENGTH} characters.`);
    }
    return cleaned;
  });
}

export function handoffPath(cwd = process.env.SCHEMA_WATCH_CWD ?? process.cwd()): string {
  return path.resolve(cwd, HANDOFF_FILENAME);
}

export function readWorkHandoff(cwd?: string): WorkHandoff | null {
  const file = handoffPath(cwd);
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, "utf8");
  if (Buffer.byteLength(raw, "utf8") > MAX_HANDOFF_BYTES) {
    throw new Error(`Handoff file exceeds ${MAX_HANDOFF_BYTES} bytes and will not be loaded.`);
  }
  const parsed = JSON.parse(raw) as WorkHandoff;
  if (parsed.version !== 1 || typeof parsed.summary !== "string" || typeof parsed.updatedAt !== "string") {
    throw new Error("Handoff file has an unsupported or invalid format.");
  }
  return parsed;
}

export function saveWorkHandoff(input: WorkHandoffInput, cwd?: string): WorkHandoff {
  const handoff: WorkHandoff = {
    version: 1,
    updatedAt: new Date().toISOString(),
    agent: input.agent.trim(),
    branch: input.branch?.trim() || undefined,
    commit: input.commit?.trim() || undefined,
    summary: input.summary.trim(),
    completed: cleanList(input.completed, "completed"),
    inProgress: cleanList(input.inProgress, "inProgress"),
    decisions: cleanList(input.decisions, "decisions"),
    blockers: cleanList(input.blockers, "blockers"),
    nextSteps: cleanList(input.nextSteps, "nextSteps"),
    filesChanged: cleanList(input.filesChanged, "filesChanged"),
    tests: cleanList(input.tests, "tests"),
  };
  if (!handoff.agent || handoff.agent.length > 80) throw new Error("agent is required and must be at most 80 characters.");
  if (!handoff.summary || handoff.summary.length > 8_000) throw new Error("summary is required and must be at most 8,000 characters.");
  for (const [field, value] of [["branch", handoff.branch], ["commit", handoff.commit]] as const) {
    if (value && value.length > 200) throw new Error(`${field} must be at most 200 characters.`);
  }

  const file = handoffPath(cwd);
  const serialized = JSON.stringify(handoff, null, 2) + "\n";
  if (Buffer.byteLength(serialized, "utf8") > MAX_HANDOFF_BYTES) {
    throw new Error(`Handoff exceeds ${MAX_HANDOFF_BYTES} bytes. Shorten the notes and try again.`);
  }
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, serialized, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, file);
  return handoff;
}

export function clearWorkHandoff(cwd?: string): boolean {
  const file = handoffPath(cwd);
  if (!existsSync(file)) return false;
  unlinkSync(file);
  return true;
}
