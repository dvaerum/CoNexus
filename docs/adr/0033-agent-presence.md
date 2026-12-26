# ADR 0033: Agent presence — one derivation over every transport

**Status**: Accepted, 2026-12-26. Amends ADR-0021: presence is no longer
"parked-waiter / live-stream derived, kept separate from transport status"
(§"Transport-status is a SEPARATE presence field"). Completes the part of the
Python→Rust port that ADR-0021's own text assumed (`session_registry`).
**Builds on**: ADR-0011 (event-driven coordination), ADR-0012
(`wait_for_events` fan-out), ADR-0021 (delivery transport), ADR-0032
(delivery clients), ADR-0016 (config in `project_settings`).

## Context

The dashboard shows every agent OFFLINE although an OpenCode session is
attached through the delivery stream and receiving frames. The cause, verified
in the code on 24a9fda8:

- `online = !paused && waiter_registry.waiter_count(agent) > 0`, written out
  twice (`/api/all-data`, `/api/agents`). A "waiter" is a parked
  `wait_for_events`. A push-based agent never parks one, so it can never be
  online.
- The Python implementation this was ported from (`_mcp_presence_for`) had
  three signals: a parked waiter, a live `GET /mcp` SSE stream
  (`core.session_registry`, also the source of `last_mcp_connection`), and a
  poll within a 150 s grace window. The port kept only the first and recorded
  the rest as a "scope gap". `last_mcp_connection` was hard-coded `null` in
  `/api/all-data`.
- Delivery status (`transport_status`, `attached`) is exposed as separate
  badges, so `online` and the delivery state can contradict each other: an
  agent can read OFFLINE next to a green IDLE. The opposite happens too: a
  runtime that vanished keeps its last `idle` forever, because the hub never
  forgets a status.

Two further facts, measured on a throwaway instance, shape the design:

- **The waiter registry outlives its client.** Killing a client parked in
  `wait_for_events` leaves `waiter_count == 1` (and `wait_for_events_in_flight`
  true) until the call's own hold time ends (up to the full hold, minutes).
  rmcp does not cancel a running tool when the HTTP connection drops, and the
  Rust `wait_for_events` unregisters explicitly rather than in a drop guard.
  Python's `finally` ran on cancellation; the Rust port lost that. The registry
  therefore cannot prove a client is still there.
- **The HTTP edge can.** When the client vanishes, hyper drops the response
  body, through the router as well. Tying a counter to the response body's
  lifetime ends with the client, not with the handler.

The stale-presence failure modes the design must close: a killed client, a
half-open connection, a router or backend restart, a terminated or purged agent
whose name is reused, a rotated token, two instances of one runtime, a runtime
that reports `dead`, and clock skew.

## Decision

### 1. What "online" means

An agent is **online** when the operator has not paused it and at least one
**source** says a live session of that agent can reach, or be reached by, this
project right now. Presence is an in-memory fact about live connections. It is
rebuilt from them after a restart and never persisted.

### 2. Sources

Each transport keeps its own facts; `presence.rs` only interprets them.

