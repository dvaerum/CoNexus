// Connection runtime (ADR-0032 §1, §4). Owns one delivery stream per claimed
// connection, reports status, applies the plugin-side drop rule and releases
// connections when sessions go away. All OpenCode access goes through `Ports`,
// so this is tested against a real fake CoNexus server with no OpenCode.
import { deriveEndpoints } from "./endpoints.ts"
import { createLogger, errorCode, redacting, type Logger, type Sink } from "./log.ts"
import { acceptFrame, connectStream, postStatus, type StreamState } from "./delivery.ts"
import {
  canUseTools,
  claimFree,
  connectDirectory,
  connectSession,
  disconnect as stateDisconnect,
  emptyStore,
  onSessionRemoved as stateSessionRemoved,
  reconcile,
  takeOver as stateTakeOver,
  tokenHolder,
  viewOf,
  type Config,
  type Store,
  type View,
} from "./state.ts"

export type Ports = {
  load(): Promise<Store | undefined>
  save(store: Store): Promise<void>
  /** Which of these sessions still exist (for reconcile after a restart); asked per id, never a paged list. */
  existing(ids: ReadonlySet<string>): Promise<ReadonlySet<string>>
  /** Put frame text into a session (steer if it is running). */
  deliver(sessionID: string, text: string): Promise<void>
  /** Where log lines go. The manager redacts every token it holds before a line reaches it. */
  log: Sink
}

export type Options = {
  /** How often status is re-posted; the server expires `attached` after its own TTL (45 s). */
  heartbeatMs: number
  /** How long a TUI heartbeat keeps a session "attached". */
  attachedTtlMs: number
  minDelayMs?: number
  maxDelayMs?: number
  /** Silence on an open stream for this long counts as a stall (delivery.ts has the default). */
  stallMs?: number
}

export type Result = { ok: true } | { ok: false; error: string }
export type ConnectInput = {
  dir: string
  sessionID: string
  scope: "directory" | "session"
  mcpUrl: string
  token: string
  wakeUnattached: boolean
}

type Conn = {
  key: string
  api: string
  token: string
  wake: boolean
  target: string
  abort: AbortController
  working: boolean
  attachedAt: number
  health: StreamState
  /** Whether the last status POST reached CoNexus, so a run of failures is logged once and the recovery once. */
  postOk: boolean
  log: Logger
  timer: ReturnType<typeof setInterval>
  stream: Promise<void>
}

const fail = (error: string): Result => ({ ok: false, error })
const HELD_TOKEN =
  "This token is already held by another connection. CoNexus allows one live holder per token; use a different agent's token or disconnect the other connection first."

export class Manager {
  private store: Store = emptyStore()
  private conns = new Map<string, Conn>()

  private ports: Ports
  private opts: Options
  private log: Logger

  constructor(ports: Ports, opts: Options) {
    this.ports = ports
    this.opts = opts
    this.log = createLogger(redacting(ports.log, () => this.secrets()))
  }

  /** Every token the manager holds or held a moment ago: they must not appear in any log line. */
  private secrets(): string[] {
    const tokens = [...this.conns.values()].map((c) => c.token)
    for (const d of Object.values(this.store.dirs)) tokens.push(d.config.token)
    for (const r of Object.values(this.store.sessions)) tokens.push(r.config.token)
    return tokens
  }

  async start(): Promise<void> {
    const loaded = (await this.ports.load()) ?? emptyStore()
    const referenced = new Set<string>([
      ...Object.values(loaded.dirs).flatMap((d) => (d.claim ? [d.claim] : [])),
      ...Object.keys(loaded.sessions),
    ])
    const live = referenced.size > 0 ? await this.ports.existing(referenced) : new Set<string>()
    this.store = reconcile(loaded, live)
    if (JSON.stringify(this.store) !== JSON.stringify(loaded)) {
      this.log.info("dropped stored connections whose session no longer exists")
      await this.ports.save(this.store)
    }
    await this.sync()
  }

  async stop(): Promise<void> {
    // Plugin unload: close streams but do not post `dead`, the session is not ending (ADR-0021).
    for (const c of this.conns.values()) this.halt(c)
    await Promise.all([...this.conns.values()].map((c) => c.stream))
    this.conns.clear()
  }

