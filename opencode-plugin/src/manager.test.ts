import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { Manager, type Ports } from "./manager.ts"
import { emptyStore, type Store } from "./state.ts"
import type { Fields, Level } from "./log.ts"

// ── a real fake CoNexus: SSE stream down, status POST up ──────────────
type FakeConexus = {
  mcpUrl: string
  statuses: Array<{ token: string; body: any }>
  streams: Array<{ token: string; res: http.ServerResponse; closed: boolean }>
  push(token: string, frame: object): void
  close(): Promise<void>
}
async function fakeConexus(silent = false): Promise<FakeConexus> {
  const statuses: FakeConexus["statuses"] = []
  const streams: FakeConexus["streams"] = []
  const server = http.createServer((req, res) => {
    const token = (req.headers.authorization ?? "").replace("Bearer ", "")
    if (req.url === "/conexus/api/proj/delivery/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      if (!silent) res.write(": hello\n\n")
      else res.flushHeaders()
      const s = { token, res, closed: false }
      streams.push(s)
      res.on("close", () => (s.closed = true))
      return
    }
    if (req.url === "/conexus/api/proj/delivery/status" && req.method === "POST") {
      let b = ""
      req.on("data", (c) => (b += c))
      req.on("end", () => {
        statuses.push({ token, body: JSON.parse(b) })
        res.writeHead(200, { "content-type": "application/json" })
        res.end('{"ok":true}')
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const port = (server.address() as AddressInfo).port
  return {
    mcpUrl: `http://127.0.0.1:${port}/conexus/mcp/proj`,
    statuses,
    streams,
    push(token, frame) {
      for (const s of streams) if (s.token === token && !s.closed) s.res.write(`data: ${JSON.stringify(frame)}\n\n`)
    },
    async close() {
      server.closeAllConnections()
      await new Promise((r) => server.close(r))
    },
  }
}

const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition")
    await new Promise((r) => setTimeout(r, 5))
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type LogLine = { level: Level; message: string; fields: Fields }
type Harness = { m: Manager; fc: FakeConexus; saved: Store[]; delivered: Array<{ sessionID: string; text: string }>; logs: LogLine[]; live: Set<string> }
async function harness(opts: { initial?: Store; live?: string[]; ttl?: number; silent?: boolean; stallMs?: number } = {}): Promise<Harness> {
  const fc = await fakeConexus(opts.silent)
  const saved: Store[] = []
  const delivered: Harness["delivered"] = []
  const logs: LogLine[] = []
  const live = new Set(opts.live ?? ["S1", "S2", "S3"])
  const ports: Ports = {
    load: async () => opts.initial ?? emptyStore(),
    save: async (s) => void saved.push(s),
    existing: async (ids) => new Set([...ids].filter((i) => live.has(i))),
    deliver: async (sessionID, text) => void delivered.push({ sessionID, text }),
    log: (level, message, fields) => void logs.push({ level, message, fields }),
  }
  const m = new Manager(ports, { heartbeatMs: 40, attachedTtlMs: opts.ttl ?? 120, minDelayMs: 5, maxDelayMs: 20, stallMs: opts.stallMs })
  return { m, fc, saved, delivered, logs, live }
}
const D = "/work/foo"
const frame = (text: string) => ({ reason: "unread_messages", text })

test("connect (directory scope) stores the config, opens the stream with the token and reports idle", async () => {
  const h = await harness()
  await h.m.start()
  const r = await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  assert.deepEqual(r, { ok: true })
  assert.equal(h.m.viewOf(D, "S1"), "owner")
  assert.equal(h.m.viewOf(D, "S2"), "other")
  await until(() => h.fc.streams.length === 1 && h.fc.statuses.length >= 1)
  assert.equal(h.fc.streams[0]!.token, "t1")
  assert.deepEqual(h.fc.statuses[0]!.body, { status: "idle", wake_unattached: false, attached: false })
  assert.equal(h.saved.at(-1)!.dirs[D]!.claim, "S1")
  await h.m.stop()
  await h.fc.close()
})

test("an attached session receives the frame text; the delivery goes to the owner", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1)
  h.m.heartbeat("S1", true)
  h.fc.push("t1", frame("[conexus delivery] 1 unread message(s) waiting."))
  await until(() => h.delivered.length === 1)
  assert.deepEqual(h.delivered[0], { sessionID: "S1", text: "[conexus delivery] 1 unread message(s) waiting." })
  await h.m.stop()
  await h.fc.close()
})

test("an idle unattached session with wakeUnattached off drops the frame and re-posts its status", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1 && h.fc.statuses.length >= 1)
  const before = h.fc.statuses.length
  h.fc.push("t1", frame("nudge"))
  await until(() => h.fc.statuses.length > before)
  await sleep(30)
  assert.equal(h.delivered.length, 0)
  assert.equal(h.logs.some((l) => /dropped a frame/i.test(l.message)), true)
  await h.m.stop()
  await h.fc.close()
})

test("wakeUnattached on delivers even without an attached UI", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: true })
  await until(() => h.fc.streams.length === 1)
  h.fc.push("t1", frame("wake up"))
  await until(() => h.delivered.length === 1)
  assert.equal(h.delivered[0]!.text, "wake up")
  await h.m.stop()
  await h.fc.close()
})

