import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Optional live contract capture for an explicitly supplied API target.
 * Normal CI uses local builds and tests and does not call this script.
 */
const API = process.env.SCHEMA_WATCH_TARGET;
if (!API) {
  throw new Error("Set SCHEMA_WATCH_TARGET to the API URL you explicitly want to inspect.");
}
const PROXY_PORT = 4590;
const OUT = process.argv[2] ?? "contract.json";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(repoRoot, "packages", "agent", "dist", "main.js");
const workdir = mkdtempSync(path.join(tmpdir(), "schema-watch-ci-"));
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
  const endpoints = ["/api/health", "/api/billing/providers", "/"];
  await new Promise((resolve) => setTimeout(resolve, 2500));

  let successful = 0;
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(`http://localhost:${PROXY_PORT}${endpoint}`);
      console.log(`  ${response.status} ${endpoint}`);
      if (response.ok) successful++;
    } catch (error) {
      console.error(`  failed ${endpoint}: ${error.message}`);
    }
  }

  if (successful === 0) {
    throw new Error(`No successful responses from the explicitly configured target: ${API}`);
  }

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
} finally {
  agent?.kill();
  rmSync(workdir, { recursive: true, force: true });
}
