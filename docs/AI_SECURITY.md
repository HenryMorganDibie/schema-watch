# AI and network security checks

Schema Watch provides two experimental, deterministic local checks. They are
additive to API contract monitoring and do not require Cloud, an account or a
domain.

## AI application source audit

    schema-watch security audit .
    schema-watch security audit ./apps/assistant --json
    schema-watch security audit ./apps/assistant --sarif schema-watch-ai.sarif
    schema-watch security audit . --fail-on medium

The audit inspects source files only. It checks for suspicious system/developer
prompt interpolation, shell or dynamic-code execution in AI integration files,
wildcard tool permissions, prompt/response logging, possible hard-coded provider
credentials, unsafe HTML sinks and retrieval/prompt co-location. It reports
file/line evidence, confidence, severity and remediation. Secrets in evidence
are redacted.

The scanner is heuristic static analysis, not an exploitability proof, runtime
red-team test, model evaluation or security certification. It may produce
false positives and false negatives. It does not transmit source code or call
an AI provider. The default CI failure threshold is high; use --fail-on
medium, low, critical or none to adjust it.

## Network posture check

    schema-watch security network https://api.example.com
    schema-watch security network api.example.com --json

The check resolves DNS, inspects the TLS certificate and performs a single
read-only HTTPS HEAD / request to inspect common security headers. It does
not scan ports, crawl paths, authenticate, exploit vulnerabilities or follow
redirects. It is an on-demand posture check, not continuous monitoring.

Only run checks against systems you own or have explicit permission to assess.
