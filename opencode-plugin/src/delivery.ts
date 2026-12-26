// Delivery channel client (ADR-0021 / ADR-0032): the SSE stream down, the
// status POST up, and the plugin-side drop rule. Network code only; nothing
// here knows about OpenCode.
import { errorCode, silent, type Logger } from "./log.ts"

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

/** What the stream looks like to the user: `stalled` and `reconnecting` stay until bytes arrive again. */
export type StreamState = "connecting" | "connected" | "stalled" | "reconnecting"

/** CoNexus sends a ping this often on an otherwise quiet stream (ADR-0021). */
export const PING_MS = 15_000
/** Three missed pings: an open stream that delivered no bytes for this long is not working. */
export const STALL_MS = 3 * PING_MS

export type StreamOptions = {
  endpoint: string
  token: string
  signal: AbortSignal
  onFrame: (frame: any) => void
  /** Stream problems and recoveries; never the token or a frame's content. */
  log?: Logger
  onOpen?: () => void
  onState?: (state: StreamState) => void
  stallMs?: number
  minDelayMs?: number
  maxDelayMs?: number
}

const rejectionHint = (status: number) =>
  status === 401 || status === 403
    ? "CoNexus rejected the token"
    : status === 404
      ? "no delivery stream at that URL: check the MCP URL"
      : "unexpected answer from CoNexus or a proxy in front of it"

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true })
  })

/**
 * Hold the delivery stream open until `signal` aborts, reconnecting with
 * exponential backoff (reset after a stream that delivered at least one byte).
 * A dropped stream is not an end of the session (ADR-0021). A stream that is
 * open, or still waiting for its response headers, but delivers no bytes for
 * `stallMs` (not even the pings) is dropped and retried like any other failure.
 */
export async function connectStream(o: StreamOptions): Promise<void> {
  const min = o.minDelayMs ?? 1000
  const max = o.maxDelayMs ?? 30_000
  const stallMs = o.stallMs ?? STALL_MS
  const log = o.log ?? silent
  let delay = min
  let state: StreamState | undefined
  const setState = (next: StreamState) => {
    if (state === next) return
    state = next
    o.onState?.(next)
  }
  setState("connecting")
  while (!o.signal.aborted) {
    const attempt = new AbortController()
    const stop = () => attempt.abort()
    o.signal.addEventListener("abort", stop, { once: true })
    let stalled = false
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const arm = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => ((stalled = true), attempt.abort()), stallMs)
    }
    try {
      arm() // also covers the wait for the response headers: a buffering proxy may hold those back too
      const res = await fetch(`${o.endpoint}/delivery/stream`, {
        headers: { authorization: `Bearer ${o.token}`, accept: "text/event-stream" },
        signal: attempt.signal,
      })
      if (!res.ok || !res.body) {
        log.warn("delivery stream rejected", { httpStatus: res.status, hint: rejectionHint(res.status), retryInMs: delay })
        await res.body?.cancel().catch(() => undefined)
      } else {
        o.onOpen?.()
        const parser = new SseParser()
        const decoder = new TextDecoder()
        let gotBytes = false
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          arm()
          if (!gotBytes) {
            gotBytes = true
            delay = min
            setState("connected")
            log.info("delivery stream connected")
          }
          for (const data of parser.push(decoder.decode(chunk, { stream: true }))) {
            try {
              o.onFrame(JSON.parse(data))
            } catch {
              // Only the size: a JSON parse error quotes the start of the payload, which is a message body.
              log.warn("dropped a frame that is not valid JSON", { bytes: data.length })
            }
          }
        }
        if (!stalled) log.info("delivery stream ended by the server", { retryInMs: delay })
      }
    } catch (e) {
      if (o.signal.aborted) return
      if (stalled) {
        setState("stalled")
        log.warn("delivery stream stalled", {
          silentSeconds: Math.round(stallMs / 1000),
          pingSeconds: PING_MS / 1000,
          retryInMs: delay,
          hint: "most likely a proxy in front of CoNexus buffering the event stream (nginx: proxy_buffering off and X-Accel-Buffering: no)",
        })
      } else {
        log.warn("delivery stream failed", { error: errorCode(e), detail: (e as Error).message, retryInMs: delay })
      }
    } finally {
      clearTimeout(watchdog)
      o.signal.removeEventListener("abort", stop)
    }
    if (o.signal.aborted) return
    if (!stalled) setState("reconnecting")
    await sleep(delay, o.signal)
    delay = Math.min(delay * 2, max)
  }
}
