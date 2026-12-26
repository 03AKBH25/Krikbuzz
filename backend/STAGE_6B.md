# Stage 6B event protocol

Run `npx prisma migrate deploy` and `npx prisma generate` from `backend`
against the intended database before starting the updated server. The migration
adds a nullable delivery state column. Existing deliveries remain replayable
with `matchState: null`.

## Replay over HTTP

Request `GET /api/matches/:matchId/events?since=12&limit=100`.
The response includes `instanceId`, `generation`, `through`, `nextSince`,
`hasMore`, and ascending `events`. The default limit is 100 and the maximum
is 200. For subsequent pages use the returned instance ID as the path,
`since=nextSince`, and `through` from the first response. This pins both the
generation and the upper sequence bound. Invalid cursors return 400 and
unavailable matches return 404.

## Socket.IO

Join with `match:join` and `{ matchId: "demo" }` for the latest generation.
For a reconnect, include the previously received `instanceId` and the last
applied `since` sequence. The server joins the instance room before reading
the snapshot watermark, sends `match:replay` pages when requested, then
sends `match:snapshot` and buffered `match:delivery` events above that
watermark. `match:joined` retains the Stage 6A public room label.

Track the cursor by instance ID. Apply only the next sequence, discard
duplicates, and rejoin with the last applied cursor on a gap or
`match:resync`. Treat the snapshot as authoritative at its `lastSeq`, including
state transitions that do not create a delivery. A changed generation produces
`match:generation` for logical subscriptions. Rejoin the logical ID to switch
instances. A reconnect with a different instance receives a snapshot with
`reset: true` and no old-generation replay. Discard the old cursor on reset.
Join to a concrete instance ID to follow that instance explicitly.

The delivery envelope contains `matchId`, `instanceId`, `generation`,
`seq`, `delivery`, and `matchState`. The state uses the persisted engine
snapshot format with `config` and `state`. The snapshot also carries
`matchState`. Older replay rows may lack it.

## Operating scope

The server starts or recovers the demo controller on startup. Commit
notifications trigger ordered reads from the database. Active streams are
reconciled against persisted watermarks every five seconds to recover lost
notifications. Socket.IO and publisher cursors are process-local. Multiple
backend processes require a shared coordination strategy in a later stage.
Full per-delivery snapshots increase storage usage. Apply retention planning
before using this design for long-running production matches.
