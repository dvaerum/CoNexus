// Claim and scope state for the CoNexus OpenCode plugin (ADR-0032 §1).
// Pure and immutable: every operation returns a new Store, so the storage
// layer can persist it and the tests need no OpenCode.

export type Config = {
  endpoint: string
  token: string
  wakeUnattached: boolean
  agentName?: string
}

/** Directory scope: CONFIG survives everything but Disconnect; `claim` is the owning session. */
export type DirRecord = { config: Config; claim?: string }
/** Session scope: the session has its own agent and token. */
export type SessionRecord = { config: Config }

export type Store = {
  dirs: Record<string, DirRecord>
  sessions: Record<string, SessionRecord>
}

export type View = "free" | "owner" | "other" | "unclaimed" | "session"

export const emptyStore = (): Store => ({ dirs: {}, sessions: {} })

const clone = (s: Store): Store => structuredClone(s)

/** What a session is, relative to a directory. A session-scope connection wins over the directory view. */
export function viewOf(s: Store, dir: string, sessionID: string): View {
  if (s.sessions[sessionID]) return "session"
  const d = s.dirs[dir]
  if (!d) return "free"
  if (d.claim === undefined) return "unclaimed"
  return d.claim === sessionID ? "owner" : "other"
}

/** May this session call CoNexus tools? Only the owner, or a session-scope session. */
export function canUseTools(s: Store, dir: string, sessionID: string): boolean {
  const v = viewOf(s, dir, sessionID)
  return v === "owner" || v === "session"
}

export function connectDirectory(s: Store, dir: string, sessionID: string, config: Config): Store {
  const n = clone(s)
  n.dirs[dir] = { config, claim: sessionID }
  return n
}

export function connectSession(s: Store, sessionID: string, config: Config): Store {
  const n = clone(s)
  n.sessions[sessionID] = { config }
  return n
}

/** Disconnect: a session-scope session drops its own connection; otherwise the directory config and claim go. */
export function disconnect(s: Store, dir: string, sessionID: string): Store {
  const n = clone(s)
  if (n.sessions[sessionID]) {
    delete n.sessions[sessionID]
    return n
  }
  delete n.dirs[dir]
  return n
}

/** Move the claim to `sessionID`. A no-op when the folder has no config. */
export function takeOver(s: Store, dir: string, sessionID: string): Store {
  if (!s.dirs[dir]) return s
  const n = clone(s)
  n.dirs[dir]!.claim = sessionID
  return n
}

/** Claim an UNCLAIMED folder. Never steals a held claim (that is takeOver). */
export function claimFree(s: Store, dir: string, sessionID: string): Store {
  const d = s.dirs[dir]
  if (!d || d.claim !== undefined) return s
  const n = clone(s)
  n.dirs[dir]!.claim = sessionID
  return n
}

/** A session was deleted or archived: release its claim (config stays) and drop its session-scope connection. */
export function onSessionRemoved(s: Store, sessionID: string): Store {
  const holdsClaim = Object.values(s.dirs).some((d) => d.claim === sessionID)
  if (!holdsClaim && !s.sessions[sessionID]) return s
  const n = clone(s)
  for (const d of Object.values(n.dirs)) if (d.claim === sessionID) delete d.claim
  delete n.sessions[sessionID]
  return n
}

/** After a restart: drop every claim and session connection whose session no longer exists. */
export function reconcile(s: Store, existing: ReadonlySet<string>): Store {
  let n = s
  const ids = new Set<string>([
    ...Object.values(s.dirs).flatMap((d) => (d.claim ? [d.claim] : [])),
    ...Object.keys(s.sessions),
  ])
  for (const id of ids) if (!existing.has(id)) n = onSessionRemoved(n, id)
  return n
}

export type TokenHolder =
  | { kind: "directory"; dir: string; owner: string | undefined }
  | { kind: "session"; sessionID: string }

/** Who already holds this token (a directory config, claimed or not, or a session)? CoNexus allows one live holder. */
export function tokenHolder(s: Store, token: string): TokenHolder | undefined {
  for (const [dir, d] of Object.entries(s.dirs)) {
    if (d.config.token === token) return { kind: "directory", dir, owner: d.claim }
  }
  for (const [sessionID, r] of Object.entries(s.sessions)) {
    if (r.config.token === token) return { kind: "session", sessionID }
  }
  return undefined
}
