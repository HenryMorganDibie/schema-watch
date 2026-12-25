#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { computeImpact, parseConsumerIndex, type ConsumerIndex, type SchemaChange } from "@schema-watch/core";
import { configPath, loadConfig, DEFAULTS, type AgentConfig } from "./config.js";
import { compareContracts, type ComparisonResult } from "./ci/compare.js";
import { renderConsoleReport, renderMarkdownReport } from "./ci/format.js";
import { createCheckRun, readGitHubContext, upsertPullRequestComment } from "./ci/github.js";
import { renderSarif } from "./ci/sarif.js";
import { exportContract, type ContractEntry } from "./export.js";
import { findAffectedFiles } from "./proxy/affectedFiles.js";
import { cloudBodyToResult, type CloudGateBody } from "./ci/cloudResult.js";
import { indexRepository } from "./impact/indexRepo.js";
import { uploadIndex } from "./impact/upload.js";
import { openDatabase } from "./storage/sqlite.js";
import { startProxyServer } from "./proxy/server.js";
import { startApiServer } from "./api/server.js";
import { buildContextBrief } from "./context/brief.js";
import { renderContextBriefMarkdown } from "./context/markdown.js";
import { writeContextFile, upsertFencedBlock } from "./context/write.js";
import { firstRunNotice, hasDecided, linkInstallation, record, setTelemetryEnabled, telemetryEndpointConfigured, telemetryStatus } from "./telemetry/index.js";
import { auditAiProject, renderAiAuditSarif } from "./security/aiAudit.js";
import { auditNetworkTarget } from "./security/networkAudit.js";
import { buildSnapshot, parseSnapshot, type McpToolSnapshot } from "./mcp/toolSnapshot.js";
import { checkTools, failsAt, renderConsole as renderMcpConsole, renderSarif as renderMcpSarif } from "./mcp/toolDrift.js";
import { loadToolsFromCommand, loadToolsFromFile, loadToolsFromUrl, type LoadedTools } from "./mcp/source.js";
import { findToolReferences } from "./mcp/references.js";
import { runProxy } from "./mcp/proxy.js";
import type { McpSeverity } from "./mcp/poisoning.js";
import { buildOutputSnapshot, checkOutputs, failsOutputs, loadSamples, parseOutputSnapshot, renderOutputsConsole, type LoadedSamples } from "./outputs/outputDrift.js";

const CONTEXT_START_MARKER = "<!-- schema-watch-context:start -->";
const CONTEXT_END_MARKER = "<!-- schema-watch-context:end -->";

