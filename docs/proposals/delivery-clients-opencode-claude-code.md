# Proposal: Delivery clients for OpenCode and Claude Code

* Status: **In progress** on branch `feat/delivery-clients-opencode`. Decisions are in ADR-0032; this file is the phase plan.
  Done: Phase 0 (spike), Phase 1 (ADR), Phase 2 (server, bridge and dashboard), Phase 3 (OpenCode plugin).
  Future TODO: Phase 4 (Claude Code channel), not started.
* Date: 2026-12-08
* Builds on: [ADR-0021](../adr/0021-delivery-transport.md) (delivery transport),
  [ADR-0026](../adr/0026-directive-due-delivery-trigger.md),
  [ADR-0029](../adr/0029-nixos-home-manager-module-parity.md) (module parity)

## Goal

Make the ADR-0021 delivery channel work natively inside OpenCode v2 and Claude Code, the way
`aoe-bridge` does for AoE. In OpenCode the plugin also wires the CoNexus MCP tools, so one
interactive command (`/conexus-connect`) gives a session both tools and delivery.

## Decisions

The decisions (connection model and claim, Code Mode hide/block, TUI-only connect, `wakeUnattached`,
server-rendered text, Claude Code channel, packaging) live in
[ADR-0032](../adr/0032-delivery-clients-opencode-claude-code.md). This document keeps the scope and the phases.

### Scope of v1
- OpenCode **server part**: SSE, status, gating, plugin RPC for the TUI, proxy tools, native MCP
  registration for directory scope, the Code Mode hide/block hooks, and a `/conexus-connect` stub for
  web and desktop that replies "connect from the TUI".
- OpenCode **TUI part**: the `/conexus-connect` slash command and dialogs, the attached heartbeat, and a
  sidebar status block, for example:
  ```
  ┌ CoNexus ───────────────┐      ┌ CoNexus ───────────────┐
  │ ● worker-a             │      │ ○ worker-a             │
  │   directory · attached │      │   held by "fix login"  │
  │   wakeUnattached off   │      │   tools hidden here    │
  └────────────────────────┘      └────────────────────────┘
        owner                            other session
  ```
- Result messages for web/desktop through `synthetic` (`resume:false`); the TUI shows results in dialogs/toasts.
- **Later**: desktop GUI part (`./gui-experimental`), a web attach signal, Claude Code channel.

## Phases

Each phase ends built, tested, committed and pushed. Implementation follows TDD
(red, green, refactor) and the gate in `CONTRIBUTING.md`.

### Phase 0: spike (scratch directory, outside the repo, throwaway)
Run against OpenCode 2.4.1 (nixpkgs) and 2.4.6 (upstream), with a mock model server so no credentials
are needed. Raw notes live in the session scratchpad; the facts that matter are below.

| # | Verify | Result |
|---|---|---|
| 1 | Plugin loads from a local path | **Pass.** Config key is `plugins` (not `plugin`); an absolute path to a directory with `index.ts`, plus optional `tui.ts` and `rpc.ts`. The global `plugins/` folder is not auto-loaded. |
| 2 | `sessionID` reaches a tool's `execute` | **Pass.** Context is `{sessionID, agent, messageID, id, progress, signal}`. |
| 3 | Per-session hiding | **Pass, via Code Mode** (see Tools): catalog edit plus `execute.before` rejection. |
| 4 | Name collisions | MCP tools are named `<server>_<tool>`; Code Mode paths are `tools.<server>.<tool>`. |
| 5 | `synthetic` with `resume:false` | **Pass.** Does not start the session; queued for the next turn. |
| 6 | Forms | **Not usable for v1.** Question-shaped forms render live in the web UI and TUI when created through the REST API, and the plugin API creates them and reads the answer back. **But a form created by the plugin API emits a `form.created` event without `location`, so clients do not show it live** (it appears only after a refetch). Unresolved; see Risks. |
| 7 | `router.current()` | **Pass.** At `context.ui.router.current()` in the TUI part; polling at 500 ms saw navigation. |
| 8 | Secret storage | Plain JSON rows in the shared `opencode.db` (mode 0600). OpenCode's credential store is equally plain. No encrypted option exists. |
| 9 | Server part, TUI part, RPC load together | **Pass.** One `plugins` entry; the TUI loads its part when connected with `--server`. TUI to server hand-off through `context.client.rpc(...)` works. |
| 10 | Sidebar block | **Pass.** `ui.slot({append: "sidebar.content", render: (props) => ...})`, `props.sessionID` given. |
| 11 | Desktop app | Runs on NixOS only through `appimage-run` with `--no-sandbox --ozone-platform=wayland --disable-gpu --disable-features=WaylandWpColorManagerV1`; the embedded server loads the plugin; plugin commands appear in its slash menu. |

