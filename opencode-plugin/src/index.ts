// OpenCode server part of the CoNexus plugin (ADR-0032), as an Effect plugin (ADR-0034): only an Effect
// plugin runs inside the context that carries OpenCode's loggers, so only its log lines reach opencode.log.
// The behaviour is in server.ts; this file translates OpenCode's Effect API into the Promise-style `Host`.
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Cause, Effect, Stream } from "effect"
import { Conexus } from "./rpc.ts"
import { start, type Host } from "./server.ts"
import type { Level, Sink } from "./log.ts"

const PLUGIN_ID = "conexus"

const logAt = { debug: Effect.logDebug, info: Effect.logInfo, warn: Effect.logWarning, error: Effect.logError } as const satisfies Record<Level, unknown>

// A throwing tool or hook callback fails that one call with its message, like OpenCode's own Promise adapter.
const toolError = (e: unknown) => new Tool.Error({ message: e instanceof Error ? e.message : String(e), error: e })

export default Plugin.define({
  id: PLUGIN_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      // The plugin scope and OpenCode's loggers travel in this context; running every Promise-style call
      // through it ties registrations to the plugin's lifetime and sends log lines to OpenCode's log.
      const context = yield* Effect.context<never>()
      const run = Effect.runPromiseWith(context)
      const fork = Effect.runForkWith(context)

      const log: Sink = (level, message, fields) => {
        const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
        fork(logAt[level](message, defined).pipe(Effect.annotateLogs({ plugin: PLUGIN_ID })))
      }

      const host: Host = {
        directory: ctx.location.directory,
        log,
        storage: {
          get: (key) => run(ctx.storage.get(key)),
          set: (key, value) => run(ctx.storage.set(key, value as never)),
        },
        session: {
          get: (input) => run(ctx.session.get(input as never)),
          synthetic: (input) => run(ctx.session.synthetic(input as never)).then(() => undefined),
          onContext: async (callback) => {
            await run(ctx.session.hook("context", (event) => Effect.sync(() => callback(event as never))))
          },
        },
        tool: {
          onBefore: async (callback) => {
            await run(
              ctx.tool.hook("execute.before", (event) => Effect.tryPromise({ try: async () => callback(event), catch: toolError })),
            )
          },
          transform: async (callback) => {
            await run(
              ctx.tool.transform((editor) =>
                callback({
                  namespace: (n) => editor.namespace(n),
                  add: (tool) =>
                    editor.add({
                      ...tool,
                      execute: (input: unknown, context: { sessionID: string }) =>
                        Effect.tryPromise({ try: () => tool.execute(input, context), catch: toolError }),
                    } as never),
                }),
              ),
            )
          },
          reload: () => run(ctx.tool.reload()),
        },
        mcp: {
          transform: async (callback) => {
            await run(ctx.mcp.transform((editor) => callback({ set: (name, config) => editor.set(name, config as never), remove: (name) => editor.remove(name) })))
          },
          reload: () => run(ctx.mcp.reload()),
        },
        command: {
          transform: async (callback) => {
            await run(
              ctx.command.transform((editor) =>
                callback({
                  add: (command) =>
                    editor.add({
                      ...command,
                      execute: (input) => Effect.tryPromise({ try: () => command.execute(input), catch: (e) => e }),
                    }),
                }),
              ),
            )
          },
        },
        events: {
          on: async (handler) => {
            // Forked in the plugin scope: unloading the plugin interrupts it.
            await run(
              ctx.event.subscribe().pipe(
                Stream.runForEach((event) => Effect.promise(() => handler(event as never))),
                // Unloading interrupts the stream; only any other end is a problem worth a line.
                Effect.tapCause((cause) =>
                  Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(() => log("error", "the server event stream ended", { detail: String(Cause.squash(cause)) })),
                ),
                Effect.forkScoped,
              ),
            )
          },
        },
        rpc: {
          register: async (handlers) => {
            const registration = await run(
              ctx.rpc.register(
                Conexus,
                Object.fromEntries(
                  Object.entries(handlers).map(([name, handler]) => [name, (input: unknown) => Effect.tryPromise({ try: () => handler(input), catch: (e) => e })]),
                ) as never,
              ),
            )
            return { emit: (name, data) => run(registration.events.emit(name as never, data as never)) }
          },
        },
      }

      const stop = yield* Effect.promise(() => start(host))
      yield* Effect.addFinalizer(() => Effect.promise(stop))
    }),
})
