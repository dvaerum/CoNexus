# CoNexus documentation

The `docs/` tree is organised by audience. Pick the folder that
matches what you're trying to do.

## Categories

### [`operator/`](./operator/) — running CoNexus

For operators standing up the router, the dashboard, or a
per-project backend.

- [`getting-started.md`](./operator/getting-started.md) — install, first-boot bootstrap (wizard / env vars / CLI), env-var reference, your first multi-agent project walkthrough.
- [`local-embeddings-guide.md`](./operator/local-embeddings-guide.md) — running CoNexus's local Ollama-backed chat/embedding/subject-gen stack.
- [`vm.md`](./operator/vm.md) — the NixOS VM the project ships for end-to-end testing against a production-shaped deployment.

### [`integrations/`](./integrations/) — connecting external clients

For wiring Claude Code, IDE plugins, ad-hoc scripts, or the REST
admin surface to a running CoNexus project.

- [`external-mcp-client.md`](./integrations/external-mcp-client.md) — per-agent bearer tokens; required after the `system_token` retirement (PRs #208–#211).
- [`api-versioning.md`](./integrations/api-versioning.md) — the strict `Accept: application/vnd.conexus.v1+json` gate on `/conexus/api/<name>/…`.

### [`adr/`](./adr/) — architecture decision records

Numbered ADRs (0008+). Each captures a decision, its context,
and the alternatives weighed. Most recent decisions:

- [ADR-0023](./adr/0023-dashboard-data-layer-tanstack-query.md) — dashboard data layer on TanStack Query, replacing the hand-rolled Zustand store + bespoke fetch hooks.
- [ADR-0024](./adr/0024-sso-subject-value-type.md) — the OIDC subject key is a value type, not an f-string.
- [ADR-0025](./adr/0025-forwarding-tier-excluded-from-confirmed-operator-tier.md) — forwarding-tier identity is excluded from confirmed-operator-tier by design.
- [ADR-0026](./adr/0026-directive-due-delivery-trigger.md) — scheduled directives fire through the delivery-transport trigger set, closing the wait-loop-only firing gap.
- [ADR-0027](./adr/0027-cross-agent-task-visibility-default-on.md) — cross-agent task read/comment access defaults on, and why this widening is a scoped exception rather than a new disclosure-defaults posture.
- [ADR-0032](./adr/0032-delivery-clients-opencode-claude-code.md) — delivery clients for OpenCode and Claude Code: claim model, Code Mode hide/block, TUI-only connect, `wakeUnattached`, server-rendered frame text.
- [ADR-0033](./adr/0033-agent-presence.md) — agent presence: one derivation of "online" over `/mcp`, delivery and every future transport, with the reason shown and bounded staleness.
- [ADR-0034](./adr/0034-opencode-plugin-diagnostics-in-opencode-log.md) — the OpenCode plugin is an Effect plugin so its diagnostics land in `opencode.log`; logger port and redaction rule.

### [`proposals/`](./proposals/) — parked future improvements

Designs that are proposed but not accepted — captured so the idea
outlives the session that raised it. Each states what it is, its
current state in the tree, and the concrete need that would justify
finishing it.

- [`capability-based-authz.md`](./proposals/capability-based-authz.md) — fine-grained `resource.verb` capabilities sourced from SSO groups + bundles, replacing coarse role tiers. Resolved by the Rust rewrite — ships in full.
- [`security-authz-architecture-hardening.md`](./proposals/security-authz-architecture-hardening.md) — a multi-phase security/authz architecture review. Delivered.

### [`learnings/`](./learnings/) — cross-cutting things learned the hard way

One file per topic — table layout quirks, dashboard data-layer
gotchas, shared test infra, migration-specific traps. Check here
before re-deriving something.

### [`upstream-issues/`](./upstream-issues/) — tracked upstream bugs

Issues in a dependency (not this project's own code) worth a durable
note while waiting on an upstream fix.

### [`audit/`](./audit/) — dated investigations

Capture-what-we-learned reports from one-off investigations, most
dated in the filename. Frozen — don't update in place, write a
new one if the topic resurfaces.

### [`mcd-example/`](./mcd-example/) — Main Context Document

The MCD authoring guide plus a worked example.

- [`mcd-guide.md`](./mcd-example/mcd-guide.md) — how to write an effective MCD.
- [`README.md`](./mcd-example/README.md) — entry point to the example MCD (React + Supabase).

### [`theory/`](./theory/) — background reading

Chapters on the cognitive model behind CoNexus: empathy,
context, tools, intelligent judgement. Source PDFs live under
[`theory/chapters/`](./theory/chapters/).

### [`historical/`](./historical/) — frozen comparison analyses

Pre-restructure comparison notes (Python vs. proposed Node/TS
port). Kept for reference; do not treat as current behaviour
specifications — they reference the retired `admin_token` model
because they predate the `system_token` retirement.

## Conventions

- Lower-case, kebab-case filenames (`getting-started.md`, not
  `Getting-Started.md`).
- Cross-link with relative paths; every fact has one canonical
  home and other docs reference it rather than duplicate.
- When a file moves, leave a redirect stub at the old path only
  if the old path is referenced from source code or shipped
  product output. Otherwise just update the links.