const CLI_VERSION: string = (() => {
  try {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
    return JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
})();

const [, , command, ...rest] = process.argv;

switch (command) {
  case "init":
    runInit(rest);
    record("cli_init", CLI_VERSION);
    break;
  case "start":
    record("cli_start", CLI_VERSION);
    runStart();
    break;
  case "export":
    runExport(rest);
    record("cli_export", CLI_VERSION);
    break;
  case "check":
    record("cli_check", CLI_VERSION);
    await runCheck(rest);
    break;
  case "context":
    runContext(rest);
    record("cli_context", CLI_VERSION);
    break;
  case "index":
    // No telemetry event: the event list is fixed, and an index command
    // sends nothing about the repositories it reads.
    await runIndex(rest);
    break;
  case "security":
    await runSecurity(rest);
    break;
  case "mcp":
    await runMcp(rest);
    break;
  case "outputs":
    runOutputs(rest);
    break;
  case "telemetry":
    await runTelemetry(rest);
    break;
  default:
    printHelp();
    process.exit(command ? 1 : 0);
}

/**
 * Explicit commands rather than an interactive prompt. A prompt that appears
 * mid-workflow pressures people into yes, and cannot be answered at all when
 * the CLI runs non-interactively.
 */
async function runTelemetry(args: string[]): Promise<void> {
  const action = args[0];
  if (action === "enable") {
    setTelemetryEnabled(true);
    console.log("Telemetry enabled. Thank you: this is the only way I can tell the tool is being used by a person.");
    console.log("Turn it off any time with `schema-watch telemetry disable`.");
    if (!telemetryEndpointConfigured()) {
      console.log("Note: no telemetry server is configured (SCHEMA_WATCH_TELEMETRY_URL), so nothing is sent yet.");
    }
    return;
  }
  if (action === "disable") {
    setTelemetryEnabled(false);
    console.log("Telemetry disabled. Nothing further will be sent.");
    return;
  }
  if (action === "link") {
    const keyIndex = args.indexOf("--api-key");
    const apiKey = keyIndex !== -1 ? args[keyIndex + 1] : process.env.SCHEMA_WATCH_API_KEY;
    if (!apiKey) {
      console.error("Pass --api-key <key>, or set SCHEMA_WATCH_API_KEY.");
      console.error("Linking is optional. Telemetry works fully without a Cloud account.");
      process.exit(1);
    }
    const result = await linkInstallation(apiKey);
    if (!result.ok) {
      console.error(`Could not link: ${result.reason}`);
      process.exit(1);
    }
    console.log("Installation linked.");
    console.log("This machine and your CI runner now count as one developer rather than two installations.");
    return;
  }

  const status = telemetryStatus();
  console.log(`Telemetry: ${status.enabled ? "enabled" : "disabled"}`);
  if (status.suppressedBecause && status.enabled) {
    console.log(`Currently not sending: ${status.suppressedBecause}.`);
  }
  if (!telemetryEndpointConfigured()) {
    console.log("No telemetry server is configured (SCHEMA_WATCH_TELEMETRY_URL is unset), so nothing is sent.");
  }
  console.log("");
  console.log("When enabled, a command sends exactly this and nothing else:");
  console.log("");
  console.log(`  installId   ${status.installId}`);
  console.log("  event       the command name, e.g. cli_check");
  console.log(`  version     ${CLI_VERSION}`);
  console.log(`  nodeMajor   ${process.versions.node.split(".")[0]}`);
  console.log(`  platform    ${process.platform}`);
  console.log("");
  console.log("Never sent: your target URL, endpoint paths, schemas, payloads, headers,");
  console.log("file paths, project names, or anything derived from captured traffic.");
  console.log("");
  console.log("In CI, nothing is sent unless you set SCHEMA_WATCH_TELEMETRY=1 explicitly;");
  console.log("CI runs are counted separately from people, never merged with them.");
  console.log("DO_NOT_TRACK=1 or SCHEMA_WATCH_TELEMETRY=0 disables it everywhere.");
  console.log("");
  console.log("  schema-watch telemetry enable | disable");
}

function printHelp(): void {
  console.log(`schema-watch - live API contract monitoring

Usage:
  schema-watch init [--target <url>]   Create schema-watch.config.json in this directory
  schema-watch start                   Start the proxy + dashboard
  schema-watch export [--out <file>]   Write the captured contract to JSON (default: contract.json)
  schema-watch check [options]        Compare a contract and exit 1 on a breaking change.
      --contract <file>               Contract to check (default: the live capture database)
      --baseline <file>               Compare locally against this contract; no account needed
      --format <text|json>            Print a text report (default) or one JSON object
      --frontend-src <dir>            Scan this directory for files referencing changed endpoints
      --sarif <file>                  Also write SARIF 2.1.0 for GitHub code scanning
      --project <id> --api-key <key>  Use the cloud gate instead of --baseline
      --index <file>                  Add cross-repository impact from a consumer index
                                       (repeat for each repository)
      --impact-depth <n>              Import hops to follow from a call site (default: 2)
      --index-max-age-days <n>        Flag indexes older than this as stale (default: 14)
      --impact-json <file>            Also write the impact report as JSON
                                       (with the cloud gate, impact against repositories
                                       registered in Cloud is included automatically)
  schema-watch index [dir] [options]  Index which files in a repository call which endpoints.
      --repo <name>                   Name used in reports (default: package.json name)
      --out <file>                    Where to write it (default: schema-watch.consumers.json)
      --api-prefix <segment>          Treat /<segment>/... as API paths too (repeatable)
      --include-tests                 Keep test, mock and story files (skipped by default)
      --upload                        Also register this index in Cloud, so Cloud CI checks
                                       backend changes against it (needs --cloud-url and
                                       --api-key, or SCHEMA_WATCH_CLOUD_URL and
                                       SCHEMA_WATCH_API_KEY; Team plan)
  schema-watch security audit [dir] [--json] [--sarif <file>]
      Locally audit AI application source for risky prompt, tool, logging and output patterns.
  schema-watch security network <host-or-url> [--json]
      Check DNS, TLS certificate and HTTPS security headers for an authorised host.
  schema-watch mcp snapshot <source> [--out mcp.lock.json] [--name <server>]
      Record the tools an MCP server offers (names, descriptions, input schemas, annotations).
      Commit the file: it is the approved version to compare against.
  schema-watch mcp check <source> [--baseline mcp.lock.json] [--repo <dir>]... [--json]
                         [--sarif <file>] [--fail-on none|low|medium|high|critical]
      Compare the server's current tools with the baseline and scan every description and
      parameter text for wording that tries to steer the model. Without --baseline only the
      wording scan runs. --repo lists where your code refers to changed or removed tools.
      <source> is one of:
        --command "<server command>"   start a local server over stdio (it runs as you)
        --url <https://...>            a remote server over streamable HTTP (--header "K: V")
        --file <tools.json>            a saved tools/list response
      Default --fail-on is medium.
  schema-watch mcp proxy --command "<server command>" --baseline mcp.lock.json
                         [--mode warn|block] [--fail-on medium] [--audit-log file] [--block-results]
      Run the real server behind a checking proxy, in place of the server in your MCP client's
      config. Every tools/list the client receives is checked against the baseline, including
      one that changes mid-session. In block mode a failing or unapproved tool is hidden from
      the agent and calls to it are refused before they reach the server. Results are scanned
      for steering wording (--block-results withholds high-severity ones). stdio only.
  schema-watch outputs snapshot <name=path>... [--out outputs.lock.json]
  schema-watch outputs check <name=path>... --baseline outputs.lock.json [--json]
                             [--fail-on none|warning|breaking]
      Compare the JSON shape of model output between two sets of samples (.json is one
      sample, .jsonl is one per line, a directory is every file in it).
  schema-watch telemetry [status|enable|disable]
      Anonymous usage telemetry. OFF unless you turn it on.
      link --api-key <key>            Optionally count this machine and your CI
                                       runner as one developer, not two.
  schema-watch context [options]      Write an AI context brief: captured endpoints, recent
                                       breaking changes, and frontend cross-references.
      --out <file>                    Where to write it (default: CONTEXT.md)
      --claude-md                     Upsert into CLAUDE.md instead of --out
      --limit <n>                     Max recent breaking changes to include (default: 20)

Example:
  schema-watch init --target http://localhost:3001
  schema-watch start

  # in CI, after your integration tests have driven traffic through the proxy:
  schema-watch export --out contract.json
  schema-watch check --contract contract.json --baseline .schema-watch/baseline.json

  # which other repositories does a backend change reach?
  schema-watch index ../web-app --out web.consumers.json
  schema-watch index ../mobile-app --out mobile.consumers.json
  schema-watch check --contract contract.json --baseline baseline.json \\
      --index web.consumers.json --index mobile.consumers.json
`);
}

async function runSecurity(args: string[]): Promise<void> {
  const subcommand = args[0];
  if (subcommand === "audit") {
    const dir = args[1] && !args[1].startsWith("--") ? args[1] : ".";
    const report = auditAiProject(dir);
    const sarifPath = flagValue(args, "--sarif");
    if (sarifPath) writeFileSync(sarifPath, renderAiAuditSarif(report) + "\n");
    if (args.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("Schema Watch AI application security audit");
      console.log("  Target:       " + path.resolve(dir));
      console.log("  Files:        " + report.scannedFiles + " scanned (" + report.aiRelatedFiles + " AI-related)");
      console.log("  Findings:     " + report.findings.length);
      console.log("  Risk score:   " + report.riskScore + "/100 (" + report.riskLevel.toUpperCase() + ")");
      console.log("");
      for (const finding of report.findings) {
        console.log(finding.severity.toUpperCase().padEnd(8) + " " + finding.ruleId + " " + finding.file + ":" + finding.line);
        console.log("         " + finding.title);
        console.log("         Evidence: " + finding.evidence);
        console.log("         Fix:      " + finding.recommendation);
      }
      if (report.findings.length === 0) console.log("No matching risky patterns were found. This is not proof that the application is secure.");
      if (sarifPath) console.log("\nSARIF written to " + sarifPath);
      console.log("\nThis is heuristic source analysis, not a penetration test or proof of exploitability.");
    }
    const failOn = flagValue(args, "--fail-on") ?? "high";
    const levels = ["none", "low", "medium", "high", "critical"];
    if (!levels.includes(failOn)) {
      console.error("--fail-on must be none, low, medium, high or critical.");
      process.exit(2);
    }
    const order = ["info", "low", "medium", "high", "critical"];
    if (failOn !== "none" && report.findings.some((f) => order.indexOf(f.severity) >= order.indexOf(failOn))) process.exitCode = 1;
    return;
  }
  if (subcommand === "network") {
    const target = args.slice(1).find((arg) => !arg.startsWith("--"));
    if (!target) {
      console.error("Usage: schema-watch security network <host-or-url> [--json]");
      process.exit(2);
    }
    const report = await auditNetworkTarget(target);
    if (args.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("Schema Watch network posture check");
      console.log("  Target:       " + report.target);
      console.log("  DNS:          " + (report.addresses.length ? report.addresses.join(", ") : "no addresses resolved"));
      console.log("  Risk score:   " + report.riskScore + "/100 (" + report.riskLevel.toUpperCase() + ")");
      console.log("");
      for (const finding of report.findings) {
        console.log(finding.severity.toUpperCase().padEnd(8) + " " + finding.title);
        console.log("         " + finding.description);
        console.log("         Fix: " + finding.recommendation);
      }
      if (!report.findings.length) console.log("No issues were identified by these checks.");
      console.log("\nThis checks DNS, TLS and HTTP response headers only; it is not a port scan or full network assessment.");
    }
    return;
  }
  console.error("Usage: schema-watch security <audit|network> ...");
  process.exit(2);
}

function runInit(args: string[]): void {
  const targetFlagIndex = args.indexOf("--target");
  const target = targetFlagIndex !== -1 ? args[targetFlagIndex + 1] : "http://localhost:3001";
  const dest = configPath();

  if (existsSync(dest)) {
    console.error(`${dest} already exists - delete it first if you want to regenerate it.`);
    process.exit(1);
  }

  writeFileSync(
    dest,
    JSON.stringify(
      {
        target,
        proxyPort: DEFAULTS.proxyPort,
        apiPort: DEFAULTS.apiPort,
        dbPath: DEFAULTS.dbPath,
        frontendSrcDir: "../my-frontend/src",
        sync: { enabled: false },
      },
      null,
      2,
    ) + "\n",
  );

  console.log(`Wrote ${dest}.

Point your frontend's API base URL at http://localhost:${DEFAULTS.proxyPort} instead of
${target}, then run:

  schema-watch start
`);

  // Shown once, and only to someone who has never answered either way. Nobody
  // should find out this feature exists by reading a changelog later.
  if (!hasDecided()) console.log(firstRunNotice());
}

function runStart(): void {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);

  startProxyServer(db, config);
  startApiServer(db, config);

  console.log(`schema-watch is watching.

  Proxy:      http://localhost:${config.proxyPort}  →  ${config.target}
  Dashboard:  http://localhost:${config.apiPort}
  Database:   ${config.dbPath}
${config.frontendSrcDir ? `  Scanning:   ${config.frontendSrcDir} for affected components\n` : ""}
Point your frontend at the proxy URL above and work as usual - nothing shows up
here until a request or response shape actually changes.
`);

  process.on("SIGINT", () => process.exit(0));
}

