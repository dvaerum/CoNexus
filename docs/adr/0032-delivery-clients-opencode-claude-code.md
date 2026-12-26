# ADR 0032: Delivery clients for OpenCode and Claude Code

**Status**: Accepted (design), 2026-12-08. Extends ADR-0021 (delivery transport) with two more
runtimes next to the AoE plugin; changes ADR-0021's frame content (adds server-rendered text) and
its status POST (adds two fields).
**Builds on**: ADR-0021, ADR-0026 (`directive_due`), ADR-0029 (module parity).
**Amended by**: ADR-0034 (the server part is an Effect plugin so that its diagnostics reach OpenCode's log).
**Plan and phases**: [`docs/proposals/delivery-clients-opencode-claude-code.md`](../proposals/delivery-clients-opencode-claude-code.md).

## Context

ADR-0021 defines the channel (`GET /api/<project>/delivery/stream`, `POST .../delivery/status`) and
ships one runtime, `aoe-bridge`. We want the same thing natively in OpenCode v2 and Claude Code, with
one command that also wires the CoNexus MCP tools, so a session gets tools and delivery from a single
setup step.

OpenCode has no per-session MCP (upstream #7004, #27666, #37168, #51788 closed `not_planned`; #40978
open, needs a core change), no encrypted secret store, and its plugin API is young. Every claim below
that is about OpenCode was verified in a spike against 2.4.1 (nixpkgs unstable) and 2.4.6 (upstream)
unless marked otherwise.

## Decision

### 1. Connection model

- One OpenCode plugin wires the MCP tools **and** the delivery channel.
- `/conexus-connect` asks for a **scope**:
  - **directory**: one agent and token per working directory, one active session at a time.
  - **session**: the session has its own agent and token.
- Directory scope has two layers of state:
  - **CONFIG** (endpoint, token, `wakeUnattached`, agent name): survives everything except Disconnect.
  - **CLAIM** (`ownerSessionID`): which session gets frames and tools. Explicit, no timeout.
- Claim events: Disconnect deletes CONFIG and CLAIM; owner deleted or archived deletes the CLAIM only
  (the agent row and token persist, ADR-0021); *Take over* moves the CLAIM and leaves a `synthetic`
  note with `resume:false` in the old owner; a plugin restart reloads both and drops a claim whose
  session no longer exists.
- A session is OWNER, OTHER (claim held elsewhere), UNCLAIMED (config, no claim) or FREE (no config).
  Child and subagent sessions count as OTHER in v1. A token already held by another session is rejected.
- The user pastes the project's **MCP URL** (`<base>/mcp/<project>`, the same URL as in `.mcp.json`); the
  delivery API base `<base>/api/<project>` is derived from it. One value to type, no separate endpoint.
- Tokens are **pasted** (no minting in v1), stored as plain text in the plugin's `ctx.storage`, one store per
  location (folder), so plugin instances never open each other's streams. No environment variable and no token-file path. OpenCode has no encrypted store (its own
  credential store is equally plain and returns secrets over its API), so there is no better home and no
  warning is shown.

### 2. Tools and keeping other sessions out (OpenCode)

- **Directory scope**: native MCP registration through `ctx.mcp.transform` with an `Authorization`
  header. **Session scope**: plugin proxy tools that look up the token by `context.sessionID`.
- OpenCode's default is **Code Mode**: the model sees one `execute` tool and a catalog in the system
  prompt (`- conexus (N tools, none shown)`), and calls tools as `tools.conexus.<tool>()`. We keep it, so
  the ~35 CoNexus tool descriptions cost no context. Registering them as direct tools
  (`codemode:false`) would put every description in every request of the owning session.
- Non-owner sessions are kept out by two layers, both keyed by `sessionID`:
  1. **Hide** (cosmetic): the session `context` hook removes the `- conexus (...)` catalog line from
     `event.system`. It edits OpenCode's own prompt wording and may change between versions.
  2. **Block** (the guarantee): `ctx.tool.hook("execute.before")` fires for the outer `execute` call and
     for each inner call as a separate event `{tool:"conexus_<name>", sessionID, ...}`. Throwing an
     `Error` rejects the call and the model receives that text, e.g. "CoNexus is held by another
     session in this folder. Run /conexus-connect there, or take over."
  Match on the inner event's tool name (prefix = the registered server name), not on the outer code.
