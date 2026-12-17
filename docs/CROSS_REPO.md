# Cross-repository impact

A backend change rarely breaks only the repository it lives in. Schema-Watch
can answer, before the change ships: **which files, in which other
repositories, feel this?**

It works from two inputs and needs no account, server or network:

1. a **consumer index** for each repository that calls your API, produced by
   `schema-watch index`
2. the **contract comparison** you already run in the backend's CI

```bash
# once per consuming repository (in that repo, or pointing at a checkout)
schema-watch index ../web-app    --out web.consumers.json
schema-watch index ../mobile-app --out mobile.consumers.json

# in the backend's CI
schema-watch check --contract contract.json --baseline .schema-watch/baseline.json \
  --index web.consumers.json --index mobile.consumers.json
```

Try it without setting anything up:

```bash
npm run build --workspace packages/core && npm run build --workspace packages/agent
npm run demo:cross-repo
```

The demo indexes three sample repositories (React, Dart and Vue), runs the real
CLI against a backend change, prints the report and asserts on it.

## What the report says

Excerpt from the demo (one more endpoint, `GET /api/orders/:id`, is trimmed):

```
Cross-repository impact: 3 of 3 indexed repositories affected, 9 files, 4 with high confidence.

BREAKING  GET /api/users/:id (response)
    mobile-app: 1 file, high confidence (95)
        lib/services/user_service.dart:8  (GET call; reads `userId`)
    web-app: 3 files, medium confidence (53)
        src/components/UserCard.tsx  (via useUser.ts > users.ts; reads `userId`, `avatarUrl`)
        src/api/users.ts:3  (GET call; changed field not seen here)
        src/hooks/useUser.ts  (via users.ts; changed field not seen here)

BREAKING  PUT /api/users/:id (request)
    admin-portal: 2 files, high confidence (75)
        src/views/UserEdit.vue:6  (PUT call; no sign it sends `tenantId`)
        src/views/UserRoles.vue:5  (PUT call; already mentions `tenantId`)

BREAKING  GET /api/reports/:id (response)
    no references found in 3 indexed repositories

Indexes used:
    web-app @ fe14eb0, indexed today, 8 files, 2 references
    mobile-app @ fe14eb0, indexed today, 2 files, 2 references
    admin-portal @ fe14eb0, indexed today, 3 files, 2 references
```

In a pull request the same information is posted in the existing report comment
as a table per endpoint with collapsible reasons per file. `--impact-json <file>`
writes the full report for other tooling.

## How it finds consumers

`schema-watch index` reads each source file once and records, per file:

| Recorded | Used for |
| --- | --- |
| route strings, with the HTTP method when a call makes it visible | matching a file to a changed endpoint |
| property names the file mentions | telling whether the changed field is read or sent here |
| resolved import paths, and the names taken from each | connecting a component to the `fetch` inside an API client it imports |
| the exported declaration around each call site | letting the walk skip importers of unrelated exports |

**What counts as a reference.** A string is an endpoint reference when it is
the first argument of an HTTP call (`fetch`, `axios.get`, `client.post`,
`$fetch`, `http.get(Uri.parse(...))`, Retrofit `@GET`, `AF.request`, and so
on), or when it is a path under an API prefix (`/api`, `/v1`, plus anything
passed with `--api-prefix`) sitting in a constant or query key.

Understood: template literals and `+` concatenation, `${x}` / `$x` / `\(x)` /
`{x}` placeholders, base-URL variables and absolute URLs, `method:` options,
comments, TypeScript generics, path aliases from `tsconfig.json`, `.vue` and
`.svelte` files, Dart, Kotlin, Swift and Java.

**Deliberately not counted:** server route definitions (`app.get`,
`router.post`), storage and map lookups, client-side navigation (`navigate`,
`<Link to>`), asset paths, and test, mock and story files (keep them with
`--include-tests`).

**Matching.** A consumer path matches a contract path when every literal
segment agrees and each `:param` lines up with an id. A client that supplies
`/api` or `/v2` through a configured base URL still matches (`/users/:param`
against `/api/v2/users/:id`), at a small penalty. Two known HTTP methods that
differ never match.

**The import graph.** From every file that calls the endpoint, the walk follows
imports outwards (default 2 hops, `--impact-depth`) so that a component using
`useUser()` is connected to the `fetch` inside `api/users.ts`. Files are
reported along their shortest chain.

**Which names, not just which files.** For JavaScript and TypeScript the index
records which exported declaration each call site lives in, and which names
each file imports from each module. The walk only follows an import that takes
a name that carries the endpoint, so a component that imports `formatPrice`
from an API client is not blamed for the user endpoint that client also calls.
Barrel files (`export { getUser } from "./users"`, `export * from "./users"`)
pass the carrying names straight through. Whenever the facts cannot be
established (CommonJS `module.exports`, a call inside a private helper,
minified code, a namespace import, a Dart or Vue file) the walk falls back to
treating the whole file as the consumer, so narrowing can remove a false
positive and must never remove a real consumer on a guess. Indexes written by
older versions carry no names and behave exactly as before.

