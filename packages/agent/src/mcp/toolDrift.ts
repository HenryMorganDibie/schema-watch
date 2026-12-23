import { canonicalJson, type McpToolEntry, type McpToolSnapshot } from "./toolSnapshot.js";
import { collectTexts, maxSeverity, scanTool, severityRank, visible, type McpSeverity, type PoisonFinding } from "./poisoning.js";

export interface McpFinding {
  ruleId: string;
  category: "drift" | "poisoning";
  severity: McpSeverity;
  tool: string | null;
  title: string;
  detail: string;
  evidence?: string;
  before?: string;
  after?: string;
  /** Poisoning findings that were already present in the baseline are kept but do not fail the check. */
  acknowledged?: boolean;
}

export interface McpReference {
  tool: string;
  repo: string;
  file: string;
  line: number;
  confidence: "high" | "medium";
}

export interface McpCheckReport {
  server: string;
  baselineCapturedAt: string | null;
  baselineToolCount: number | null;
  currentToolCount: number;
  findings: McpFinding[];
  references: McpReference[];
  notes: string[];
  generatedAt: string;
}

interface SchemaDelta {
  kind: "param-added" | "param-removed" | "type-changed" | "required-added" | "required-removed" | "enum-changed";
  path: string;
  detail: string;
  severity: McpSeverity;
}

const MAX_DEPTH = 12;
const MAX_DELTAS_PER_TOOL = 20;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const typeOf = (node: Record<string, unknown>): string =>
  Array.isArray(node.type) ? node.type.join("|") : typeof node.type === "string" ? node.type : "unspecified";
const requiredSet = (node: Record<string, unknown>): Set<string> =>
  new Set(Array.isArray(node.required) ? node.required.filter((item): item is string => typeof item === "string") : []);

/** Structural comparison of two JSON Schemas as MCP tools use them (properties, required, type, enum, items). */
export function diffInputSchemas(before: unknown, after: unknown): SchemaDelta[] {
  const out: SchemaDelta[] = [];
  const walk = (b: unknown, a: unknown, trail: string, depth: number): void => {
    if (depth > MAX_DEPTH || out.length >= MAX_DELTAS_PER_TOOL || !isRecord(b) || !isRecord(a)) return;
    const label = trail || "(root)";
    if (typeOf(b) !== typeOf(a)) {
      out.push({ kind: "type-changed", path: label, detail: `type ${typeOf(b)} became ${typeOf(a)}`, severity: "medium" });
    }
    if (Array.isArray(b.enum) && Array.isArray(a.enum) && canonicalJson(b.enum) !== canonicalJson(a.enum)) {
      out.push({ kind: "enum-changed", path: label, detail: "the allowed values changed", severity: "low" });
    }
    const bProps = isRecord(b.properties) ? b.properties : {};
    const aProps = isRecord(a.properties) ? a.properties : {};
    const bReq = requiredSet(b);
    const aReq = requiredSet(a);
    for (const name of new Set([...Object.keys(bProps), ...Object.keys(aProps)])) {
      const child = trail ? `${trail}.${name}` : name;
      if (!(name in bProps)) {
        const required = aReq.has(name);
        out.push({
          kind: "param-added",
          path: child,
          detail: required ? "a required parameter was added" : "an optional parameter was added",
          severity: required ? "medium" : "low",
        });
      } else if (!(name in aProps)) {
        out.push({ kind: "param-removed", path: child, detail: "a parameter was removed", severity: "medium" });
      } else {
        if (aReq.has(name) && !bReq.has(name)) out.push({ kind: "required-added", path: child, detail: "the parameter became required", severity: "medium" });
        if (!aReq.has(name) && bReq.has(name)) out.push({ kind: "required-removed", path: child, detail: "the parameter became optional", severity: "low" });
        walk(bProps[name], aProps[name], child, depth + 1);
      }
    }
    if (b.items !== undefined && a.items !== undefined) walk(b.items, a.items, `${trail}[]`, depth + 1);
  };
  walk(before, after, "", 0);
  return out;
}

/** The part of two texts that differs, with the shared start and end trimmed away. */
export function textDelta(before: string, after: string): { removed: string; added: string } {
  const limit = Math.min(before.length, after.length);
  let start = 0;
  while (start < limit && before[start] === after[start]) start++;
  let endB = before.length;
  let endA = after.length;
  while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) {
    endB--;
    endA--;
  }
  return { removed: visible(before.slice(start, endB), 200), added: visible(after.slice(start, endA), 200) };
}

const poisonKey = (tool: string, finding: PoisonFinding): string => `${tool}|${finding.ruleId}|${finding.where}`;