- Native MCP tools are `conexus_<tool>`; session-scope proxy tools are `cnx_<tool>`. The prefixes cannot
  match each other, and each is allowed only for its view: the folder's owner may call `conexus_*`, a
  session-scope session may call `cnx_*`, and each is rejected for everyone else with a one-line reason.
  The same pair of layers (catalog line, `execute.before`) applies to both.

### 3. Connect flow: TUI-only in v1

- `/conexus-connect` is a slash command in the plugin's **TUI part** (`context.keymap.layer` with `slash`),
  using the TUI dialogs (`ui.dialog.prompt|select|confirm`). Input goes to the server part through
  **plugin RPC** (`context.client.rpc(...)`). The token never enters the session transcript; the dialog
  shows it unmasked because no mask option exists.
- `/conexus-connect` is one server command in every client. It emits an RPC event
  (`connectRequested`) to the TUI parts and waits 1.5 s for a TUI showing that session to take it
  (`connectHandled`); if none does (web, desktop), it posts a note "connect from the TUI" with
  `resume:false`. This avoids a second, duplicate slash entry in the TUI. Everything after connecting
  (tools, blocking, delivery, status) works in every client.
- **Why not forms.** A form created by the plugin API (`ctx.session.form`, only in 2.4.5+) is stored
  and can be answered, but its `form.created` event has no `location`, so no client shows it live
  (web: only after a reload; TUI: only after another form is dismissed). This is upstream
  anomalyco/opencode#59759 (open; it also affects the built-in `question` tool; related #56726;
  client-side fix #60406 closed unmerged). A directory header on the call does not help. REST-created
  forms do render live. A fix is an assumption, not a commitment; nothing in v1 depends on it. When it
  lands, connect can move to forms (shape that renders: `metadata:{kind:"question",tool:{messageID,id}}`,
  `{value,label}` select options, `custom:true` for free text) so web and desktop work too.
- Minimum OpenCode for v1: **2.4.1** (TUI part, RPC, `context` and `execute.before` hooks, `synthetic`).

### 4. Delivery gating: `wakeUnattached`

- Option `wakeUnattached`, default **off**, explained in the connect dialogs. (`injectWhenIdle` is not
  used anywhere.)
- The status POST gains optional `wake_unattached` and `attached` booleans. A runtime that never sends
  `wake_unattached` keeps today's behaviour (the AoE bridge is unaffected).
- ADR-0021's status rules are unchanged: `working` still suppresses a ping and `dormant` still needs
  `wake_dormant`. The new gate applies only where a ping would otherwise fire (an idle session, or a
  dormant one with `wake_dormant`): a runtime that reported `wake_unattached` is pinged only if
  `attached` is true **or** `wake_unattached` is true. A gated tick stays armed and does not advance the
  backoff, so the first ping fires immediately once a TUI attaches. `attached` expires 45 s after the
  last heartbeat.
- A frame that arrives anyway is dropped by the plugin, which re-POSTs its status; there is no
  per-frame refusal channel.
- `attached` comes from a TUI heartbeat (about 15 s, TTL about 45 s) carrying
  `context.ui.router.current()` (`{type:"session", sessionID}`) and counts only for the owner session.
  There is no attach signal from web or desktop in v1, so with `wakeUnattached` off they are treated as
  unattached.
- Frames are `steer`ed into a working session.

### 5. Rendering

The **server renders** each frame's text (new `text` field), skinny by default as in ADR-0021 (ids,
subjects, status, never a body). The AoE bridge switches to it and keeps its own `render.rs` only as a
fallback; the OpenCode plugin and the Claude Code channel are thin. The shared renderer lives in the Rust
workspace. No WASM.

