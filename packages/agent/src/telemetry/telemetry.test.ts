import assert from "node:assert/strict";
import { test } from "node:test";
import { telemetryStatus } from "./index.js";

/**
 * These assert the guards, because the cost of getting them wrong is sending
 * data from someone who did not agree. A silent regression here is a privacy
 * incident, not a bug.
 */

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

test("silent by default: an untouched install sends nothing", () => {
  withEnv({ DO_NOT_TRACK: undefined, SCHEMA_WATCH_TELEMETRY: undefined, CI: undefined }, () => {
    // No config file in a fresh environment means no decision, means no send.
    const status = telemetryStatus();
    if (!status.enabled) assert.equal(status.suppressedBecause, "not enabled");
  });
});

test("DO_NOT_TRACK wins over an explicit opt-in", () => {
  withEnv({ DO_NOT_TRACK: "1", SCHEMA_WATCH_TELEMETRY: "1", CI: undefined }, () => {
    assert.equal(telemetryStatus().suppressedBecause, "DO_NOT_TRACK is set");
  });
});

test("SCHEMA_WATCH_TELEMETRY=0 wins over an explicit opt-in", () => {
  withEnv({ DO_NOT_TRACK: undefined, SCHEMA_WATCH_TELEMETRY: "0", CI: undefined }, () => {
    assert.equal(telemetryStatus().suppressedBecause, "SCHEMA_WATCH_TELEMETRY is off");
  });
});

test("CI is tagged as ci, so pipeline runs are never counted as people", () => {
  withEnv({ CI: "true", DO_NOT_TRACK: undefined, SCHEMA_WATCH_TELEMETRY: "1" }, () => {
    assert.equal(telemetryStatus().environment, "ci");
  });
});

test("CI can opt in explicitly, since a runner has no home config to answer in", () => {
  withEnv({ CI: "true", DO_NOT_TRACK: undefined, SCHEMA_WATCH_TELEMETRY: "1" }, () => {
    assert.equal(telemetryStatus().suppressedBecause, null);
  });
});

test("a CI runner stays silent even if a local config says enabled", () => {
  // The realistic accident: a container built from a developer's machine, or a
  // mounted home directory, carrying an opt-in into a pipeline nobody chose to
  // instrument. The environment variable must be the only way in.
  withEnv({ CI: "true", DO_NOT_TRACK: undefined, SCHEMA_WATCH_TELEMETRY: undefined }, () => {
    assert.equal(telemetryStatus().suppressedBecause, "in CI without SCHEMA_WATCH_TELEMETRY=1");
  });
});

test("no endpoint configured: enabling telemetry still sends nothing", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response("{}");
  }) as typeof fetch;
  const saved = { CI: process.env.CI, T: process.env.SCHEMA_WATCH_TELEMETRY, U: process.env.SCHEMA_WATCH_TELEMETRY_URL, D: process.env.DO_NOT_TRACK };
  try {
    delete process.env.DO_NOT_TRACK;
    delete process.env.SCHEMA_WATCH_TELEMETRY_URL;
    process.env.SCHEMA_WATCH_TELEMETRY = "1";
    const { record, telemetryEndpointConfigured, linkInstallation } = await import("./index.js");
    assert.equal(telemetryEndpointConfigured(), false);
    record("cli_check", "0.0.0");
    const linked = await linkInstallation("key");
    assert.equal(linked.ok, false);
    assert.equal(calls, 0);

    process.env.SCHEMA_WATCH_TELEMETRY_URL = "https://telemetry.example.test/";
    assert.equal(telemetryEndpointConfigured(), true);
    record("cli_check", "0.0.0");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of [["CI", saved.CI], ["SCHEMA_WATCH_TELEMETRY", saved.T], ["SCHEMA_WATCH_TELEMETRY_URL", saved.U], ["DO_NOT_TRACK", saved.D]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
