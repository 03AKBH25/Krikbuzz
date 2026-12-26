# Krikbuzz deployment preparation

This document describes the supported initial production shape: one Node.js
backend process, one React static frontend, and one MySQL database. This work
prepares the application; it does not publish it to a hosting provider.

## Architecture and hosting requirements

- Serve the Vite build as static HTTPS files. Set `VITE_API_BASE_URL` at build
  time to the backend origin (for example `https://api.example.com`).
- Run one Node.js process from `backend` and expose its `PORT` through the host
  or reverse proxy. Use Node.js 22 or newer and install from the lockfiles with
  `npm ci`.
- Keep the frontend and API on the same site (for example `app.example.com`
  and `api.example.com`) so the `SameSite=Lax` session cookie works. A
  same-origin reverse proxy is also suitable. The current cookie setup is not
  intended for unrelated cross-site frontend and API domains.
- Use a managed MySQL instance reachable from the backend. Restrict its network
  access to the backend host, keep backups, and use a least-privilege runtime
  database user. The migration process needs schema-change permissions.
- Keep one backend instance initially. Simulator scheduling, delivery
  publication, request limits, and chat/AI rate limits are process-local; do
  not horizontally scale these services without shared coordination.

## Environment variables and secrets

Set secrets in the hosting provider's secret store. Do not commit `.env` files
or put backend secrets into frontend `VITE_*` variables.

| Variable | Required | Purpose |
| --- | --- | --- |
| `NODE_ENV` | Production | Set to `production`; enables Secure session cookies and production validation. |
| `PORT` | No | Backend listen port; defaults to `5000`. |
| `FRONTEND_URL` | Yes | One exact HTTPS frontend origin, such as `https://app.example.com`; used by CORS, Socket.IO, and mutation Origin checks. |
| `TRUST_PROXY_HOPS` | Hosting dependent | Exact number of trusted reverse proxies before the backend; defaults to `0`, allowed range `0–8`. Set only to the topology configured by the host. |
| `DATABASE_URL` | Yes | MySQL connection URL. In production include `ssl-mode=REQUIRED` and use a certificate chain trusted by the host. |
| `DB_CONNECTION_LIMIT` | No | MariaDB adapter pool size; defaults to `5`, allowed range `1–100`. Size it against the single-process MySQL connection budget. |
| `DB_CONNECT_TIMEOUT_MS` | No | Database connection timeout; defaults to `10000`, allowed range `1000–120000`. |
| `DB_SSL_ACCEPT_INVALID_CERTS` | Development only | Set to `true` only with `NODE_ENV=development` to keep TLS encryption while skipping certificate verification. Production startup and Prisma CLI config reject this setting. |
| `RECONCILE_INTERVAL_MS` | No | Durable event, prediction, and commentary reconciliation interval; defaults to `5000`. |
| `METRICS_LOG_INTERVAL_MS` | No | Process-local realtime metrics log interval; defaults to `60000`. |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | No | Maximum event publisher drain wait; defaults to `5000`. |
| `SOCKET_MAX_CONNECTIONS` | No | Per-process Socket.IO connection cap; defaults to `2000`. |
| `SOCKET_MAX_SUBSCRIPTIONS` | No | Match subscriptions allowed per socket; defaults to `8`. |
| `SOCKET_MAX_PENDING_EVENTS` | No | Buffered deliveries before replay resync; defaults to `256`. |
| `SOCKET_MAX_PENDING_OPERATIONS` | No | Queued operations per socket; defaults to `32`. |
| `CHAT_BLOCKED_TERMS` | No | Comma-separated extra terms for basic local chat moderation. Keep entries short; at most 200 terms are compiled. |
| `GEMINI_API_KEY` | Optional | Backend-only Google Gemini API key for Ask the Match. It is not sent to the browser. |
| `GEMINI_MODEL` | No | Gemini model ID; defaults to `gemini-3.5-flash-lite`. |
| `VITE_API_BASE_URL` | Frontend build | Backend origin compiled into the static frontend; this is public configuration, not a secret. |

