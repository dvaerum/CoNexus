//! Per-worker delivery-transport registry (ADR-0021). Port of
//! `conexus/features/delivery_transport.py`.
//!
//! A runtime (e.g. the AoE bridge) opens one delivery stream per
//! worker (`GET /api/delivery/stream`, worker-bearer authed) and
//! reports that worker's session status (`POST /api/delivery/status`).
//! This in-process hub holds, per `agent_id`: the live SSE
//! subscription(s) (a `Vec`, not a single slot -- a brief overlap
//! across a reconnect tolerates without dropping frames, matching
//! Python exactly), the last-reported `transport-status`, and when the
//! runtime last showed it was alive. Those are the facts the `delivery`
//! source of [`crate::presence`] is derived from (ADR-0033); the
//! derivation itself lives there, not here.
//!
//! Modelled on [`crate::operator_events::OperatorEventsHub`], but
//! keyed by `agent_id` (one worker, potentially several concurrent
//! streams) rather than an opaque subscriber id, and carrying status.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::mpsc;

/// The statuses a runtime may report (ADR-0021).
pub const VALID_STATUSES: &[&str] = &["working", "idle", "dormant", "dead"];

/// How long an `attached` report stays true without a fresh heartbeat
/// (ADR-0032: the plugin heartbeats about every 15 s).
pub const ATTACHED_TTL: Duration = Duration::from_secs(45);

/// How long after its last attach or status report a runtime still counts as
/// alive (ADR-0033). Six times the OpenCode plugin's 15 s heartbeat and three
/// times the AoE bridge's default 30 s, so one lost report never flaps it.
pub const LIVENESS_TTL: Duration = Duration::from_secs(90);

/// The delivery facts [`crate::presence`] derives the `delivery` source from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Liveness {
    /// At least one delivery stream is open.
    pub stream_open: bool,
    /// Time since the runtime last attached or reported; `None` if never.
    pub since_heartbeat: Option<Duration>,
    /// The runtime's last report was `dead` (ADR-0021): it ended on purpose.
    pub dead: bool,
}

/// What a runtime reported about unattached delivery (ADR-0032).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct UnattachedGate {
    /// `None` until the runtime reports it; `None` means "no gate".
    pub wake_unattached: Option<bool>,
    /// A UI is attached and the last heartbeat is within [`ATTACHED_TTL`].
    pub attached: bool,
}

struct GateRecord {
    wake_unattached: Option<bool>,
    attached_until: Option<Instant>,
}

/// Bound each subscriber queue exactly like `operator_events`'s own --
/// a stalled SSE reader must not accumulate frames without limit;
/// `push` drops the incoming frame past this depth rather than
/// blocking the producer (R14-F1).
const QUEUE_CAPACITY: usize = 256;

struct SubscriberRecord {
    id: u64,
    agent_id: String,
    sender: mpsc::Sender<Value>,
}

/// A live delivery-stream handle for one worker. Deliberately carries
/// no `agent_id` -- unlike Python's `Subscription` dataclass (whose
/// `agent_id` field keys its own removal from `_subs[agent_id]`), this
/// hub's `unsubscribe` takes the opaque `id` alone (see
/// [`OperatorEventsHub`](crate::operator_events::OperatorEventsHub)'s
/// own precedent for why), so the caller (`delivery_stream`'s handler,
/// which already has the `agent_id` from its own gate-resolved
/// identity) never needs it back out of this handle.
pub struct Subscription {
    pub id: u64,
    pub receiver: mpsc::Receiver<Value>,
}

#[derive(Default)]
pub struct DeliveryTransportHub {
    subs: Mutex<Vec<SubscriberRecord>>,
    status: Mutex<HashMap<String, String>>,
    gates: Mutex<HashMap<String, GateRecord>>,
    heartbeats: Mutex<HashMap<String, Instant>>,
    next_id: AtomicU64,
}

impl DeliveryTransportHub {
    pub fn new() -> Self {
        Self {
            subs: Mutex::new(Vec::new()),
            status: Mutex::new(HashMap::new()),
            gates: Mutex::new(HashMap::new()),
            heartbeats: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        }
    }