| Source (`via`) | Live while | Facts owned by |
|---|---|---|
| `mcp_connection` | at least one `text/event-stream` response to an authenticated agent request is still open: the standalone `GET /mcp` stream, or a streamed POST such as a parked `wait_for_events` | `SessionRegistry`, fed by an edge layer in front of rmcp |
| `mcp_recent` | the agent sent any authenticated `/mcp` request less than **150 s** ago (Python's presence grace: covers the gap while an agent works on what a wake delivered) | `SessionRegistry` |
| `delivery` | a delivery stream is open **and** the runtime attached or reported less than **90 s** ago **and** its last report is not `dead` | `DeliveryTransportHub` |

- A TTL is exclusive: evidence exactly at the TTL is expired. All ages are
  monotonic (`Instant`); no client timestamp is ever compared with the clock,
  so skew cannot extend or cut presence. Wall-clock appears only in the
  displayed `last_seen`, computed as now minus an age.
- The delivery TTL is six times the OpenCode plugin's 15 s status heartbeat and
  three times the AoE bridge's default 30 s: one lost report never flaps, and a
  half-open stream (no FIN, so the stream stays "open") is detected by the
  missing heartbeat within 90 s. A closed stream is detected at once.
- `config_delivery_enabled` gates only the scheduler's pings (ADR-0021). It does
  not affect whether a runtime is present.
- The waiter registry is **not** a source (see Context). It only labels a
  connection that is proven open: `presence.waiting` is "a waiter is registered
  **and** an `mcp_connection` is open", which is also what
  `wait_for_events_in_flight` now reports, so WAITING can no longer sit next to
  OFFLINE.

### 3. Combination

```
standing  = Terminated  if status in {terminated, tombstone}
            Paused      if !agent.auto_event_loop || !config_auto_event_loop_global
            Active      otherwise
via       = the live sources, in the order above          (empty if Terminated)
online    = standing == Active && !via.is_empty()
last_seen = now if a connection is open, else now − (youngest age across
            mcp_recent and delivery); None if nothing was seen since start
```

`online == !paused && !via.is_empty()` holds by construction, and
`via` may be non-empty while `paused`, so the UI can say why a paused agent is
still connected. A terminated agent reports nothing live.

### 4. Where it lives

- `rust/conexus-backend/src/presence.rs`: the pure rule (`derive`), the
  `Source`/`Standing`/`Presence` types, and `Sources`, which gathers evidence
  from the three registries. It is the only place `online` is computed; both
  agents endpoints call `SharedState::presence()`. A new transport adds one
  `Source` and one evidence field there.
- `rust/conexus-backend/src/session_registry.rs`: the Rust counterpart of
  Python's `session_registry`, cut down to presence: open-connection guards
  (RAII on the response body, so no exit path can skip the release) and
  last-request time, plus `track_agent_connections`, the axum layer between the
  identity gate and rmcp.
- `DeliveryTransportHub` gains the heartbeat time, `liveness()` and `forget()`.
  Attaching or reporting is a heartbeat inside the hub, so a caller cannot
  forget to record one.

### 5. API (additive; `online` stays)

`/api/all-data` and `/api/agents` rows keep `online` and
`last_mcp_connection` (now the freshest evidence from any transport, under its
historical name) and gain:

```json
"presence": {
  "online": true, "paused": false,
  "via": ["delivery"],
  "last_seen": "2026-12-26T12:00:00.000Z",
  "waiting": false
}
```

`transport_status`, `wake_unattached` and `attached` describe the runtime, so
they are returned only while the `delivery` source is live (or as `dead`, which
the runtime said on purpose). They no longer outlive the runtime.

### 6. Cleanup

| Event | Result | Bound |
|---|---|---|
| client killed or disconnects (stream, parked poll) | response body dropped, connection count falls | immediate; `mcp_recent` for up to 150 s |
| delivery runtime killed | stream closes | immediate |
| delivery runtime partitioned (half-open stream) | heartbeats stop | 90 s |
| runtime posts `dead` | delivery source off; badge shows DEAD | immediate; a new stream clears it |
| two streams / two runtime instances for one agent | counted, not replaced: one leaving does not drop the other | no flap; one instance posting `dead` while another lives costs up to one heartbeat |
| backend or router restart | registries are empty; clients reconnect | next connect; `last_seen` is `null` until then |
| terminate, purge, rotate token | `revoke`: sessions and delivery state are forgotten, connections opened before it no longer count (generation check) | immediate |
| rotated or revoked delivery stream | the stream re-checks its **bearer** (not only the agent) every ping and ends | 15 s |
| operator pause (Disconnect) | `paused`: offline whatever is connected | immediate |

Revoking is wired at the two points every tool call already passes through
(`dispatch_rest_tool`, `call_tool`), next to the dashboard-change hint.

### 7. Dashboard

One indicator: the ONLINE / OFFLINE / TERMINATED badge and dot follow `online`;
its tooltip and the detail panel say why (`via`, paused, last seen). The
delivery badges stay because they add information presence does not (what the
session is doing; whether a UI is attached), and they render only while the
runtime is live, so they cannot contradict the badge. WAITING renders only on a
proven-open connection. `pending` and `offline` stay one OFFLINE label: with
presence in memory, "never seen" and "not seen since the restart" cannot be told
apart; the tooltip says which.

### 8. Multi-tenant and single-tenant

There is no difference. Presence lives in the per-project backend process, and
each project has its own (ADR-0008, ADR-0020); the router holds no presence.

## Alternatives considered

- **(a) Add delivery to the `online` expression at the two call sites.**
  Rejected. It fixes the symptom but leaves the rule in two places that must
  change together for every future transport, still ignores the `/mcp` sources
  the port dropped, and cannot express why an agent is online or keep the
  status badges consistent with it.
- **(b) A unified presence ledger that every transport writes into.**
  Rejected. The facts already live in components that need them for other
  reasons (the hub routes frames, the waiter registry routes wakes); copying
  them into a second store doubles every attach and detach, and the waiter
  registry lives in `conexus-wakeloop`, below the backend, so it cannot write
  to a backend ledger without threading it through every `ToolCallContext`.
  Deriving from each owner's facts with one pure rule keeps one writer per fact
  and one place for the rule, and makes the rule testable without sockets.
- **(c) Persist presence in the database.** Rejected for `online`: a crash
  leaves rows claiming agents are connected, which is the lingering this ADR
  removes, and every beat would be a write. A persisted `last_seen` timestamp
  (throttled) is a separable, additive follow-up if "seen 3 days ago" across
  restarts is wanted; it would need a migration, so it is not part of this
  decision.
- **(d) Keep the waiter registry as a source.** Rejected on the measured
  evidence above: it reports a vanished client as online until its hold ends.
  Making `wait_for_events` cancel-safe (a drop guard, plus cancelling on client
  disconnect) would fix the registry for its other readers and is worth doing,
  but presence should rest on the transport's own proof, not on a registry that
  another component must keep honest.
- **(e) Count a delivery stream with no heartbeat requirement.** Rejected: a
  half-open stream would show online until the kernel gives up, which is
  minutes to a quarter of an hour. Requiring the runtime's own heartbeat turns
  that into 90 s, and both shipped runtimes already send it.

## Consequences

**Positive**
- A push-based agent is online while its delivery runtime is attached, with the
  reason shown; a killed or partitioned runtime goes offline within a documented
  bound; presence and the delivery badges cannot disagree.
- Adding a transport is one `Source`, one evidence field, one test table row.
- The OFFLINE + WAITING contradiction and the stale `idle` badge are gone.
- Rotating a token ends delivery streams opened with the old one (a latent
  hole: the stream previously re-checked only that the agent was alive).

**Negative / risks**
- `mcp_recent` keeps a killed agent online for up to 150 s after its last
  request. It is Python's grace and covers the re-park gap; a shorter value
  would flap agents that are busy between polls.
- Presence is empty after a restart until clients reconnect; `last_seen` is
  `null` meanwhile.
- A runtime that heartbeats less often than every 90 s flaps (the shipped ones
  do not). The TTL is `delivery_transport::LIVENESS_TTL`.
- `closed_streams` of `disconnect_agent` stays `0`: the registry counts
  connections but cannot close them. A paused agent already reads offline.

## Verification

- `presence.rs`: the rule per source and TTL boundary (exclusive), combination
  and order, paused and terminated, `last_seen`, the waiter-only case, JSON
  shape, gathering from real registries, revoke, restart-after-`dead`.
- `session_registry.rs`: guards, duplicate connections, revoke vs a stale guard,
  concurrent open/drop from many threads, clock saturation.
- `delivery_transport.rs`: heartbeat from attach and report, `dead`, `forget`.
- Through the real `/mcp` stack (rmcp over a UDS): a `GET /mcp` stream and a
  parked `wait_for_events` count while open and stop counting when the client
  goes away, while the waiter registry still lists the waiter; two streams;
  anonymous and wrong-token requests record nothing.
- Through the REST handlers: both endpoints agree; paused; terminated; token
  rotation revokes live connections; a failed rotation does not.
- Dashboard: tooltip and detail text from `presence.via`, fallback for an older
  backend, delivery-attached agent renders ONLINE.
- A real-stack run on a throwaway instance (router, backend, dashboard in
  Firefox) is recorded in the PR that introduced this ADR.
