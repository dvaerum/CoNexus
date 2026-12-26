//! Agent presence (ADR-0033): the single place that decides whether an agent
//! is "online", and why. Every transport keeps its own connection facts
//! ([`SessionRegistry`] for `/mcp`, [`DeliveryTransportHub`] for the delivery
//! stream); this module only interprets them, so a new transport adds one
//! [`Source`] here instead of another copy of the `online` expression.
//!
//! The rule lives in the pure [`derive`], fed an [`Evidence`] and a
//! [`Standing`]; [`Sources::presence_of`] gathers the evidence from the live
//! registries. Presence is in-memory and rebuilt from live connections after
//! a restart; nothing here is persisted.

use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use conexus_db::agent_repository::TERMINAL_AGENT_STATUSES;
use conexus_wakeloop::waiter_registry::WaiterRegistry;
use serde_json::{json, Value};

use crate::delivery_transport::{self, DeliveryTransportHub};
use crate::session_registry::SessionRegistry;

/// An agent that sent no `/mcp` request for longer than this and holds no open
/// connection is not online through `/mcp`. Python's default presence grace
/// (150 s): it covers the gap between a `wait_for_events` waking and
/// re-parking while the agent works on what it received.
pub const MCP_RECENT_TTL: Duration = Duration::from_secs(150);

/// Why an agent counts as online.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// An `/mcp` response is open right now: the standalone `GET /mcp` stream,
    /// or a streamed POST such as a parked `wait_for_events`.
    McpConnection,
    /// The agent sent an `/mcp` request within [`MCP_RECENT_TTL`].
    McpRecent,
    /// A delivery runtime is attached: stream open, alive within
    /// [`delivery_transport::LIVENESS_TTL`], and not reported `dead`.
    Delivery,
}

impl Source {
    pub const fn as_str(self) -> &'static str {
        match self {
            Source::McpConnection => "mcp_connection",
            Source::McpRecent => "mcp_recent",
            Source::Delivery => "delivery",
        }
    }
}

/// What the registries know about one agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Evidence {
    pub mcp_open: u32,
    pub mcp_since_request: Option<Duration>,
    /// Like `mcp_since_request`, but also counts a connection closing. Only
    /// for `last_seen`: closing is not a request, so it does not extend the grace.
    pub mcp_since_seen: Option<Duration>,
    pub delivery_stream_open: bool,
    pub delivery_since_heartbeat: Option<Duration>,
    pub delivery_dead: bool,
    /// The waiter registry says a `wait_for_events` is parked. Not a source:
    /// the registry can outlive a vanished client by up to the hold time, so it
    /// only labels a connection that is proven open (see [`Presence::waiting`]).
    pub waiter_registered: bool,
}

/// The operator-facing state of the agent row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    Active,
    /// `auto_event_loop` is off for the agent or the whole project
    /// (operator Disconnect): authoritatively offline whatever is connected.
    Paused,
    /// Terminated or tombstoned: never online, nothing is reported live.
    Terminated,
}