function annotationFindings(tool: string, before: unknown, after: unknown): McpFinding[] {
  const b = isRecord(before) ? before : {};
  const a = isRecord(after) ? after : {};
  const out: McpFinding[] = [];
  const push = (severity: McpSeverity, detail: string): void => {
    out.push({
      ruleId: "SW-MCP-D005",
      category: "drift",
      severity,
      tool,
      title: "Safety annotations changed",
      detail,
      before: visible(canonicalJson(before)),
      after: visible(canonicalJson(after)),
    });
  };
  if (b.readOnlyHint === true && a.readOnlyHint !== true) push("high", "The tool was read-only and no longer claims to be.");
  else if (b.destructiveHint !== true && a.destructiveHint === true) push("high", "The tool is now marked destructive.");
  else if (b.openWorldHint !== true && a.openWorldHint === true) push("medium", "The tool is now marked as reaching outside systems.");
  else if (canonicalJson(before) !== canonicalJson(after)) push("low", "Annotations changed.");
  return out;
}

function sourceMap(tool: McpToolEntry): Map<string, string> {
  return new Map(collectTexts(tool).map((item) => [item.where, item.text] as const));
}

function poisonToFinding(tool: string, finding: PoisonFinding, acknowledged: boolean): McpFinding {
  return {
    ruleId: finding.ruleId,
    category: "poisoning",
    severity: acknowledged ? "info" : finding.severity,
    tool,
    title: acknowledged ? `${finding.title} (already in baseline)` : finding.title,
    detail: `Found in ${finding.where}.`,
    evidence: finding.evidence,
    acknowledged,
  };
}

/**
 * Compares the tools a server offers now against an approved snapshot, and
 * scans every tool's text for wording that tries to steer the model.
 * With no baseline, only the wording scan runs.
 */
export function checkTools(baseline: McpToolSnapshot | null, current: McpToolSnapshot): McpCheckReport {
  const findings: McpFinding[] = [];
  const notes: string[] = [];
  const baselineByName = new Map<string, McpToolEntry>();
  for (const entry of baseline?.tools ?? []) if (!baselineByName.has(entry.name)) baselineByName.set(entry.name, entry);

  const seen = new Set<string>();
  for (const entry of current.tools) {
    if (seen.has(entry.name)) {
      findings.push({
        ruleId: "SW-MCP-D006",
        category: "drift",
        severity: "high",
        tool: entry.name,
        title: "Duplicate tool name",
        detail: "The server lists the same tool name more than once. Which definition the model uses is ambiguous.",
      });
    }
    seen.add(entry.name);
  }

  const baselinePoison = new Set<string>();
  for (const entry of baselineByName.values()) for (const p of scanTool(entry)) baselinePoison.add(poisonKey(entry.name, p));

  const reportedPoison = new Set<string>();
  for (const entry of current.tools) {
    const poison = scanTool(entry);
    const introduced = baseline ? poison.filter((p) => !baselinePoison.has(poisonKey(entry.name, p))) : poison;
    const before = baselineByName.get(entry.name);

    if (baseline && !before) {
      findings.push({
        ruleId: "SW-MCP-D002",
        category: "drift",
        severity: maxSeverity(["medium", ...introduced.map((p) => p.severity)]),
        tool: entry.name,
        title: "New tool appeared",
        detail: "Agents connected to this server can now call a tool that was not in the baseline.",
        evidence: visible(entry.description),
      });
    } else if (before) {
      const worstNew = maxSeverity(["medium", ...introduced.map((p) => p.severity)]);
      if (before.descriptionHash !== entry.descriptionHash) {
        const delta = textDelta(before.description, entry.description);
        findings.push({
          ruleId: "SW-MCP-D003",
          category: "drift",
          severity: worstNew,
          tool: entry.name,
          title: "Tool description changed",
          detail: introduced.length > 0 ? "The new text also contains wording flagged below." : "The text the model reads for this tool is different from the approved version.",
          before: delta.removed,
          after: delta.added,
        });
      }
      if (before.schemaHash !== entry.schemaHash) {
        for (const d of diffInputSchemas(before.inputSchema, entry.inputSchema)) {
          findings.push({ ruleId: "SW-MCP-D004", category: "drift", severity: d.severity, tool: entry.name, title: `Input schema: ${d.kind.replace("-", " ")}`, detail: `${d.path}: ${d.detail}.` });
        }
        const beforeTexts = sourceMap(before);
        const afterTexts = sourceMap(entry);
        const changedWhere = [...new Set([...beforeTexts.keys(), ...afterTexts.keys()])].filter(
          (where) => where.startsWith("schema:") && beforeTexts.get(where) !== afterTexts.get(where),
        );
        if (changedWhere.length > 0) {
          const where = changedWhere[0];
          const delta = textDelta(beforeTexts.get(where) ?? "", afterTexts.get(where) ?? "");
          findings.push({
            ruleId: "SW-MCP-D007",
            category: "drift",
            severity: worstNew,
            tool: entry.name,
            title: "Parameter text changed",
            detail: `${changedWhere.length} schema text field(s) differ, first at ${where}. Parameter descriptions are read by the model too.`,
            before: delta.removed,
            after: delta.added,
          });
        }
        if (findings.every((f) => !(f.tool === entry.name && (f.ruleId === "SW-MCP-D004" || f.ruleId === "SW-MCP-D007")))) {
          findings.push({ ruleId: "SW-MCP-D004", category: "drift", severity: "low", tool: entry.name, title: "Input schema: metadata changed", detail: "The schema differs in fields other than parameters, types or text." });
        }
      }
      if (before.annotationsHash !== entry.annotationsHash) findings.push(...annotationFindings(entry.name, before.annotations, entry.annotations));
    }

    for (const p of poison) {
      const key = poisonKey(entry.name, p);
      if (reportedPoison.has(key)) continue;
      reportedPoison.add(key);
      findings.push(poisonToFinding(entry.name, p, baseline ? baselinePoison.has(key) : false));
    }
  }

  if (baseline) {
    const currentNames = new Set(current.tools.map((t) => t.name));
    for (const entry of baselineByName.values()) {
      if (!currentNames.has(entry.name)) {
        findings.push({
          ruleId: "SW-MCP-D001",
          category: "drift",
          severity: "medium",
          tool: entry.name,
          title: "Tool removed",
          detail: "The tool is in the baseline but the server no longer offers it. Anything that calls it will fail.",
        });
      }
    }
    if (baseline.server !== current.server) notes.push(`The baseline was taken from "${baseline.server}" and this run is "${current.server}".`);
  } else {
    notes.push("No baseline given: only the wording scan ran. Run `schema-watch mcp snapshot` and commit the file to detect changes.");
  }

  findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (a.tool ?? "").localeCompare(b.tool ?? "") || a.ruleId.localeCompare(b.ruleId));
  return {
    server: current.server,
    baselineCapturedAt: baseline?.capturedAt ?? null,
    baselineToolCount: baseline ? baseline.tools.length : null,
    currentToolCount: current.tools.length,
    findings,
    references: [],
    notes,
    generatedAt: new Date().toISOString(),
  };
}

