# Stage 7B: real-time match features

Stage 7B adds cookie-backed accounts, fan chat, over-run predictions, a points
leaderboard, and the Ask the Match endpoint. The React client subscribes to the
existing persisted match replay stream and uses the same logical match ID for
the match-specific features.

## Setup

Configure `DATABASE_URL` and `FRONTEND_URL` in `backend/.env`. Ask the Match
requires the backend-only `GEMINI_API_KEY`; optional `GEMINI_MODEL` defaults to
`gemini-3.5-flash-lite`. Set `VITE_API_BASE_URL` in `frontend/.env` to the
backend base URL. Install dependencies from each project directory with
`npm install`.

Before starting the backend, apply the new schema migration and regenerate the
client from `backend`:

```powershell
npx prisma migrate deploy
npx prisma generate
npm start
```

Start Vite from `frontend` with `npm run dev`. The session migration creates a
`Session` table and adds `Prediction.settledAt`; it does not alter existing
match or delivery rows.

## HTTP API

All feature endpoints return JSON. Account cookies are HttpOnly and contain an
opaque session token; only its SHA-256 hash is stored in MySQL.

| Method | Route | Access | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | Public | Create an account and session |
| `POST` | `/api/auth/login` | Public | Start a session |
| `GET` | `/api/auth/me` | Public | Return the current account or `null` |
| `POST` | `/api/auth/logout` | Public | Revoke the current session |
| `GET` | `/api/matches/:matchId/predictions` | Signed in | Current over, open/closed cutoff, user history and points |
| `POST` | `/api/matches/:matchId/predictions` | Signed in | Submit one `0-5`, `6-10`, or `11+` bucket |
| `GET` | `/api/matches/:matchId/chat?limit=50` | Signed in | Read persisted chat history |
| `GET` | `/api/leaderboard?limit=50` | Public | Return scored prediction totals |
| `POST` | `/api/matches/:matchId/ask` | Signed in | Ask a question using current persisted match context |

Prediction buckets use the active innings and zero-based engine over number in
storage. The first committed delivery closes that over. At over completion,
the backend sums persisted delivery `totalRuns`; an exact bucket earns 10
points and all other predictions earn 0. A database uniqueness constraint
enforces one pick per user, innings, and over.

## Socket.IO

The existing public match stream is unchanged. The client joins using
`match:join` and `{ matchId, instanceId, since }`; the server publishes ordered
`match:replay`, `match:snapshot`, and `match:delivery` events. The client
deduplicates by physical instance and sequence, checks replay gaps, and refetches
the REST snapshot on a generation change or unrecoverable gap.

The server and browser client are temporarily configured for Socket.IO HTTP
long-polling only. The locked Engine.IO 6.6.13 is affected by CVE-2026-160211;
the registry did not have the 6.6.14 fix available during this audit. Re-enable
WebSocket transport only after upgrading to a vendor-patched Engine.IO release.

Signed-in chat uses `match:chat:join` with `{ matchId }`, then receives
`match:chat:history` and `match:chat:message`. Send with
`match:chat:send` and `{ matchId, text }`; successful messages are saved before
the server broadcasts them to the physical generation's chat room. Client
message IDs are deduplicated to handle the history/live join boundary.

## Scope and limits

- Stage 8B adds deterministic persisted delivery commentary, generated from
  committed delivery fields and reconciled after restart. It does not affect
  authoritative match state.
- Stage 8B adds basic chat moderation: normalized control characters, message
  length checks, URL/email blocking, a small default abusive-term list, and
  optional `CHAT_BLOCKED_TERMS`. Chat and rate limits remain process-local;
  moderation is not comprehensive or coordinated across processes.
- Account and AI request limits are also process-local.
- Ask the Match sends the persisted snapshot and up to twelve recent replay
  events to Google's Gemini Interactions API. Answers are generated analysis
  and do not change or replace the authoritative score. The endpoint returns
  `AI_NOT_CONFIGURED` until a backend `GEMINI_API_KEY` is supplied.
- The session table and new prediction settlement column require the migration
  before account or prediction endpoints can run against a database.
- Socket publisher coordination remains process-local as documented in
  `STAGE_6B.md`; production multi-process deployments need shared coordination.
