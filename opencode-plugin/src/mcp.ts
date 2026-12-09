// A minimal MCP client over streamable HTTP, enough to list a CoNexus server's tools and call them
// with one session's own token (ADR-0032 §2, session scope). The server may answer a POST with plain
// JSON or with an SSE stream, and may hand out an `mcp-session-id` on initialize.
import { SseParser } from "./delivery.ts"

export type ToolInfo = { name: string; description: string; inputSchema: Record<string, unknown> }
const PROTOCOL_VERSION = "2025-06-18"
const EMPTY_SCHEMA = { type: "object", properties: {} }

export function textOf(result: any): string {
  const parts: any[] = Array.isArray(result?.content) ? result.content : []
  return parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n")
}

export class McpClient {
  private url: string
  private token: string
  private sessionId: string | undefined
  private ready: Promise<void> | undefined
  private nextId = 1

  constructor(o: { url: string; token: string }) {
    this.url = o.url
    this.token = o.token
  }

  async listTools(): Promise<ToolInfo[]> {
    const r = await this.request("tools/list", {})
    return (r?.tools ?? []).map((t: any) => ({
      name: String(t.name),
      description: String(t.description ?? ""),
      inputSchema: t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : EMPTY_SCHEMA,
    }))
  }

  async callTool(name: string, args: unknown): Promise<string> {
    const r = await this.request("tools/call", { name, arguments: args ?? {} })
    const text = textOf(r)
    if (r?.isError) throw new Error(text || `${name} failed`)
    return text
  }

  private async init(): Promise<void> {
    await this.post("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "opencode-conexus", version: "0.1.0" },
    })
    await this.post("notifications/initialized", undefined, true)
  }

  private async request(method: string, params: unknown): Promise<any> {
    this.ready ??= this.init().catch((e) => {
      this.ready = undefined // a failed handshake is retried by the next call
      throw e
    })
    await this.ready
    return this.post(method, params)
  }

  private async post(method: string, params: unknown, notification = false): Promise<any> {
    const body: Record<string, unknown> = { jsonrpc: "2.0", method }
    if (params !== undefined) body.params = params
    if (!notification) body.id = this.nextId++
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    }
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId
    const res = await fetch(this.url, { method: "POST", headers, body: JSON.stringify(body) })
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined)
      throw new Error(`CoNexus MCP answered HTTP ${res.status} to ${method}`)
    }
    const sid = res.headers.get("mcp-session-id")
    if (sid) this.sessionId = sid
    if (notification) {
      await res.arrayBuffer().catch(() => undefined)
      return undefined
    }
    const raw = await res.text()
    const payload = (res.headers.get("content-type") ?? "").includes("text/event-stream")
      ? JSON.parse(new SseParser().push(raw.endsWith("\n\n") ? raw : `${raw}\n\n`).at(-1) ?? "null")
      : JSON.parse(raw)
    if (payload?.error) throw new Error(`CoNexus MCP error: ${payload.error.message ?? JSON.stringify(payload.error)}`)
    return payload?.result
  }
}