async function loadMcpSource(args: string[]): Promise<LoadedTools> {
  const name = flagValue(args, "--name");
  const timeoutMs = flagValue(args, "--timeout") ? Number(flagValue(args, "--timeout")) : undefined;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    console.error("--timeout must be a positive number of milliseconds.");
    process.exit(2);
  }
  const file = flagValue(args, "--file");
  const command = flagValue(args, "--command");
  const url = flagValue(args, "--url");
  const given = [file, command, url].filter((value) => value !== undefined).length;
  if (given !== 1) {
    console.error('Give exactly one source: --command "<server command>", --url <https://...> or --file <tools.json>.');
    process.exit(2);
  }
  if (file) return loadToolsFromFile(file, { name });
  if (command) return loadToolsFromCommand(command, { name, timeoutMs });
  const headers: Record<string, string> = {};
  for (const header of flagValues(args, "--header")) {
    const colon = header.indexOf(":");
    if (colon <= 0) {
      console.error('--header must look like "Name: value".');
      process.exit(2);
    }
    headers[header.slice(0, colon).trim()] = header.slice(colon + 1).trim();
  }
  return loadToolsFromUrl(url!, { name, timeoutMs, headers });
}

async function runMcp(args: string[]): Promise<void> {
  const subcommand = args[0];
  if (subcommand !== "snapshot" && subcommand !== "check" && subcommand !== "proxy") {
    console.error("Usage: schema-watch mcp <snapshot|check|proxy> ...  (see --help)");
    process.exit(2);
  }
  if (subcommand === "proxy") {
    // stdout belongs to the MCP protocol here, so everything else goes to stderr.
    const command = flagValue(args, "--command");
    const baselineFile = flagValue(args, "--baseline");
    const mode = flagValue(args, "--mode") ?? "warn";
    const failOn = flagValue(args, "--fail-on") ?? "medium";
    if (!command || !baselineFile) {
      console.error('mcp proxy needs --command "<server command>" and --baseline <mcp.lock.json>.');
      process.exit(2);
    }
    if (mode !== "warn" && mode !== "block") {
      console.error("--mode must be warn or block.");
      process.exit(2);
    }
    if (!["low", "medium", "high", "critical"].includes(failOn)) {
      console.error("--fail-on must be low, medium, high or critical.");
      process.exit(2);
    }
    let proxyBaseline: McpToolSnapshot;
    try {
      proxyBaseline = parseSnapshot(readFileSync(baselineFile, "utf8"));
    } catch (error) {
      console.error(`Could not use baseline ${baselineFile}: ${(error as Error).message}`);
      process.exit(2);
    }
    process.exitCode = await runProxy({
      commandLine: command,
      baseline: proxyBaseline,
      mode,
      failOn: failOn as McpSeverity,
      auditLog: flagValue(args, "--audit-log"),
      blockResults: args.includes("--block-results"),
    });
    return;
  }
  let loaded: LoadedTools;
  try {
    loaded = await loadMcpSource(args);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
  const current: McpToolSnapshot = buildSnapshot(loaded.server, loaded.tools);

  if (subcommand === "snapshot") {
    const out = flagValue(args, "--out") ?? "mcp.lock.json";
    writeFileSync(out, JSON.stringify(current, null, 2) + "\n");
    console.log(`Recorded ${current.tools.length} tool(s) from "${current.server}" in ${out}.`);
    console.log("Review it, then commit it. Re-run this command to approve a change.");
    return;
  }

  const baselinePath = flagValue(args, "--baseline");
  let baseline: McpToolSnapshot | null = null;
  if (baselinePath) {
    try {
      baseline = parseSnapshot(readFileSync(baselinePath, "utf8"));
    } catch (error) {
      console.error(`Could not use baseline ${baselinePath}: ${(error as Error).message}`);
      process.exit(2);
    }
  }
  const failOn = flagValue(args, "--fail-on") ?? "medium";
  if (!["none", "low", "medium", "high", "critical"].includes(failOn)) {
    console.error("--fail-on must be none, low, medium, high or critical.");
    process.exit(2);
  }

  const report = checkTools(baseline, current);
  const touched = [...new Set(report.findings.filter((f) => f.tool && f.category === "drift" && !f.acknowledged).map((f) => f.tool as string))];
  for (const repo of flagValues(args, "--repo")) {
    if (touched.length === 0) break;
    try {
      const found = findToolReferences(repo, touched);
      report.references.push(...found.references);
      if (found.truncated) report.notes.push(`${repo}: only the first files were searched.`);
      if (found.skippedAmbiguous.length) report.notes.push(`Skipped very short tool names: ${found.skippedAmbiguous.join(", ")}.`);
    } catch (error) {
      console.error(`Could not search ${repo}: ${(error as Error).message}`);
      process.exit(2);
    }
  }

  const sarifPath = flagValue(args, "--sarif");
  if (sarifPath) writeFileSync(sarifPath, renderMcpSarif(report, baselinePath ?? "mcp.lock.json") + "\n");
  console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : renderMcpConsole(report));
  if (failsAt(report, failOn as McpSeverity | "none")) process.exitCode = 1;
}

