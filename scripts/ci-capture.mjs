import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Captures the deployed API contract. An unavailable/paid-gated upstream
 * should skip this live integration check, not fail unrelated pull requests.
 */
const API = process.env.SCHEMA_WATCH_TARGET ?? "https://schema-watch-server-sigma.vercel.app";
const PROXY_PORT = 4590;
const OUT = process.argv[2] ?? "contract.json";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(repoRoot, "packages", "agent", "dist", "cli.js");
const workdir = mkdtempSync(path.join(tmpdir(), "schema-watch-ci-"));
const output = (name, value) => {
  if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`, { flag: "a" });
};
const summary = (message) => {
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`, { flag: "a" });
};
let agent;

try {
  writeFileSync(
    path.join(workdir, "schema-watch.config.json"),
    JSON.stringify({
      target: API,
      proxyPort: PROXY_PORT,
      apiPort: PROXY_PORT + 1,
      dbPath: path.join(workdir, "ci.db"),
      sync: { enabled: false },
    }, null, 2),
  );

  agent = spawn(process.execPath, [cli, "start"], { cwd: workdir, stdio: "inherit" });
  const ENDPOINTS = ["/api/health", "/api/billing/providers", "/"];
  await new Promise((resolve) => setTimeout(resolve, 2500));

  let successful = 0;
  for (const endpoint of ENDPOINTS) {
    try {
      const res = await fetch(`http://localhost:${PROXY_PORT}${endpoint}`);
      console.log(`  ${res.status} ${endpoint}`);
      if (res.ok) successful++;
    } catch (err) {
      console.error(`  failed ${endpoint}: ${err.message}`);
    }
  }

  if (successful === 0) {
    const message = `Live contract check skipped: ${API} returned no successful (2xx) responses. Check deployment availability/billing, then rerun this workflow.\n`;
    console.warn(message.trim());
    summary(`> **Live contract check skipped.** The configured upstream (${API}) returned no successful (2xx) responses. Build and code checks still ran; rerun after the deployment is reachable.`);
    output("captured", "false");
  } else {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const exportProc = spawn(process.execPath, [cli, "export", "--out", "contract.json"], {
      cwd: workdir,
      stdio: "inherit",
    });
    const exitCode = await new Promise((resolve) => exportProc.on("close", resolve));
    const generated = path.join(workdir, "contract.json");
    if (exitCode !== 0 || !existsSync(generated)) {
      throw new Error("Contract export failed despite successful upstream responses.");
    }
    copyFileSync(generated, path.resolve(OUT));
    console.log(`Wrote ${OUT}`);
    output("captured", "true");
  }
} finally {
  agent?.kill();
  rmSync(workdir, { recursive: true, force: true });
}
