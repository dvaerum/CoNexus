// The server part's behaviour (ADR-0032), written against `Host`: a small Promise-style view of what the
// OpenCode server offers. index.ts builds the Host from OpenCode's Effect plugin API (ADR-0034), and the
// tests build it from fakes, so everything the plugin does inside OpenCode runs under plain `node --test`.
import type { Conexus } from "./rpc.ts"
import { Manager, type Ports } from "./manager.ts"
import { decideToolCall, stripCatalog, PROXY_NAMESPACE } from "./block.ts"
import { McpClient, type ToolInfo } from "./mcp.ts"
import { Handoff } from "./handoff.ts"
import { createLogger, type Logger, type Sink } from "./log.ts"
import type { Store } from "./state.ts"

const HANDOFF_WAIT_MS = 1_500 // how long to wait for a TUI to take /conexus-connect before posting the fallback note

const HEARTBEAT_MS = 15_000 // status re-post; CoNexus expires `attached` after 45 s
const ATTACHED_TTL_MS = 45_000

export type ProxyToolDefinition = {
  name: string
  description: string
  input: unknown
  options: { namespace: string }
  execute(input: unknown, context: { sessionID: string }): Promise<{ content: unknown }>
}

export type Host = {
  /** The folder this plugin instance runs for: OpenCode runs one instance per folder. */
  directory: string
  log: Sink
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  session: {
    get(input: { sessionID: string }): Promise<unknown>
    synthetic(input: { sessionID: string; text: string; resume?: boolean }): Promise<void>
    /** Runs before each model request of any session, with the system prompt parts it can edit in place. */
    onContext(callback: (event: { sessionID: string; system?: Array<{ text?: unknown }> }) => void): Promise<void>
  }
  tool: {
    /** Runs before every tool call, inner Code Mode calls included; throwing rejects the call with the error's message. */
    onBefore(callback: (event: { tool: string; sessionID: string }) => void): Promise<void>
    transform(callback: (editor: { namespace(n: { name: string; description: string }): void; add(tool: ProxyToolDefinition): void }) => void): Promise<void>
    reload(): Promise<void>
  }
  mcp: {
    transform(callback: (editor: { set(name: string, config: unknown): void; remove(name: string): void }) => void): Promise<void>
    reload(): Promise<void>
  }
  command: {
    transform(
      callback: (editor: {
        add(command: { name: string; description: string; execute(input: { sessionID: string }): Promise<void> }): void
      }) => void,
    ): Promise<void>
  }
  /** Calls `handler` for every server event until the plugin unloads. */
  events: { on(handler: (event: { type: string; data?: { sessionID?: string } }) => Promise<void>): Promise<void> }
  rpc: {
    register(handlers: Record<keyof typeof Conexus.methods, (input: any) => Promise<unknown>>): Promise<{ emit(name: "connectRequested", data: unknown): Promise<void> }>
  }
}

