import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { clearWorkHandoff, readWorkHandoff, saveWorkHandoff } from "./handoff.js";

test("handoff can be saved, loaded and cleared", () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "schema-watch-handoff-"));
  try {
    const saved = saveWorkHandoff({
      agent: "claude-code",
      branch: "feature/example",
      summary: "Implementing shared context",
      completed: ["Added MCP tool"],
      inProgress: ["Writing tests"],
      decisions: ["Use a Git-tracked JSON checkpoint"],
      blockers: [],
      nextSteps: ["Run the test suite"],
      filesChanged: ["packages/mcp/src/index.ts"],
      tests: ["Not run yet"],
    }, cwd);

    assert.equal(saved.agent, "claude-code");
    assert.equal(readWorkHandoff(cwd)?.summary, "Implementing shared context");
    assert.equal(clearWorkHandoff(cwd), true);
    assert.equal(readWorkHandoff(cwd), null);
    assert.equal(clearWorkHandoff(cwd), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("handoff rejects empty summaries and oversized lists", () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "schema-watch-handoff-"));
  try {
    assert.throws(() => saveWorkHandoff({ agent: "codex", summary: " " }, cwd), /summary is required/);
    assert.throws(() => saveWorkHandoff({ agent: "codex", summary: "ok", completed: Array(41).fill("task") }, cwd), /at most 40/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
