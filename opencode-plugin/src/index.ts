// OpenCode server part of the CoNexus plugin (ADR-0032).
import { Plugin } from "@opencode/plugin"
import { Conexus } from "./rpc.ts"
import { Manager, type Ports } from "./manager.ts"
import { decideToolCall, stripCatalog, PROXY_NAMESPACE } from "./block.ts"
import { McpClient, type ToolInfo } from "./mcp.ts"
import { Handoff } from "./handoff.ts"
import type { Store } from "./state.ts"

const HANDOFF_WAIT_MS = 1_500 // how long to wait for a TUI to take /conexus-connect before posting the fallback note

const HEARTBEAT_MS = 15_000 // status re-post; CoNexus expires `attached` after 45 s
const ATTACHED_TTL_MS = 45_000

const log = (level: "info" | "warn" | "error", message: string) => console[level === "info" ? "log" : level](`[conexus] ${message}`)

export default Plugin.define({
  id: "conexus",
  async setup(ctx) {
    // One instance runs per location (folder); keep a store per location so instances never
    // open each other's streams.
    const dir = ctx.location.directory
    const key = `store:${dir}`

    const ports: Ports = {
      load: async () => (await ctx.storage.get(key)) as Store | undefined,
      save: async (store) => void (await ctx.storage.set(key, store as never)),
      existing: async (ids) => {
        const live = new Set<string>()
        for (const id of ids) {
          try {
            await ctx.session.get({ sessionID: id })
            live.add(id)
          } catch {
            // A session that cannot be fetched is treated as gone; a transient failure here only
            // costs the user one /conexus-connect "claim" after a restart.
          }
        }
        return live
      },
      // A synthetic message is not authored by the user; it starts the agent (or steers a running one).
      deliver: async (sessionID, text) => void (await ctx.session.synthetic({ sessionID, text })),
      log,
    }
    const manager = new Manager(ports, { heartbeatMs: HEARTBEAT_MS, attachedTtlMs: ATTACHED_TTL_MS })

    // Directory scope: the native MCP server, registered while the folder has a config. Left in
    // Code Mode (the default) so its tools cost no extra context; non-owners are kept out below.
    await ctx.mcp.transform((editor) => {
      const c = manager.snapshot().dirs[dir]?.config
      if (c) editor.set("conexus", { type: "remote", url: c.endpoint, headers: { authorization: `Bearer ${c.token}` } } as never)
      else editor.remove("conexus")
    })

    // Session scope: proxy tools (`cnx_<tool>`) that call the CoNexus MCP with the calling session's own
    // token, resolved from `context.sessionID`. The tool list is read once from any session-scope
    // connection (every agent sees the same tools) and registered while one exists.
    let proxyTools: ToolInfo[] = []
    let proxyListedWith = ""
    const clients = new Map<string, McpClient>()
    const clientFor = (c: { endpoint: string; token: string }) => {
      const k = `${c.endpoint}\n${c.token}`
      let client = clients.get(k)
      if (!client) clients.set(k, (client = new McpClient({ url: c.endpoint, token: c.token })))
      return client
    }
    await ctx.tool.transform((editor) => {
      if (proxyTools.length === 0) return
      editor.namespace({ name: PROXY_NAMESPACE, description: "CoNexus tools for this session's own agent" })
      for (const tool of proxyTools) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.inputSchema,
          options: { namespace: PROXY_NAMESPACE },
          execute: async (input: unknown, context: { sessionID: string }) => {
            const cfg = manager.sessionConfig(context.sessionID)
            if (!cfg) throw new Error("CoNexus is not connected in this session. Run /conexus-connect in the TUI.")
            return { content: await clientFor(cfg).callTool(tool.name, input) }
          },
        } as never)
      }
    })
    const refreshProxies = async () => {
      const cfg = manager.anySessionConfig()
      const wanted = cfg ? `${cfg.endpoint}\n${cfg.token}` : ""
      if (wanted === proxyListedWith) return
      try {
        proxyTools = cfg ? await clientFor(cfg).listTools() : []
        proxyListedWith = wanted
      } catch (e) {
        log("warn", `could not list the CoNexus tools for session scope: ${(e as Error).message}`)
        proxyTools = []
        proxyListedWith = ""
      }
      await ctx.tool.reload()
    }

    const afterChange = async () => {
      await ctx.mcp.reload()
      await refreshProxies()
    }

    // Hide the CoNexus catalog line from sessions that may not use it (cosmetic: OpenCode's own wording)...
    await ctx.session.hook("context", (event: any) => {
      const view = manager.viewOf(dir, event.sessionID)
      for (const part of event.system ?? []) {
        if (typeof part?.text === "string") part.text = stripCatalog(part.text, view)
      }
    })
    // ...and reject the call itself (the guarantee). Fires for the outer `execute` and each inner call.
    await ctx.tool.hook("execute.before", (event: any) => {
      const d = decideToolCall(manager.viewOf(dir, event.sessionID), String(event.tool))
      if (d.block) throw new Error(d.message)
    })

    // /conexus-connect: ask any attached TUI to open the dialogs; if none takes it within a moment
    // (web and desktop cannot show them: plugin-created forms are not rendered live, upstream
    // anomalyco/opencode#59759) post a note that points at the TUI.
    const handoff = new Handoff()
    let rpcEvents: { emit: (name: string, data: unknown) => Promise<void> | void } | undefined
    await ctx.command.transform((editor) => {
      editor.add({
        name: "conexus-connect",
        description: "Connect this session to CoNexus",
        execute: async ({ sessionID }: { sessionID: string }) => {
          const wait = handoff.expect(sessionID, HANDOFF_WAIT_MS)
          await rpcEvents?.emit("connectRequested", { sessionID, dir })
          if (await wait) return
          await ctx.session.synthetic({
            sessionID,
            text: "CoNexus: connecting needs the OpenCode TUI. Open this session in the TUI and run /conexus-connect there.",
            resume: false,
          } as never)
        },
      } as never)
    })

    // Session working/idle and removal, from the server's event stream.
    const abort = new AbortController()
    void (async () => {
      try {
        for await (const e of ctx.event.subscribe({ signal: abort.signal }) as AsyncIterable<any>) {
          const sessionID: string | undefined = e?.data?.sessionID
          if (!sessionID) continue
          switch (e.type) {
            case "session.execution.started":
              manager.setWorking(sessionID, true)
              break
            case "session.execution.succeeded":
            case "session.execution.failed":
            case "session.execution.interrupted":
              manager.setWorking(sessionID, false)
              break
            case "session.deleted":
            case "session.archived":
              await manager.onSessionRemoved(sessionID)
              await afterChange()
              break
          }
        }
      } catch (err) {
        if (!abort.signal.aborted) log("error", `event stream ended: ${(err as Error).message}`)
      }
    })()

    const stateOf = (i: { dir: string; sessionID: string }) => {
      const view = manager.viewOf(i.dir, i.sessionID)
      const s = manager.snapshot()
      const config = view === "session" ? s.sessions[i.sessionID]?.config : s.dirs[i.dir]?.config
      const stream = manager.streamState(i.dir, i.sessionID)
      return { view, ...(config ? { endpoint: config.endpoint, wakeUnattached: config.wakeUnattached } : {}), ...(stream ? { stream } : {}) }
    }
    const changed = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
      const r = await fn(...a)
      await afterChange()
      return r
    }

    await manager.start()

    const registration: any = await ctx.rpc.register(Conexus, {
      state: async (i: any) => stateOf(i),
      connect: changed(async (i: any) => manager.connect(i)),
      update: changed(async (i: any) => manager.update(i)),
      disconnect: changed(async (i: any) => manager.disconnect(i)),
      takeOver: changed(async (i: any) => manager.takeOver(i)),
      claim: changed(async (i: any) => manager.claim(i)),
      test: async (i: any) => manager.test(i),
      heartbeat: async (i: any) => (manager.heartbeat(i.sessionID, i.attached), {}),
      connectHandled: async (i: any) => (handoff.handled(i.sessionID), {}),
    } as never)
    rpcEvents = registration.events

    // Talks to CoNexus (MCP handshake, tool list): kept off the setup path, because until the RPC is registered every
    // TUI call answers HTTP 400 "RPC is unavailable", and a slow or unreachable CoNexus would hold that open.
    void afterChange().catch((e) => log("warn", `initial MCP and tool refresh failed: ${(e as Error).message}`))

    return () => {
      abort.abort()
      void manager.stop()
    }
  },
})