  snapshot(): Store {
    return this.store
  }
  /** The session-scope connection a proxy tool call from this session uses (the folder owner uses the native server). */
  sessionConfig(sessionID: string): { endpoint: string; token: string } | undefined {
    const c = this.store.sessions[sessionID]?.config
    return c ? { endpoint: c.endpoint, token: c.token } : undefined
  }
  /** Any session-scope connection, to list the server's tools with (every agent sees the same tools). */
  anySessionConfig(): { endpoint: string; token: string } | undefined {
    const first = Object.values(this.store.sessions)[0]?.config
    return first ? { endpoint: first.endpoint, token: first.token } : undefined
  }
  viewOf(dir: string, sessionID: string): View {
    return viewOf(this.store, dir, sessionID)
  }
  canUseTools(dir: string, sessionID: string): boolean {
    return canUseTools(this.store, dir, sessionID)
  }

  /** Health of the delivery stream of the connection this session sees; undefined when it has none. */
  streamState(dir: string, sessionID: string): StreamState | undefined {
    return this.connOf(dir, sessionID)?.health
  }

  async connect(i: ConnectInput): Promise<Result> {
    const token = i.token.trim()
    if (!token) return fail("A token is required.")
    const ep = deriveEndpoints(i.mcpUrl)
    if (!ep.ok) return fail(ep.error)
    const holder = tokenHolder(this.store, token)
    const isSelf =
      holder !== undefined &&
      ((i.scope === "directory" && holder.kind === "directory" && holder.dir === i.dir) ||
        (i.scope === "session" && holder.kind === "session" && holder.sessionID === i.sessionID))
    if (holder && !isSelf) {
      this.log.warn("refused a connection: the token is already held", { scope: i.scope, dir: i.dir, sessionID: i.sessionID })
      return fail(HELD_TOKEN)
    }
    const config: Config = { endpoint: ep.mcp, token, wakeUnattached: i.wakeUnattached }
    this.store =
      i.scope === "directory" ? connectDirectory(this.store, i.dir, i.sessionID, config) : connectSession(this.store, i.sessionID, config)
    this.log.info("connected", { scope: i.scope, dir: i.dir, sessionID: i.sessionID, endpoint: ep.mcp, wakeUnattached: i.wakeUnattached })
    await this.persist()
    return { ok: true }
  }

  /**
   * Change the URL, the token or `wakeUnattached` of the connection this session sees (its own
   * session-scope connection, or the folder's directory connection) without re-sending the other
   * secrets. Fields left out keep their value.
   */
  async update(i: { dir: string; sessionID: string; mcpUrl?: string; token?: string; wakeUnattached?: boolean }): Promise<Result> {
    const view = viewOf(this.store, i.dir, i.sessionID)
    const cur =
      view === "session" ? this.store.sessions[i.sessionID]?.config : view === "owner" ? this.store.dirs[i.dir]?.config : undefined
    if (!cur) return fail("This session has no CoNexus connection to change.")
    const token = (i.token ?? cur.token).trim()
    if (!token) return fail("A token is required.")
    const ep = deriveEndpoints(i.mcpUrl ?? cur.endpoint)
    if (!ep.ok) return fail(ep.error)
    const holder = tokenHolder(this.store, token)
    const isSelf =
      holder !== undefined &&
      ((view === "owner" && holder.kind === "directory" && holder.dir === i.dir) ||
        (view === "session" && holder.kind === "session" && holder.sessionID === i.sessionID))
    if (holder && !isSelf) {
      this.log.warn("refused a change: the token is already held", { view, dir: i.dir, sessionID: i.sessionID })
      return fail(HELD_TOKEN)
    }
    const config: Config = { endpoint: ep.mcp, token, wakeUnattached: i.wakeUnattached ?? cur.wakeUnattached }
    this.store =
      view === "session"
        ? connectSession(this.store, i.sessionID, config)
        : connectDirectory(this.store, i.dir, this.store.dirs[i.dir]!.claim!, config)
    this.log.info("connection changed", {
      view,
      dir: i.dir,
      sessionID: i.sessionID,
      endpoint: ep.mcp,
      wakeUnattached: config.wakeUnattached,
      rotated: config.token !== cur.token,
    })
    await this.persist()
    return { ok: true }
  }

