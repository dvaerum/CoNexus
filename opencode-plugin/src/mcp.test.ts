import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { McpClient, textOf } from "./mcp.ts"

type Opts = { sse?: boolean; requireSession?: boolean; status?: number; rpcError?: boolean; isError?: boolean }
async function withMcp(opts: Opts, fn: (url: string, seen: Array<{ method: string; auth?: string; sid?: string }>) => Promise<void>) {
  const seen: Array<{ method: string; auth?: string; sid?: string }> = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const m = JSON.parse(body || "{}")
      seen.push({ method: m.method, auth: req.headers.authorization, sid: req.headers["mcp-session-id"] as string | undefined })
      if (opts.status) {
        res.writeHead(opts.status)
        return res.end()
      }
      if (m.id === undefined) {
        res.writeHead(202)
        return res.end()
      }
      if (opts.requireSession && m.method !== "initialize" && req.headers["mcp-session-id"] !== "sess-1") {
        res.writeHead(400)
        return res.end("missing session")
      }
      let result: unknown = {}
      if (m.method === "initialize") result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } }
      if (m.method === "tools/list")
        result = { tools: [{ name: "view_tasks", description: "List tasks", inputSchema: { type: "object", properties: { q: { type: "string" } } } }, { name: "wait_for_events", description: "Wait" }] }
      if (m.method === "tools/call")
        result = { content: [{ type: "text", text: `ran ${m.params.name} ${JSON.stringify(m.params.arguments)}` }, { type: "text", text: "second" }], isError: opts.isError ?? false }
      const payload = opts.rpcError ? { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "boom" } } : { jsonrpc: "2.0", id: m.id, result }
      const headers: Record<string, string> = { "content-type": opts.sse ? "text/event-stream" : "application/json" }
      if (m.method === "initialize") headers["mcp-session-id"] = "sess-1"
      res.writeHead(200, headers)
      res.end(opts.sse ? `event: message\ndata: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload))
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/conexus/mcp/p`, seen)
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}

test("listTools returns each tool's name, description and input schema (JSON responses)", async () => {
  await withMcp({}, async (url) => {
    const tools = await new McpClient({ url, token: "t" }).listTools()
    assert.deepEqual(tools.map((t) => t.name), ["view_tasks", "wait_for_events"])
    assert.equal(tools[0]!.description, "List tasks")
    assert.deepEqual(tools[0]!.inputSchema, { type: "object", properties: { q: { type: "string" } } })
  })
})

test("a tool without a schema gets an empty object schema", async () => {
  await withMcp({}, async (url) => {
    const tools = await new McpClient({ url, token: "t" }).listTools()
    assert.deepEqual(tools[1]!.inputSchema, { type: "object", properties: {} })
  })
})

test("works with SSE-framed responses too", async () => {
  await withMcp({ sse: true }, async (url) => {
    const tools = await new McpClient({ url, token: "t" }).listTools()
    assert.equal(tools.length, 2)
  })
})

test("every request carries the bearer token, and the session id once the server hands one out", async () => {
  await withMcp({ requireSession: true }, async (url, seen) => {
    const c = new McpClient({ url, token: "tok-9" })
    await c.listTools()
    assert.equal(seen.every((s) => s.auth === "Bearer tok-9"), true)
    assert.deepEqual(seen.map((s) => s.method), ["initialize", "notifications/initialized", "tools/list"])
    assert.equal(seen[2]!.sid, "sess-1")
  })
})

test("callTool joins the text content", async () => {
  await withMcp({}, async (url) => {
    const out = await new McpClient({ url, token: "t" }).callTool("view_tasks", { q: "x" })
    assert.equal(out, 'ran view_tasks {"q":"x"}\nsecond')
  })
})

test("callTool throws the text when the tool reports isError", async () => {
  await withMcp({ isError: true }, async (url) => {
    await assert.rejects(new McpClient({ url, token: "t" }).callTool("view_tasks", {}), /ran view_tasks/)
  })
})

test("a JSON-RPC error becomes a rejection with its message", async () => {
  await withMcp({ rpcError: true }, async (url) => {
    await assert.rejects(new McpClient({ url, token: "t" }).listTools(), /boom/)
  })
})

test("an HTTP error becomes a rejection naming the status (a rejected token)", async () => {
  await withMcp({ status: 401 }, async (url) => {
    await assert.rejects(new McpClient({ url, token: "bad" }).listTools(), /401/)
  })
})

test("initialisation happens once across several calls", async () => {
  await withMcp({}, async (url, seen) => {
    const c = new McpClient({ url, token: "t" })
    await c.listTools()
    await c.callTool("view_tasks", {})
    assert.equal(seen.filter((s) => s.method === "initialize").length, 1)
  })
})

test("textOf joins only the text parts and tolerates odd content", () => {
  assert.equal(textOf({ content: [{ type: "text", text: "a" }, { type: "image", data: "x" }, { type: "text", text: "b" }] }), "a\nb")
  assert.equal(textOf({}), "")
  assert.equal(textOf(undefined), "")
})
