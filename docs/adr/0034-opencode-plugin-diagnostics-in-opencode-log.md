# ADR 0034: The OpenCode plugin logs into OpenCode's own log

**Status**: Accepted, 2026-12-26. Amends ADR-0032: the server part is an Effect plugin, no longer a Promise plugin.
**Builds on**: ADR-0032 (delivery clients), ADR-0021 (delivery transport).

## Context

The server part logged with `console.warn("[conexus] …")`. OpenCode's background service has stdout and
stderr on `/dev/null`, so every plugin diagnostic (stream problems, the stall warning, reconnects, a rejected
token, a wrong endpoint) was invisible. A buffering proxy broke delivery for days without a trace.

## Findings (OpenCode 2.4.1 source `v2.4.1`, checked against `main` 2.6.7, and run in a private standalone server)

**(a) A Promise plugin has no way into `opencode.log`.** The Promise context has no logger and the client API
has no log endpoint (V1's `client.app.log` is gone; the V2 migration guide replaces it with `console.log`).
`opencode.log` is written by Effect's logger, which lives in the fiber context of the plugin's own Effect
(`core/src/plugin.ts` copies `Logger.CurrentLoggers` and `MinimumLogLevel` into it, `util/src/observability/logging.ts`
formats `level`, `message` and every field as `key=value`). A Promise plugin runs through `fromPromise`, which keeps
that context to itself. Measured: from a Promise plugin `console.warn` reached only stderr, and
`Effect.runFork(Effect.logWarning(…))` reached nothing.

**(b) The Effect API is the same API.** `@opencode/plugin/effect` is documented
(<https://opencode.ai/docs/build/plugins/effect>) and has the same domains and methods (`mcp.transform`,
`tool.transform`, `tool.hook("execute.before")`, `session.hook("context")`, `command.transform`,
`event.subscribe`, `rpc.register`, `storage`, `session.get/synthetic`), returning Effects or Streams;
callbacks return Effects, a blocking hook fails with `Tool.Error`, and registrations belong to the plugin
`Scope`. The Promise API is itself an adapter over it (`packages/plugin/src/promise/adapter.ts`, 767 lines in 2.4.1,
covering every domain of the context).

**(c) One entry is one plugin.** A package's server entry default-exports one plugin, either `{ id, setup }` or
`{ id, effect }`; a companion plugin would need a second `plugins` entry and an in-process channel between two
module instances. An Effect plugin can run Promise code: capturing `yield* Effect.context()` and running any callback
through `Effect.runPromiseWith(context)` / `Effect.runForkWith(context)` keeps the plugin scope and the loggers.
Measured: a log call made from a plain timer callback this way lands in `opencode.log` with its level and fields.

**(d) Alternatives.**

| | Lands in `opencode.log` with level and fields | Upstream surface | Blocking-hook risk | Testable under `node --test` | Verdict |
|---|---|---|---|---|---|
| Effect shell over a Promise-style `Host`; logic unchanged behind it | yes | documented Effect API only | low: the hook is one `Effect.tryPromise` around the same function | logic yes (fake `Host`); the shell is 123 lines, verified live | **chosen** |
| Full Effect rewrite (`Effect.gen` everywhere) | yes | documented | medium: rewrites the hook and Manager flows | no (needs `effect` installed; the package has no dependencies) | rejected: same result, more churn, less testable |
| Effect plugin that imports `fromPromise` from `@opencode/plugin/promise/adapter` | yes | undocumented path, reachable only through the `./*` export wildcard | lowest code change | yes | rejected: depends on an internal module |
| Separate Effect logging companion fed by the Promise plugin | yes | documented | none | partly | rejected: two entries to configure (nix too), a cross-module channel, per-folder pairing |
| Own log file in plugin storage or a dedicated file | no, a second place to look | n/a | none | yes | rejected: the stated problem is that the diagnostics are not where operators look |
| Sidebar health only (as before) | no | n/a | none | yes | kept in addition, it is not a log |

How large the conversion really is: `index.ts` went from 204 to 123 lines; its behaviour moved unchanged into
`server.ts` (259 lines, written against the `Host` port); `log.ts` is new (65 lines); `manager.ts` and
`delivery.ts` swapped their raw log calls for the logger port. No hook, tool, RPC or event wiring is
reimplemented beyond what the plugin itself uses: a dozen methods, not the adapter's two dozen domains.

## Decision

1. **`index.ts` is an Effect plugin** (`Plugin.define({ id, effect })` from `@opencode/plugin/effect`). It builds a
   `Host` (`server.ts`) from the Effect context. Every call goes through the captured context, so registrations
   live in the plugin scope (unload closes them) and log lines carry OpenCode's loggers. A throwing tool hook or
   tool becomes a `Tool.Error` with the thrown message, exactly what OpenCode's own Promise adapter does, so the
   blocking hook still rejects the call with the same text.
2. **`server.ts` holds the server part's behaviour** over `Host`, a small Promise-style view of what the plugin
   needs from OpenCode. It runs under plain `node --test` with a fake `Host`.
3. **Logger port** (`log.ts`): `debug/info/warn/error(message, fields)` plus `with(fields)`. Fields are strings,
   numbers and booleans. `manager.ts` wraps the host sink so that no line can carry a token it holds (value
   redaction) or any value under a field named like a token or a message body. Code does not log tokens or frame
   content to begin with: a frame is described by its size, and a JSON parse error, which quotes the payload,
   is never logged.
4. **Where the lines go**: `opencode.log`, `plugin=conexus` on every line, default level INFO (`OPENCODE_LOG_LEVEL`
   lowers it). Connection lifecycle, rejected tokens, stalls and refused connections are warnings; status-post
   failures are logged once per failure run and once on recovery, not on every heartbeat.

## Consequences

- Diagnostics reach the log in every deployment, background service included.
- The plugin now depends on `@opencode/plugin/effect` and `effect`, both provided by the host at load time
  (documented; the package still declares no dependencies). The API is young: the shell is the only file to touch
  if it moves.
- The TUI part still has no logger (its context offers none); it only shows dialogs and toasts.

## Verification

Private `opencode --standalone` 2.4.1 (user config, data and state masked by a mount namespace), the plugin loaded by
directory path, a fake CoNexus and a fake model. Covered: `/conexus-connect` in the TUI (scope, URL, token, wake),
healthy stream, stalled stream (the warning 45 s after headers), refused connection, 401, restart with the stored
connection, hot reload on a source edit (`plugin stopped` / `plugin started`), the blocking hook (other and
session-scope sessions rejected with their reason, logged), the catalog line (owner sees it, others do not), directory
and session-scope tools, a delivered frame, the sidebar `stream:` line from the RPC `state`. No token and no frame
text appeared anywhere in `opencode.log` or stderr.
