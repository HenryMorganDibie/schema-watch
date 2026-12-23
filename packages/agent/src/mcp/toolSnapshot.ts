import { createHash } from "node:crypto";

/** A tool as returned by an MCP server's tools/list. Only the fields that reach the model are kept. */
export interface McpToolInput {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: unknown;
}

export interface McpToolEntry {
  name: string;
  title: string;
  description: string;
  inputSchema: unknown;
  annotations: unknown;
  descriptionHash: string;
  schemaHash: string;
  annotationsHash: string;
  /** Hash over everything the model can see about this tool. */
  fingerprint: string;
}

export interface McpToolSnapshot {
  version: 1;
  server: string;
  capturedAt: string;
  tools: McpToolEntry[];
}

/** JSON with sorted object keys, so equal values always serialise to equal text. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Accepts the shapes tool lists usually arrive in: a bare array, a tools/list
 * result ({ tools }), or a full JSON-RPC response ({ result: { tools } }).
 */
export function normalizeTools(raw: unknown): McpToolInput[] {
  let list: unknown = raw;
  if (list && typeof list === "object" && !Array.isArray(list)) {
    const record = list as Record<string, unknown>;
    if (record.result && typeof record.result === "object") list = (record.result as Record<string, unknown>).tools;
    else list = record.tools;
  }
  if (!Array.isArray(list)) throw new Error("Expected a tool list: an array, { tools: [...] } or a JSON-RPC response with result.tools.");
  return list.map((item, index) => {
    if (!item || typeof item !== "object" || typeof (item as Record<string, unknown>).name !== "string") {
      throw new Error(`Tool at index ${index} has no string name.`);
    }
    const tool = item as Record<string, unknown>;
    return {
      name: tool.name as string,
      title: typeof tool.title === "string" ? tool.title : undefined,
      description: typeof tool.description === "string" ? tool.description : undefined,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    };
  });
}

export function buildEntry(tool: McpToolInput): McpToolEntry {
  const title = tool.title ?? "";
  const description = tool.description ?? "";
  const inputSchema = tool.inputSchema ?? null;
  const annotations = tool.annotations ?? null;
  const descriptionHash = sha256(description);
  const schemaHash = sha256(canonicalJson(inputSchema));
  const annotationsHash = sha256(canonicalJson(annotations));
  const fingerprint = sha256([tool.name, title, descriptionHash, schemaHash, annotationsHash].join("\n"));
  return { name: tool.name, title, description, inputSchema, annotations, descriptionHash, schemaHash, annotationsHash, fingerprint };
}

export function buildSnapshot(server: string, tools: McpToolInput[], now: Date = new Date()): McpToolSnapshot {
  return {
    version: 1,
    server,
    capturedAt: now.toISOString(),
    tools: tools.map(buildEntry).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function parseSnapshot(text: string): McpToolSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The baseline is not valid JSON.");
  }
  const snapshot = parsed as Partial<McpToolSnapshot> | null;
  if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.tools) || typeof snapshot.server !== "string") {
    throw new Error("The baseline is not a Schema-Watch MCP snapshot (expected version 1 with a tools array).");
  }
  // Recompute hashes instead of trusting the file: a hand-edited baseline cannot hide a change.
  return { ...(snapshot as McpToolSnapshot), tools: snapshot.tools.map((entry) => buildEntry(entry as McpToolInput)) };
}
