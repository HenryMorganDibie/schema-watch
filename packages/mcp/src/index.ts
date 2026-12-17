#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { clearWorkHandoff, readWorkHandoff, saveWorkHandoff } from "./handoff.js";
import {
  loadConfig,
  openDatabase,
  buildContextBrief,
  renderContextBriefMarkdown,
  findAffectedFiles,
} from "schema-watch/context";

// StdioServerTransport owns stdin/stdout for JSON-RPC framing - never
// console.log here or anywhere in the imported context module, it would
// corrupt the protocol stream. Diagnostics go to stderr only.

const cwd = process.env.SCHEMA_WATCH_CWD ?? process.cwd();
const config = loadConfig({ cwd });
// busy_timeout: this process opens the same schema-watch.db the proxy writes
// to; WAL makes concurrent reads safe, this just tolerates a transient lock.
const db = openDatabase(config.dbPath, { timeout: 2000 });

const server = new McpServer({ name: "schema-watch-mcp", version: "0.2.0" });

server.registerResource(
  "context-brief",
  "schema-watch://context",
  {
    description: "Current API surface, recent breaking changes, and frontend cross-references, captured by Schema-Watch",
    mimeType: "text/markdown",
  },
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "text/markdown",
        text: renderContextBriefMarkdown(buildContextBrief(db, config)),
      },
    ],
  }),
);

server.registerResource(
  "work-handoff",
  "schema-watch://handoff",
  {
    description: "Latest shared coding-agent handoff for this project, including progress, decisions, blockers, changed files and next steps",
    mimeType: "application/json",
  },
  async (uri) => ({
    contents: [{
      uri: uri.href,
      mimeType: "application/json",
      text: JSON.stringify(readWorkHandoff(cwd), null, 2),
    }],
  }),
);

server.registerTool(
  "get_context_brief",
  {
    description: "Structured JSON: captured API endpoints, recent breaking contract changes, and frontend files that reference them",
    inputSchema: { limit: z.number().int().positive().max(200).optional() },
  },
  async ({ limit }) => {
    const brief = buildContextBrief(db, config, { limit });
    return {
      content: [{ type: "text", text: JSON.stringify(brief, null, 2) }],
      // ContextBrief has no index signature; the SDK's tool result type
      // needs one for arbitrary structured payloads.
      structuredContent: brief as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "list_recent_breaking_changes",
  {
    description: "Most recent BREAKING API contract changes only, newest first",
    inputSchema: { limit: z.number().int().positive().max(200).optional() },
  },
  async ({ limit }) => {
    const brief = buildContextBrief(db, config, { limit });
    return { content: [{ type: "text", text: JSON.stringify(brief.breakingChanges, null, 2) }] };
  },
);

server.registerTool(
  "find_affected_files",
  {
    description: "Which frontend files reference this endpoint path right now (requires frontendSrcDir in schema-watch.config.json)",
    inputSchema: { pathPattern: z.string() },
  },
  async ({ pathPattern }) => {
    if (!config.frontendSrcDir) {
      return { content: [{ type: "text", text: "No frontendSrcDir configured in schema-watch.config.json." }] };
    }
    const files = findAffectedFiles(config.frontendSrcDir, pathPattern);
    return { content: [{ type: "text", text: JSON.stringify(files, null, 2) }] };
  },
);

server.registerTool(
  "save_work_handoff",
  {
    description: "Save or replace the project's shared coding-agent handoff before switching agents. Include progress, decisions, blockers, changed files, tests and concrete next steps. The handoff is stored in schema-watch.handoff.json in the project root; commit that file to share it across machines.",
    inputSchema: {
      agent: z.string().min(1).max(80),
      branch: z.string().max(200).optional(),
      commit: z.string().max(200).optional(),
      summary: z.string().min(1).max(8000),
      completed: z.array(z.string().min(1).max(2000)).max(40).optional(),
      inProgress: z.array(z.string().min(1).max(2000)).max(40).optional(),
      decisions: z.array(z.string().min(1).max(2000)).max(40).optional(),
      blockers: z.array(z.string().min(1).max(2000)).max(40).optional(),
      nextSteps: z.array(z.string().min(1).max(2000)).max(40).optional(),
      filesChanged: z.array(z.string().min(1).max(2000)).max(40).optional(),
      tests: z.array(z.string().min(1).max(2000)).max(40).optional(),
    },
  },
  async (input) => {
    try {
      const handoff = saveWorkHandoff(input, cwd);
      return {
        content: [{ type: "text", text: `Saved shared handoff from ${handoff.agent} at ${handoff.updatedAt}. Commit schema-watch.handoff.json to share it with other machines.` }],
        structuredContent: handoff as unknown as Record<string, unknown>,
      };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  },
);

server.registerTool(
  "get_work_handoff",
  {
    description: "Load the latest shared coding-agent handoff for this project before continuing work. Returns null when no handoff exists.",
    inputSchema: {},
  },
  async () => {
    try {
      const handoff = readWorkHandoff(cwd);
      return {
        content: [{ type: "text", text: handoff ? JSON.stringify(handoff, null, 2) : "No shared work handoff found. Ask the previous agent to save one with save_work_handoff." }],
        structuredContent: { handoff } as Record<string, unknown>,
      };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  },
);

server.registerTool(
  "clear_work_handoff",
  {
    description: "Delete the shared coding-agent handoff after its work is fully integrated. This removes the local handoff file; commit the deletion to propagate it to other machines.",
    inputSchema: {},
  },
  async () => {
    const removed = clearWorkHandoff(cwd);
    return { content: [{ type: "text", text: removed ? "Cleared schema-watch.handoff.json." : "No handoff file exists." }] };
  },
);

await server.connect(new StdioServerTransport());