    /// Register a live delivery stream for `agent_id`. A new stream is a new
    /// runtime incarnation: it counts as a heartbeat and clears a recorded
    /// `dead`, so a restarted session is not held offline until its first
    /// status report (ADR-0021: the same identity re-attaches).
    pub fn subscribe(&self, agent_id: &str) -> Subscription {
        self.subscribe_at(agent_id, Instant::now())
    }

    fn subscribe_at(&self, agent_id: &str, now: Instant) -> Subscription {
        {
            let mut status = self
                .status
                .lock()
                .expect("delivery_transport mutex poisoned");
            if status.get(agent_id).is_some_and(|s| s == "dead") {
                status.remove(agent_id);
            }
        }
        self.beat(agent_id, now);
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::channel(QUEUE_CAPACITY);
        let mut subs = self.subs.lock().expect("delivery_transport mutex poisoned");
        subs.push(SubscriberRecord {
            id,
            agent_id: agent_id.to_string(),
            sender,
        });
        Subscription { id, receiver }
    }

    /// Drop a stream (on disconnect). A disconnect is NOT a status
    /// change -- `transport-status` only changes via an explicit
    /// status report (ADR-0021), so a transient drop doesn't flip a
    /// worker to `dead`. Idempotent.
    pub fn unsubscribe(&self, id: u64) {
        let mut subs = self.subs.lock().expect("delivery_transport mutex poisoned");
        subs.retain(|s| s.id != id);
    }

    /// Enqueue `frame` onto every live stream for `agent_id`. Returns
    /// the number of streams it was enqueued onto (`0` = no live
    /// transport, or every live stream's queue was full -- the
    /// caller's own fallback policy re-fires next cycle, matching
    /// Python's documented contract exactly).
    pub fn push(&self, agent_id: &str, frame: Value) -> usize {
        // Every frame carries the server-rendered nudge (ADR-0032), rendered
        // once here so the three runtimes show identical text.
        let frame = conexus_core::delivery_text::with_text(frame);
        let subs = self.subs.lock().expect("delivery_transport mutex poisoned");
        let mut delivered = 0usize;
        for sub in subs.iter().filter(|s| s.agent_id == agent_id) {
            if sub.sender.try_send(frame.clone()).is_ok() {
                delivered += 1;
            }
        }
        delivered
    }

    /// True iff `agent_id` has at least one live delivery stream.
    pub fn is_connected(&self, agent_id: &str) -> bool {
        let subs = self.subs.lock().expect("delivery_transport mutex poisoned");
        subs.iter().any(|s| s.agent_id == agent_id)
    }