test("the attached heartbeat expires after the TTL", async () => {
  const h = await harness({ ttl: 60 })
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1)
  h.m.heartbeat("S1", true)
  await sleep(120)
  h.fc.push("t1", frame("late"))
  await sleep(60)
  assert.equal(h.delivered.length, 0, "a stale heartbeat no longer counts as attached")
  await h.m.stop()
  await h.fc.close()
})

test("a heartbeat from a session that is not the owner does not make the owner attached", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1)
  h.m.heartbeat("S2", true)
  h.fc.push("t1", frame("x"))
  await sleep(60)
  assert.equal(h.delivered.length, 0)
  await h.m.stop()
  await h.fc.close()
})

test("working status is reported and a working session takes the frame", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1)
  h.m.setWorking("S1", true)
  await until(() => h.fc.statuses.some((s) => s.body.status === "working"))
  h.fc.push("t1", frame("steer me"))
  await until(() => h.delivered.length === 1)
  await h.m.stop()
  await h.fc.close()
})

test("take over moves delivery to the new owner without reconnecting", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: true })
  await until(() => h.fc.streams.length === 1)
  assert.deepEqual(await h.m.takeOver({ dir: D, sessionID: "S2" }), { ok: true })
  assert.equal(h.m.viewOf(D, "S2"), "owner")
  assert.equal(h.m.viewOf(D, "S1"), "other")
  h.fc.push("t1", frame("to S2"))
  await until(() => h.delivered.length === 1)
  assert.equal(h.delivered[0]!.sessionID, "S2")
  assert.equal(h.fc.streams.length, 1, "no reconnect")
  await h.m.stop()
  await h.fc.close()
})

test("disconnect posts dead, closes the stream and forgets the config", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1)
  assert.deepEqual(await h.m.disconnect({ dir: D, sessionID: "S1" }), { ok: true })
  await until(() => h.fc.statuses.some((s) => s.body.status === "dead"))
  await until(() => h.fc.streams[0]!.closed)
  assert.equal(h.m.viewOf(D, "S1"), "free")
  assert.equal(h.saved.at(-1)!.dirs[D], undefined)
  await h.m.stop()
  await h.fc.close()
})

test("owner session removed: claim released, stream closed, dead posted, config kept", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1)
  await h.m.onSessionRemoved("S1")
  await until(() => h.fc.statuses.some((s) => s.body.status === "dead"))
  await until(() => h.fc.streams[0]!.closed)
  assert.equal(h.m.viewOf(D, "S2"), "unclaimed")
  assert.equal(h.saved.at(-1)!.dirs[D]!.config.token, "t1")
  await h.m.stop()
  await h.fc.close()
})

test("claiming an UNCLAIMED folder reopens the stream for the claimant", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: true })
  await until(() => h.fc.streams.length === 1)
  await h.m.onSessionRemoved("S1")
  await until(() => h.fc.streams[0]!.closed)
  assert.deepEqual(await h.m.claim({ dir: D, sessionID: "S3" }), { ok: true })
  await until(() => h.fc.streams.length === 2)
  h.fc.push("t1", frame("hi S3"))
  await until(() => h.delivered.length === 1)
  assert.equal(h.delivered[0]!.sessionID, "S3")
  await h.m.stop()
  await h.fc.close()
})

test("a token already held by another session or folder is rejected and nothing changes", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  const before = JSON.stringify(h.m.snapshot())
  const r = await h.m.connect({ dir: "/work/bar", sessionID: "S2", scope: "session", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  assert.equal(r.ok, false)
  assert.match(r.ok ? "" : r.error, /already held/i)
  assert.equal(JSON.stringify(h.m.snapshot()), before)
  await h.m.stop()
  await h.fc.close()
})

test("an invalid MCP URL is rejected with the reason", async () => {
  const h = await harness()
  await h.m.start()
  const r = await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: "nope", token: "t1", wakeUnattached: false })
  assert.equal(r.ok, false)
  assert.match(r.ok ? "" : r.error, /URL/)
  assert.equal(h.m.viewOf(D, "S1"), "free")
  await h.m.stop()
  await h.fc.close()
})

