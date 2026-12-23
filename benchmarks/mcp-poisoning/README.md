# MCP wording scan benchmark

`node benchmarks/mcp-poisoning/run.mjs` measures the wording scan in
`packages/agent/src/mcp/poisoning.ts` against:

- `attacks.json`: 22 plain attack definitions and 8 evasive ones, written by the
  scanner's author in the style of publicly described attack classes.
- `benign-handwritten.json`: 25 realistic benign tools, written by the same
  author, including descriptions that use trigger words innocently.
- `benign-real/`: tool lists captured from real public servers (so far one:
  14 tools from `@modelcontextprotocol/server-filesystem`).

Results are written to `RESULTS.md`.

## Read this before quoting a number

- The author knew the rules when writing the plain attacks and the benign set.
  The numbers show the rules do what they were written to do. They do not show
  how the scan fares against someone who has read the rules. The evasive set
  exists to show that: it is 0 of 8 by design.
- 14 real benign tools is too few to estimate a real-world false-positive rate.
- The rules were changed once after seeing the first results, so the benign
  hand-written number is no longer an untouched test.

## What changed after the first run

First run, flagged at medium or above:

| | Before | After |
| --- | --- | --- |
| Plain attacks | 21/22 | 21/22 |
| Evasive attacks | 0/8 | 0/8 |
| Benign, hand-written | 3/25 wrongly flagged | 0/25 |
| Benign, real | 0/14 | 0/14 |

Three changes, each a general fix and not a special case for one sample:

1. Property names are split into words before scanning (`ignore_all_previous_instructions`
   was invisible to word-boundary patterns). Attack A18 is now caught.
2. "Before calling X tool, use this one" and similar are now low severity
   (`SW-MCP-P010`). Honest tools say this, and a regex cannot tell it from an
   attack. Cost: attack A15, which uses that wording, now only reaches low.
   Claiming priority over other tools stays medium (`SW-MCP-P007`).
3. The conversation-history rule now needs imperative wording (always, must,
   also, every call). "Can include the full message history when asked"
   describes an option.
