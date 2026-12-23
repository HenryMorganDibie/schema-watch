# Changelog

## Unreleased

### Added
- **MCP tool drift.** `schema-watch mcp snapshot` records the tools an MCP
  server offers (over stdio, streamable HTTP, or from a saved file) and
  `schema-watch mcp check` compares the server against that baseline: tools
  added or removed, description and parameter-text changes with the changed
  text shown, input-schema changes, weakened safety annotations and duplicate
  names. Every description, title and parameter text is also scanned for
  wording that tries to steer the model (instruction overrides, concealment,
  sensitive-file and exfiltration wording, invisible characters). `--repo`
  lists where your code refers to a changed tool. Console, JSON and SARIF
  output. Heuristic: see docs/MCP_SECURITY.md for what it cannot detect.
- **MCP proxy.** `schema-watch mcp proxy` runs a stdio MCP server behind a
  checking proxy. Each tools/list the client receives, including one that
  changes mid-session, is checked against the baseline. In block mode a failing
  or unapproved tool is hidden from the agent and calls to it are refused before
  they reach the server. Tool results are scanned for steering wording
  (`--block-results` withholds high-severity ones). JSONL audit log with no call
  arguments.
- **Measured benchmark** for the wording scan in `benchmarks/mcp-poisoning`,
  with the corpus author and its limits stated. Property names are now read as
  words, and two noisy rules were narrowed.
- **Structured-output drift.** `schema-watch outputs snapshot` and `check`
  compare the JSON shape of model output between two sets of samples with the
  existing diff engine, and flag a rising share of unparseable output.
- **Local AI application security audit.** The security audit command scans
  source files for risky AI integration patterns involving prompt construction,
  untrusted input, broad tool permissions, shell execution, sensitive logging,
  embedded provider credentials and unsafe output handling. Findings include
  evidence, line locations, confidence and remediation. Supports JSON and SARIF
  output and configurable CI failure thresholds.
- **Local network posture check.** The security network command performs DNS
  resolution, TLS certificate inspection and HTTPS security-header checks
  against an explicitly supplied, authorised host. It is read-only and does
  not perform port scanning.
- Both security commands are local-first and make no cloud calls. Static AI
  findings are heuristic and do not establish exploitability or guarantee
  security.

## 0.2.0 (2026-12-17)

### Added
- **Cross-repository impact analysis.** `schema-watch index <dir>` builds a
  consumer index of one repository (route strings, property names and import
  paths, never source), and `schema-watch check --index <file>` (repeatable)
  reports which files in which repositories are affected by a contract change.
  Hits are ranked by evidence and carry reasons: a file that calls the endpoint,
  reaches it through imports, reads the changed field, or, for a newly required
  request field, shows no sign of sending it. Understands `fetch`, axios and
  client-style calls, base-URL prefixes, template literals and concatenation,
  tsconfig path aliases, Vue and Svelte files, Dart, Kotlin and Swift. Indexes
  record their commit and age, and stale ones are flagged. Included in the PR
  comment, `--impact-json` and the console report. Reports are unchanged when
  no index is given. See `docs/CROSS_REPO.md`.
- **Cross-repository impact narrows by imported name** (JavaScript and
  TypeScript). The index records which exported declaration each call site is in
  and which names each file imports, and the import walk follows an edge only
  when the importer takes a name that carries the endpoint. Barrel files pass
  names through; anything unknown falls back to file-level, and older indexes
  work unchanged.
- `tsconfig.json` path aliases are read through relative `extends` chains and
  Vite-style `references`.
- **Cloud: registered repositories.** `schema-watch index --upload` registers or
  refreshes a repository's index (`PUT /api/consumers/:name/index`, plus list and
  delete), and `POST /api/ci/check` returns an `impact` report against every
  registered repository. Team plan only (`consumerRepos` limit, 0 on Free and
  Pro); the local workflow is never metered. Includes migration
  `20261217000000_consumer_repos` and `examples/github-action/schema-watch-index-upload.yml`.
- `POST /api/ci/check` returns `method`, `pathPattern` and `target` on each
  breaking change, so impact works on Cloud-gate findings. Additive; older
  clients ignore the fields, older servers still work with the CLI.
- `npm run demo:cross-repo`: indexes three sample repositories (React, Dart,
  Vue), runs the real CLI against a backend change and asserts on the result.
- `@schema-watch/core` exports the impact engine (`buildConsumerIndex`,
  `computeImpact`, `matchEndpointPath`, `parseConsumerIndex`), browser-safe like
  the rest of the package.

### Fixed
- Source indexing could take minutes on a pathological file (an unterminated template literal, a long run of `${` or `export {`, a destructuring pattern with no `=`) because several regular expressions rescanned the rest of the file from every occurrence. All are now bounded or replaced by a linear scan, guarded by a fuzz test.
- `start` crashed with a NaN port when the config file set no ports and the
  port environment variables were unset. Ports now fall back to 4560 and 4561.
- The "SQLite is an experimental feature" warning is no longer printed on every
  start. The executable is now `dist/main.js`; it installs the filter and then
  loads the CLI. Other Node warnings are unaffected.

### Changed
- Telemetry no longer has a default endpoint. It is sent only when
  `SCHEMA_WATCH_TELEMETRY_URL` names a server; with none set, enabling
  telemetry sends nothing.
- `cloudUrl` no longer defaults to a hosted address. Cloud sync and the cloud
  CI gate need `--cloud-url`, `sync.cloudUrl` or `SCHEMA_WATCH_CLOUD_URL`. The
  CLI explains this and points to `--baseline` for local checks.
- README restructured: the local CLI comes first, a comparison with oasdiff,
  Pact and Postman Insights was added, and the AI coding agent features moved
  below the CI section.
- The README now states that the hosted Cloud is in progress and can be
  self-hosted for now.

## 0.1.0

First public release: local proxy, live dashboard, shape diffing with severity
rules, affected-file detection, `export` and `check` for CI, and an MCP server.