The `gemini-3.5-flash-lite` model is listed in Google's current model catalog,
and Google's pricing page lists free-tier input and output for it. Availability
and request limits still depend on the Google project and account. See Google's
[model documentation](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite)
and [pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite).

Start from `backend/.env.example` and `frontend/.env.example` for local values.
For production, provide the same names through the host environment, with a
TLS-enabled `DATABASE_URL`, `DB_SSL_ACCEPT_INVALID_CERTS=false` (or unset),
and HTTPS `FRONTEND_URL`. Development may set
`NODE_ENV=development` and `DB_SSL_ACCEPT_INVALID_CERTS=true` for a
self-signed/private-CA server; TLS remains encrypted but certificate identity
is not verified. Keep that flag out of production secrets and environment.

## Database setup and migrations

The current schema uses MySQL and includes match snapshots, innings,
deliveries, predictions, chat, commentary, users, and sessions. Important
constraints include unique `(matchId, seq)` delivery sequence,
`(userId, inningsId, overNumber)` prediction, unique session token hash, and
unique commentary per delivery.

From `backend`, with the intended database URL configured:

```powershell
npm ci
npx prisma validate
npx prisma migrate status
npx prisma generate
```

Review the migration list and confirm the URL targets the intended database
before applying changes. Apply reviewed, non-destructive migrations with:

```powershell
npx prisma migrate deploy
```

`migrate deploy` applies pending migrations; it does not reset tables. Never use
`migrate reset`, drop tables, or truncate data as a deployment recovery step.
After deployment, run `npx prisma migrate status` and verify
`GET /api/health` returns `200`. Health checks probe MySQL, `Session`, and
`Prediction.settledAt`; a missing Stage 7B migration makes readiness fail.

**Current verification status:** the configured target is `defaultdb`, but
MySQL was unreachable during this preparation. Prisma schema validation passed;
live migration status, table/constraint inspection, and migration application
are blocked. No database changes were applied. Do not treat this instance as
database-ready until connectivity is restored and migration status is clean.

## Build and start

Build the frontend from `frontend` with the production API URL available at
build time:

```powershell
npm ci
$env:VITE_API_BASE_URL = "https://api.example.com"
npm run build
```

Publish the contents of `frontend/dist` to an HTTPS static host. The current
production build produced a 294 kB JavaScript bundle and a 23 kB stylesheet
before gzip (about 91 kB and 6 kB respectively).

Start the backend from `backend` after applying migrations:

```powershell
npm ci
$env:NODE_ENV = "production"
$env:PORT = "5000"
$env:FRONTEND_URL = "https://app.example.com"
$env:DATABASE_URL = "mysql://USER:PASSWORD@HOST:3306/DB?ssl-mode=REQUIRED"
npm start
```

Provide credentials through the host's secret manager in a real deployment;
the PowerShell assignments above are placeholders for local procedure only.
The application listens on `PORT`, exposes `GET /api/health`, and handles
`SIGINT`/`SIGTERM` by stopping the simulator, draining the publisher, closing
Socket.IO/HTTP, and disconnecting Prisma. Persisted match events are the
recovery source if a drain times out.

## Cookies, CORS, and CSRF

Production session cookies are `HttpOnly`, `Secure`, `SameSite=Lax`, and
`Path=/`. Set the browser and API origins on the same site. CORS allows only
the exact `FRONTEND_URL` with credentials. Unsafe HTTP methods reject a
mismatched `Origin` and browser requests marked `Sec-Fetch-Site: cross-site`.
Keep HTTPS at the edge and between the app and database where supported.
Set `TRUST_PROXY_HOPS` to the exact proxy hop count when the host terminates
TLS or forwards client IPs; leaving the default is appropriate when clients
connect directly. Incorrect proxy trust can make IP-based account limits
ineffective, so verify the host topology before setting it.

Verify the login cookie is present with the Secure and HttpOnly attributes,
that an allowed frontend can call `/api/auth/me`, and that a different origin
cannot perform a state-changing request. Do not switch to `SameSite=None` to
work around unrelated cross-site hosting; that would require an explicit CSRF
token design and its own verification.

