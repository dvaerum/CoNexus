//! Live `/mcp` connection facts per agent (ADR-0033). The Rust counterpart
//! of Python's `core/session_registry.py`, cut down to what presence needs:
//! no fan-out queues (rmcp owns server push) and no `mcp_sessions` table
//! (presence must not survive a restart, so there is nothing to persist).
//!
//! Two facts per agent, both observed at the HTTP edge in front of the rmcp
//! service ([`track_agent_connections`]) rather than inside a tool:
//!
//! - **open connections** -- `text/event-stream` responses still being
//!   written: the standalone `GET /mcp` stream, and any POST whose answer is
//!   streamed, which includes a parked `wait_for_events`. Counted by a guard
//!   tied to the response body, so a client that disappears drops the body
//!   and the count with it. The tool handler itself keeps running until its
//!   own timeout (rmcp does not cancel it on disconnect, verified), which is
//!   why the waiter registry is not a presence source.
//! - **last request** -- when the agent last sent any authenticated request.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::header::CONTENT_TYPE;
use axum::middleware::Next;
use axum::response::Response;
use futures_util::StreamExt;

use conexus_core::principal::PrincipalKind;

use crate::auth_gate::ResolvedPrincipal;
use crate::server::SharedState;

/// What the registry knows about one agent right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Connections {
    /// Open `text/event-stream` responses for the agent.
    pub open: u32,
    /// Time since the agent's last authenticated `/mcp` request.
    pub since_last_request: Duration,
    /// Time since the agent was last known alive: its last request, or the
    /// moment its last open connection closed, whichever is later. For
    /// display only; the grace window runs from the request.
    pub since_last_seen: Duration,
}

struct Record {
    /// Identifies this record's lifetime: a guard created before
    /// [`SessionRegistry::forget`] must not decrement a record created after.
    generation: u64,
    open: u32,
    last_request: Instant,
    last_seen: Instant,
}

#[derive(Default)]
struct Inner {
    agents: HashMap<String, Record>,
    next_generation: u64,
}

impl Inner {
    fn record(&mut self, agent_id: &str, now: Instant) -> &mut Record {
        if !self.agents.contains_key(agent_id) {
            self.next_generation += 1;
            self.agents.insert(
                agent_id.to_string(),
                Record {
                    generation: self.next_generation,
                    open: 0,
                    last_request: now,
                    last_seen: now,
                },
            );
        }
        self.agents.get_mut(agent_id).expect("just inserted")
    }
}

#[derive(Clone, Default)]
pub struct SessionRegistry {
    inner: Arc<Mutex<Inner>>,
}

/// Keeps one open connection counted until dropped. Dropping is the only way
/// to release it, so no exit path (client gone, error, clean end) can skip it.
pub struct ConnectionGuard {
    registry: SessionRegistry,
    agent_id: String,
    generation: u64,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        let mut inner = self.registry.lock();
        if let Some(rec) = inner.agents.get_mut(&self.agent_id) {
            if rec.generation == self.generation {
                rec.open = rec.open.saturating_sub(1);
                rec.last_seen = Instant::now();
            }
        }
    }
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().expect("session_registry mutex poisoned")
    }

    /// Record an authenticated request from `agent_id`.
    pub fn touch(&self, agent_id: &str) {
        self.touch_at(agent_id, Instant::now());
    }

    fn touch_at(&self, agent_id: &str, now: Instant) {
        let mut inner = self.lock();
        let rec = inner.record(agent_id, now);
        rec.last_request = now;
        rec.last_seen = now;
    }

    /// Count one open event-stream response for `agent_id` until the guard drops.
    pub fn open_connection(&self, agent_id: &str) -> ConnectionGuard {
        let mut inner = self.lock();
        let rec = inner.record(agent_id, Instant::now());
        rec.open += 1;
        let generation = rec.generation;
        drop(inner);
        ConnectionGuard {
            registry: self.clone(),
            agent_id: agent_id.to_string(),
            generation,
        }
    }

    pub fn connections(&self, agent_id: &str) -> Option<Connections> {
        self.connections_at(agent_id, Instant::now())
    }

    fn connections_at(&self, agent_id: &str, now: Instant) -> Option<Connections> {
        self.lock().agents.get(agent_id).map(|rec| Connections {
            open: rec.open,
            since_last_request: now.saturating_duration_since(rec.last_request),
            since_last_seen: now.saturating_duration_since(rec.last_seen),
        })
    }

    /// Drop everything known about `agent_id` (terminated, purged, token
    /// rotated). Connections opened before this no longer count, so a stale
    /// stream cannot keep a revoked identity looking online.
    pub fn forget(&self, agent_id: &str) {
        self.lock().agents.remove(agent_id);
    }
}

fn agent_of(request: &Request) -> Option<String> {
    let ResolvedPrincipal(principal) = request.extensions().get::<ResolvedPrincipal>()?;
    if principal.kind != PrincipalKind::AgentBearer {
        return None;
    }
    principal.agent_id.clone()
}