### 6. Claude Code

A thin local MCP server declaring `experimental['claude/channel']` reads the same SSE stream and emits
`notifications/claude/channel` with the server-rendered text. Research preview: custom channels need
`--dangerously-load-development-channels server:<name>`, ignored in `-p` mode, and there is no ack.
Specified here and untested; deferred as a future TODO, not part of the first delivery. It is blocked on
anthropics/claude-code#44380 (open): a channel message is shown but does not wake an idle session, and waking
idle sessions is what delivery is for. Revisit when that is fixed.

### 7. Packaging

`opencode-plugin/` in this repo, built by the flake and loaded by absolute path through the `plugins`
key of `opencode.json`. Any nix option is added to `module.nix` and `home-manager-module.nix` in the same
change (ADR-0029). npm publishing is later.

## Consequences

**Positive**
- One setup step gives an OpenCode session tools and delivery; no per-session MCP needed.
- No extra context cost per request; other sessions are blocked with a one-line reason.
- Rendering is in one place; three runtimes stay in sync.

**Negative / risks**
- Connecting is TUI-only until #59759 is fixed. Web and desktop users must connect from the TUI.
- The Code Mode catalog line is OpenCode's own wording; hiding is best-effort, blocking is the guarantee.
- Plugin tokens are plaintext in OpenCode's database (mode 0600), like any other secret stored there.
- The OpenCode v2 plugin API is young; behaviours are pinned to what the spike verified.

## Verification (spike, scratch directory outside the repo)

| Claim | Evidence |
|---|---|
| Plugin loads from an absolute path via `plugins`; server, TUI and `rpc` parts load from one entry | 2.4.1 and 2.4.6 |
| Tool `execute` context carries `sessionID`; the `context` hook event carries `sessionID`, `system`, `tools` | mock model saw each session's real request |
| Hide + block work under Code Mode; owner call returned normally, non-owner got the one-line error | 2.4.6, inner `conexus_wait_for_events` event |
| `synthetic` with `resume:false` does not start the session | no model request logged |
| `ctx.storage` and the credential store are plaintext rows in `opencode.db` | marker string found in the file |
| TUI: slash command, `ui.dialog.prompt`, sidebar slot (`props.sessionID`), `ui.router.current()`, RPC to server part | 2.4.1 and 2.4.6 |
| Plugin-created forms lack `location` on `form.created`; REST-created forms render live | event stream compared; web and TUI |
| End to end with the real plugin and a fake CoNexus: wizard, native MCP with the token, stream, status and `attached` heartbeat, frame text reaching the model, idle-and-unattached frames dropped, other sessions blocked with the catalog line hidden, session delete releasing the claim (`dead` posted, stream closed) | 2.4.6 |
| Same flow on the version nixpkgs ships, with the plugin loaded as `file://<nix store path>` (as home-manager does): wizard in the TUI, native MCP with the token, stream, status and `attached` heartbeat, frame text reaching the model, an idle-and-unattached frame dropped, the owner's tool call reaching CoNexus while another session is blocked with the catalog line hidden. Session delete releasing the claim was not rerun | 2.4.1 |
| Against the real router and backend (throwaway project, real `rmcp` endpoint): the plugin's MCP client lists all 31 tools; OpenCode's own MCP client connects; the owner calls a real tool through Code Mode, another session is blocked; the status POST accepts and echoes `wake_unattached`/`attached`; the real scheduler pushes a frame with the server-rendered `text`, holds it for 20 s while `attached:false` and `wake_unattached:false`, and sends it within one tick of attaching | 2.4.6, `conexus-router`/`conexus-backend` from this branch |
| Desktop: runs via `appimage-run` with `--no-sandbox --ozone-platform=wayland --disable-gpu --disable-features=WaylandWpColorManagerV1`; server part loads | 2.4.6 AppImage in an isolated session |

Not verified: a `search()`-then-call path being rejected by the inner-event hook (expected: the inner
event is the same), the desktop GUI part, and plugin behaviour on OpenCode 2.2.x.
