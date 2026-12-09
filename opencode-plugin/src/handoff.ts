// "Did a TUI take this request?" handshake (ADR-0032 §3). The server command emits an RPC event to
// the TUI parts and waits briefly; only if no TUI says it handled the request does the server
// fall back to telling the user to connect from the TUI (web and desktop).

export class Handoff {
  private waiting = new Map<string, Set<(handled: boolean) => void>>()

  /** Resolves true when `handled(sessionID)` is called within `ms`, false on timeout. */
  expect(sessionID: string, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const set = this.waiting.get(sessionID) ?? new Set()
      this.waiting.set(sessionID, set)
      const done = (handled: boolean) => {
        clearTimeout(timer)
        set.delete(done)
        if (set.size === 0) this.waiting.delete(sessionID)
        resolve(handled)
      }
      const timer = setTimeout(() => done(false), ms)
      set.add(done)
    })
  }

  handled(sessionID: string): void {
    for (const done of [...(this.waiting.get(sessionID) ?? [])]) done(true)
  }
}