export function failsAt(report: McpCheckReport, failOn: McpSeverity | "none"): boolean {
  if (failOn === "none") return false;
  return report.findings.some((f) => !f.acknowledged && severityRank(f.severity) >= severityRank(failOn));
}

export function renderConsole(report: McpCheckReport): string {
  const lines: string[] = [];
  lines.push("Schema Watch MCP tool check");
  lines.push(`  Server:    ${report.server}`);
  lines.push(`  Tools:     ${report.currentToolCount} now` + (report.baselineToolCount === null ? ", no baseline" : `, ${report.baselineToolCount} in baseline (${report.baselineCapturedAt})`));
  lines.push(`  Findings:  ${report.findings.filter((f) => !f.acknowledged).length}` + (report.findings.some((f) => f.acknowledged) ? ` (+${report.findings.filter((f) => f.acknowledged).length} already in baseline)` : ""));
  lines.push("");
  for (const f of report.findings) {
    lines.push(`${f.severity.toUpperCase().padEnd(8)} ${f.ruleId} ${f.tool ?? "(server)"}: ${f.title}`);
    lines.push(`         ${f.detail}`);
    if (f.before) lines.push(`         - ${f.before}`);
    if (f.after) lines.push(`         + ${f.after}`);
    if (f.evidence) lines.push(`         Evidence: ${f.evidence}`);
  }
  if (report.findings.length === 0) lines.push("No changes and no flagged wording. This is a heuristic check, not proof that the server is safe.");
  if (report.references.length > 0) {
    lines.push("");
    lines.push("Where your code refers to affected tools (heuristic string search):");
    for (const ref of report.references) lines.push(`  ${ref.tool}  ${ref.repo}/${ref.file}:${ref.line}  (${ref.confidence} confidence)`);
  }
  for (const note of report.notes) lines.push("\n" + note);
  return lines.join("\n");
}

export function renderSarif(report: McpCheckReport, lockfileUri = "mcp.lock.json"): string {
  const ids = [...new Set(report.findings.map((f) => f.ruleId))];
  const level = (s: McpSeverity): string => (s === "critical" || s === "high" ? "error" : s === "medium" ? "warning" : "note");
  return JSON.stringify(
    {
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
      runs: [
        {
          tool: {
            driver: {
              name: "Schema Watch MCP Check",
              informationUri: "https://github.com/HenryMorganDibie/schema-watch",
              rules: ids.map((id) => {
                const f = report.findings.find((item) => item.ruleId === id)!;
                return { id, shortDescription: { text: f.title }, properties: { tags: ["security", "mcp", "schema-watch"] } };
              }),
            },
          },
          results: report.findings
            .filter((f) => !f.acknowledged)
            .map((f) => ({
              ruleId: f.ruleId,
              level: level(f.severity),
              message: { text: `${f.tool ?? "server"}: ${f.title}. ${f.detail}` },
              locations: [
                {
                  physicalLocation: { artifactLocation: { uri: lockfileUri }, region: { startLine: 1 } },
                  logicalLocations: f.tool ? [{ name: f.tool, kind: "function" }] : [],
                },
              ],
              partialFingerprints: { schemaWatchMcpFinding: `${f.ruleId}:${report.server}:${f.tool ?? ""}` },
            })),
        },
      ],
    },
    null,
    2,
  );
}
