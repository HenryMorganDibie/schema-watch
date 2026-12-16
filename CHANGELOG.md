# Changelog

## Unreleased (next: 0.2.0)

### Fixed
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