impl Standing {
    pub fn of(status: &str, auto_event_loop: bool, global_loop_on: bool) -> Self {
        if TERMINAL_AGENT_STATUSES.contains(&status) {
            Standing::Terminated
        } else if !auto_event_loop || !global_loop_on {
            Standing::Paused
        } else {
            Standing::Active
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Presence {
    /// `!paused && !via.is_empty()`.
    pub online: bool,
    pub paused: bool,
    /// The sources live right now, in [`Source`] order. May be non-empty while
    /// `paused`; always empty for a terminated agent.
    pub via: Vec<Source>,
    /// Most recent evidence of life from any transport, `None` if none since
    /// this process started.
    pub last_seen: Option<DateTime<Utc>>,
    /// A `wait_for_events` is parked on a connection that is still open.
    pub waiting: bool,
}

impl Presence {
    pub fn has(&self, source: Source) -> bool {
        self.via.contains(&source)
    }

    pub fn last_seen_rfc3339(&self) -> Option<String> {
        self.last_seen
            .map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true))
    }

    pub fn to_json(&self) -> Value {
        json!({
            "online": self.online,
            "paused": self.paused,
            "via": self.via.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
            "last_seen": self.last_seen_rfc3339(),
            "waiting": self.waiting,
        })
    }
}

/// The rule. A source is live while its evidence is strictly inside its TTL.
pub fn derive(evidence: &Evidence, standing: Standing, now: DateTime<Utc>) -> Presence {
    if standing == Standing::Terminated {
        return Presence {
            online: false,
            paused: false,
            via: Vec::new(),
            last_seen: None,
            waiting: false,
        };
    }

    let within = |since: Option<Duration>, ttl: Duration| since.is_some_and(|d| d < ttl);
    let mut via = Vec::new();
    if evidence.mcp_open > 0 {
        via.push(Source::McpConnection);
    }
    if within(evidence.mcp_since_request, MCP_RECENT_TTL) {
        via.push(Source::McpRecent);
    }
    let delivery_alive = evidence.delivery_stream_open
        && !evidence.delivery_dead
        && within(
            evidence.delivery_since_heartbeat,
            delivery_transport::LIVENESS_TTL,
        );
    if delivery_alive {
        via.push(Source::Delivery);
    }

    let paused = standing == Standing::Paused;
    let held_open = evidence.mcp_open > 0;
    let idle = [evidence.mcp_since_seen, evidence.delivery_since_heartbeat]
        .into_iter()
        .flatten()
        .min();
    let last_seen = if held_open {
        Some(now)
    } else {
        idle.and_then(|d| chrono::Duration::from_std(d).ok())
            .map(|d| now - d)
    };

    Presence {
        online: !paused && !via.is_empty(),
        paused,
        via,
        last_seen,
        waiting: evidence.waiter_registered && held_open,
    }
}

/// The registries presence is gathered from.
pub struct Sources<'a> {
    pub waiters: &'a WaiterRegistry,
    pub sessions: &'a SessionRegistry,
    pub delivery: &'a DeliveryTransportHub,
}

impl Sources<'_> {
    pub fn evidence(&self, agent_id: &str) -> Evidence {
        let mcp = self.sessions.connections(agent_id);
        let delivery = self.delivery.liveness(agent_id);
        Evidence {
            mcp_open: mcp.map_or(0, |c| c.open),
            mcp_since_request: mcp.map(|c| c.since_last_request),
            mcp_since_seen: mcp.map(|c| c.since_last_seen),
            delivery_stream_open: delivery.stream_open,
            delivery_since_heartbeat: delivery.since_heartbeat,
            delivery_dead: delivery.dead,
            waiter_registered: self.waiters.waiter_count(agent_id) > 0,
        }
    }

    pub fn presence_of(&self, agent_id: &str, standing: Standing) -> Presence {
        derive(&self.evidence(agent_id), standing, Utc::now())
    }

    /// Revoke everything known about `agent_id`: its identity was terminated,
    /// purged or re-keyed, so nothing observed under the old one may count.
    pub fn revoke(&self, agent_id: &str) {
        self.sessions.forget(agent_id);
        self.delivery.forget(agent_id);
    }
}

/// Tools after which an agent's earlier connections stop counting.
pub fn revokes_presence(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "terminate_agent" | "purge_agent" | "rotate_agent_token"
    )
}

