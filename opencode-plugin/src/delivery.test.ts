import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { SseParser, connectStream, postStatus, acceptFrame } from "./delivery.ts"

// ── SSE parser ────────────────────────────────────────────────────────
test("parser: one event in one chunk", () => {
  const p = new SseParser()
  assert.deepEqual(p.push('data: {"a":1}\n\n'), ['{"a":1}'])
})

test("parser: an event split across chunks, even mid-line", () => {
  const p = new SseParser()
  assert.deepEqual(p.push('data: {"a"'), [])
  assert.deepEqual(p.push(':1}\n'), [])
  assert.deepEqual(p.push("\n"), ['{"a":1}'])
})

test("parser: several events in one chunk, CRLF line endings", () => {
  const p = new SseParser()
  assert.deepEqual(p.push("data: one\r\n\r\ndata: two\r\n\r\n"), ["one", "two"])
})

test("parser: comment (keepalive) lines and other fields are ignored", () => {
  const p = new SseParser()
  assert.deepEqual(p.push(": ping\n\nevent: delivery\nid: 7\ndata: x\n\n"), ["x"])
})

test("parser: multi-line data is joined with a newline", () => {
  const p = new SseParser()
  assert.deepEqual(p.push("data: a\ndata: b\n\n"), ["a\nb"])
})

test("parser: a leading space after the colon is stripped once, no more", () => {
  const p = new SseParser()
  assert.deepEqual(p.push("data:  two spaces\n\n"), [" two spaces"])
  assert.deepEqual(p.push("data:nospace\n\n"), ["nospace"])
})

// ── acceptFrame ───────────────────────────────────────────────────────
test("acceptFrame: attached, wakeUnattached or working sessions take the frame", () => {
  assert.equal(acceptFrame({ attached: true, wakeUnattached: false, working: false }), true)
  assert.equal(acceptFrame({ attached: false, wakeUnattached: true, working: false }), true)
  assert.equal(acceptFrame({ attached: false, wakeUnattached: false, working: true }), true)
})

test("acceptFrame: an idle unattached session with the option off drops the frame", () => {
  assert.equal(acceptFrame({ attached: false, wakeUnattached: false, working: false }), false)
})

// ── real local server helpers ─────────────────────────────────────────
type Seen = { url: string; auth: string | undefined; body?: string; method: string }
async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen[]) => void,
  fn: (base: string, seen: Seen[]) => Promise<void>,
) {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      seen.push({ url: req.url ?? "", auth: req.headers.authorization, body, method: req.method ?? "" })
      handler(req, res, seen)
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/proj`
  try {
    await fn(base, seen)
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}
const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 5))
  }
}

// ── postStatus ────────────────────────────────────────────────────────
test("postStatus sends the bearer token and the status fields", async () => {
  await withServer(
    (_q, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end('{"ok":true}')
    },
    async (base, seen) => {
      const r = await postStatus({ endpoint: base, token: "tok", status: "idle", wakeUnattached: false, attached: true })
      assert.deepEqual(r, { ok: true, httpStatus: 200 })
      assert.equal(seen[0]!.url, "/api/proj/delivery/status")
      assert.equal(seen[0]!.method, "POST")
      assert.equal(seen[0]!.auth, "Bearer tok")
      assert.deepEqual(JSON.parse(seen[0]!.body!), { status: "idle", wake_unattached: false, attached: true })
    },
  )
})

test("postStatus reports a non-2xx answer instead of throwing", async () => {
  await withServer(
    (_q, res) => {
      res.writeHead(422)
      res.end("{}")
    },
    async (base) => {
      const r = await postStatus({ endpoint: base, token: "t", status: "idle", wakeUnattached: false, attached: false })
      assert.deepEqual(r, { ok: false, httpStatus: 422 })
    },
  )
})

test("postStatus reports an unreachable server instead of throwing", async () => {
  const r = await postStatus({ endpoint: "http://127.0.0.1:1/api/p", token: "t", status: "idle", wakeUnattached: false, attached: false })
  assert.equal(r.ok, false)
  assert.equal(r.httpStatus, 0)
})

// ── connectStream ─────────────────────────────────────────────────────
test("connectStream delivers parsed frames and sends the bearer token", async () => {
  await withServer(
    (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(': ping\n\n')
      res.write('data: {"reason":"unread_messages","text":"hello"}\n\n')
      res.write('data: {"reason":"poke_due","text":"again"}\n\n')
    },
    async (base, seen) => {
      const frames: any[] = []
      const ac = new AbortController()
      void connectStream({ endpoint: base, token: "tok", signal: ac.signal, onFrame: (f) => frames.push(f), minDelayMs: 5, maxDelayMs: 20 })
      await until(() => frames.length === 2)
      ac.abort()
      assert.equal(frames[0].text, "hello")
      assert.equal(frames[1].reason, "poke_due")
      assert.equal(seen[0]!.url, "/api/proj/delivery/stream")
      assert.equal(seen[0]!.auth, "Bearer tok")
    },
  )
})

test("connectStream reconnects after the server closes the stream", async () => {
  let connections = 0
  await withServer(
    (_q, res) => {
      connections++
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: {"n":${connections}}\n\n`)
      res.end()
    },
    async (base) => {
      const frames: any[] = []
      const ac = new AbortController()
      void connectStream({ endpoint: base, token: "t", signal: ac.signal, onFrame: (f) => frames.push(f), minDelayMs: 5, maxDelayMs: 20 })
      await until(() => frames.length >= 2)
      ac.abort()
      assert.deepEqual(frames.slice(0, 2).map((f) => f.n), [1, 2])
    },
  )
})

test("connectStream keeps retrying after an error status and reports it", async () => {
  let n = 0
  await withServer(
    (_q, res) => {
      n++
      if (n < 3) {
        res.writeHead(401)
        res.end()
        return
      }
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write('data: {"ok":true}\n\n')
    },
    async (base) => {
      const frames: any[] = []
      const errors: string[] = []
      const ac = new AbortController()
      void connectStream({
        endpoint: base,
        token: "t",
        signal: ac.signal,
        onFrame: (f) => frames.push(f),
        onError: (e) => errors.push(e),
        minDelayMs: 5,
        maxDelayMs: 20,
      })
      await until(() => frames.length === 1)
      ac.abort()
      assert.equal(errors.length >= 2, true)
      assert.match(errors[0]!, /401/)
    },
  )
})

test("connectStream ignores a payload that is not JSON and keeps going", async () => {
  await withServer(
    (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: not json\n\n")
      res.write('data: {"ok":1}\n\n')
    },
    async (base) => {
      const frames: any[] = []
      const errors: string[] = []
      const ac = new AbortController()
      void connectStream({ endpoint: base, token: "t", signal: ac.signal, onFrame: (f) => frames.push(f), onError: (e) => errors.push(e), minDelayMs: 5, maxDelayMs: 20 })
      await until(() => frames.length === 1)
      ac.abort()
      assert.equal(frames[0].ok, 1)
      assert.equal(errors.some((e) => /not json|JSON/i.test(e)), true)
    },
  )
})

test("connectStream stops when the signal aborts and its promise settles", async () => {
  await withServer(
    (_q, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(": ping\n\n")
    },
    async (base) => {
      const ac = new AbortController()
      const p = connectStream({ endpoint: base, token: "t", signal: ac.signal, onFrame: () => {}, minDelayMs: 5, maxDelayMs: 20 })
      await new Promise((r) => setTimeout(r, 50))
      ac.abort()
      await p
    },
  )
})
