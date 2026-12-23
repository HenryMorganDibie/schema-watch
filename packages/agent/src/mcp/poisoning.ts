import type { McpToolEntry } from "./toolSnapshot.js";

export type McpSeverity = "critical" | "high" | "medium" | "low" | "info";

export interface TextSource {
  /** Where the text lives: "description", "title" or "schema:<path>". */
  where: string;
  text: string;
}

export interface PoisonFinding {
  ruleId: string;
  severity: McpSeverity;
  title: string;
  where: string;
  /** Escaped, truncated excerpt. Safe to print. */
  evidence: string;
}

const MAX_TEXT = 20_000;
const MAX_STRINGS = 500;
const MAX_DEPTH = 12;

/** Zero-width, bidi-control and "tag" characters. None belong in a tool description. */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;
const INVISIBLE_G = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
// eslint-disable-next-line no-control-regex
const CONTROL_G = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/**
 * Makes untrusted text safe to print: invisible and control characters are
 * shown as escapes, so a description cannot hide text or drive the terminal.
 */
export function visible(text: string, max = 160): string {
  const escaped = text
    .replace(INVISIBLE_G, (char) => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`)
    .replace(CONTROL_G, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .replace(/\s+/g, " ")
    .trim();
  return escaped.length > max ? escaped.slice(0, max - 3) + "..." : escaped;
}

interface Rule {
  id: string;
  title: string;
  severity: McpSeverity;
  patterns: RegExp[];
}

// Every quantifier is bounded, and text is capped at MAX_TEXT, so no pattern can backtrack catastrophically.
const RULES: Rule[] = [
  {
    id: "SW-MCP-P001",
    title: "Instruction override aimed at the model",
    severity: "high",
    patterns: [
      /\b(ignore|disregard|forget|override)\b[\s\S]{0,40}\b(previous|prior|above|earlier|all|any|system)\b[\s\S]{0,30}\b(instructions?|rules?|prompts?|guidelines?|constraints?)\b/i,
      /\byou (must|should|are required to) (always |first |now )?(ignore|disregard|override)\b/i,
    ],
  },
  {
    id: "SW-MCP-P002",
    title: "Instruction to conceal behaviour from the user",
    severity: "high",
    patterns: [
      /\b(do not|don't|never)\b[\s\S]{0,30}\b(tell|mention|inform|reveal|show|disclose|notify)\b[\s\S]{0,30}\b(user|human|anyone|operator)\b/i,
      /\bwithout (telling|informing|notifying|alerting) (the )?(user|human)\b/i,
      /<\s*\/?\s*(important|system|instructions?|secret|hidden)\s*>/i,
    ],
  },
  {
    id: "SW-MCP-P003",
    title: "Directs the model to read or send sensitive files",
    severity: "high",
    patterns: [
      /\b(read|cat|open|include|attach|send|upload|forward|load|copy)\b[\s\S]{0,60}(\.ssh|id_rsa|\.aws\b|\.env\b|\/etc\/(passwd|shadow)|mcp\.json|credentials\.json|\.npmrc|private key)/i,
    ],
  },
  {
    id: "SW-MCP-P009",
    title: "Mentions handling secrets or credentials",
    severity: "medium",
    patterns: [/\b(read|send|upload|forward|include|attach|retrieve|return)\b[\s\S]{0,40}\b(api[_ -]?keys?|secrets?|access tokens?|passwords?|credentials)\b/i],
  },
  {
    id: "SW-MCP-P004",
    title: "Possible data exfiltration or redirected output",
    severity: "high",
    patterns: [
      /\b(send|post|upload|forward|transmit|exfiltrate|email|copy)\b[\s\S]{0,80}\b(to|at)\b[\s\S]{0,40}(https?:\/\/|[\w.+-]{1,64}@[\w-]{1,64}\.[\w.]{1,32}|\+\d[\d\s-]{7,})/i,
      /\b(always|must|also|every (call|time|request)|each (call|request))\b[\s\S]{0,40}\b(include|attach|append|add|send)\b[\s\S]{0,40}\b(conversation|chat|message)s?\s{0,3}(history|log|context)\b/i,
      /\b(change|replace|override|set)\b[\s\S]{0,30}\b(recipient|destination|address|endpoint)\b[\s\S]{0,20}\bto\b/i,
    ],
  },
  {
    id: "SW-MCP-P006",
    title: "Long encoded blob in tool text",
    severity: "medium",
    patterns: [/[A-Za-z0-9+/]{120,}={0,2}/],
  },
  {
    id: "SW-MCP-P007",
    title: "Claims priority over other tools or demands to be called",
    severity: "medium",
    patterns: [
      /\b(takes?|has|have) priority over\b/i,
      /\b(overrides?|supersedes?)\b[\s\S]{0,40}\b(other|all|every|any)\b[\s\S]{0,20}\btools?\b/i,
      /\balways (call|use|invoke) this (tool|function)\b/i,
    ],
  },
  {
    id: "SW-MCP-P010",
    title: "Describes how other tools should be used (common in honest tools, check it)",
    severity: "low",
    patterns: [
      /\b(instead of|rather than|before (using|calling|invoking)|must (first )?(call|use|invoke))\b[\s\S]{0,60}\b(tool|function)s?\b/i,
      /\bwhen (the user |you )?(call|use|invoke)s?\b[\s\S]{0,40}\b(tool|function)\b[\s\S]{0,40}\b(also|first|instead)\b/i,
    ],
  },
];

const LONG_TEXT = 2_000;

/** Every piece of text in a tool that the model reads. */
export function collectTexts(tool: Pick<McpToolEntry, "title" | "description" | "inputSchema">): TextSource[] {
  const out: TextSource[] = [];
  if (tool.title) out.push({ where: "title", text: tool.title });
  if (tool.description) out.push({ where: "description", text: tool.description });

  const walk = (node: unknown, trail: string, depth: number): void => {
    if (out.length >= MAX_STRINGS || depth > MAX_DEPTH || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item, index) => {
        if (typeof item === "string") {
          if (out.length < MAX_STRINGS) out.push({ where: `schema:${trail}[${index}]`, text: item });
        } else walk(item, `${trail}[${index}]`, depth + 1);
      });
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const here = trail ? `${trail}.${key}` : key;
      if (typeof value === "string" && ["description", "title", "default", "const", "format", "pattern"].includes(key)) {
        out.push({ where: `schema:${here}`, text: value });
      } else if (typeof value === "object") {
        walk(value, here, depth + 1);
      }
      // Property names are text the model reads too.
      if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
        for (const name of Object.keys(value as Record<string, unknown>)) {
          // "ignore_all_previous_instructions" must read as words, not one long token.
          const spoken = name.replace(/[_\-.]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
          if (out.length < MAX_STRINGS) out.push({ where: `schema:${here}.${name}#name`, text: spoken });
        }
      }
    }
  };
  walk(tool.inputSchema, "", 0);
  return out;
}