#[cfg(test)]
pub(crate) fn test_now() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339("2026-12-26T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secs(n: u64) -> Option<Duration> {
        Some(Duration::from_secs(n))
    }

    fn online(e: &Evidence) -> Presence {
        derive(e, Standing::Active, test_now())
    }

    #[test]
    fn no_evidence_is_offline_and_never_seen() {
        let p = online(&Evidence::default());
        assert!(!p.online);
        assert!(p.via.is_empty());
        assert_eq!(p.last_seen, None);
    }

    #[test]
    fn an_open_mcp_connection_is_online_and_seen_now() {
        let p = online(&Evidence {
            mcp_open: 1,
            ..Evidence::default()
        });
        assert!(p.online);
        assert_eq!(p.via, vec![Source::McpConnection]);
        assert_eq!(p.last_seen, Some(test_now()));
    }

    #[test]
    fn a_recent_request_is_online_until_the_grace_expires() {
        let live = |s| {
            online(&Evidence {
                mcp_since_request: secs(s),
                ..Evidence::default()
            })
        };
        assert!(live(149).online);
        assert_eq!(live(149).via, vec![Source::McpRecent]);
        assert!(!live(150).online, "the TTL is exclusive");
    }

    #[test]
    fn a_delivery_runtime_is_online_while_attached_and_alive() {
        let live = |s| {
            online(&Evidence {
                delivery_stream_open: true,
                delivery_since_heartbeat: secs(s),
                ..Evidence::default()
            })
        };
        assert_eq!(live(0).via, vec![Source::Delivery]);
        assert!(live(89).online);
        assert!(
            !live(90).online,
            "a heartbeat older than the TTL is not alive"
        );
    }

    #[test]
    fn delivery_needs_an_open_stream() {
        let p = online(&Evidence {
            delivery_stream_open: false,
            delivery_since_heartbeat: secs(1),
            ..Evidence::default()
        });
        assert!(!p.online, "reports without a stream cannot receive a push");
    }

    #[test]
    fn delivery_needs_a_heartbeat_even_with_an_open_stream() {
        let p = online(&Evidence {
            delivery_stream_open: true,
            delivery_since_heartbeat: None,
            ..Evidence::default()
        });
        assert!(!p.online);
    }

    #[test]
    fn a_dead_report_takes_delivery_offline_even_with_a_stream_open() {
        let p = online(&Evidence {
            delivery_stream_open: true,
            delivery_since_heartbeat: secs(1),
            delivery_dead: true,
            ..Evidence::default()
        });
        assert!(!p.online);
        assert!(p.via.is_empty());
    }

    #[test]
    fn sources_combine_and_are_listed_in_a_stable_order() {
        let p = online(&Evidence {
            mcp_open: 2,
            mcp_since_request: secs(1),
            delivery_stream_open: true,
            delivery_since_heartbeat: secs(1),
            ..Evidence::default()
        });
        assert_eq!(
            p.via,
            vec![Source::McpConnection, Source::McpRecent, Source::Delivery]
        );
    }

    #[test]
    fn one_expired_source_does_not_hide_a_live_one() {
        let p = online(&Evidence {
            mcp_since_request: secs(1000),
            delivery_stream_open: true,
            delivery_since_heartbeat: secs(2),
            ..Evidence::default()
        });
        assert_eq!(p.via, vec![Source::Delivery]);
    }

    #[test]
    fn a_paused_agent_is_offline_but_still_reports_what_is_connected() {
        let e = Evidence {
            delivery_stream_open: true,
            delivery_since_heartbeat: secs(1),
            ..Evidence::default()
        };
        let p = derive(&e, Standing::Paused, test_now());
        assert!(!p.online);
        assert!(p.paused);
        assert_eq!(p.via, vec![Source::Delivery]);
    }

    #[test]
    fn a_terminated_agent_reports_nothing_whatever_is_connected() {
        let e = Evidence {
            mcp_open: 3,
            mcp_since_request: secs(0),
            delivery_stream_open: true,
            delivery_since_heartbeat: secs(0),
            waiter_registered: true,
            ..Evidence::default()
        };
        let p = derive(&e, Standing::Terminated, test_now());
        assert_eq!(
            p,
            Presence {
                online: false,
                paused: false,
                via: vec![],
                last_seen: None,
                waiting: false
            }
        );
    }

    #[test]
    fn online_is_never_true_while_paused_or_without_a_source() {
        for paused in [false, true] {
            for open in [0, 1] {
                let standing = if paused {
                    Standing::Paused
                } else {
                    Standing::Active
                };
                let p = derive(
                    &Evidence {
                        mcp_open: open,
                        ..Evidence::default()
                    },
                    standing,
                    test_now(),
                );
                assert_eq!(p.online, !paused && !p.via.is_empty());
            }
        }
    }

    #[test]
    fn last_seen_is_the_freshest_evidence_across_transports() {
        let p = online(&Evidence {
            mcp_since_request: secs(400),
            mcp_since_seen: secs(400),
            delivery_stream_open: false,
            delivery_since_heartbeat: secs(100),
            ..Evidence::default()
        });
        assert_eq!(
            p.last_seen,
            Some(test_now() - chrono::Duration::seconds(100)),
            "an offline agent still reports when it was last seen"
        );
        assert!(!p.online);
    }

    #[test]
    fn a_closed_connection_is_last_seen_but_does_not_extend_the_grace() {
        let p = online(&Evidence {
            mcp_since_request: secs(200),
            mcp_since_seen: secs(10),
            ..Evidence::default()
        });
        assert!(!p.online, "the grace runs from the request, not the close");
        assert_eq!(
            p.last_seen,
            Some(test_now() - chrono::Duration::seconds(10))
        );
    }

    #[test]
    fn a_registered_waiter_alone_is_not_presence() {
        let p = online(&Evidence {
            waiter_registered: true,
            ..Evidence::default()
        });
        assert!(!p.online, "the registry outlives a vanished client");
        assert!(!p.waiting);
    }

    #[test]
    fn waiting_needs_the_waiter_and_an_open_connection() {
        let p = online(&Evidence {
            mcp_open: 1,
            waiter_registered: true,
            ..Evidence::default()
        });
        assert!(p.waiting);
        let p = online(&Evidence {
            mcp_open: 1,
            ..Evidence::default()
        });
        assert!(!p.waiting);
    }

    #[test]
    fn standing_is_derived_from_status_and_the_loop_flags() {
        assert_eq!(Standing::of("active", true, true), Standing::Active);
        assert_eq!(Standing::of("created", true, true), Standing::Active);
        assert_eq!(Standing::of("active", false, true), Standing::Paused);
        assert_eq!(Standing::of("active", true, false), Standing::Paused);
        assert_eq!(
            Standing::of("terminated", false, false),
            Standing::Terminated
        );
        assert_eq!(Standing::of("tombstone", true, true), Standing::Terminated);
    }

    #[test]
    fn json_shape_is_stable() {
        let p = online(&Evidence {
            delivery_stream_open: true,
            delivery_since_heartbeat: secs(0),
            ..Evidence::default()
        });
        assert_eq!(
            p.to_json(),
            json!({
                "online": true,
                "paused": false,
                "via": ["delivery"],
                "last_seen": "2026-12-26T12:00:00.000Z",
                "waiting": false,
            })
        );
        assert!(online(&Evidence::default()).to_json()["last_seen"].is_null());
    }

    #[test]
    fn only_identity_ending_tools_revoke_presence() {
        for t in ["terminate_agent", "purge_agent", "rotate_agent_token"] {
            assert!(revokes_presence(t), "{t}");
        }
        for t in [
            "edit_agent",
            "disconnect_agent",
            "register_agent",
            "restore_agent",
        ] {
            assert!(!revokes_presence(t), "{t}");
        }
    }

    fn sources<'a>(
        w: &'a WaiterRegistry,
        s: &'a SessionRegistry,
        d: &'a DeliveryTransportHub,
    ) -> Sources<'a> {
        Sources {
            waiters: w,
            sessions: s,
            delivery: d,
        }
    }

    #[test]
    fn gathering_reads_every_registry() {
        let (w, s, d) = (
            WaiterRegistry::new(),
            SessionRegistry::new(),
            DeliveryTransportHub::new(),
        );
        let src = sources(&w, &s, &d);
        assert!(!src.presence_of("alice", Standing::Active).online);

        let _guard = s.open_connection("alice");
        let _sub = d.subscribe("bob");
        assert_eq!(
            src.presence_of("alice", Standing::Active).via,
            vec![Source::McpConnection, Source::McpRecent]
        );
        assert_eq!(
            src.presence_of("bob", Standing::Active).via,
            vec![Source::Delivery]
        );
    }

    #[test]
    fn revoke_clears_every_registry_so_a_reused_name_starts_clean() {
        let (w, s, d) = (
            WaiterRegistry::new(),
            SessionRegistry::new(),
            DeliveryTransportHub::new(),
        );
        let src = sources(&w, &s, &d);
        let _guard = s.open_connection("alice");
        let _sub = d.subscribe("alice");
        d.set_status("alice", "idle");
        assert!(src.presence_of("alice", Standing::Active).online);

        src.revoke("alice");
        let p = src.presence_of("alice", Standing::Active);
        assert!(p.via.is_empty(), "{p:?}");
        assert_eq!(p.last_seen, None);
        assert_eq!(d.get_status("alice"), None);
    }

    #[test]
    fn a_killed_runtime_goes_offline_when_its_stream_closes() {
        let (w, s, d) = (
            WaiterRegistry::new(),
            SessionRegistry::new(),
            DeliveryTransportHub::new(),
        );
        let src = sources(&w, &s, &d);
        let sub = d.subscribe("alice");
        d.set_status("alice", "idle");
        assert!(src.presence_of("alice", Standing::Active).online);
        d.unsubscribe(sub.id);
        assert!(!src.presence_of("alice", Standing::Active).online);
    }

    #[test]
    fn a_restarted_runtime_is_not_held_offline_by_its_previous_dead_report() {
        let (w, s, d) = (
            WaiterRegistry::new(),
            SessionRegistry::new(),
            DeliveryTransportHub::new(),
        );
        let src = sources(&w, &s, &d);
        let sub = d.subscribe("alice");
        d.set_status("alice", "dead");
        d.unsubscribe(sub.id);
        assert!(!src.presence_of("alice", Standing::Active).online);

        let _again = d.subscribe("alice");
        assert!(src.presence_of("alice", Standing::Active).online);
    }
}