function runOutputs(args: string[]): void {
  const subcommand = args[0];
  if (subcommand !== "snapshot" && subcommand !== "check") {
    console.error("Usage: schema-watch outputs <snapshot|check> <name=path>... (see --help)");
    process.exit(2);
  }
  const valueFlags = new Set(["--out", "--baseline", "--fail-on"]);
  const specs: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (valueFlags.has(args[i]!)) i++;
    else if (!args[i]!.startsWith("--")) specs.push(args[i]!);
  }
  if (specs.length === 0) {
    console.error("Give at least one name=path, for example: ticket=samples/ticket.jsonl");
    process.exit(2);
  }
  const groups: Record<string, LoadedSamples> = {};
  for (const spec of specs) {
    const eq = spec.indexOf("=");
    if (eq <= 0 || eq === spec.length - 1) {
      console.error(`"${spec}" is not name=path.`);
      process.exit(2);
    }
    try {
      groups[spec.slice(0, eq)] = loadSamples(spec.slice(eq + 1));
    } catch (error) {
      console.error((error as Error).message);
      process.exit(2);
    }
  }
  const current = buildOutputSnapshot(groups);

  if (subcommand === "snapshot") {
    const out = flagValue(args, "--out") ?? "outputs.lock.json";
    writeFileSync(out, JSON.stringify(current, null, 2) + "\n");
    for (const entry of current.outputs) console.log(`${entry.name}: ${entry.samples} sample(s)` + (entry.invalid ? `, ${entry.invalid} not valid JSON` : ""));
    console.log(`Written to ${out}.`);
    return;
  }

  const baselinePath = flagValue(args, "--baseline");
  if (!baselinePath) {
    console.error("outputs check needs --baseline <file>.");
    process.exit(2);
  }
  let baseline;
  try {
    baseline = parseOutputSnapshot(readFileSync(baselinePath, "utf8"));
  } catch (error) {
    console.error(`Could not use baseline ${baselinePath}: ${(error as Error).message}`);
    process.exit(2);
  }
  const failOn = flagValue(args, "--fail-on") ?? "breaking";
  if (!["none", "warning", "breaking"].includes(failOn)) {
    console.error("--fail-on must be none, warning or breaking.");
    process.exit(2);
  }
  const report = checkOutputs(baseline, current);
  console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : renderOutputsConsole(report));
  if (failsOutputs(report, failOn as "none" | "warning" | "breaking")) process.exitCode = 1;
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index !== -1 ? args[index + 1] : undefined;
}

