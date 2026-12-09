// Delivery channel client (ADR-0021 / ADR-0032): the SSE stream down, the
// status POST up, and the plugin-side drop rule. Network code only; nothing
// here knows about OpenCode.

/** Incremental `text/event-stream` parser: returns the `data` payload of each completed event. */
export class SseParser {
  private buffer = ""
  private data: string[] = []

  push(chunk: string): string[] {
    this.buffer += chunk
    const events: string[] = []
    let nl: number
    while ((nl = this.buffer.search(/\r\n|\n|\r/)) !== -1) {
      const line = this.buffer.slice(0, nl)
      const eol = this.buffer.slice(nl).match(/^\r\n|^\n|^\r/)![0]
      // A lone "\r" at the very end may be the first half of "\r\n": wait for more.
      if (eol === "\r" && nl + 1 === this.buffer.length) break
      this.buffer = this.buffer.slice(nl + eol.length)
      if (line === "") {
        if (this.data.length > 0) events.push(this.data.join("\n"))
        this.data = []
      } else if (line.startsWith(":")) {
        // comment / keepalive
      } else {
        const colon = line.indexOf(":")
        const field = colon === -1 ? line : line.slice(0, colon)
        let value = colon === -1 ? "" : line.slice(colon + 1)
        if (value.startsWith(" ")) value = value.slice(1)
        if (field === "data") this.data.push(value)
      }
    }
    return events
  }
}

export type DeliveryState = { attached: boolean; wakeUnattached: boolean; working: boolean }

/**
 * The plugin may drop a frame (ADR-0032 §4): an idle session with no UI attached
 * and `wakeUnattached` off must not be woken. A working session is steered into.
 */
export function acceptFrame(s: DeliveryState): boolean {
  return s.attached || s.wakeUnattached || s.working
}

export type StatusPost = {
  endpoint: string
  token: string
  status: "working" | "idle" | "dormant" | "dead"
  wakeUnattached: boolean
  attached: boolean
  signal?: AbortSignal
}

/** POST the session status and the unattached-delivery report. Never throws: `httpStatus` 0 = unreachable. */
export async function postStatus(p: StatusPost): Promise<{ ok: boolean; httpStatus: number }> {
  try {
    const res = await fetch(`${p.endpoint}/delivery/status`, {
      method: "POST",
      headers: { authorization: `Bearer ${p.token}`, "content-type": "application/json" },
      body: JSON.stringify({ status: p.status, wake_unattached: p.wakeUnattached, attached: p.attached }),
      signal: p.signal,
    })
    await res.arrayBuffer().catch(() => undefined) // drain; the body is not used
    return { ok: res.ok, httpStatus: res.status }
  } catch {
    // Unreachable server or aborted: reported to the caller as httpStatus 0, which the
    // caller logs and retries on its own schedule; nothing here may take the session down.
    return { ok: false, httpStatus: 0 }
  }
}

export type StreamOptions = {
  endpoint: string
  token: string
  signal: AbortSignal
  onFrame: (frame: any) => void
  onError?: (message: string) => void
  onOpen?: () => void
  minDelayMs?: number
  maxDelayMs?: number
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true })
  })

/**
 * Hold the delivery stream open until `signal` aborts, reconnecting with
 * exponential backoff (reset after a stream that delivered at least one byte).
 * A dropped stream is not an end of the session (ADR-0021).
 */
export async function connectStream(o: StreamOptions): Promise<void> {
  const min = o.minDelayMs ?? 1000
  const max = o.maxDelayMs ?? 30_000
  let delay = min
  while (!o.signal.aborted) {
    try {
      const res = await fetch(`${o.endpoint}/delivery/stream`, {
        headers: { authorization: `Bearer ${o.token}`, accept: "text/event-stream" },
        signal: o.signal,
      })
      if (!res.ok || !res.body) {
        o.onError?.(`delivery stream answered HTTP ${res.status}`)
        await res.body?.cancel().catch(() => undefined)
      } else {
        o.onOpen?.()
        const parser = new SseParser()
        const decoder = new TextDecoder()
        let gotBytes = false
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          if (!gotBytes) {
            gotBytes = true
            delay = min
          }
          for (const data of parser.push(decoder.decode(chunk, { stream: true }))) {
            try {
              o.onFrame(JSON.parse(data))
            } catch (e) {
              o.onError?.(`dropped a frame that is not valid JSON: ${(e as Error).message}`)
            }
          }
        }
      }
    } catch (e) {
      if (o.signal.aborted) return
      o.onError?.(`delivery stream error: ${(e as Error).message}`)
    }
    if (o.signal.aborted) return
    await sleep(delay, o.signal)
    delay = Math.min(delay * 2, max)
  }
}
