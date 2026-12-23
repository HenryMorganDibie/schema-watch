import { appendFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { killMcpServer, spawnMcpServer } from "./source.js";
import { scanText, severityRank, type McpSeverity } from "./poisoning.js";
import { checkTools, type McpFinding } from "./toolDrift.js";
import { buildSnapshot, normalizeTools, type McpToolInput, type McpToolSnapshot } from "./toolSnapshot.js";

export interface ProxyOptions {
  commandLine: string;
  baseline: McpToolSnapshot;
  /** warn: forward everything and record. block: hide and refuse tools that fail the check. */
  mode: "warn" | "block";
  /** A tool whose findings reach this severity counts as failing. */
  failOn: McpSeverity;
  auditLog?: string;
  /** In block mode, also replace tool results whose text reaches high severity. */
  blockResults?: boolean;
  clientIn?: Readable;
  clientOut?: Writable;
  log?: (line: string) => void;
}

interface Pending {
  method: string;
  tool?: string;
}

interface Decision {
  blocked: boolean;
  reason: string;
}

const MAX_LINE = 20_000_000;
const BLOCK_CODE_TEXT = "Blocked by Schema-Watch";

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const idKey = (id: unknown): string => JSON.stringify(id);

/**
 * A stdio MCP proxy. The agent talks to this process as if it were the server;
 * this process runs the real server and sits on the wire between them.
 *
 *  - Every tools/list response is checked against the approved baseline, tool
 *    by tool. This is what catches a server that changes a tool in the middle
 *    of a session: the client re-lists, and the new list is checked again.
 *  - In block mode a failing or unapproved tool is removed from the list the
 *    agent sees, and a call to it is answered with an error and never reaches
 *    the server.
 *  - Tool results are scanned for wording that tries to steer the model.
 *
 * It never logs call arguments or result text, only rule ids, severities and a
 * short escaped excerpt of flagged text.
 */
export function runProxy(options: ProxyOptions): Promise<number> {
  const clientIn = options.clientIn ?? process.stdin;
  const clientOut = options.clientOut ?? process.stdout;
  const log = options.log ?? ((line: string) => process.stderr.write(`[schema-watch] ${line}\n`));
  const child = spawnMcpServer(options.commandLine);
  const decisions = new Map<string, Decision>();
  const pending = new Map<string, Pending>();
  const baselineNames = new Set(options.baseline.tools.map((t) => t.name));
  const threshold = severityRank(options.failOn);
  let serverName = options.baseline.server;

  const audit = (event: Json): void => {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
    if (options.auditLog) {
      try {
        appendFileSync(options.auditLog, line + "\n");
      } catch (error) {
        log(`could not write audit log: ${(error as Error).message}`);
      }
    }
  };
  const summarize = (findings: McpFinding[]): Json[] => findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, title: f.title }));

  child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));

  const toClient = (message: unknown): void => {
    clientOut.write(JSON.stringify(message) + "\n");
  };
  const toServer = (line: string): void => {
    child.stdin.write(line + "\n");
  };

  /** Checks the tools on one page of a tools/list response and records a decision for each. */
  const evaluateList = (tools: McpToolInput[]): Set<string> => {
    const current = buildSnapshot(serverName, tools);
    const hidden = new Set<string>();
    for (const name of new Set(current.tools.map((t) => t.name))) {
      const same = current.tools.filter((t) => t.name === name);
      const report = checkTools({ ...options.baseline, tools: options.baseline.tools.filter((t) => t.name === name) }, { ...current, tools: same });
      const findings = report.findings.filter((f) => !f.acknowledged && f.ruleId !== "SW-MCP-D001");
      const failing = findings.filter((f) => severityRank(f.severity) >= threshold);
      const reason = failing.length > 0 ? failing.map((f) => `${f.ruleId} ${f.title}`).slice(0, 3).join("; ") : "";
      const blocked = failing.length > 0;
      decisions.set(name, { blocked, reason });
      if (findings.length > 0) audit({ event: "tool-checked", tool: name, decision: blocked ? (options.mode === "block" ? "hidden" : "flagged") : "allowed", findings: summarize(findings) });
      if (blocked && options.mode === "block") hidden.add(name);
    }
    return hidden;
  };

  const handleClientLine = (line: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      toServer(line);
      return;
    }
    if (!isRecord(message) || typeof message.method !== "string") {
      toServer(line);
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      const params = isRecord(message.params) ? message.params : {};
      pending.set(idKey(message.id), { method: message.method, tool: typeof params.name === "string" ? params.name : undefined });
    }
    if (message.method === "tools/call" && options.mode === "block") {
      const tool = (pending.get(idKey(message.id))?.tool ?? "") as string;
      let reason = "";
      if (!baselineNames.has(tool)) reason = "the tool is not in the approved baseline";
      else if (decisions.get(tool)?.blocked) reason = decisions.get(tool)!.reason;
      if (reason) {
        pending.delete(idKey(message.id));
        audit({ event: "call-blocked", tool, reason });
        log(`blocked call to ${tool}: ${reason}`);
        toClient({ jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: `${BLOCK_CODE_TEXT}: ${tool} is not allowed (${reason}). Ask the user to review the server's tools and re-approve them.` }] } });
        return;
      }
    }
    toServer(line);
  };

  const scanResult = (tool: string | undefined, result: Json): { replaced: boolean } => {
    const content = Array.isArray(result.content) ? result.content : [];
    const found: McpFinding[] = [];
    let worst = -1;
    content.forEach((item, index) => {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        for (const f of scanText({ where: `result[${index}]`, text: item.text })) {
          worst = Math.max(worst, severityRank(f.severity));
          found.push({ ruleId: f.ruleId, category: "poisoning", severity: f.severity, tool: tool ?? null, title: f.title, detail: f.where, evidence: f.evidence });
        }
      }
    });
    if (found.length === 0) return { replaced: false };
    const replace = options.mode === "block" && options.blockResults === true && worst >= severityRank("high");
    audit({ event: "result-flagged", tool, decision: replace ? "replaced" : "forwarded", findings: found.map((f) => ({ ruleId: f.ruleId, severity: f.severity, title: f.title, evidence: f.evidence })) });
    log(`flagged a result from ${tool ?? "a tool"}: ${found.map((f) => f.ruleId).join(", ")}`);
    if (replace) {
      result.content = [{ type: "text", text: `${BLOCK_CODE_TEXT}: this tool result contained wording that tries to steer the model and was withheld.` }];
      result.isError = true;
    }
    return { replaced: replace };
  };

  const handleServerLine = (line: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      clientOut.write(line + "\n");
      return;
    }
    if (!isRecord(message) || message.id === undefined || message.method !== undefined) {
      clientOut.write(line + "\n");
      return;
    }
    const entry = pending.get(idKey(message.id));
    if (!entry) {
      clientOut.write(line + "\n");
      return;
    }
    pending.delete(idKey(message.id));
    const result = isRecord(message.result) ? message.result : null;
    if (entry.method === "initialize" && result && isRecord(result.serverInfo) && typeof result.serverInfo.name === "string") serverName = result.serverInfo.name;

    if (entry.method === "tools/list" && result && Array.isArray(result.tools)) {
      let tools: McpToolInput[];
      try {
        tools = normalizeTools(result);
      } catch {
        clientOut.write(line + "\n");
        return;
      }
      const hidden = evaluateList(tools);
      if (hidden.size > 0) {
        result.tools = (result.tools as unknown[]).filter((t) => !(isRecord(t) && typeof t.name === "string" && hidden.has(t.name)));
        log(`hid ${hidden.size} tool(s) from the agent: ${[...hidden].join(", ")}`);
        toClient(message);
        return;
      }
    } else if (entry.method === "tools/call" && result) {
      if (scanResult(entry.tool, result).replaced || !Array.isArray(result.content)) {
        toClient(message);
        return;
      }
    }
    clientOut.write(line + "\n");
  };

  const lines = (stream: Readable, onLine: (line: string) => void, label: string): void => {
    let buffer = "";
    stream.on("data", (chunk: Buffer | string) => {
      buffer += chunk.toString();
      if (buffer.length > MAX_LINE) {
        log(`${label} sent a message over ${MAX_LINE} bytes; stopping.`);
        killMcpServer(child);
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.trim()) onLine(line);
      }
    });
  };
  lines(clientIn, handleClientLine, "the client");
  lines(child.stdout, handleServerLine, "the server");

  clientIn.on("end", () => {
    child.stdin.end();
    setTimeout(() => killMcpServer(child), 2000).unref();
  });

  return new Promise<number>((resolve) => {
    child.on("error", (error) => {
      log(`could not start the server: ${error.message}`);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 0));
  });
}