    /// Every worker with at least one live delivery stream -- the
    /// delivery scheduler's (ADR-0021/ADR-0026) tick work-set. Port of
    /// `connected_agent_ids()`. Agent-id-sorted and deduplicated for
    /// deterministic iteration order; Python's own version iterates an
    /// unordered dict, but that iteration order was never a load-bearing
    /// contract for the scheduler (each connected agent is visited
    /// exactly once regardless of order), so sorting here (matching
    /// `snapshot()`'s own discipline) costs nothing and makes tests
    /// deterministic.
    pub fn connected_agent_ids(&self) -> Vec<String> {
        let subs = self.subs.lock().expect("delivery_transport mutex poisoned");
        let mut ids: Vec<String> = subs.iter().map(|s| s.agent_id.clone()).collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    pub fn set_status(&self, agent_id: &str, status: &str) {
        self.set_status_at(agent_id, status, Instant::now());
    }

    fn set_status_at(&self, agent_id: &str, status: &str, now: Instant) {
        let mut map = self
            .status
            .lock()
            .expect("delivery_transport mutex poisoned");
        map.insert(agent_id.to_string(), status.to_string());
        drop(map);
        self.beat(agent_id, now);
    }

    fn beat(&self, agent_id: &str, now: Instant) {
        self.heartbeats
            .lock()
            .expect("delivery_transport mutex poisoned")
            .insert(agent_id.to_string(), now);
    }

    /// The facts presence is derived from (ADR-0033).
    pub fn liveness(&self, agent_id: &str) -> Liveness {
        self.liveness_at(agent_id, Instant::now())
    }

    fn liveness_at(&self, agent_id: &str, now: Instant) -> Liveness {
        let stream_open = self.is_connected(agent_id);
        let dead = self.get_status(agent_id).is_some_and(|s| s == "dead");
        let since_heartbeat = self
            .heartbeats
            .lock()
            .expect("delivery_transport mutex poisoned")
            .get(agent_id)
            .map(|at| now.saturating_duration_since(*at));
        Liveness {
            stream_open,
            since_heartbeat,
            dead,
        }
    }

    /// Forget a worker's reported state (status, unattached-delivery gate,
    /// heartbeat) when its identity is revoked (terminated, purged, token
    /// rotated). Open streams are left to their own revalidation, which
    /// closes them within one ping.
    pub fn forget(&self, agent_id: &str) {
        self.status
            .lock()
            .expect("delivery_transport mutex poisoned")
            .remove(agent_id);
        self.gates
            .lock()
            .expect("delivery_transport mutex poisoned")
            .remove(agent_id);
        self.heartbeats
            .lock()
            .expect("delivery_transport mutex poisoned")
            .remove(agent_id);
    }

    /// Record the runtime's unattached-delivery report. An absent field is
    /// left unchanged; `attached: Some(true)` is a heartbeat that expires
    /// after [`ATTACHED_TTL`].
    pub fn set_gate(&self, agent_id: &str, wake_unattached: Option<bool>, attached: Option<bool>) {
        self.set_gate_at(agent_id, wake_unattached, attached, Instant::now());
    }

    fn set_gate_at(
        &self,
        agent_id: &str,
        wake_unattached: Option<bool>,
        attached: Option<bool>,
        now: Instant,
    ) {
        let mut map = self
            .gates
            .lock()
            .expect("delivery_transport mutex poisoned");
        let rec = map.entry(agent_id.to_string()).or_insert(GateRecord {
            wake_unattached: None,
            attached_until: None,
        });
        if wake_unattached.is_some() {
            rec.wake_unattached = wake_unattached;
        }
        match attached {
            Some(true) => rec.attached_until = Some(now + ATTACHED_TTL),
            Some(false) => rec.attached_until = None,
            None => {}
        }
    }

    pub fn gate(&self, agent_id: &str) -> UnattachedGate {
        self.gate_at(agent_id, Instant::now())
    }

    fn gate_at(&self, agent_id: &str, now: Instant) -> UnattachedGate {
        let map = self
            .gates
            .lock()
            .expect("delivery_transport mutex poisoned");
        match map.get(agent_id) {
            None => UnattachedGate::default(),
            Some(rec) => UnattachedGate {
                wake_unattached: rec.wake_unattached,
                attached: rec.attached_until.is_some_and(|until| now < until),
            },
        }
    }

    pub fn get_status(&self, agent_id: &str) -> Option<String> {
        let map = self
            .status
            .lock()
            .expect("delivery_transport mutex poisoned");
        map.get(agent_id).cloned()
    }

    /// Observability: one row per worker with a live stream and/or a
    /// reported status, agent_id-sorted (matching Python's `sorted`).
    /// Ported for parity even though Python's own `snapshot()` has no
    /// real caller anywhere in `conexus/` either (confirmed by grep)
    /// -- no REST route exposes a delivery-transport status summary,
    /// unlike `operator_events`'s `GET /api/events/status`. Kept, not
    /// dropped, since a future observability route is a plausible,
    /// low-cost addition once this hub has real production traffic to
    /// watch.
    #[allow(dead_code)]
    pub fn snapshot(&self) -> Vec<Value> {
        let subs = self.subs.lock().expect("delivery_transport mutex poisoned");
        let status = self
            .status
            .lock()
            .expect("delivery_transport mutex poisoned");

        let mut counts: HashMap<&str, usize> = HashMap::new();
        for s in subs.iter() {
            *counts.entry(s.agent_id.as_str()).or_insert(0) += 1;
        }
        let mut ids: Vec<&str> = counts.keys().copied().collect();
        for k in status.keys() {
            if !counts.contains_key(k.as_str()) {
                ids.push(k.as_str());
            }
        }
        ids.sort_unstable();

        ids.into_iter()
            .map(|agent_id| {
                let streams = counts.get(agent_id).copied().unwrap_or(0);
                serde_json::json!({
                    "agent_id": agent_id,
                    "connected": streams > 0,
                    "streams": streams,
                    "status": status.get(agent_id),
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscribe_push_and_receive() {
        let hub = DeliveryTransportHub::new();
        let mut sub = hub.subscribe("alice");
        assert!(hub.is_connected("alice"));
        assert!(!hub.is_connected("bob"));

        let delivered = hub.push("alice", serde_json::json!({"reason": "poke_due"}));
        assert_eq!(delivered, 1);
        let got = sub.receiver.try_recv().unwrap();
        assert_eq!(got["reason"], "poke_due");
        assert!(
            got["text"]
                .as_str()
                .is_some_and(|t| t.starts_with("[conexus delivery]")),
            "every pushed frame carries server-rendered text (ADR-0032): {got}"
        );

        // A push to a worker with no live stream delivers to nobody.
        assert_eq!(hub.push("bob", serde_json::json!({})), 0);
    }

    #[test]
    fn unsubscribe_is_idempotent_and_scoped_to_the_named_id() {
        let hub = DeliveryTransportHub::new();
        let a = hub.subscribe("alice");
        let _b = hub.subscribe("alice"); // a reconnect overlap
        assert_eq!(hub.push("alice", serde_json::json!({})), 2);

        hub.unsubscribe(a.id);
        assert!(
            hub.is_connected("alice"),
            "the second subscription is still live"
        );
        assert_eq!(hub.push("alice", serde_json::json!({})), 1);

        hub.unsubscribe(a.id); // already gone -- silent no-op
        assert!(hub.is_connected("alice"));
    }

    #[test]
    fn connected_agent_ids_lists_only_live_streams_sorted_and_deduped() {
        let hub = DeliveryTransportHub::new();
        assert!(hub.connected_agent_ids().is_empty());

        let _b1 = hub.subscribe("bob");
        let _a1 = hub.subscribe("alice");
        let _a2 = hub.subscribe("alice"); // reconnect overlap -- must not duplicate
        hub.set_status("carol", "idle"); // status only, never connected

        assert_eq!(
            hub.connected_agent_ids(),
            vec!["alice".to_string(), "bob".to_string()]
        );
    }

    #[test]
    fn status_is_independent_of_connection_state() {
        let hub = DeliveryTransportHub::new();
        hub.set_status("alice", "working");
        assert_eq!(hub.get_status("alice").as_deref(), Some("working"));
        assert!(
            !hub.is_connected("alice"),
            "a status report is not a connection"
        );
    }

    #[test]
    fn snapshot_covers_the_union_of_connected_and_status_reported_agents() {
        let hub = DeliveryTransportHub::new();
        let _sub = hub.subscribe("alice"); // connected, no status
        hub.set_status("bob", "idle"); // status, not connected
        let snap = hub.snapshot();
        assert_eq!(snap.len(), 2);
        assert_eq!(snap[0]["agent_id"], "alice");
        assert_eq!(snap[0]["connected"], true);
        assert_eq!(snap[0]["streams"], 1);
        assert!(snap[0]["status"].is_null());
        assert_eq!(snap[1]["agent_id"], "bob");
        assert_eq!(snap[1]["connected"], false);
        assert_eq!(snap[1]["streams"], 0);
        assert_eq!(snap[1]["status"], "idle");
    }

    #[test]
    fn push_keeps_a_text_the_producer_already_set() {
        let hub = DeliveryTransportHub::new();
        let mut sub = hub.subscribe("alice");
        hub.push(
            "alice",
            serde_json::json!({"reason": "poke_due", "text": "custom"}),
        );
        assert_eq!(sub.receiver.try_recv().unwrap()["text"], "custom");
    }

    #[test]
    fn gate_defaults_to_no_gate_and_unattached() {
        let hub = DeliveryTransportHub::new();
        assert_eq!(hub.gate("alice"), UnattachedGate::default());
        assert_eq!(hub.gate("alice").wake_unattached, None);
    }

    #[test]
    fn attached_heartbeat_expires_after_the_ttl() {
        let hub = DeliveryTransportHub::new();
        let t0 = Instant::now();
        hub.set_gate_at("alice", Some(false), Some(true), t0);
        assert!(hub.gate_at("alice", t0 + Duration::from_secs(44)).attached);
        assert!(!hub.gate_at("alice", t0 + ATTACHED_TTL).attached);
        // A fresh heartbeat extends it.
        hub.set_gate_at("alice", None, Some(true), t0 + Duration::from_secs(40));
        assert!(hub.gate_at("alice", t0 + Duration::from_secs(80)).attached);
    }

    #[test]
    fn explicit_detach_clears_attached_immediately() {
        let hub = DeliveryTransportHub::new();
        let t0 = Instant::now();
        hub.set_gate_at("alice", Some(false), Some(true), t0);
        hub.set_gate_at("alice", None, Some(false), t0);
        assert!(!hub.gate_at("alice", t0).attached);
    }

    #[test]
    fn absent_fields_leave_the_previous_report_unchanged() {
        let hub = DeliveryTransportHub::new();
        let t0 = Instant::now();
        hub.set_gate_at("alice", Some(true), Some(true), t0);
        hub.set_gate_at("alice", None, None, t0);
        let g = hub.gate_at("alice", t0);
        assert_eq!(g.wake_unattached, Some(true));
        assert!(g.attached);
    }

    #[test]
    fn gates_are_per_agent() {
        let hub = DeliveryTransportHub::new();
        hub.set_gate("alice", Some(false), Some(true));
        assert_eq!(hub.gate("bob"), UnattachedGate::default());
    }

    #[test]
    fn an_unknown_agent_has_no_liveness() {
        let hub = DeliveryTransportHub::new();
        assert_eq!(
            hub.liveness("nobody"),
            Liveness {
                stream_open: false,
                since_heartbeat: None,
                dead: false
            }
        );
    }

    #[test]
    fn attaching_and_reporting_each_count_as_a_heartbeat() {
        let hub = DeliveryTransportHub::new();
        let t0 = Instant::now();
        let _sub = hub.subscribe_at("alice", t0);
        let l = hub.liveness_at("alice", t0 + Duration::from_secs(30));
        assert!(l.stream_open);
        assert_eq!(l.since_heartbeat, Some(Duration::from_secs(30)));

        hub.set_status_at("alice", "idle", t0 + Duration::from_secs(40));
        let l = hub.liveness_at("alice", t0 + Duration::from_secs(50));
        assert_eq!(l.since_heartbeat, Some(Duration::from_secs(10)));
    }

    #[test]
    fn a_status_report_without_a_stream_is_a_heartbeat_but_not_a_stream() {
        let hub = DeliveryTransportHub::new();
        let t0 = Instant::now();
        hub.set_status_at("alice", "idle", t0);
        let l = hub.liveness_at("alice", t0);
        assert!(!l.stream_open);
        assert_eq!(l.since_heartbeat, Some(Duration::ZERO));
    }

    #[test]
    fn a_dead_report_is_visible_and_a_new_stream_clears_it() {
        let hub = DeliveryTransportHub::new();
        let sub = hub.subscribe("alice");
        hub.set_status("alice", "dead");
        assert!(hub.liveness("alice").dead);
        hub.unsubscribe(sub.id);

        let _again = hub.subscribe("alice");
        assert!(!hub.liveness("alice").dead);
        assert_eq!(hub.get_status("alice"), None);
    }

    #[test]
    fn a_new_stream_keeps_a_non_dead_status() {
        let hub = DeliveryTransportHub::new();
        hub.set_status("alice", "working");
        let _sub = hub.subscribe("alice");
        assert_eq!(hub.get_status("alice").as_deref(), Some("working"));
    }

    #[test]
    fn forget_clears_reported_state_but_leaves_open_streams_to_revalidation() {
        let hub = DeliveryTransportHub::new();
        let _sub = hub.subscribe("alice");
        hub.set_status("alice", "idle");
        hub.set_gate("alice", Some(false), Some(true));

        hub.forget("alice");
        assert_eq!(hub.get_status("alice"), None);
        assert_eq!(hub.gate("alice"), UnattachedGate::default());
        let l = hub.liveness("alice");
        assert_eq!(l.since_heartbeat, None);
        assert!(l.stream_open, "closing a stream is the revalidation's job");
    }

    #[test]
    fn push_to_a_full_queue_drops_without_panicking() {
        let hub = DeliveryTransportHub::new();
        let sub = hub.subscribe("alice");
        for _ in 0..QUEUE_CAPACITY {
            hub.push("alice", serde_json::json!({}));
        }
        assert_eq!(hub.push("alice", serde_json::json!({})), 0);
        drop(sub);
    }
}
