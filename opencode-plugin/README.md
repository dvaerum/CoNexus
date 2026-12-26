# opencode-conexus

OpenCode plugin that connects a session to CoNexus: the MCP tools and the
[ADR-0021](../docs/adr/0021-delivery-transport.md) delivery channel from one
command. Design and verification: [ADR-0032](../docs/adr/0032-delivery-clients-opencode-claude-code.md).

## Install

The flake exposes the plugin as `packages.<system>.opencode-plugin`: the runtime
TypeScript (`package.json` and `src/`), which OpenCode loads as-is. Add the
store path, or a checkout of this directory, to `plugins` in `opencode.json`:

```jsonc
{ "plugins": ["/nix/store/…-opencode-plugin"] }
```

Needs OpenCode v2 (the connect, delivery and blocking flow was run on 2.4.1 and 2.4.6). Restart OpenCode after changing
the plugin set; a long-running session keeps the plugins it started with.

## Use

In the **TUI**, open a session and run `/conexus-connect`.

| Session state | Menu |
|---|---|
| not connected | scope (this folder / this session only), project MCP URL, agent token, wake-when-unattached |
| connected | test connection, change URL and token, change wake option, disconnect |
| folder held by another session | take over, connect this session separately |
| folder configured, nobody holds it | claim for this session, remove the connection |

- **MCP URL**: the project's MCP URL as in `.mcp.json`, `<base>/mcp/<project>`.
  The delivery channel `<base>/api/<project>` is derived from it.
- **This folder**: one agent for every session in the folder, held by one
  session at a time. The folder's native `conexus_*` tools are visible only to
  the holder; other sessions are told who holds the folder.
- **This session only**: the session has its own agent and token, with
  `cnx_*` tools that call CoNexus with that token.
- **Wake when unattached** (default off): when off, CoNexus does not wake an
  idle session that no TUI is attached to; it waits until you open the session.
- The token is stored as plain text in OpenCode's plugin storage (OpenCode has
  no encrypted store). It is typed in the TUI only and never enters a session
  transcript.

- **Stream health**: the sidebar block gets a `stream:` line while the delivery
  stream is not delivering: `connecting` or `reconnecting`, or `stalled` when an
  open stream carried no bytes for 45 s (three of CoNexus's 15 s pings). A stall is
  almost always a proxy buffering the event stream (nginx needs `proxy_buffering
  off`, or `X-Accel-Buffering: no` from the upstream); the plugin drops the
  connection and retries with backoff. The warning is also in the log (below).

OpenCode runs one plugin instance per folder, and an RPC call with no folder
goes to the instance of the server's working directory. The TUI therefore
addresses every call to the session's own folder; a connection made from a TUI
that predates this lives in the server's default instance, so after updating,
restart the TUIs and connect again.

In the web and desktop clients `/conexus-connect` only tells you to connect from
the TUI (plugin-created forms are not shown live there, upstream
anomalyco/opencode#59759). Everything after connecting works in every client.

## Logs

Diagnostics go to OpenCode's own log (`~/.local/share/opencode/log/opencode.log`, also stderr with
`--print-logs`), as `plugin=conexus` lines with structured fields: connections opened and closed, the delivery stream
connecting, rejected (`httpStatus`, `hint`), failing (`error`, `retryInMs`) or stalled, status posts failing once per
run, blocked tool calls, dropped frames. INFO and above by default; `OPENCODE_LOG_LEVEL=debug` adds frame deliveries.
Tokens and message text are never logged. Why this is an Effect plugin, and the logger rules:
[ADR-0034](../docs/adr/0034-opencode-plugin-diagnostics-in-opencode-log.md).

## Development

Pure TypeScript run with Node's own type stripping, no dependencies:

```sh
npm test      # node --test "src/**/*.test.ts"
```

`bash nix/tests/checks/opencode-plugin.sh` (from the repo root) builds the flake
package and runs the same tests under the flake's Node.

| File | Role |
|---|---|
| `state.ts` | directory CONFIG vs CLAIM, session scope, takeover, release (pure) |
| `block.ts` | per-view tool-call decision and the Code Mode catalog strip (pure) |
| `delivery.ts` | SSE parser, reconnecting stream, status POST, drop rule |
| `endpoints.ts` | MCP URL to delivery API base |
| `log.ts` | logger port and the redaction rule (pure) |
| `manager.ts` | connection runtime over injected ports |
| `mcp.ts` | minimal MCP client for the session-scope proxy tools |
| `wizard.ts`, `handoff.ts` | the `/conexus-connect` dialogs and the TUI hand-off (pure) |
| `sidebar.ts` | the sidebar status text (pure) |
| `location.ts` | the folder an RPC call is addressed to (pure) |
| `server.ts` | the server part's behaviour over a `Host` port (tested with a fake host) |
| `index.ts` | the server part as an Effect plugin: builds the `Host` from OpenCode's Effect API (not covered by `npm test`, it needs OpenCode's `effect`) |
| `tui.ts`, `rpc.ts` | TUI part and the RPC contract |
