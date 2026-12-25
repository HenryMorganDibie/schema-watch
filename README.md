# Schema-Watch

[![npm](https://img.shields.io/npm/v/schema-watch)](https://www.npmjs.com/package/schema-watch)
[![CI](https://github.com/HenryMorganDibie/schema-watch/actions/workflows/schema-watch.yml/badge.svg)](https://github.com/HenryMorganDibie/schema-watch/actions/workflows/schema-watch.yml)
[![core license](https://img.shields.io/badge/core-Apache--2.0-blue)](#licensing)

**Catch breaking API changes before they reach your users.**

Your API changed. Schema-Watch tells you exactly what broke.

```console
$ npx schema-watch check --baseline .schema-watch/baseline.json

BREAKING  GET /api/users/:id (response)
    id: number → string
    email was removed (was string)

Breaking API contract changes detected.
```

Exit code `1`, so your build fails instead of your frontend.

![The dashboard catching breaking API changes live](./docs/demo.gif)

The demo above: a mock backend ships four changes and the dashboard flags them as they happen.

## Try it in 30 seconds

Needs Node 22.5 or newer. No account, no signup, nothing to configure, and
nothing leaves your machine.

```bash
npx schema-watch init --target http://localhost:3001   # your backend
npx schema-watch start
```

Point your frontend at `http://localhost:4560` and use your app normally. The
dashboard is on `http://localhost:4561`, and every endpoint you touch is now
under contract.

Set `frontendSrcDir` in the generated `schema-watch.config.json` to your app's
`src/` folder, and each breaking change also lists the files that reference the
endpoint.

The backend changes `userId` from a string to a number. Nothing throws. You
spend two hours in the debugger before realising the payload changed shape.
Schema-Watch tells you the moment it happens, and names the frontend files that
will break.

## See it break, without wiring up your own app

```bash
git clone https://github.com/HenryMorganDibie/schema-watch && cd schema-watch
npm install && npm run build && npm run demo
```

Open **<http://localhost:4561>**. A mock backend serves a stable contract, then
ships a breaking change ten seconds in. Four alerts land live while you watch:

| Endpoint | Change | Verdict |
| --- | --- | --- |
| `GET /api/users/:id` | `userId` string to number | Breaking, 3 files affected |
| `GET /api/orders/:id` | `total` number to string | Breaking, 2 files affected |
| `GET /api/session` | `user` object to null | Breaking |
| `GET /api/projects` | `items[].archived` added | Safe |

## What it catches

- Field type changes
- Removed fields
- Nullability changes
- Optional to required changes
- Array item shape changes

Each is graded by how likely it is to break a caller, and the grade depends on
direction: a newly required field breaks a *request* body but is harmless in a
*response*.

## Why it's different

Schema-Watch diffs **payload shape**, not values. Changing timestamps, IDs and
counts produce no noise at all, so an alert always means something real.

That last row in the table above is the point: values jitter on every request
in the demo and nothing fires. A tool that cries wolf on every changed
timestamp is worse than no tool.

## How it compares

Different tools answer different questions. As we understand them:

| | Needs an OpenAPI spec | Learns from live traffic | Names affected frontend files | Cost |
| --- | --- | --- | --- | --- |
| **Schema-Watch** | No | Yes | Yes | Free, local |
| [oasdiff](https://github.com/tufin/oasdiff) | Yes, two versions | No | No | Free |
| [Pact](https://pact.io) | No, but consumer tests | No | Through consumer tests | Free, with setup cost |
| Postman Insights | No | Yes | No | Hosted platform |

Use oasdiff when you already maintain a specification and want to compare two
versions of it. Use Pact when you want consumer teams to own contract tests.
Use Schema-Watch when there is no specification, the API belongs to someone
else or is poorly documented, and you want to know which of your frontend
files a change will break.

## Use it in CI

No account required. Commit a baseline contract, then compare against it:

```bash
npx schema-watch export --out contract.json
npx schema-watch check   --contract contract.json   --baseline .schema-watch/baseline.json   --frontend-src src   --sarif schema-watch.sarif     # exits 1 on a breaking change
```

Add `--format json` to `schema-watch check` to print one object with `pass`, `findings` and `newEndpoints`. A breaking change still exits with status 1. You can also use `--sarif` to write the separate SARIF file.

Copy [`examples/github-action/schema-watch.yml`](./examples/github-action/schema-watch.yml)
into `.github/workflows/` and it will:

- **comment on the PR** with a diff of what changed and which files reference it
- **publish a check run** you can require in branch protection to block merges
- **upload SARIF** so findings appear in the Security tab beside static analysis

All using the built-in `GITHUB_TOKEN`. No secret to configure.

## Cross-repository impact

A backend change rarely breaks only the repository it lives in. Index each
repository that calls your API, then let the backend's CI report which of
*their* files feel a change:

```bash
npx schema-watch index ../web-app    --out web.consumers.json
npx schema-watch index ../mobile-app --out mobile.consumers.json
npx schema-watch check --contract contract.json --baseline .schema-watch/baseline.json \
  --index web.consumers.json --index mobile.consumers.json
```

```
BREAKING  GET /api/users/:id (response)
    mobile-app: 1 file, high confidence (95)
        lib/services/user_service.dart:8  (GET call; reads `userId`)
    web-app: 3 files, medium confidence (53)
        src/components/UserCard.tsx  (via useUser.ts > users.ts; reads `userId`, `avatarUrl`)
```

It follows imports (a component is linked to the `fetch` inside the API client
it uses), understands React, Vue, Svelte, Dart, Kotlin and Swift call styles,
treats a newly required *request* field as a risk for the consumers that do not
send it, flags stale indexes, and says plainly when an endpoint has no known
consumers. It is static analysis, so it ranks likely consumers by evidence
instead of proving them. An index holds paths, routes and property names, never
source code. On a Team plan, `schema-watch index --upload` registers the
repository in Cloud so the Cloud CI gate checks backend changes against it
automatically. Details and limits: [CROSS_REPO.md](./docs/CROSS_REPO.md). Try it
with `npm run demo:cross-repo`.

## MCP tool drift and structured-output drift (local)

The same drift detection, pointed at what AI agents depend on. Record the tools
an MCP server offers, commit the file, and fail CI when a description, schema or
safety annotation changes later (the "rug pull" a one-time review misses). Every
description is also scanned for wording that tries to steer the model.

    schema-watch mcp snapshot --command "npx -y @modelcontextprotocol/server-filesystem ." --out mcp.lock.json
    schema-watch mcp check    --command "npx -y @modelcontextprotocol/server-filesystem ." --baseline mcp.lock.json --repo ../agent
    schema-watch outputs snapshot ticket=samples/ticket.jsonl
    schema-watch outputs check ticket=samples/new.jsonl --baseline outputs.lock.json

See [docs/MCP_SECURITY.md](./docs/MCP_SECURITY.md) for the rules, what it
cannot detect, and how severities work.

## AI and infrastructure security (local preview)

Schema Watch includes an experimental, local-first security toolkit alongside
its API contract monitoring. It currently provides two deterministic checks:

Build the local CLI from this checkout first:

    npm install
    npm run build --workspace packages/core
    npm run build --workspace packages/agent

Until this feature is published to npm, invoke it from the repository with
the built entry point shown below. After publication, the equivalent command
will be available through the npm package.

### Audit AI application source

    node packages/agent/dist/main.js security audit .
    node packages/agent/dist/main.js security audit ./apps/assistant --json
    node packages/agent/dist/main.js security audit ./apps/assistant --sarif schema-watch-ai.sarif
    node packages/agent/dist/main.js security audit . --fail-on medium

The source audit looks for risky patterns around prompt construction, untrusted
input, broad tool permissions, shell execution near model integrations,
sensitive prompt/response logging, embedded provider credentials, and unsafe
HTML handling of model output. Findings include file, line, evidence,
confidence, severity and remediation guidance. SARIF output can be uploaded to
GitHub Code Scanning.

This is heuristic static analysis. It can produce false positives and miss
issues; it does not execute prompts, prove exploitability, or certify an AI
application as secure. It does not upload source code or call an AI provider.

### Check an authorised network endpoint

    node packages/agent/dist/main.js security network https://api.example.com
    node packages/agent/dist/main.js security network api.example.com --json

The network check resolves DNS, inspects the TLS certificate and checks common
HTTPS response security headers. It performs a small number of read-only
requests to the explicitly supplied host. Only assess systems you own or are
authorised to test. It is not a port scanner, traffic analyser or continuous
network monitor.

Both commands run locally and need no account, hosted service or domain of
your own. Their findings are separate from existing API contract snapshots.

## Extras for AI coding agents

### Give an AI chat the same context

Instead of re-explaining your API surface to a new chat, hand it what
Schema-Watch has already captured:

```bash
npx schema-watch context --claude-md   # upserts a section into CLAUDE.md
npx schema-watch context --out CONTEXT.md
```

Or let an MCP-aware coding agent (Claude Code, Cursor) pull it live instead of
reading a file: see [`packages/mcp`](./packages/mcp) for the local MCP server.

### Switch between coding agents without losing the thread

The local MCP server now includes a shared work handoff for Claude Code, Codex,
Cursor and other MCP clients. Before switching, ask the current agent to call
`save_work_handoff`. The next agent calls `get_work_handoff` before making
changes. The checkpoint captures:

- What the agent was doing and what is already complete
- Work in progress, decisions and rejected approaches
- Blockers and concrete next steps
- Changed files, tests, branch and commit

The handoff lives in `schema-watch.handoff.json` at the project root. Commit
it alongside the code to carry context across machines. This is an explicit,
Git-backed checkpoint, not automatic transcript sharing. See the
[ MCP setup and handoff guide ](./packages/mcp/README.md).

## Local-first CI

This repository's CI builds the core, agent and MCP packages and runs the
handoff tests on every pull request. It does not call a deployed API, require
a hosting account, or depend on Vercel being available. For contract checks
against your own API, use the CLI workflow above in your own repository.

## Open source vs Cloud

**The repo helps you detect breaking changes. The Cloud helps your team
coordinate, enforce and manage them across repositories and pull requests.**

### Free, open source, self-hostable

- Local proxy and live dashboard
- Shape diffing and severity rules
- Affected-file detection
- `export` and `check` in your own CI, including PR comments, check runs and SARIF
- Unlimited personal and commercial use

Everything above runs with no account, and makes no network calls unless you
ask it to: cloud `sync`, the cloud CI gate, and
[opt-in telemetry](./docs/PRIVACY.md#opt-in-cli-telemetry) are each off until
you switch them on. It is the whole detection engine, and it stays free.

### Schema-Watch Cloud

**Status: in progress, and not publicly hosted yet.** There is no public
Cloud instance or signup at the moment. The backend and web app are built and
run locally or on infrastructure you control (see
[DEPLOYING.md](./docs/DEPLOYING.md)); a public launch is waiting on a custom
domain. `sync` and the cloud CI gate therefore need a server you run
yourself, pointed to by `cloudUrl`.

Built, and available when you self-host:

- Hosted history and a schema timeline: *when* did `userId` become a number
- A shared CI baseline across branches, so a check does not depend on a
  committed file being up to date
- Slack and Discord alerts, with delivery tracking and automatic disabling of
  dead webhooks
- Teams, roles and a public status badge

Planned, and not built yet:

- GitHub App with branded PR reviews and inline comments on the changed line
- Organization-wide policies and managed required checks
- Audit logs

The planned items need centralised data across repositories, hosted
integrations and background sync. They are the parts that are genuinely
painful to run yourself, not artificial limits on the parts that are not.

Public Cloud signup is not open yet. Production email delivery and secure
cookies both need a custom domain, and the hosted instance will launch once
that is in place. The local tool needs none of that and is free forever.

## Coming soon

**Schema-Watch GitHub App** - branded PR reviews, inline contract warnings on
the exact changed line, and organization-wide policy enforcement.

## Current status

- ✅ Local monitoring and contract diffing
- ✅ Live dashboard with diff viewer
- ✅ Affected-file detection
- ✅ Cross-repository impact: local consumer indexes, and Cloud-registered repositories on the Team plan
- ✅ CI contract checks
- ✅ Accounts, email verification, password reset
- ✅ Slack and Discord alerts with delivery tracking
- ✅ Cloud backend and web app can be run locally or self-hosted on provider-neutral infrastructure
- 🚧 Hosted Cloud and public signup, not available yet: waiting on a custom domain for production email
- 🚧 Team collaboration features in progress
- 🚧 Production payment integrations in progress

The local tool is free forever and needs no account.

## Docs

| | |
| --- | --- |
| [ARCHITECTURE.md](./docs/ARCHITECTURE.md) | system design, database schema, API surface |
| [DEPLOYING.md](./docs/DEPLOYING.md) | hosting the cloud backend and app |
| [SECURITY.md](./SECURITY.md) | auth, tokens, password policy, known gaps |
| [BILLING.md](./docs/BILLING.md) | plans, processors, how pricing is enforced |
| [CROSS_REPO.md](./docs/CROSS_REPO.md) | cross-repository impact: how consumers are found, scored and where it stops |
| [ROADMAP.md](./docs/ROADMAP.md) | what is next, and what is deliberately not built |
| [PRIVACY.md](./docs/PRIVACY.md) | what telemetry is collected, and what never is |
| [SECURITY-ROADMAP.md](./docs/SECURITY-ROADMAP.md) | what is still outstanding before serious public adoption |

## Licensing

### GitHub's repository label

GitHub shows only the root license for a repository. This one is dual-licensed:
the open-source packages (`core`, `agent`, `ui`, `dashboard`, `web`) are
**Apache-2.0**, and the hosted Cloud backend (`packages/server`) is licensed
separately under **BUSL-1.1**.

### Open Source

Schema-Watch's local detection engine, CLI, agent and UI are available under
**Apache-2.0**. Use, modify, self-host and ship commercially, with no strings.

That covers `packages/core`, `packages/agent`, `packages/ui`,
`packages/dashboard` and `packages/web` - everything a developer runs on
their own machine, and the whole detection engine.

### Schema-Watch Cloud

The hosted service and server-side components (`packages/server`) are licensed
separately under the **Business Source License 1.1**. Commercial hosted use is
subject to the applicable terms.

In practice: you may use and self-host it freely, including in production. The
single restriction is that you may not offer it to third parties as a
competing hosted contract-monitoring service. It converts to Apache-2.0 on
2030-08-13.

Full texts: [LICENSE](./LICENSE) and [packages/server/LICENSE](./packages/server/LICENSE).

## Repo layout

```text
packages/
  core/        schema inference + diff engine (framework-agnostic, unit tested)
  agent/       local reverse proxy + SQLite + REST/WS API + CLI
  ui/          presentational components + design tokens shared by both apps
  dashboard/   local live UI, served by the agent
  web/         cloud app - signup, teams, projects, API keys, billing
  server/      cloud backend - accounts, teams, billing, CI gate, Slack, badge
```

## Tests

```bash
npm run test --workspace packages/core
npm run test --workspace packages/agent
npm run typecheck --workspaces
npm run demo:cross-repo   # end-to-end acceptance test of cross-repository impact
```

The diff engine's rules are written as executable tests in
[`packages/core/src/diff.test.ts`](./packages/core/src/diff.test.ts) - the
fastest way to understand what the product actually does.