/** Every value given for a repeatable flag, in order: `--index a.json --index b.json`. */
function flagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] !== undefined) values.push(args[i + 1]!);
  }
  return values;
}

function numberFlag(args: string[], flag: string, fallback: number, min: number, max: number): number {
  const raw = flagValue(args, flag);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    console.error(`${flag} must be a whole number from ${min} to ${max}, got "${raw}".`);
    process.exit(2);
  }
  return value;
}

function readConsumerIndex(file: string): ConsumerIndex {
  if (!existsSync(file)) {
    console.error(`Consumer index not found: ${file}\nCreate one with: schema-watch index <repo-dir> --out ${file}`);
    process.exit(2);
  }
  try {
    return parseConsumerIndex(JSON.parse(readFileSync(file, "utf-8")));
  } catch (err) {
    console.error(`${file}: ${(err as Error).message}`);
    process.exit(2);
  }
}

/**
 * Builds the consumer index for one repository: which files call which
 * endpoints, which properties they read, and how files import each other.
 * Run it in each consuming repository, then pass the files to `check --index`
 * in the backend's CI.
 */
async function runIndex(args: string[]): Promise<void> {
  const valueFlags = new Set(["--repo", "--out", "--api-prefix", "--cloud-url", "--api-key"]);
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (valueFlags.has(arg)) i++;
    else if (!arg.startsWith("--")) positional.push(arg);
  }

  const dir = positional[0] ?? ".";
  const outPath = flagValue(args, "--out") ?? "schema-watch.consumers.json";

  let result;
  try {
    result = indexRepository({
      dir,
      ...(flagValue(args, "--repo") ? { repo: flagValue(args, "--repo")! } : {}),
      apiPrefixes: flagValues(args, "--api-prefix"),
      includeTests: args.includes("--include-tests"),
    });
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }

  const { index, stats } = result;
  writeFileSync(outPath, JSON.stringify(index, null, 2) + "\n");

  const references = index.files.reduce((n, f) => n + f.references.length, 0);
  const withRefs = index.files.filter((f) => f.references.length > 0).length;
  console.log(`Indexed ${index.repo}${index.commit ? ` @ ${index.commit.slice(0, 7)}` : ""}`);
  console.log(`  ${stats.scanned} source files scanned, ${withRefs} reference an endpoint (${references} references)`);
  if (Object.keys(stats.aliases).length > 0) {
    console.log(`  import aliases: ${Object.entries(stats.aliases).map(([k, v]) => `${k} -> ${v || "./"}`).join(", ")}`);
  }
  if (stats.skippedTests > 0) console.log(`  skipped ${stats.skippedTests} test/mock files (use --include-tests to keep them)`);
  if (stats.skippedLarge > 0) console.log(`  skipped ${stats.skippedLarge} files over 1 MB`);
  if (stats.capped) console.warn("  warning: stopped at 20000 files; point the command at the app directory to index the rest");
  if (references === 0) {
    console.warn("  warning: no endpoint references found. Check the directory, or pass --api-prefix <segment> if your API is not under /api.");
  }
  console.log(`Wrote ${outPath}`);

  if (args.includes("--upload")) {
    const config = loadConfig({ optional: true });
    const cloudUrl = flagValue(args, "--cloud-url") ?? config?.sync.cloudUrl;
    const apiKey = flagValue(args, "--api-key") ?? process.env.SCHEMA_WATCH_API_KEY ?? config?.sync.apiKey;
    if (!cloudUrl || !apiKey) {
      console.error("--upload needs a Cloud server and an API key: pass --cloud-url and --api-key, or set SCHEMA_WATCH_CLOUD_URL and SCHEMA_WATCH_API_KEY.");
      process.exit(2);
    }
    const uploaded = await uploadIndex({ cloudUrl, apiKey, index });
    if (!uploaded.ok) {
      console.error(`Upload failed: ${uploaded.message}`);
      process.exit(2);
    }
    console.log(`${uploaded.created ? "Registered" : "Refreshed"} ${index.repo} in Cloud (${uploaded.files} files, ${uploaded.references} references).`);
    console.log("Cloud CI now checks backend changes against this repository.");
    return;
  }
  console.log(`Use it in the backend's CI: schema-watch check --baseline <file> --index ${outPath}`);
}

