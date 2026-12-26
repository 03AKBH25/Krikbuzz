# Stage 6 — Realtime reliability and production readiness

## Architecture and source of truth

The database is authoritative for match state and delivery order. The simulator
builds a delivery, `matchRepository.commitDelivery()` writes the delivery,
updated match/innings fields, and snapshot sequence/version in one transaction.
Only after that transaction resolves does the repository send a notification
hint to the publisher. A notification is never the event payload or source of
truth.

```text
Simulator → Database Transaction → Commit → Publisher → Socket.IO Room → Spectators
```

The publisher reads committed delivery rows in sequence through the replay
service. It advances its local cursor only after handing each event to the
Socket.IO layer. A failed read is retried. On process restart, the in-memory
cursor starts over; connected clients recover through persisted replay, and
active-room reconciliation checks the database watermark for missed hints.

## Socket lifecycle and rooms

Socket.IO is attached to the same HTTP server as the REST API. A connection
starts with empty per-socket subscription and stream maps. The server accepts
up to `SOCKET_MAX_CONNECTIONS` active sockets (default 2000). A socket can hold
up to `SOCKET_MAX_SUBSCRIPTIONS` match subscriptions (default 8). A draining
server rejects new Socket.IO connections. Disconnect removes the socket from
Socket.IO rooms and clears its stream maps.

Delivery rooms use the physical match instance ID, for example
`match:demo-gen-4`. A logical match join resolves to its latest persisted
generation. This keeps events from different generations isolated. Generation
notifications tell logical subscribers to join again; they do not move a
socket automatically. The public `match:joined` room label remains compatible
with Stage 6A.

Room membership avoids looking up non-subscribers for each delivery. To
preserve per-socket ordering during replay/live handoff, the current publisher
iterates members of the instance room and emits to each socket. This still has
O(spectators) server work per event; it does not use a shared serialized room
broadcast because subscribers may be at different sequence cursors.

## Snapshot, sequence, replay, and live synchronization

On join, the server resolves the logical match, joins its physical instance
room, then reads a persisted snapshot and its `lastSeq` watermark. The room is
joined before reading that watermark to close the gap between snapshot lookup
and live subscription. A reconnect request can include the prior `instanceId`
and last applied `since` sequence.

When the instance matches, persisted deliveries are replayed in ascending
sequence pages, with each page capped at 200 events (default 100). Replay is
pinned to the snapshot watermark. The snapshot is then sent as authoritative
state at `lastSeq`; buffered live events above that sequence are delivered in
order. If the logical match now resolves to another generation, the old cursor
is not replayed into the new instance and the snapshot indicates `reset: true`.

The sequence is per physical match generation, starts at 1, and includes every
delivery, including wides and no-balls. Database uniqueness and optimistic
snapshot version checks guard commits. Clients should apply only the next
sequence, discard duplicates, and request recovery on gaps or `match:resync`.
Snapshots also cover persisted state transitions that do not create a delivery.

```text
Reconnect → Snapshot/Sequence Check → Historical Replay → Live Synchronization
```

## Backpressure and resource management

While a socket is synchronizing, pending live deliveries are held in a bounded
map. `SOCKET_MAX_PENDING_EVENTS` defaults to 256 events per socket and stream.
If it fills, the map is cleared and the socket is told to resynchronize rather
than allowing memory use to grow. Socket operations are serialized per socket
with at most `SOCKET_MAX_PENDING_OPERATIONS` queued requests (default 32);
subscriptions are capped as above. Replay requests have bounded page sizes.

Publisher state is process-local and only reconciles instance IDs with active
room subscribers. Completed generations without local subscribers are removed
from the publisher map. This avoids queries for every spectator: reconciliation
does one persisted watermark lookup per active instance per interval, default
five seconds (`RECONCILE_INTERVAL_MS`). Each subscriber join still performs a
match resolution and a snapshot read, and replay adds one query per page. Large
audiences or many active matches can therefore make database reads, per-socket
serialization, event-loop time, and socket write buffers bottlenecks. Socket.IO
transport write buffers remain governed by Socket.IO/Engine.IO; this stage
does not implement a custom slow-client transport queue.

Structured JSON metrics are logged every 60 seconds by default
(`METRICS_LOG_INTERVAL_MS`). They cover active connections, active match rooms,
accepted/rejected connections, published and replayed events, resync and
operation failures, broadcast processing latency, publisher retries, active
publisher streams/tasks, and reconciliation runs/failures. No external
monitoring service is required. Limits are process-local; connection admission
is not coordinated between instances.

## Reconciliation and recovery

Commit notifications can be lost after an ambiguous client/database response.
The publisher compares the persisted `lastSeq` with its local cursor for each
active instance and schedules the missing rows. Delivery publication always
reads the database, so a lost notification does not lose a committed event.
On a sequence gap at a socket, or if its pending synchronization buffer
overflows, the server asks the client to resynchronize. Recovery uses the
snapshot watermark and replay service, which checks contiguous persisted
sequences and fails closed if rows are missing.

At startup the demo controller uses the recovery service to load the latest
logical match generation, validates its snapshot, row state, and delivery
sequence summary, then resumes using persisted `lastSeq + 1`. A new generation
is created only when no match exists or a completed generation is recycled.

## Shutdown

Shutdown marks HTTP and Socket.IO as draining (HTTP requests receive 503), stops reconciliation and metrics timers,
stops the simulator, and waits for in-flight delivery and innings-transition
transactions to settle.
It then gives publisher tasks up to `SHUTDOWN_DRAIN_TIMEOUT_MS` (default 5000
ms) to finish, closes Socket.IO, and disconnects Prisma. If the publisher drain
times out, committed rows remain available for replay/reconciliation after
restart. The process does not wait indefinitely on a stuck database or socket
write.

## Redis and horizontal scaling preparation

Socket.IO adapter selection is isolated behind the optional `socketAdapter`
argument to `createSocketServer`; the default adapter remains Socket.IO's
in-memory adapter. No Redis package or adapter is installed here. A future
multi-instance setup would configure the Socket.IO Redis adapter at that
boundary so room emits and membership span instances. The committed-delivery
publisher can continue to read database rows independently of local sockets;
deployment would need a shared notification or polling strategy so each
publisher instance learns committed watermarks. Redis Pub/Sub could carry
watermark hints, while the database remains authoritative and delivery rows
remain the recoverable event log.

The demo controller, simulator generation, publisher cursors, reconciliation
timer, connection limits, and room membership are currently process-local. Two
processes can independently start/recover the same logical demo generation;
there is no distributed leader lease or publisher ownership. The current
optimistic database version check prevents silent conflicting delivery commits,
but does not provide distributed simulator leadership. Reconciliation also
only checks rooms local to its process. These limitations must be resolved
before running multiple active backend instances.

## Configuration

| Variable | Default | Purpose |
| --- | ---: | --- |
| `SOCKET_MAX_CONNECTIONS` | 2000 | Active Socket.IO connection cap per process |
| `SOCKET_MAX_SUBSCRIPTIONS` | 8 | Match subscription cap per socket |
| `SOCKET_MAX_PENDING_EVENTS` | 256 | Synchronization buffer cap per socket/stream |
| `SOCKET_MAX_PENDING_OPERATIONS` | 32 | Queued join/leave operation cap per socket |
| `RECONCILE_INTERVAL_MS` | 5000 | Active-room persisted watermark check interval |
| `METRICS_LOG_INTERVAL_MS` | 60000 | Structured metrics log interval |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | 5000 | Maximum publisher drain wait |

These defaults are safeguards, not a load-test result or a production capacity
claim. Tune them against measured deployment resources and workload.