  /** Post the status now and report what CoNexus answered, for the "Test connection" menu item. */
  async test(i: { dir: string; sessionID: string }): Promise<{ ok: boolean; detail: string }> {
    const c = this.connOf(i.dir, i.sessionID)
    if (!c) return { ok: false, detail: "This session is not connected to CoNexus." }
    const r = await postStatus({
      endpoint: c.api,
      token: c.token,
      status: c.working ? "working" : "idle",
      wakeUnattached: c.wake,
      attached: this.isAttached(c),
    })
    this.log.info("tested the connection", { connection: c.key, ok: r.ok, httpStatus: r.httpStatus })
    if (r.ok) return { ok: true, detail: `CoNexus answered HTTP ${r.httpStatus}.` }
    if (r.httpStatus === 401 || r.httpStatus === 403) return { ok: false, detail: `CoNexus rejected the token (HTTP ${r.httpStatus}).` }
    if (r.httpStatus === 0) return { ok: false, detail: "CoNexus is unreachable at that URL." }
    return { ok: false, detail: `CoNexus answered HTTP ${r.httpStatus}.` }
  }

  async disconnect(i: { dir: string; sessionID: string }): Promise<Result> {
    this.store = stateDisconnect(this.store, i.dir, i.sessionID)
    this.log.info("disconnected", { dir: i.dir, sessionID: i.sessionID })
    await this.persist()
    return { ok: true }
  }

  async takeOver(i: { dir: string; sessionID: string }): Promise<Result> {
    if (!this.store.dirs[i.dir]) return fail("This folder is not connected.")
    this.store = stateTakeOver(this.store, i.dir, i.sessionID)
    this.log.info("took over the folder", { dir: i.dir, sessionID: i.sessionID })
    await this.persist()
    return { ok: true }
  }

  async claim(i: { dir: string; sessionID: string }): Promise<Result> {
    const d = this.store.dirs[i.dir]
    if (!d) return fail("This folder is not connected.")
    if (d.claim !== undefined) return fail("This folder is held by another session; take over instead.")
    this.store = claimFree(this.store, i.dir, i.sessionID)
    this.log.info("claimed the folder", { dir: i.dir, sessionID: i.sessionID })
    await this.persist()
    return { ok: true }
  }

  async onSessionRemoved(sessionID: string): Promise<void> {
    const next = stateSessionRemoved(this.store, sessionID)
    if (next === this.store) return
    this.store = next
    this.log.info("released the connection of a removed session", { sessionID })
    await this.persist()
  }

  /** Called from session execution events. */
  setWorking(sessionID: string, working: boolean): void {
    for (const c of this.conns.values()) {
      if (c.target !== sessionID || c.working === working) continue
      c.working = working
      void this.post(c)
    }
  }

  /** Called from the TUI heartbeat; only the connection's target session counts. */
  heartbeat(sessionID: string, attached: boolean): void {
    for (const c of this.conns.values()) {
      if (c.target !== sessionID) continue
      const was = this.isAttached(c)
      c.attachedAt = attached ? Date.now() : 0
      if (was !== attached) void this.post(c)
    }
  }

  // ── internals ───────────────────────────────────────────────────────
  private connOf(dir: string, sessionID: string): Conn | undefined {
    const view = viewOf(this.store, dir, sessionID)
    return this.conns.get(view === "session" ? `session:${sessionID}` : view === "owner" ? `dir:${dir}` : "")
  }

  private async persist(): Promise<void> {
    await this.ports.save(this.store)
    await this.sync()
  }

  private desired(): Map<string, { config: Config; target: string }> {
    const out = new Map<string, { config: Config; target: string }>()
    for (const [dir, d] of Object.entries(this.store.dirs)) {
      if (d.claim !== undefined) out.set(`dir:${dir}`, { config: d.config, target: d.claim })
    }
    for (const [id, r] of Object.entries(this.store.sessions)) out.set(`session:${id}`, { config: r.config, target: id })
    return out
  }

