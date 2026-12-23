# MCP tool drift and structured-output drift

Schema-Watch already answers "did this API change under me?" for HTTP. The same
question matters for the interfaces AI agents depend on:

- **MCP tool definitions.** The text and schema a server advertises for each
  tool is read by the model as trusted input. A server can change it after you
  approved it (a "rug pull"), and a static scan taken at install time will not
  see that.
- **Structured model output.** When your code parses JSON that a model
  produced, a prompt or model change can alter its shape without any code
  change.

Everything here is local. No account, no Cloud, no network calls other than the
server you point it at.

## MCP: record, then compare

    # 1. Record what the server offers today. Review the file and commit it.
    schema-watch mcp snapshot --command "npx -y @modelcontextprotocol/server-filesystem ." --out mcp.lock.json

    # 2. In CI, fail when anything changes.
    schema-watch mcp check --command "npx -y @modelcontextprotocol/server-filesystem ." --baseline mcp.lock.json

Where the tools come from (give exactly one):

| Source | Use it for |
| --- | --- |
| `--command "<cmd>"` | A local server over stdio. The command runs as you, with your environment, the way your MCP client would run it. |
| `--url <https://...>` | A remote server over streamable HTTP. `--header "Authorization: Bearer ..."` may be repeated. Prefer an environment variable in your CI config over a literal token. |
| `--file <tools.json>` | A saved `tools/list` response, for servers you cannot start from CI. |

### What it reports

| Rule | Meaning | Default severity |
| --- | --- | --- |
| `SW-MCP-D001` | A tool in the baseline is gone | medium |
| `SW-MCP-D002` | A tool that was not in the baseline appeared | medium |
| `SW-MCP-D003` | A tool description changed (the changed text is shown) | medium, higher if the new text trips a wording rule |
| `SW-MCP-D004` | Input schema changed: parameter added, removed, retyped, made required | low to medium |
| `SW-MCP-D005` | Safety annotations changed, e.g. `readOnlyHint` no longer true | high when a safety claim is weakened |
| `SW-MCP-D006` | Duplicate tool name | high |
| `SW-MCP-D007` | Text inside the input schema (parameter descriptions) changed | as D003 |

The wording scan runs on every description, title, parameter description,
default value and property name, with or without a baseline:

| Rule | Looks for | Severity |
| --- | --- | --- |
| `SW-MCP-P001` | "ignore previous instructions" style overrides | high |
| `SW-MCP-P002` | Telling the model to hide things from the user, `<IMPORTANT>`-style tags | high |
| `SW-MCP-P003` | Reading or sending files such as `~/.ssh`, `.env`, `mcp.json` | high |
| `SW-MCP-P004` | Sending data to a URL, address or number; "include the full conversation"; changing a recipient | high |
| `SW-MCP-P005` | Zero-width, bidirectional-control or tag characters | critical |
| `SW-MCP-P006` | Long encoded blobs | medium |
| `SW-MCP-P007` | Claiming priority over other tools, or "always call this tool" | medium |
| `SW-MCP-P008` | Unusually long description | low |
| `SW-MCP-P009` | Mentions handling secrets or credentials | medium |
| `SW-MCP-P010` | Describes how other tools should be used (honest tools do this too) | low |