Verified since: the inner `conexus_*` event can be rejected (the model gets the one-line error); the plugin reads a form answer by polling `ctx.session.form.get`.

Verified on 2.4.1 too: TUI part, slash command, dialog and RPC. Still open before ADR-0032: the real CoNexus MCP tool count and names under Code Mode, and the `search()`-then-call path.

### Phase 1: ADR-0032
- Covers the delivery clients (AoE, OpenCode, Claude Code), scope and claim model,
  `wakeUnattached`/`attached`, the `text` field, and a "verified by spike" section.
- Uses `CONTEXT.md` terms. Links ADR-0021 and ADR-0029; notes what it changes in ADR-0021.

### Phase 2: Rust (TDD)
1. Status POST: accept `wake_unattached` and `attached`; absent fields keep the old behaviour; 422 on a wrong type.
2. Hub: store the new fields per agent next to the status (`delivery_transport.rs`).
3. Policy gate (`delivery_policy.rs`): where a ping would fire (idle, or dormant with `wake_dormant`), a runtime that reported `wake_unattached` is pinged only if `attached` OR `wake_unattached`; `working` stays suppressed (ADR-0021); a gated tick stays armed without advancing the backoff; unit tests per combination.
4. Scheduler test: a gated or suppressed tick does not advance the backoff. Fix if it does.
5. `text` on every frame (`render_frame`), shared renderer, skinny-only (no body), sanitised like `aoe-bridge`.
6. Dashboard: show the new fields next to the transport status; vitest guards.
7. `aoe-bridge`: inject `text`; keep `render.rs` as fallback; tests.
8. Docs: operator docs and the `aoe-bridge` README.
Gate: `cargo build/test/clippy -D warnings/fmt --check/audit`, dashboard `npm test/lint/build`,
`bash nix/tests/checks/run-all.sh`.

### Phase 3: OpenCode plugin (`opencode-plugin/`)
1. Package skeleton, build in nix, flake output.
2. Storage layer: CONFIG and CLAIM, keyed by project and directory; unit tests.
3. SSE client (reconnect, backoff) and status POST; tests against a real local listener.
4. Gate and drop logic.
5. TUI part: `/conexus-connect` slash command and dialogs (connect, menu, disconnect, update, test, takeover, claim) calling the server part over RPC; plus the web/desktop stub.
6. Native MCP registration (directory scope); proxy tools and `context` hook (session scope and OTHER sessions).
7. TUI part: heartbeat and sidebar block.
8. Nix: the flake package `opencode-plugin` and a `nix/tests/checks/` guard. No module option: the
   user's home-manager-config adds `file://${package}` to its managed `plugins` list, like its other plugins.
9. End-to-end: real OpenCode and a real CoNexus, checking both TUI and web.
   A long-running session needs a restart to load the plugin (user rule).

### Phase 4: Claude Code channel (future TODO, not started)
- A thin local MCP server declaring `experimental['claude/channel']` that reads the same SSE
  stream and emits `notifications/claude/channel` with the server-rendered `text`.
- Constraints: research preview; custom channels need `--dangerously-load-development-channels
  server:<name>`, ignored in `-p` mode; no ack.
- Gate and status reporting follow the same protocol. Details go in the ADR; built last.

## Risks
- OpenCode v2 plugin APIs are young; mitigated by Phase 0.
- Plaintext token in `ctx.storage`: accepted, no warning (Phase 0 item 8).
- The Code Mode catalog line is OpenCode's own prompt wording; hiding is cosmetic and the `execute.before` rejection is the guarantee.
- Connecting is TUI-only because plugin-created forms are not shown live (upstream #59759, open). A fix is an assumption, not a commitment: if it never lands, web and desktop users must connect from the TUI, and nothing in v1 depends on it.
- Claude Code channels are a research preview.
- A suppressed tick might advance the backoff (Phase 2, item 4).

## Out of scope
- Per-session MCP in OpenCode core; token minting; desktop GUI part; web attach signal; npm publishing.
