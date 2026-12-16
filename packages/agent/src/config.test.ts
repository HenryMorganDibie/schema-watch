import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "./config.js";

function project(config: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sw-config-"));
  writeFileSync(path.join(dir, "schema-watch.config.json"), JSON.stringify(config));
  return dir;
}

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("ports fall back to the defaults when neither the file nor the environment sets them", () => {
  withEnv({ SCHEMA_WATCH_PROXY_PORT: undefined, SCHEMA_WATCH_API_PORT: undefined }, () => {
    const config = loadConfig(project({ target: "http://localhost:3001" }));
    assert.equal(config.proxyPort, 4560);
    assert.equal(config.apiPort, 4561);
  });
});

test("a valid port from the environment is used, an invalid one is ignored", () => {
  withEnv({ SCHEMA_WATCH_PROXY_PORT: "5000", SCHEMA_WATCH_API_PORT: "not-a-port" }, () => {
    const config = loadConfig(project({ target: "http://localhost:3001" }));
    assert.equal(config.proxyPort, 5000);
    assert.equal(config.apiPort, 4561);
  });
});

test("there is no default cloud address", () => {
  withEnv({ SCHEMA_WATCH_CLOUD_URL: undefined }, () => {
    assert.equal(loadConfig(project({ target: "http://localhost:3001" })).sync.cloudUrl, undefined);
  });
});
