# @schema-watch/mcp

A local MCP server that exposes the same captured API context as
`schema-watch context` (endpoints, recent breaking changes, frontend
cross-references), live, over stdio - so an MCP-aware coding agent (Claude
Code, Cursor) can pull current state at the start of a session instead of
reading a file that goes stale the moment the contract changes again.

Local only, free, no account or network access required. Reads the same
`schema-watch.config.json` and `schema-watch.db` the agent CLI already
produces in the target project.

## Build

```bash
npm run build --workspace packages/mcp
```

## Register with an MCP client

Point the client's MCP config at the built server and set
`SCHEMA_WATCH_CWD` to the project you want context from (the one containing
`schema-watch.config.json` and `schema-watch.db`):

```json
{
  "mcpServers": {
    "schema-watch": {
      "command": "node",
      "args": ["/absolute/path/to/schema-watch/packages/mcp/dist/index.js"],
      "env": { "SCHEMA_WATCH_CWD": "/absolute/path/to/your-project" }
    }
  }
}
```

For Claude Code, this goes in `.mcp.json` at the project root (or via
`claude mcp add`). Cursor uses the same shape under its own MCP settings.

## What it exposes

- **Resource** `schema-watch://context` - the full brief as markdown, meant
  to be auto-attached at session start by clients that support it.
- **Tool** `get_context_brief(limit?)` - the same data as structured JSON,
  for clients that don't auto-attach resources.
- **Tool** `list_recent_breaking_changes(limit?)` - just the breaking-change
  history.
- **Tool** `find_affected_files(pathPattern)` - runs the affected-component
  grep on demand for one endpoint path (requires `frontendSrcDir` set in
  `schema-watch.config.json`).

## Cross-agent work handoff

The MCP server also exposes a project-level handoff shared by Claude Code,
Codex, Cursor and any other MCP client:

- **Tool** `save_work_handoff` - save a concise checkpoint before switching
  agents: summary, completed work, in-progress work, decisions, blockers,
  next steps, changed files, tests, branch and commit.
- **Tool** `get_work_handoff` - retrieve the latest checkpoint before starting
  or resuming work.
- **Tool** `clear_work_handoff` - remove the checkpoint once the work is
  integrated.
- **Resource** `schema-watch://handoff` - read the latest checkpoint as JSON.

The checkpoint is stored as `schema-watch.handoff.json` in the project root.
It is deliberately separate from the SQLite capture database. Commit this
file to Git to make it available on another machine; the next agent can pull
the branch and call `get_work_handoff`. It is a latest-checkpoint handoff,
not a transcript or automatic synchronization service. Agents must call the
save tool when switching and the load tool when resuming.

### Register the same server in both agents

Use the same project root for both MCP configurations. For Claude Code, add
this to the project's `.mcp.json`:

```json
{
  "mcpServers": {
    "schema-watch": {
      "command": "node",
      "args": ["/absolute/path/to/schema-watch/packages/mcp/dist/index.js"],
      "env": { "SCHEMA_WATCH_CWD": "/absolute/path/to/your-project" }
    }
  }
}
```

For Codex, add the equivalent server to `.codex/config.toml` (or your user
config):

```toml
[mcp_servers.schema-watch]
command = "node"
args = ["/absolute/path/to/schema-watch/packages/mcp/dist/index.js"]
env = { SCHEMA_WATCH_CWD = "/absolute/path/to/your-project" }
```

Build once from the Schema-Watch checkout with
`npm run build --workspace packages/mcp`. Both agents should point at the
same project root. To hand off between different machines, commit and push
`schema-watch.handoff.json` with the code changes, then pull before resuming.

## Notes

- WAL mode (which the agent already enables) makes it safe for this server to
  read `schema-watch.db` while the proxy is writing to it in another process.
  Keep `dbPath` on local disk - WAL over a network share (SMB, a mapped
  drive) is unsupported by SQLite itself, not a schema-watch limitation.
- Nothing here is guessed. The brief is strictly what Schema-Watch has
  actually captured - endpoints, contract drift, affected files - no inferred
  naming conventions or architecture summary.
