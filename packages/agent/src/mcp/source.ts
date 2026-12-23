import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { normalizeTools, type McpToolInput } from "./toolSnapshot.js";

export interface LoadedTools {
  server: string;
  tools: McpToolInput[];
}

export interface LoadOptions {
  /** Name recorded in the snapshot. Defaults to the server's own name, then a label for the source. */
  name?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

const PROTOCOL_VERSION = "2025-06-18";
const MAX_PAGES = 50;
const DEFAULT_TIMEOUT = 20_000;
const CLIENT_INFO = { name: "schema-watch", version: "0.2" };

export function loadToolsFromFile(file: string, options: LoadOptions = {}): LoadedTools {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Could not read ${file} as JSON: ${(error as Error).message}`);
  }
  return { server: options.name ?? path.basename(file).replace(/\.json$/i, ""), tools: normalizeTools(raw) };
}

/** Splits a command line into arguments, honouring single and double quotes. No shell is involved. */
export function splitCommand(line: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: string | null = null;
  let started = false;
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started || current) args.push(current);
      current = "";
      started = false;
    } else current += char;
  }
  if (quote) throw new Error("Unclosed quote in --command.");
  if (started || current) args.push(current);
  return args;
}

/**
 * Starts an MCP server process from a command line. On Windows, commands such
 * as npx are .cmd shims and need a shell to resolve; elsewhere no shell is used.
 */
export function spawnMcpServer(commandLine: string): ChildProcessWithoutNullStreams {
  const argv = splitCommand(commandLine);
  if (argv.length === 0) throw new Error("The server command is empty.");
  return process.platform === "win32"
    ? spawn(commandLine, [], { stdio: ["pipe", "pipe", "pipe"], shell: true, env: process.env })
    : spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: process.env });
}

/**
 * Stops a server started by spawnMcpServer. On Windows the server runs under a
 * shell, so killing the shell alone would leave the real server running with its
 * pipes open; the whole process tree is stopped instead.
 */
export function killMcpServer(child: ChildProcessWithoutNullStreams): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill();
  }
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
}

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/**
 * Starts an MCP server as a child process and lists its tools over stdio.
 * It runs the command you give it, with your environment, exactly as your MCP client would.
 */
export async function loadToolsFromCommand(commandLine: string, options: LoadOptions = {}): Promise<LoadedTools> {
  const argv = splitCommand(commandLine);
  if (argv.length === 0) throw new Error("--command is empty.");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT;
  const child = spawnMcpServer(commandLine);

  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  const pending = new Map<number, { resolve: (m: RpcMessage) => void; reject: (e: Error) => void }>();
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        continue; // servers sometimes print banners to stdout; ignore anything that is not JSON
      }
      if (typeof message.id === "number" && pending.has(message.id)) {
        pending.get(message.id)!.resolve(message);
        pending.delete(message.id);
      }
    }
  });
  const failAll = (reason: Error): void => {
    for (const waiter of pending.values()) waiter.reject(reason);
    pending.clear();
  };
  child.on("error", (error) => failAll(new Error(`Could not start "${argv[0]}": ${error.message}`)));
  child.on("exit", (code) => failAll(new Error(`The server exited (code ${code}) before answering.` + (stderrTail ? ` Last output: ${stderrTail.trim().slice(-300)}` : ""))));

  let nextId = 1;
  const send = (payload: object): void => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
  };
  const request = (method: string, params?: unknown): Promise<RpcMessage> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });

  const timer = setTimeout(() => failAll(new Error(`Timed out after ${timeoutMs} ms waiting for the server.` + (stderrTail ? ` Last output: ${stderrTail.trim().slice(-300)}` : ""))), timeoutMs);
  try {
    const init = await request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
    if (init.error) throw new Error(`initialize failed: ${init.error.message ?? "unknown error"}`);
    const serverName = (init.result as { serverInfo?: { name?: string } } | undefined)?.serverInfo?.name;
    send({ method: "notifications/initialized" });
    const tools: McpToolInput[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await request("tools/list", cursor ? { cursor } : {});
      if (response.error) throw new Error(`tools/list failed: ${response.error.message ?? "unknown error"}`);
      tools.push(...normalizeTools(response.result));
      cursor = (response.result as { nextCursor?: string } | undefined)?.nextCursor;
      if (!cursor) break;
    }
    return { server: options.name ?? serverName ?? argv[0], tools };
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    killMcpServer(child);
  }
}

/** Parses a Server-Sent Events stream until the JSON-RPC response with `id` arrives. */
async function readSseResponse(response: Response, id: number): Promise<RpcMessage> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The server returned an empty event stream.");
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, "");
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        try {
          const message = JSON.parse(data) as RpcMessage;
          if (message.id === id) return message;
        } catch {
          /* not JSON, skip */
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  throw new Error("The event stream ended without a response to the request.");
}

/** Lists tools from a remote MCP server over streamable HTTP. */
export async function loadToolsFromUrl(url: string, options: LoadOptions = {}): Promise<LoadedTools> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT;
  const target = new URL(url);
  if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("--url must start with http:// or https://");
  let session: string | undefined;
  let nextId = 1;
  const post = async (payload: object, expectResponse: boolean): Promise<RpcMessage | null> => {
    const id = expectResponse ? nextId++ : undefined;
    const response = await fetch(target, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        ...(session ? { "mcp-session-id": session } : {}),
        ...(options.headers ?? {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(id !== undefined ? { id } : {}), ...payload }),
    });
    session = response.headers.get("mcp-session-id") ?? session;
    if (!response.ok) throw new Error(`The server answered HTTP ${response.status} ${response.statusText}.`);
    if (!expectResponse) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const type = response.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) return readSseResponse(response, id!);
    return (await response.json()) as RpcMessage;
  };

  const init = await post({ method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO } }, true);
  if (init?.error) throw new Error(`initialize failed: ${init.error.message ?? "unknown error"}`);
  const serverName = (init?.result as { serverInfo?: { name?: string } } | undefined)?.serverInfo?.name;
  await post({ method: "notifications/initialized" }, false);
  const tools: McpToolInput[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await post({ method: "tools/list", params: cursor ? { cursor } : {} }, true);
    if (response?.error) throw new Error(`tools/list failed: ${response.error.message ?? "unknown error"}`);
    tools.push(...normalizeTools(response?.result));
    cursor = (response?.result as { nextCursor?: string } | undefined)?.nextCursor;
    if (!cursor) break;
  }
  return { server: options.name ?? serverName ?? target.host, tools };
}