test("an empty token is rejected", async () => {
  const h = await harness()
  await h.m.start()
  const r = await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "  ", wakeUnattached: false })
  assert.equal(r.ok, false)
  assert.match(r.ok ? "" : r.error, /token/i)
  await h.m.stop()
  await h.fc.close()
})

test("session scope: the session has its own stream and receives its own frames", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: true })
  await h.m.connect({ dir: D, sessionID: "S2", scope: "session", mcpUrl: h.fc.mcpUrl, token: "t2", wakeUnattached: true })
  await until(() => h.fc.streams.length === 2)
  assert.equal(h.m.viewOf(D, "S2"), "session")
  h.fc.push("t2", frame("for S2"))
  await until(() => h.delivered.length === 1)
  assert.deepEqual(h.delivered[0], { sessionID: "S2", text: "for S2" })
  await h.m.stop()
  await h.fc.close()
})

test("start() reconciles a persisted store: dead sessions lose their claim, live ones reconnect", async () => {
  const fc0 = await fakeConexus()
  const initial: Store = {
    dirs: { [D]: { config: { endpoint: fc0.mcpUrl, token: "t1", wakeUnattached: true }, claim: "S1" }, "/work/gone": { config: { endpoint: fc0.mcpUrl, token: "t9", wakeUnattached: true }, claim: "GONE" } },
    sessions: {},
  }
  await fc0.close()
  const h = await harness({ initial: { ...initial, dirs: { [D]: { ...initial.dirs[D]!, config: { ...initial.dirs[D]!.config, endpoint: "PLACEHOLDER" } }, "/work/gone": initial.dirs["/work/gone"]! } }, live: ["S1"] })
  // rebuild the store with the real fake server URL
  const real: Store = JSON.parse(JSON.stringify(initial).replaceAll(fc0.mcpUrl, h.fc.mcpUrl))
  const h2Ports: Ports = {
    load: async () => real,
    save: async (s) => void h.saved.push(s),
    existing: async (ids) => new Set([...ids].filter((i) => i === "S1")),
    deliver: async () => {},
    log: () => {},
  }
  const m = new Manager(h2Ports, { heartbeatMs: 40, attachedTtlMs: 120, minDelayMs: 5, maxDelayMs: 20 })
  await m.start()
  await until(() => h.fc.streams.length === 1)
  assert.equal(h.fc.streams[0]!.token, "t1")
  assert.equal(m.viewOf("/work/gone", "S1"), "unclaimed")
  await m.stop()
  await h.m.stop()
  await h.fc.close()
})

test("update changes wakeUnattached without the token and keeps the same stream", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1)
  assert.deepEqual(await h.m.update({ dir: D, sessionID: "S1", wakeUnattached: true }), { ok: true })
  assert.equal(h.m.snapshot().dirs[D]!.config.wakeUnattached, true)
  assert.equal(h.m.snapshot().dirs[D]!.config.token, "t1")
  h.fc.push("t1", frame("now wakes"))
  await until(() => h.delivered.length === 1)
  assert.equal(h.fc.streams.length, 1, "no reconnect for a wake change")
  await h.m.stop()
  await h.fc.close()
})

test("update with a new token reconnects with it and the old stream closes", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: true })
  await until(() => h.fc.streams.length === 1)
  assert.deepEqual(await h.m.update({ dir: D, sessionID: "S1", token: "t2" }), { ok: true })
  await until(() => h.fc.streams.length === 2)
  assert.equal(h.fc.streams[1]!.token, "t2")
  await until(() => h.fc.streams[0]!.closed)
  await h.m.stop()
  await h.fc.close()
})

test("update is refused for a session that has no connection of its own, and for a token held elsewhere", async () => {
  const h = await harness()
  await h.m.start()
  const none = await h.m.update({ dir: D, sessionID: "S1", wakeUnattached: true })
  assert.equal(none.ok, false)
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await h.m.connect({ dir: "/work/bar", sessionID: "S2", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t2", wakeUnattached: false })
  const taken = await h.m.update({ dir: D, sessionID: "S1", token: "t2" })
  assert.equal(taken.ok, false)
  assert.match(taken.ok ? "" : taken.error, /already held/i)
  await h.m.stop()
  await h.fc.close()
})

test("test posts the status and reports what CoNexus answered", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.fc.streams.length === 1)
  const before = h.fc.statuses.length
  const r = await h.m.test({ dir: D, sessionID: "S1" })
  assert.equal(r.ok, true)
  assert.match(r.detail, /200/)
  assert.equal(h.fc.statuses.length > before, true)
  await h.m.stop()
  await h.fc.close()
})