  private async sync(): Promise<void> {
    const want = this.desired()
    const stopping: Promise<void>[] = []
    for (const [key, c] of [...this.conns]) {
      const w = want.get(key)
      const api = w ? deriveEndpoints(w.config.endpoint) : undefined
      const sameTarget = w && api?.ok && api.api === c.api && w.config.token === c.token
      if (!w || !sameTarget) {
        this.conns.delete(key)
        c.log.info("delivery connection closed", { reason: w ? "url or token changed" : "disconnected" })
        stopping.push(this.close(c))
      } else {
        c.target = w.target
        c.wake = w.config.wakeUnattached
      }
    }
    await Promise.all(stopping)
    for (const [key, w] of want) {
      if (this.conns.has(key)) continue
      const ep = deriveEndpoints(w.config.endpoint)
      if (!ep.ok) {
        this.log.error("stored endpoint is invalid", { connection: key, reason: ep.error })
        continue
      }
      this.open(key, ep.api, w.config, w.target)
    }
  }

  private open(key: string, api: string, config: Config, target: string): void {
    const abort = new AbortController()
    const log = this.log.with({ connection: key, api })
    const c: Conn = {
      key,
      api,
      token: config.token,
      wake: config.wakeUnattached,
      target,
      abort,
      working: false,
      attachedAt: 0,
      health: "connecting",
      postOk: true,
      log,
      timer: setInterval(() => void this.post(c), this.opts.heartbeatMs),
      stream: Promise.resolve(),
    }
    c.timer.unref?.()
    this.conns.set(key, c)
    log.info("delivery connection opened", { target })
    void this.post(c)
    c.stream = connectStream({
      endpoint: api,
      token: config.token,
      signal: abort.signal,
      minDelayMs: this.opts.minDelayMs,
      maxDelayMs: this.opts.maxDelayMs,
      stallMs: this.opts.stallMs,
      onState: (health) => (c.health = health),
      onOpen: () => void this.post(c),
      log,
      onFrame: (f) => this.onFrame(c, f),
    })
  }

  private onFrame(c: Conn, frame: any): void {
    const text =
      typeof frame?.text === "string" && frame.text.trim() !== ""
        ? frame.text
        : `[conexus delivery] ${String(frame?.reason ?? "update")}: check your CoNexus tools.`
    const state = { attached: this.isAttached(c), wakeUnattached: c.wake, working: c.working }
    if (!acceptFrame(state)) {
      c.log.info("dropped a frame: session is idle, no UI attached and wakeUnattached is off", { target: c.target })
      void this.post(c) // tell CoNexus so it stops sending until a UI attaches
      return
    }
    c.log.debug("delivering a frame", { target: c.target, bytes: text.length, steer: c.working })
    this.ports.deliver(c.target, text).catch((e) => c.log.error("delivery to the session failed", { target: c.target, error: errorCode(e), detail: (e as Error).message }))
  }

  private isAttached(c: Conn): boolean {
    return c.attachedAt > 0 && Date.now() - c.attachedAt < this.opts.attachedTtlMs
  }

  private post(c: Conn, status?: "working" | "idle" | "dormant" | "dead"): Promise<unknown> {
    return postStatus({
      endpoint: c.api,
      token: c.token,
      status: status ?? (c.working ? "working" : "idle"),
      wakeUnattached: c.wake,
      attached: this.isAttached(c),
    }).then((r) => {
      if (r.ok === c.postOk) return
      c.postOk = r.ok
      if (r.ok) c.log.info("status posts reach CoNexus again")
      else
        c.log.warn("status post failed", {
          httpStatus: r.httpStatus || undefined,
          reason: r.httpStatus === 0 ? "CoNexus is unreachable" : r.httpStatus === 401 || r.httpStatus === 403 ? "CoNexus rejected the token" : "unexpected answer",
        })
    })
  }

  private halt(c: Conn): void {
    clearInterval(c.timer)
    c.abort.abort()
  }

  /** End of a connection (disconnect, claim released): tell CoNexus it is dead, then close. */
  private async close(c: Conn): Promise<void> {
    this.halt(c)
    await c.stream
    await this.post(c, "dead")
  }
}