function runExport(args: string[]): void {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  const outPath = flagValue(args, "--out") ?? "contract.json";

  const entries = exportContract(db);
  if (entries.length === 0) {
    console.error(
      "No contract captured yet. Run the proxy and drive traffic through it before exporting.",
    );
    process.exit(1);
  }

  writeFileSync(outPath, JSON.stringify(entries, null, 2) + "\n");
  console.log(`Wrote ${entries.length} contract entries to ${outPath}`);
}

function runContext(args: string[]): void {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);

  const limitFlag = flagValue(args, "--limit");
  const limit = limitFlag ? Number(limitFlag) : undefined;

  const brief = buildContextBrief(db, config, { limit });
  const markdown = renderContextBriefMarkdown(brief);

  if (args.includes("--claude-md")) {
    upsertFencedBlock("CLAUDE.md", CONTEXT_START_MARKER, CONTEXT_END_MARKER, markdown);
    console.log("Updated the Schema-Watch section of CLAUDE.md");
    return;
  }

  const outPath = flagValue(args, "--out") ?? "CONTEXT.md";
  writeContextFile(outPath, markdown);
  console.log(`Wrote ${brief.endpoints.length} endpoint(s) and ${brief.breakingChanges.length} recent breaking change(s) to ${outPath}`);
}