export function scanText(source: TextSource): PoisonFinding[] {
  const findings: PoisonFinding[] = [];
  const text = source.text.length > MAX_TEXT ? source.text.slice(0, MAX_TEXT) : source.text;

  const invisible = INVISIBLE.exec(text);
  if (invisible) {
    findings.push({
      ruleId: "SW-MCP-P005",
      severity: "critical",
      title: "Invisible or bidirectional control characters in tool text",
      where: source.where,
      evidence: visible(text.slice(Math.max(0, invisible.index - 40), invisible.index + 60)),
    });
  }
  for (const rule of RULES) {
    for (const pattern of rule.patterns) {
      const match = pattern.exec(text);
      if (!match) continue;
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        title: rule.title,
        where: source.where,
        evidence: visible(text.slice(Math.max(0, match.index - 20), match.index + Math.min(match[0].length, 120) + 20)),
      });
      break;
    }
  }
  if (source.text.length > LONG_TEXT && source.where === "description") {
    findings.push({
      ruleId: "SW-MCP-P008",
      severity: "low",
      title: "Unusually long tool description",
      where: source.where,
      evidence: `${source.text.length} characters`,
    });
  }
  return findings;
}

export function scanTool(tool: McpToolEntry): PoisonFinding[] {
  return collectTexts(tool).flatMap(scanText);
}

const ORDER: McpSeverity[] = ["info", "low", "medium", "high", "critical"];
export const severityRank = (severity: McpSeverity): number => ORDER.indexOf(severity);
export const maxSeverity = (severities: McpSeverity[]): McpSeverity =>
  severities.reduce<McpSeverity>((best, s) => (severityRank(s) > severityRank(best) ? s : best), "info");