fn is_event_stream(response: &Response) -> bool {
    response
        .headers()
        .get(CONTENT_TYPE)
        .is_some_and(|v| v.as_bytes().starts_with(b"text/event-stream"))
}

/// Layered inside [`crate::auth_gate::require_identity`] so the resolved
/// principal is already on the request. Operator (forwarding-header) traffic
/// is ignored: presence is about agents.
pub async fn track_agent_connections(
    State(shared): State<Arc<SharedState>>,
    request: Request,
    next: Next,
) -> Response {
    let Some(agent_id) = agent_of(&request) else {
        return next.run(request).await;
    };
    shared.session_registry.touch(&agent_id);
    let response = next.run(request).await;
    if !is_event_stream(&response) {
        return response;
    }
    let guard = shared.session_registry.open_connection(&agent_id);
    let (parts, body) = response.into_parts();
    let stream = futures_util::stream::unfold(
        (body.into_data_stream(), guard),
        |(mut chunks, guard)| async move {
            let chunk = chunks.next().await?;
            Some((chunk, (chunks, guard)))
        },
    );
    Response::from_parts(parts, Body::from_stream(stream))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unknown_agent_has_no_record() {
        assert_eq!(SessionRegistry::new().connections("alice"), None);
    }

    #[test]
    fn a_guard_counts_one_open_connection_until_dropped() {
        let reg = SessionRegistry::new();
        let guard = reg.open_connection("alice");
        assert_eq!(reg.connections("alice").unwrap().open, 1);
        drop(guard);
        assert_eq!(reg.connections("alice").unwrap().open, 0);
    }

    #[test]
    fn two_connections_for_one_agent_do_not_flap_or_leak() {
        let reg = SessionRegistry::new();
        let a = reg.open_connection("alice");
        let b = reg.open_connection("alice");
        assert_eq!(reg.connections("alice").unwrap().open, 2);
        drop(a);
        assert_eq!(
            reg.connections("alice").unwrap().open,
            1,
            "the second stream keeps the agent connected"
        );
        drop(b);
        assert_eq!(reg.connections("alice").unwrap().open, 0);
    }

    #[test]
    fn connections_are_per_agent() {
        let reg = SessionRegistry::new();
        let _a = reg.open_connection("alice");
        assert_eq!(reg.connections("bob"), None);
    }

    #[test]
    fn since_last_request_grows_and_a_touch_resets_it() {
        let reg = SessionRegistry::new();
        let t0 = Instant::now();
        reg.touch_at("alice", t0);
        let later = t0 + Duration::from_secs(40);
        assert_eq!(
            reg.connections_at("alice", later)
                .unwrap()
                .since_last_request,
            Duration::from_secs(40)
        );
        reg.touch_at("alice", later);
        assert_eq!(
            reg.connections_at("alice", later)
                .unwrap()
                .since_last_request,
            Duration::ZERO
        );
    }

    #[test]
    fn closing_a_connection_counts_as_last_seen_but_not_as_a_request() {
        let reg = SessionRegistry::new();
        let t0 = Instant::now();
        reg.touch_at("alice", t0);
        let guard = reg.open_connection("alice");
        std::thread::sleep(Duration::from_millis(30));
        drop(guard);

        let later = Instant::now() + Duration::from_secs(10);
        let c = reg.connections_at("alice", later).unwrap();
        assert!(
            c.since_last_seen < c.since_last_request,
            "the close is more recent than the request: {c:?}"
        );
    }

    #[test]
    fn a_clock_reading_before_the_last_request_saturates_to_zero() {
        let reg = SessionRegistry::new();
        let t0 = Instant::now();
        reg.touch_at("alice", t0 + Duration::from_secs(5));
        assert_eq!(
            reg.connections_at("alice", t0).unwrap().since_last_request,
            Duration::ZERO
        );
    }

    #[test]
    fn forget_drops_the_record_and_a_stale_guard_cannot_touch_its_successor() {
        let reg = SessionRegistry::new();
        let stale = reg.open_connection("alice");
        reg.forget("alice");
        assert_eq!(reg.connections("alice"), None);

        let fresh = reg.open_connection("alice");
        drop(stale);
        assert_eq!(
            reg.connections("alice").unwrap().open,
            1,
            "a guard from before the revoke must not decrement the new record"
        );
        drop(fresh);
        assert_eq!(reg.connections("alice").unwrap().open, 0);
    }

    #[test]
    fn dropping_a_stale_guard_after_forget_does_not_resurrect_the_record() {
        let reg = SessionRegistry::new();
        let stale = reg.open_connection("alice");
        reg.forget("alice");
        drop(stale);
        assert_eq!(reg.connections("alice"), None);
    }

    #[test]
    fn concurrent_open_and_drop_from_many_threads_balances_to_zero() {
        let reg = SessionRegistry::new();
        let handles: Vec<_> = (0..16)
            .map(|_| {
                let reg = reg.clone();
                std::thread::spawn(move || {
                    for _ in 0..200 {
                        let _g = reg.open_connection("alice");
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(reg.connections("alice").unwrap().open, 0);
    }
}
