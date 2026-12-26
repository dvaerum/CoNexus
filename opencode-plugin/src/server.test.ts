import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { start, type Host, type ProxyToolDefinition } from "./server.ts"
import type { Fields, Level } from "./log.ts"

const TOKEN_A = "fake-token-aaaa-aaaa"
const TOKEN_B = "fake-token-bbbb-bbbb"
const D = "/work/foo"
const CATALOG = "tools:\n- conexus (35 tools, none shown)\n- cnx (35 tools, none shown)\n- opencode (3 tools, none shown)"

const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition")
    await new Promise((r) => setTimeout(r, 5))
  }
}

// A CoNexus that answers the status POST, holds the delivery stream open and speaks just enough MCP.
async function fakeConexus(opts: { mcpHangs?: boolean } = {}) {
  const mcpCalls: Array<{ method: string; auth?: string; name?: string }> = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      if (req.url?.endsWith("/delivery/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(": hello\n\n")
        return
      }
      if (req.url?.endsWith("/delivery/status")) {
        res.writeHead(200, { "content-type": "application/json" })
        return void res.end("{}")
      }
      if (opts.mcpHangs) return // never answers
      const m = JSON.parse(body || "{}")
      mcpCalls.push({ method: m.method, auth: req.headers.authorization, name: m.params?.name })
      if (m.id === undefined) return void (res.writeHead(202), res.end())
      const result =
        m.method === "initialize"
          ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } }
          : m.method === "tools/list"
            ? { tools: [{ name: "view_tasks", description: "List tasks", inputSchema: { type: "object", properties: {} } }] }
            : { content: [{ type: "text", text: `ran ${m.params.name}` }] }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }))
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/conexus`
  return {
    mcpUrl: `${base}/mcp/proj`,
    mcpCalls,
    async close() {
      server.closeAllConnections()
      await new Promise((r) => server.close(r))
    },
  }
}

type Editor = { set: Array<[string, any]>; removed: string[] }

// A host that records what the plugin registers and lets a test play OpenCode's part.
function fakeHost(opts: { directory?: string; stored?: unknown; liveSessions?: string[]; failSave?: boolean } = {}) {
  const calls: string[] = []
  const logs: Array<{ level: Level; message: string; fields: Fields }> = []
  const storage = new Map<string, unknown>()
  if (opts.stored) storage.set(`store:${opts.directory ?? D}`, opts.stored)
  const synthetic: Array<{ sessionID: string; text: string; resume?: boolean }> = []
  const emitted: Array<{ name: string; data: any }> = []
  const reloads = { mcp: 0, tool: 0 }
  let mcpCallback: (e: any) => void = () => {}
  let toolCallback: (e: any) => void = () => {}
  let contextHook: (e: any) => void = () => {}
  let beforeHook: (e: any) => void = () => {}
  let commandCallback: (e: any) => void = () => {}
  let onEvent: (e: any) => Promise<void> = async () => {}
  let rpc: Record<string, (i: any) => Promise<any>> = {}
  const live = new Set(opts.liveSessions ?? ["S1", "S2", "S3"])
  const host: Host = {
    directory: opts.directory ?? D,
    log: (level, message, fields) => void logs.push({ level, message, fields }),
    storage: {
      get: async (k) => storage.get(k),
      set: async (k, v) => {
        if (opts.failSave) throw new Error("disk full")
        storage.set(k, v)
      },
    },
    session: {
      get: async ({ sessionID }) => {
        if (!live.has(sessionID)) throw new Error("not found")
        return {}
      },
      synthetic: async (i) => void synthetic.push(i),
      onContext: async (cb) => (calls.push("session.onContext"), void (contextHook = cb)),
    },
    tool: {
      onBefore: async (cb) => (calls.push("tool.onBefore"), void (beforeHook = cb)),
      transform: async (cb) => (calls.push("tool.transform"), void (toolCallback = cb)),
      reload: async () => void reloads.tool++,
    },
    mcp: {
      transform: async (cb) => (calls.push("mcp.transform"), void (mcpCallback = cb)),
      reload: async () => void reloads.mcp++,
    },
    command: { transform: async (cb) => (calls.push("command.transform"), void (commandCallback = cb)) },
    events: { on: async (h) => (calls.push("events.on"), void (onEvent = h)) },
    rpc: {
      register: async (handlers) => {
        calls.push("rpc.register")
        rpc = handlers
        return { emit: async (name, data) => void emitted.push({ name, data }) }
      },
    },
  }
  const mcp = (): Editor => {
    const e: Editor = { set: [], removed: [] }
    mcpCallback({ set: (n: string, c: unknown) => e.set.push([n, c]), remove: (n: string) => e.removed.push(n) })
    return e
  }
  const proxyTools = (): { namespace?: { name: string }; tools: ProxyToolDefinition[] } => {
    const out: { namespace?: { name: string }; tools: ProxyToolDefinition[] } = { tools: [] }
    toolCallback({ namespace: (n: { name: string }) => (out.namespace = n), add: (t: ProxyToolDefinition) => out.tools.push(t) })
    return out
  }
  const command = () => {
    let found: { name: string; execute: (i: { sessionID: string }) => Promise<void> } | undefined
    commandCallback({ add: (c: typeof found) => (found = c) })
    return found!
  }
  const system = (sessionID: string) => {
    const event = { sessionID, system: [{ text: CATALOG }] }
    contextHook(event)
    return event.system[0]!.text
  }
  return {
    host,
    calls,
    logs,
    storage,
    synthetic,
    emitted,
    reloads,
    live,
    mcp,
    proxyTools,
    command,
    system,
    before: (e: { tool: string; sessionID: string }) => beforeHook(e),
    event: (type: string, sessionID: string) => onEvent({ type, data: { sessionID } }),
    rpc: (name: string, input: unknown) => rpc[name]!(input),
    rpcMethods: () => Object.keys(rpc).sort(),
  }
}

const connect = (h: ReturnType<typeof fakeHost>, mcpUrl: string, sessionID: string, scope: "directory" | "session", token: string) =>
  h.rpc("connect", { dir: D, sessionID, scope, mcpUrl, token, wakeUnattached: false })

const noLeak = (h: ReturnType<typeof fakeHost>) => {
  for (const l of h.logs) {
    const line = `${l.message} ${JSON.stringify(l.fields)}`
    assert.equal(line.includes(TOKEN_A) || line.includes(TOKEN_B), false, `a log line carries a token: ${line}`)
  }
}

test("start registers every capability, the RPC before anything talks to CoNexus, and serves the whole RPC contract", async () => {
  const h = fakeHost()
  const stop = await start(h.host)
  assert.deepEqual(h.calls, ["mcp.transform", "tool.transform", "session.onContext", "tool.onBefore", "command.transform", "events.on", "rpc.register"])
  assert.deepEqual(h.rpcMethods(), ["claim", "connect", "connectHandled", "disconnect", "heartbeat", "state", "takeOver", "test", "update"]) // the methods of rpc.ts
  assert.equal(h.logs.some((l) => l.message === "plugin started" && l.fields.directory === D), true)
  await stop()
  assert.equal(h.logs.at(-1)?.message, "plugin stopped")
})

test("the RPC is registered even while CoNexus never answers its MCP handshake", async () => {
  const fc = await fakeConexus({ mcpHangs: true })
  const stored = { dirs: {}, sessions: { S2: { config: { endpoint: fc.mcpUrl, token: TOKEN_B, wakeUnattached: false } } } }
  const h = fakeHost({ stored })
  const stop = await Promise.race([start(h.host), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("start waited for CoNexus")), 2000))])
  assert.equal(h.calls.at(-1), "rpc.register")
  assert.deepEqual(await h.rpc("state", { dir: D, sessionID: "S2" }), { view: "session", endpoint: fc.mcpUrl, wakeUnattached: false, stream: "connecting" })
  await stop()
  await fc.close()
})

test("connecting a folder registers the native MCP server with the token and reloads; the owner is told apart from others", async () => {
  const fc = await fakeConexus()
  const h = fakeHost()
  const stop = await start(h.host)
  assert.deepEqual(h.mcp(), { set: [], removed: ["conexus"] }, "no connection: no native server")
  assert.deepEqual(await connect(h, fc.mcpUrl, "S1", "directory", TOKEN_A), { ok: true })
  const e = h.mcp()
  assert.equal(e.set.length, 1)
  assert.deepEqual(e.set[0], ["conexus", { type: "remote", url: fc.mcpUrl, headers: { authorization: `Bearer ${TOKEN_A}` } }])
  assert.equal(h.reloads.mcp >= 1, true)
  assert.equal(((await h.rpc("state", { dir: D, sessionID: "S1" })) as any).view, "owner")
  assert.equal(((await h.rpc("state", { dir: D, sessionID: "S2" })) as any).view, "other")
  assert.deepEqual(await h.rpc("disconnect", { dir: D, sessionID: "S1" }), { ok: true })
  assert.deepEqual(h.mcp(), { set: [], removed: ["conexus"] })
  await stop()
  await fc.close()
  noLeak(h)
})

test("the blocking hook lets the owner and non-CoNexus tools through and rejects everyone else with a reason", async () => {
  const fc = await fakeConexus()
  const h = fakeHost()
  const stop = await start(h.host)
  assert.throws(() => h.before({ tool: "conexus_view_tasks", sessionID: "S1" }), /not connected/, "free session")
  await connect(h, fc.mcpUrl, "S1", "directory", TOKEN_A)
  h.before({ tool: "conexus_view_tasks", sessionID: "S1" }) // owner
  h.before({ tool: "execute", sessionID: "S2" }) // not a CoNexus tool
  h.before({ tool: "read", sessionID: "S2" })
  assert.throws(() => h.before({ tool: "conexus_view_tasks", sessionID: "S2" }), /held by another session/)
  assert.throws(() => h.before({ tool: "cnx_view_tasks", sessionID: "S1" }), /own CoNexus connection|shared CoNexus connection/)
  const blocked = h.logs.filter((l) => l.message === "blocked a tool call")
  assert.equal(blocked.length >= 2, true)
  assert.deepEqual(blocked.find((l) => l.fields.sessionID === "S2")?.fields, { sessionID: "S2", tool: "conexus_view_tasks", view: "other" })
  await stop()
  await fc.close()
  noLeak(h)
})

test("the context hook strips the catalog line from sessions that may not use it, and only those", async () => {
  const fc = await fakeConexus()
  const h = fakeHost()
  const stop = await start(h.host)
  await connect(h, fc.mcpUrl, "S1", "directory", TOKEN_A)
  assert.match(h.system("S1"), /- conexus \(/)
  assert.doesNotMatch(h.system("S1"), /- cnx \(/)
  assert.doesNotMatch(h.system("S2"), /- conexus \(/)
  assert.match(h.system("S2"), /- opencode \(/)
  await stop()
  await fc.close()
})

test("session scope: the proxy tools call CoNexus with the calling session's own token, and refuse other sessions", async () => {
  const fc = await fakeConexus()
  const h = fakeHost()
  const stop = await start(h.host)
  assert.deepEqual(h.proxyTools().tools, [], "no session-scope connection: no proxy tools")
  assert.deepEqual(await connect(h, fc.mcpUrl, "S2", "session", TOKEN_B), { ok: true })
  await until(() => h.proxyTools().tools.length === 1)
  const p = h.proxyTools()
  assert.equal(p.namespace?.name, "cnx")
  const tool = p.tools[0]!
  assert.equal(tool.name, "view_tasks")
  assert.deepEqual(tool.options, { namespace: "cnx" })
  assert.deepEqual(await tool.execute({}, { sessionID: "S2" }), { content: "ran view_tasks" })
  assert.equal(fc.mcpCalls.some((c) => c.method === "tools/call" && c.auth === `Bearer ${TOKEN_B}`), true)
  await assert.rejects(tool.execute({}, { sessionID: "S3" }), /not connected in this session/)
  h.before({ tool: "cnx_view_tasks", sessionID: "S2" })
  assert.throws(() => h.before({ tool: "cnx_view_tasks", sessionID: "S3" }), /not connected/)
  await stop()
  await fc.close()
  noLeak(h)
})

test("/conexus-connect asks the TUIs and stays quiet when one takes it", async () => {
  const h = fakeHost()
  const stop = await start(h.host)
  const run = h.command().execute({ sessionID: "S1" })
  await until(() => h.emitted.length === 1)
  assert.deepEqual(h.emitted[0], { name: "connectRequested", data: { sessionID: "S1", dir: D } })
  await h.rpc("connectHandled", { sessionID: "S1" })
  await run
  assert.deepEqual(h.synthetic, [])
  await stop()
})

test("/conexus-connect posts the fallback note, without resuming the session, when no TUI takes it", async () => {
  const h = fakeHost()
  const stop = await start(h.host)
  assert.equal(h.command().name, "conexus-connect")
  await h.command().execute({ sessionID: "S1" })
  assert.equal(h.synthetic.length, 1)
  assert.equal(h.synthetic[0]!.sessionID, "S1")
  assert.equal(h.synthetic[0]!.resume, false)
  assert.match(h.synthetic[0]!.text, /needs the OpenCode TUI/)
  await stop()
})

test("deleting or archiving the owner releases the folder and refreshes the MCP registration", async () => {
  const fc = await fakeConexus()
  const h = fakeHost()
  const stop = await start(h.host)
  await connect(h, fc.mcpUrl, "S1", "directory", TOKEN_A)
  const before = h.reloads.mcp
  await h.event("session.deleted", "S1")
  assert.equal(((await h.rpc("state", { dir: D, sessionID: "S1" })) as any).view, "unclaimed")
  assert.equal(h.reloads.mcp > before, true)
  await stop()
  await fc.close()
})

test("an event the plugin cannot handle is logged and does not end the subscription", async () => {
  const fc = await fakeConexus()
  const failing = { failSave: false }
  const h = fakeHost(failing)
  const stop = await start(h.host)
  await connect(h, fc.mcpUrl, "S1", "directory", TOKEN_A)
  failing.failSave = true
  await h.event("session.deleted", "S1") // releasing the claim cannot be saved
  const failure = h.logs.find((l) => l.message === "failed to handle a server event")
  assert.equal(failure?.level, "error")
  assert.deepEqual([failure?.fields.type, failure?.fields.sessionID, failure?.fields.detail], ["session.deleted", "S1", "disk full"])
  failing.failSave = false
  await connect(h, fc.mcpUrl, "S2", "session", TOKEN_B) // later events and calls still work
  await h.event("session.execution.started", "S2")
  await stop()
  await fc.close()
  noLeak(h)
})

test("a session that exists is kept across a restart and one that does not is dropped, with a log line", async () => {
  const fc = await fakeConexus()
  const stored = {
    dirs: {
      [D]: { config: { endpoint: fc.mcpUrl, token: TOKEN_A, wakeUnattached: false }, claim: "S1" },
      "/work/gone": { config: { endpoint: fc.mcpUrl, token: TOKEN_B, wakeUnattached: false }, claim: "GONE" },
    },
    sessions: {},
  }
  const h = fakeHost({ stored, liveSessions: ["S1"] })
  const stop = await start(h.host)
  assert.equal(((await h.rpc("state", { dir: D, sessionID: "S1" })) as any).view, "owner")
  assert.equal(((await h.rpc("state", { dir: "/work/gone", sessionID: "S1" })) as any).view, "unclaimed")
  assert.equal(h.logs.some((l) => l.message === "dropped stored connections whose session no longer exists"), true)
  await stop()
  await fc.close()
  noLeak(h)
})

test("an unreachable CoNexus during startup is a warning in the log, not a failed plugin", async () => {
  const closed = http.createServer()
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r))
  const port = (closed.address() as AddressInfo).port
  await new Promise((r) => closed.close(r))
  const stored = { dirs: {}, sessions: { S2: { config: { endpoint: `http://127.0.0.1:${port}/conexus/mcp/proj`, token: TOKEN_B, wakeUnattached: false } } } }
  const h = fakeHost({ stored })
  const stop = await start(h.host)
  await until(() => h.logs.some((l) => l.message === "could not list the CoNexus tools for session scope"))
  assert.equal(h.logs.find((l) => l.message === "could not list the CoNexus tools for session scope")?.level, "warn")
  await stop()
  noLeak(h)
})