/** Starts the plugin on `host`; the returned function stops it. */
export async function start(host: Host): Promise<() => Promise<void>> {
  // One instance runs per location (folder); keep a store per location so instances never
  // open each other's streams.
  const dir = host.directory
  const key = `store:${dir}`
  const log: Logger = createLogger(host.log)

  const ports: Ports = {
    load: async () => (await host.storage.get(key)) as Store | undefined,
    save: async (store) => void (await host.storage.set(key, store)),
    existing: async (ids) => {
      const live = new Set<string>()
      for (const id of ids) {
        try {
          await host.session.get({ sessionID: id })
          live.add(id)
        } catch {
          // A session that cannot be fetched is treated as gone; a transient failure here only
          // costs the user one /conexus-connect "claim" after a restart.
        }
      }
      return live
    },
    // A synthetic message is not authored by the user; it starts the agent (or steers a running one).
    deliver: async (sessionID, text) => void (await host.session.synthetic({ sessionID, text })),
    log: host.log,
  }
  const manager = new Manager(ports, { heartbeatMs: HEARTBEAT_MS, attachedTtlMs: ATTACHED_TTL_MS })

  // Directory scope: the native MCP server, registered while the folder has a config. Left in
  // Code Mode (the default) so its tools cost no extra context; non-owners are kept out below.
  await host.mcp.transform((editor) => {
    const c = manager.snapshot().dirs[dir]?.config
    if (c) editor.set("conexus", { type: "remote", url: c.endpoint, headers: { authorization: `Bearer ${c.token}` } })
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
  await host.tool.transform((editor) => {
    if (proxyTools.length === 0) return
    editor.namespace({ name: PROXY_NAMESPACE, description: "CoNexus tools for this session's own agent" })
    for (const tool of proxyTools) {
      editor.add({
        name: tool.name,
        description: tool.description,
        input: tool.inputSchema,
        options: { namespace: PROXY_NAMESPACE },
        execute: async (input, context) => {
          const cfg = manager.sessionConfig(context.sessionID)
          if (!cfg) throw new Error("CoNexus is not connected in this session. Run /conexus-connect in the TUI.")
          return { content: await clientFor(cfg).callTool(tool.name, input) }
        },
      })
    }
  })
  const refreshProxies = async () => {
    const cfg = manager.anySessionConfig()
    const wanted = cfg ? `${cfg.endpoint}\n${cfg.token}` : ""
    if (wanted === proxyListedWith) return
    try {
      proxyTools = cfg ? await clientFor(cfg).listTools() : []
      proxyListedWith = wanted
      log.info("listed the CoNexus tools for session scope", { tools: proxyTools.length })
    } catch (e) {
      log.warn("could not list the CoNexus tools for session scope", { detail: (e as Error).message })
      proxyTools = []
      proxyListedWith = ""
    }
    await host.tool.reload()
  }

  const afterChange = async () => {
    await host.mcp.reload()
    await refreshProxies()
  }

  // Hide the CoNexus catalog line from sessions that may not use it (cosmetic: OpenCode's own wording)...
  await host.session.onContext((event) => {
    try {
      const view = manager.viewOf(dir, event.sessionID)
      for (const part of event.system ?? []) {
        if (typeof part?.text === "string") part.text = stripCatalog(part.text, view)
      }
    } catch (e) {
      // Cosmetic layer: a failure here must not fail the session's model request (the block below is the guarantee).
      log.warn("could not hide the CoNexus catalog line", { detail: (e as Error).message })
    }
  })
  // ...and reject the call itself (the guarantee). Fires for the outer `execute` and each inner call.
  await host.tool.onBefore((event) => {
    const view = manager.viewOf(dir, event.sessionID)
    const d = decideToolCall(view, String(event.tool))
    if (!d.block) return
    log.info("blocked a tool call", { sessionID: event.sessionID, tool: String(event.tool), view })
    throw new Error(d.message)
  })

  // /conexus-connect: ask any attached TUI to open the dialogs; if none takes it within a moment
  // (web and desktop cannot show them: plugin-created forms are not rendered live, upstream
  // anomalyco/opencode#59759) post a note that points at the TUI.
  const handoff = new Handoff()
  let rpcEvents: { emit: (name: "connectRequested", data: unknown) => Promise<void> } | undefined
  await host.command.transform((editor) => {
    editor.add({
      name: "conexus-connect",
      description: "Connect this session to CoNexus",
      execute: async ({ sessionID }) => {
        const wait = handoff.expect(sessionID, HANDOFF_WAIT_MS)
        await rpcEvents?.emit("connectRequested", { sessionID, dir })
        if (await wait) return
        log.info("no TUI took /conexus-connect; posted the fallback note", { sessionID })
        await host.session.synthetic({
          sessionID,
          text: "CoNexus: connecting needs the OpenCode TUI. Open this session in the TUI and run /conexus-connect there.",
          resume: false,
        })
      },
    })
  })

  // Session working/idle and removal, from the server's event stream.
  const onSessionEvent = async (type: string, sessionID: string) => {
    switch (type) {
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

  await host.events.on(async (e) => {
    const sessionID = e?.data?.sessionID
    if (!sessionID) return
    try {
      await onSessionEvent(e.type, sessionID)
    } catch (err) {
      // One failing event must not end the subscription: later events still matter.
      log.error("failed to handle a server event", { type: e.type, sessionID, detail: (err as Error).message })
    }
  })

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

  const registration = await host.rpc.register({
    state: async (i) => stateOf(i),
    connect: changed(async (i) => manager.connect(i)),
    update: changed(async (i) => manager.update(i)),
    disconnect: changed(async (i) => manager.disconnect(i)),
    takeOver: changed(async (i) => manager.takeOver(i)),
    claim: changed(async (i) => manager.claim(i)),
    test: async (i) => manager.test(i),
    heartbeat: async (i) => (manager.heartbeat(i.sessionID, i.attached), {}),
    connectHandled: async (i) => (handoff.handled(i.sessionID), {}),
  })
  rpcEvents = registration

  // Talks to CoNexus (MCP handshake, tool list): kept off the setup path, because until the RPC is registered every
  // TUI call answers HTTP 400 "RPC is unavailable", and a slow or unreachable CoNexus would hold that open.
  void afterChange().catch((e) => log.warn("initial MCP and tool refresh failed", { detail: (e as Error).message }))

  log.info("plugin started", { directory: dir })
  return async () => {
    await manager.stop()
    log.info("plugin stopped", { directory: dir })
  }
}
