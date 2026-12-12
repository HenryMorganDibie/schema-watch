# Deploying Schema-Watch

Schema-Watch is local-first. The proxy, capture database and dashboard run on
each developer's machine; they do not need a hosted service. The optional
Cloud components can also be run locally or deployed to infrastructure you
control. Vercel is not a runtime requirement.

| Piece | Default | Optional hosted setup |
| --- | --- | --- |
| Local agent + dashboard | Developer machine | Not recommended; it handles private API traffic |
| Cloud API (`packages/server`) | Local Node process | Any Node.js host that supports a long-running HTTP process |
| Cloud app (`packages/web`) | Local Vite dev server | Any static hosting provider |
| Database | Local PostgreSQL via Docker | Managed PostgreSQL or self-hosted PostgreSQL |

## Run the Cloud stack locally

```bash
cp .env.example .env
docker compose up -d

npm run db:migrate --workspace packages/server
npm run dev:server
```

In another terminal:

```bash
npm run dev:web
```

The web app runs locally and proxies API requests to the local server. With no
`RESEND_API_KEY` set, the server logs the verification link it would have
emailed, so the flow stays testable without a mail provider.

## Build for a host you control

Use the provider-neutral build commands:

```bash
npm ci
npm run build:server
npm run build:web
```

Run the API as a normal Node.js process using the package's start command,
and serve the built web app as static files. Configure the environment for
the API process:

- `DATABASE_URL`: PostgreSQL connection string
- `DIRECT_URL`: direct connection used for Prisma migrations, if required by
  your database setup
- `JWT_SECRET`: long random secret
- `APP_URL`: public URL of the web app
- `VITE_API_URL`: API URL used when building the web app, unless you configure
  its runtime `public/config.js`

Optional payment and email variables are documented in `.env.example`.
Keep secrets in the hosting provider's secret manager, never in Git.

## Database

PostgreSQL is used by the Cloud backend. For local development, Docker Compose
publishes it on port 5433 to avoid colliding with a PostgreSQL instance already
running on the host.

For a hosted deployment, use managed PostgreSQL or your own PostgreSQL server.
If the host uses connection pooling, use the provider's recommended runtime
connection string and a separate direct connection for migrations where
needed. Apply migrations with:

```bash
npm run db:migrate --workspace packages/server
```

## Point the local agent at a hosted Cloud API (optional)

In a developer's `schema-watch.config.json`:

```json
{
  "sync": {
    "enabled": true,
    "projectId": "<project id from the dashboard>",
    "apiKey": "sw_live_...",
    "cloudUrl": "https://<your-api-domain>"
  }
}
```

Cloud sync is optional. Local capture, diffing, history and the dashboard do
not depend on a hosted API or a particular deployment provider.

## Deployment portability

The server entry point is a normal Node.js HTTP process, not a Vercel-only
function. The web client is a static SPA. Moving between hosting providers is
therefore an infrastructure and configuration change, not a rewrite. Keep
provider-specific deployment files only when you actively use that provider;
they are not required by local development or CI.