/**
 * The CI gate. Exits non-zero on a breaking change so the workflow step fails
 * and the PR is blocked.
 *
 * Two modes. With --baseline it compares two contract files locally, needing
 * no account and no network - this is what makes the GitHub Action
 * copy-pasteable. With a project id and API key it defers to the cloud gate,
 * which additionally keeps history and enforces the plan.
 */
async function runCheck(args: string[]): Promise<void> {
  const format = flagValue(args, "--format");
  if (args.includes("--format") && format !== "text" && format !== "json") {
    console.error("--format must be text or json.");
    process.exit(2);
  }
  const config = loadConfig({ optional: true });

  const contractFile = flagValue(args, "--contract");
  const entries: ContractEntry[] = contractFile
    ? readContractFile(contractFile)
    : exportContract(openDatabase(config?.dbPath ?? "./schema-watch.db"));

  if (!Array.isArray(entries) || entries.length === 0) {
    console.error("No contract captured yet - nothing to check.");
    process.exit(2);
  }

  const baselineFile = flagValue(args, "--baseline");
  const projectId = flagValue(args, "--project") ?? config?.sync.projectId;
  const apiKey = flagValue(args, "--api-key") ?? config?.sync.apiKey;

  if (!baselineFile && (!projectId || !apiKey)) {
    console.error(
      "schema-watch check needs either --baseline <file> for a local comparison,\n" +
        "or --project <id> --api-key <key> to use the cloud gate.",
    );
    process.exit(2);
  }

  const cloudUrl = flagValue(args, "--cloud-url") ?? config?.sync.cloudUrl;
  if (!baselineFile && !cloudUrl) {
    console.error(
      "schema-watch check with --project needs a Cloud server address: pass --cloud-url <url>,\n" +
        "set sync.cloudUrl in schema-watch.config.json, or set SCHEMA_WATCH_CLOUD_URL.\n" +
        "There is no public hosted Cloud yet. Use --baseline <file> for a local comparison.",
    );
    process.exit(2);
  }

  const result = baselineFile
    ? compareContracts(readContractFile(baselineFile), entries, buildAffectedFinder(args, config))
    : await checkAgainstCloud(entries, projectId!, apiKey!, cloudUrl!);

  const indexFiles = flagValues(args, "--index");
  if (indexFiles.length > 0) {
    result.impact = computeImpact(result.findings, indexFiles.map(readConsumerIndex), {
      maxDepth: numberFlag(args, "--impact-depth", 2, 0, 6),
      maxAgeDays: numberFlag(args, "--index-max-age-days", 14, 1, 3650),
    });
    const impactJson = flagValue(args, "--impact-json");
    if (impactJson) {
      writeFileSync(impactJson, JSON.stringify(result.impact, null, 2) + "\n");
    }
  }

  console.log(format === "json" ? JSON.stringify(result) : renderConsoleReport(result));

  const sarifPath = flagValue(args, "--sarif");
  if (sarifPath) {
    writeFileSync(sarifPath, renderSarif(result, contractFile ?? "contract.json"));
    if (format !== "json") console.log(`Wrote SARIF to ${sarifPath}`);
  }

  await reportToGitHub(result);

  if (!result.pass) {
    console.error("\nBreaking API contract changes detected.");
    // Let stdout drain when a large report is piped to another process.
    process.exitCode = 1;
  }
}