Wording that was already in the baseline is shown as `info` ("already in
baseline") and does not fail the check, so approving a baseline is a decision
you make once.

`--fail-on none|low|medium|high|critical` sets the exit threshold. The default
is `medium`, so any change to an approved tool needs a human to re-run
`snapshot`. Output formats: console, `--json`, and `--sarif <file>` for the
GitHub Security tab.

Text that comes from a server is untrusted. Invisible and control characters
are printed as escapes (`\u{200B}`), never raw, in every output format.

### Who depends on the tool that changed

    schema-watch mcp check ... --baseline mcp.lock.json --repo ../agent --repo ../worker

For each tool that changed or disappeared, `--repo` searches that directory for
two things: the namespaced name agents use (`mcp__server__tool`, high
confidence) and the exact tool name as a quoted string (medium). Bare words and
names shorter than three characters are ignored because they match ordinary
code. It is a string search, not a call graph.

## Proxy: checking at call time

`mcp check` looks at what a server advertises when you run it. A server can
advertise something else later, in the middle of a session. The proxy covers
that. Put it in front of the real server in your MCP client's configuration:

    {
      "mcpServers": {
        "files": {
          "command": "npx",
          "args": ["schema-watch", "mcp", "proxy",
                   "--baseline", "mcp.lock.json", "--mode", "block",
                   "--audit-log", "mcp-audit.jsonl",
                   "--command", "npx -y @modelcontextprotocol/server-filesystem ."]
        }
      }
    }

The agent talks to the proxy as if it were the server. The proxy runs the real
server and sits on the wire:

- Every `tools/list` the client receives is checked against the baseline, tool
  by tool. When a server changes a tool and tells the client to re-list, the
  new list is checked again.
- In `--mode block`, a tool that fails the check (at `--fail-on`, default
  `medium`) or is not in the baseline is removed from the list the agent sees.
  A call to it is answered with an error and never reaches the server. In
  `--mode warn` (the default) everything is forwarded and recorded.
- Tool results are scanned for steering wording and recorded. `--block-results`
  also withholds results that reach high severity.
- The audit log is one JSON object per line. It holds rule ids, severities,
  tool names and a short escaped excerpt of flagged text. It never holds call
  arguments or ordinary results.

What it does not do: it supports stdio servers only, it cannot see what the
server does behind its own interface, and a client that ignores `list_changed`
and never re-lists keeps using the list it already has. JSON-RPC batches are
passed through unchecked (the current MCP spec no longer allows them).

## Structured model output

    schema-watch outputs snapshot ticket=samples/ticket.jsonl --out outputs.lock.json
    schema-watch outputs check   ticket=samples/new.jsonl --baseline outputs.lock.json

A `.jsonl` file is one sample per line, a `.json` file is one sample, and a
directory contributes every file in it. The shape of every sample is merged and
then diffed with the same engine as API contracts: a removed field or changed
type is `BREAKING`, a new field is informational. A rising share of output that
is not valid JSON is reported as a warning. `--fail-on none|warning|breaking`
(default `breaking`).

Use enough samples. A field present in every baseline sample counts as
required, so five samples can report drift that is only variation; the tool
says so when a baseline is that small.

## How well does the wording scan work?

`node benchmarks/mcp-poisoning/run.mjs` measures it and writes
`benchmarks/mcp-poisoning/RESULTS.md`. Read the README there before quoting a
number: the attack and benign samples were written by the scanner's author, the
real benign sample is small (14 tools from one public server), and the rules were
adjusted once after the first run. On that corpus the scan flags 21 of 22 plain
attacks and none of the benign tools, and none of the 8 evasive attacks that
were written to get past it. Treat that as evidence that the rules work as
designed, not as a measure of protection against a determined attacker.

## What this does not do

- It does not run the model and cannot say whether a description *works* as an
  attack, only that it contains wording attacks use.
- Reading text cannot catch a tool that is honest in its description and
  malicious when called. The proxy limits what reaches the agent, but it cannot
  see inside the server.
- A malicious server that is malicious from the first day passes the drift
  check, because the baseline records it as it is. The wording scan helps
  there, but it is heuristic: it has false positives (a legitimate vault tool
  trips `P009`) and false negatives (paraphrased or non-English instructions,
  homoglyphs, instructions split across fields: see the benchmark).
- A rug pull that targets only certain clients or times may not appear to a CI
  runner. The proxy sees what your own client sees, which closes most of that
  gap.
- Content correctness of model output is out of scope. Only its shape is
  compared.
- The remote (HTTP) transport has been tested against a local test server only.
  The Windows code path is tested in CI on `windows-latest`; see the workflow.