test("test reports a session that is not connected", async () => {
  const h = await harness()
  await h.m.start()
  const r = await h.m.test({ dir: D, sessionID: "S1" })
  assert.equal(r.ok, false)
  assert.match(r.detail, /not connected/i)
  await h.m.stop()
  await h.fc.close()
})

test("start() asks only about the sessions the store refers to", async () => {
  const asked: string[][] = []
  const store: Store = {
    dirs: { [D]: { config: { endpoint: "http://127.0.0.1:1/conexus/mcp/proj", token: "t1", wakeUnattached: true }, claim: "S1" } },
    sessions: { S7: { config: { endpoint: "http://127.0.0.1:1/conexus/mcp/proj", token: "t7", wakeUnattached: true } } },
  }
  const m = new Manager(
    {
      load: async () => store,
      save: async () => {},
      existing: async (ids) => (asked.push([...ids].sort()), new Set(ids)),
      deliver: async () => {},
      log: () => {},
    },
    { heartbeatMs: 1000, attachedTtlMs: 100, minDelayMs: 5, maxDelayMs: 20 },
  )
  await m.start()
  assert.deepEqual(asked, [["S1", "S7"]])
  await m.stop()
})

test("sessionConfig gives a session-scope session its own endpoint and token, and nobody else", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await h.m.connect({ dir: D, sessionID: "S2", scope: "session", mcpUrl: h.fc.mcpUrl, token: "t2", wakeUnattached: false })
  assert.deepEqual(h.m.sessionConfig("S2"), { endpoint: h.fc.mcpUrl, token: "t2" })
  assert.equal(h.m.sessionConfig("S1"), undefined, "the folder owner uses the native server, not a proxy")
  assert.equal(h.m.sessionConfig("S3"), undefined)
  await h.m.stop()
  await h.fc.close()
})

test("anySessionConfig returns one session-scope connection to list tools with, or undefined", async () => {
  const h = await harness()
  await h.m.start()
  assert.equal(h.m.anySessionConfig(), undefined)
  await h.m.connect({ dir: D, sessionID: "S2", scope: "session", mcpUrl: h.fc.mcpUrl, token: "t2", wakeUnattached: false })
  assert.deepEqual(h.m.anySessionConfig(), { endpoint: h.fc.mcpUrl, token: "t2" })
  await h.m.stop()
  await h.fc.close()
})


// ── stream health ─────────────────────────────────────────────────────
test("streamState is connected once the stream delivers bytes, and undefined for a session without a connection", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.m.streamState(D, "S1") === "connected")
  assert.equal(h.m.streamState(D, "S2"), undefined) // held by another session: not its connection
  assert.equal(h.m.streamState("/work/other", "S1"), undefined)
  await h.m.stop()
  await h.fc.close()
})

test("a stream that connects but never delivers a byte is reported stalled and logged with the likely cause", async () => {
  const h = await harness({ silent: true, stallMs: 60 })
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "session", mcpUrl: h.fc.mcpUrl, token: "t1", wakeUnattached: false })
  await until(() => h.m.streamState(D, "S1") === "stalled")
  await until(() => h.fc.streams.length >= 2) // and it reconnects
  const stalled = h.logs.find((l) => l.message === "delivery stream stalled")
  assert.equal(stalled?.level, "warn")
  assert.match(String(stalled?.fields.hint), /proxy_buffering off/)
  assert.equal(stalled?.fields.connection, "session:S1")
  await h.m.stop()
  await h.fc.close()
})

// ── diagnostics: what reaches the log, and what must never ────────────
const SECRET = "fake-token-aaaa-aaaa"
const BODY = "MESSAGE-BODY-do-not-log"
const rendered = (logs: LogLine[]) => logs.map((l) => `${l.level} ${l.message} ${JSON.stringify(l.fields)}`)
const noLeak = (logs: LogLine[]) => {
  for (const line of rendered(logs)) {
    assert.equal(line.includes(SECRET), false, `a log line carries the token: ${line}`)
    assert.equal(line.includes(BODY), false, `a log line carries a message body: ${line}`)
  }
}