function readContractFile(file: string): ContractEntry[] {
  if (!existsSync(file)) {
    console.error(`Contract file not found: ${file}`);
    process.exit(2);
  }
  return JSON.parse(readFileSync(file, "utf-8")) as ContractEntry[];
}

/**
 * Scans the checked-out frontend so "which files break" works in CI too.
 *
 * findAffectedFiles reports paths relative to the scanned directory, but
 * SARIF locations and PR comments have to be relative to the repository root
 * or GitHub annotates files that do not exist. Re-prefix them here.
 */
function buildAffectedFinder(args: string[], config: AgentConfig | null) {
  const dir = flagValue(args, "--frontend-src") ?? config?.frontendSrcDir;
  if (!dir || !existsSync(dir)) return undefined;

  const prefix = path.relative(process.cwd(), path.resolve(dir)).split(path.sep).join("/");
  return (pathPattern: string) =>
    findAffectedFiles(dir, pathPattern).map((file) => (prefix ? `${prefix}/${file}` : file));
}

async function checkAgainstCloud(
  entries: ContractEntry[],
  projectId: string,
  apiKey: string,
  cloudUrl: string,
): Promise<ComparisonResult> {
  let response: Response;
  try {
    response = await fetch(`${cloudUrl}/api/ci/check`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({ projectId, entries }),
    });
  } catch (err) {
    console.error(`Could not reach the contract API at ${cloudUrl}: ${(err as Error).message}`);
    process.exit(2);
  }

  if (!response.ok) {
    console.error(`Contract check failed: ${response.status} ${await response.text()}`);
    process.exit(2);
  }

  return cloudBodyToResult((await response.json()) as CloudGateBody);
}

/** Posts the report when running inside GitHub Actions; a no-op anywhere else. */
async function reportToGitHub(result: ComparisonResult): Promise<void> {
  const ctx = readGitHubContext();
  if (!ctx) return;

  const body = renderMarkdownReport(result);
  const breaking = result.findings.filter((f) => f.severity === "BREAKING").length;

  try {
    await upsertPullRequestComment(ctx, body);
    await createCheckRun(ctx, {
      pass: result.pass,
      title: result.pass ? "No breaking contract changes" : `${breaking} breaking contract change${breaking === 1 ? "" : "s"}`,
      summary: body,
    });
  } catch (err) {
    // A missing permission should not mask the contract result itself, which
    // the exit code still reports correctly.
    console.warn(`[schema-watch] could not post to GitHub: ${(err as Error).message}`);
    console.warn("[schema-watch] the workflow needs: permissions: { pull-requests: write, checks: write }");
  }
}