## How hits are scored

Each hit has a score from 0 to 100 and a list of reasons. **Read the reasons;
the number only orders the list.** It is not a probability.

| Evidence | Effect |
| --- | --- |
| calls the endpoint | starts at 55 |
| only a path constant, no visible call | starts at 35 |
| reached through imports | starts at 30 (18 for a path constant), minus 7 per extra hop |
| HTTP method matches | +10 |
| matched through a base-URL prefix, or a variable where the contract has a fixed word | -10 |
| mentions a changed field by name | +30 |
| mentions only a very common name (`id`, `name`, `data`) | +5 |
| never mentions the changed field | -20 |
| **request** change: newly required field, file shows no sign of sending it | +20 |
| **request** change: newly required field, file already mentions it | -10 |

Bands: **high** from 70, **medium** from 40, otherwise low. A repository takes
the band of its strongest file.

The request-side rows exist because the evidence runs the other way for a field
the backend has started to *require*: the consumer at risk is the one that does
not send it.

## Keeping an index honest

An index is a snapshot. Stale indexes are the main way this goes wrong, so:

- every index records its time and the git commit it was built from
- an index older than 14 days (`--index-max-age-days`) is flagged in the report
- an endpoint with no references is reported as such, never silently dropped,
  and the report lists which indexes it was looking at. "No consumers" means
  "none found in these indexes"

Rebuild an index whenever the consuming repository merges to its main branch.
[`examples/github-action/schema-watch-cross-repo.yml`](../examples/github-action/schema-watch-cross-repo.yml)
shows both halves in CI.

## Privacy

An index contains file paths, route strings, property names and import names.
It contains no source code, comments, string values or secrets, which a test
verifies. It is safe to attach to a CI run or hand to the team that owns the
backend. Nothing leaves your machine unless you pass `--upload`, and the
`index` command sends no telemetry.

## Limits

Static analysis finds likely consumers; it does not prove them.

- **Runtime-built URLs are invisible.** A path assembled from several variables,
  fetched from config, or generated from an OpenAPI client is not seen.
- **Field evidence is per file, by name.** A file that mentions `userId` is
  treated as reading it, even when the property belongs to a different object.
  That is why a field mention raises the score without settling the question.
- **Name tracking stops at the first importer.** A file that imports a name
  that carries the endpoint is a consumer, and whatever *it* exports is treated
  as possibly carrying the call onward. Only barrel files pass names through
  precisely.
- **Aliases** come from `compilerOptions.paths` of the common
  `"@/*": ["./src/*"]` shape, in `tsconfig.json` or `jsconfig.json`, through
  relative `extends` chains (child `paths` replace the parent's, as in
  TypeScript) and Vite-style `references`. Bundler-only aliases and a parent
  that is an npm package are not read, which costs indirect hits, never
  produces wrong ones.
- **REST and JSON only.** GraphQL, gRPC and WebSocket traffic is not a contract
  Schema-Watch tracks, so there is nothing to match their call sites against.
- **A Cloud finding from a server that predates this feature** carries only an
  endpoint id, so impact is skipped for it with a warning. Current servers
  return the method, path and target.

## Cloud: register once, check on every backend change

The same analysis can run in Cloud CI so that nobody wires index files between
pipelines. It is a Team-plan feature, with a limit of 0 on Free and Pro; the
local workflow above is never metered.

1. **In each consuming repository's CI**, on every push to the default branch:

   ```bash
   schema-watch index . --upload --cloud-url https://cloud.example.com
   # needs SCHEMA_WATCH_API_KEY, or --api-key
   ```

   The first upload registers the repository, later ones refresh it. Only the
   latest index per repository is kept. A ready workflow is in
   [`examples/github-action/schema-watch-index-upload.yml`](../examples/github-action/schema-watch-index-upload.yml).

2. **In the backend's CI**, use the existing Cloud gate:

   ```bash
   schema-watch check --contract contract.json --project <id> --api-key <key> --cloud-url <url>
   ```

   When the team has registered repositories, the response includes an
   `impact` report against all of them, and the CLI prints it exactly as it
   prints a local one. Passing `--index` as well overrides it with local files.

| Endpoint (API key) | Does |
| --- | --- |
| `PUT /api/consumers/:name/index` | register or refresh a repository (201 or 200); 400 with a reason for a malformed index; 402 when the plan does not include it |
| `GET /api/consumers` | list registered repositories with their commit, age and size |
| `DELETE /api/consumers/:name` | unregister a repository |

An uploaded index is capped at 16 MB and 50,000 files. Repository names are
scoped to the team, so two teams can each register `web-app`. A stored index
that can no longer be read is reported as a warning in the impact report
instead of failing the check, and so is a stale one. A failure while computing
impact never changes the contract verdict.

What Cloud does not do: there is no page for it in the web app yet (it is
managed with the CLI and API above), and no GitHub App that indexes
repositories itself; indexing runs in your own CI, where the checkout and the
credentials already are.