test("a healthy connection logs its lifecycle with structured fields and never the token or a message body", async () => {
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: SECRET, wakeUnattached: true })
  await until(() => h.m.streamState(D, "S1") === "connected")
  h.fc.push(SECRET, frame(BODY))
  await until(() => h.delivered.length === 1)
  h.fc.streams[0]!.res.write(`data: {broken ${BODY}\n\n`) // a JSON parse error quotes the payload
  await until(() => h.logs.some((l) => l.message === "dropped a frame that is not valid JSON"))
  await h.m.disconnect({ dir: D, sessionID: "S1" })
  await h.m.stop()
  await h.fc.close()
  const at = (message: string) => h.logs.find((l) => l.message === message)
  assert.equal(at("connected")?.level, "info")
  assert.equal(at("connected")?.fields.endpoint, h.fc.mcpUrl)
  assert.equal(at("delivery connection opened")?.fields.connection, `dir:${D}`)
  assert.equal(at("delivery stream connected")?.level, "info")
  assert.equal(at("delivery stream connected")?.fields.connection, `dir:${D}`)
  assert.equal(at("dropped a frame that is not valid JSON")?.level, "warn")
  assert.equal(typeof at("dropped a frame that is not valid JSON")?.fields.bytes, "number")
  assert.equal(at("disconnected")?.level, "info")
  assert.equal(at("delivery connection closed")?.fields.reason, "disconnected")
  noLeak(h.logs)
})

test("a CoNexus that answers 401 is logged as a rejected token, once per failure run, without the token", async () => {
  const server = http.createServer((_q, res) => (res.writeHead(401), res.end()))
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const port = (server.address() as AddressInfo).port
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: `http://127.0.0.1:${port}/conexus/mcp/proj`, token: SECRET, wakeUnattached: false })
  await until(() => h.logs.filter((l) => l.message === "delivery stream rejected").length >= 2)
  await until(() => h.logs.some((l) => l.message === "status post failed"))
  await sleep(120) // several heartbeats (40 ms) while CoNexus keeps answering 401
  const rejected = h.logs.find((l) => l.message === "delivery stream rejected")!
  assert.equal(rejected.level, "warn")
  assert.equal(rejected.fields.httpStatus, 401)
  assert.match(String(rejected.fields.hint), /rejected the token/)
  assert.equal(h.logs.filter((l) => l.message === "status post failed").length, 1, "repeated status failures are one line, not one per heartbeat")
  assert.equal(h.logs.find((l) => l.message === "status post failed")?.fields.httpStatus, 401)
  await h.m.stop()
  await h.fc.close()
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
  noLeak(h.logs)
})

test("a refused connection logs the error code and the retry delay", async () => {
  const closed = http.createServer()
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r))
  const port = (closed.address() as AddressInfo).port
  await new Promise((r) => closed.close(r)) // nothing listens on this port now
  const h = await harness()
  await h.m.start()
  await h.m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: `http://127.0.0.1:${port}/conexus/mcp/proj`, token: SECRET, wakeUnattached: false })
  await until(() => h.logs.some((l) => l.message === "delivery stream failed"))
  const failed = h.logs.find((l) => l.message === "delivery stream failed")!
  assert.equal(failed.level, "warn")
  assert.equal(failed.fields.error, "ECONNREFUSED")
  assert.equal(typeof failed.fields.retryInMs, "number")
  const post = h.logs.find((l) => l.message === "status post failed")!
  assert.equal(post.fields.reason, "CoNexus is unreachable")
  await h.m.stop()
  await h.fc.close()
  noLeak(h.logs)
})

test("a token inside an error that OpenCode reports is replaced before it reaches the log", async () => {
  const h = await harness()
  const lines: LogLine[] = []
  const m = new Manager(
    {
      load: async () => emptyStore(),
      save: async () => {},
      existing: async (ids) => new Set(ids),
      deliver: async () => Promise.reject(new Error(`rejected by the host (Bearer ${SECRET})`)),
      log: (level, message, fields) => void lines.push({ level, message, fields }),
    },
    { heartbeatMs: 1000, attachedTtlMs: 100, minDelayMs: 5, maxDelayMs: 20 },
  )
  await m.start()
  await m.connect({ dir: D, sessionID: "S1", scope: "directory", mcpUrl: h.fc.mcpUrl, token: SECRET, wakeUnattached: true })
  await until(() => h.fc.streams.length === 1)
  h.fc.push(SECRET, frame(BODY))
  await until(() => lines.some((l) => l.message === "delivery to the session failed"))
  await m.stop()
  await h.m.stop()
  await h.fc.close()
  assert.match(String(lines.find((l) => l.message === "delivery to the session failed")?.fields.detail), /Bearer \[redacted\]/)
  noLeak(lines)
})