## Socket.IO realtime

The backend and frontend are configured for Socket.IO HTTP long-polling only.
Match-specific rooms, persisted replay, sequence checks, and reconnect recovery
remain enabled. Verify a polling handshake and delivery/replay with the actual
production frontend origin after hosting is configured.

WebSocket transport remains disabled because the installed dependency tree
contains `engine.io@6.6.13`, which is affected by CVE-2026-160211. The registry
returned no `engine.io@6.6.14` package during this check. Keep polling enabled.
Re-enable WebSocket only after the vendor publishes a patched Engine.IO 6.x
release, the project lockfile resolves to that version, and the security fix
and polling/WebSocket integration are verified. Do not force an unverified
override.

## Commentary, chat, and Ask the Match

Delivery commentary is generated deterministically from the committed
persisted delivery and stored in the separate `Commentary` table. It does not
update match state. Startup and periodic reconciliation fill missing rows;
basic commentary uses no AI service.

Chat normalizes control characters, enforces a 500-character limit, applies a
per-user process-local send limit, and blocks a small default set of abusive
terms, links, and email addresses. `CHAT_BLOCKED_TERMS` adds local terms. This
is basic content validation, not comprehensive human moderation, and it does
not coordinate limits across processes.

Ask the Match calls Google's Gemini Interactions API from the backend and marks
its answer as non-authoritative. Set `GEMINI_API_KEY` and optionally
`GEMINI_MODEL` in backend secrets. The key is sent only from the backend using
Google's `x-goog-api-key` header; it must never be placed in a frontend
`VITE_*` variable. The current integration uses Google's documented
[Interactions API](https://ai.google.dev/gemini-api/docs/text-generation).
Provider authentication, project quota, and a live answer require a valid
backend key and remain subject to the project's Gemini API access. Without a
key, the API returns a safe `AI_NOT_CONFIGURED` response.

## Operational checks and limitations

- Check `GET /api/health` through the same proxy path used by the frontend; it
  returns 503 with a generic error if required database checks fail.
- Inspect structured `stage6_metrics` logs for accepted/rejected connections,
  replay, resync, recovery failures, and broadcast latency. Keep logs private
  and avoid logging environment values.
- The production bundle is built by Vite with minification and hashed assets.
  The backend uses bounded JSON request bodies, prepared Prisma queries,
  password hashing, opaque hashed session tokens, exact CORS, origin checks,
  Secure production cookies, and safe generic unexpected-error responses.
- The simulator, realtime publisher coordination, and request rate limits are
  process-local. Polling is more request-intensive than WebSocket. Current
  limits and the single-instance design have not been load-tested at
  production scale.
- A local in-memory polling smoke connected 12 clients; after disconnecting
  one, the remaining 11 received two committed events in order with no
  duplicates. The disconnect did not block them. That one run showed about
  1.8 MB RSS growth and 422 ms process CPU over a 359 ms test interval; these
  are test-process diagnostics, not production capacity measurements. Slow
  network clients and a live MySQL deployment were not benchmarked.
- MySQL access and database-backed end-to-end checks remain blocked until the
  intended database is reachable. The Engine.IO issue remains mitigated by
  disabling WebSocket, not by a patched dependency.

## Shutdown, recovery, and rollback

On `SIGTERM`/`SIGINT`, the service stops new realtime connections, stops and
drains the demo simulator, drains pending delivery publication up to
`SHUTDOWN_DRAIN_TIMEOUT_MS`, closes the HTTP/Socket.IO server, then disconnects
Prisma. On startup it reloads persisted match snapshots and reconciles
prediction settlement, missing commentary, and missed event publication.

For application rollback, redeploy the previous known-good application build
and backend artifact while preserving the database. Do not roll back schema by
dropping columns or resetting the database. If a migration is incompatible,
stop rollout and prepare a reviewed forward migration or restore from a
verified backup under the database operator's recovery procedure. This
workspace has not performed a deployment or tested an operational rollback.
