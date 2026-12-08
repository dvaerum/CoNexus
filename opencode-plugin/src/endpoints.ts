// The user pastes the project's MCP URL (the same URL as in their .mcp.json,
// `<base>/mcp/<project>`); the delivery channel lives at `<base>/api/<project>`
// (ADR-0021), derived here so there is one value to type.

export type Endpoints = { ok: true; mcp: string; api: string } | { ok: false; error: string }

export function deriveEndpoints(input: string): Endpoints {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    return { ok: false, error: "Not a valid URL. Paste the project's MCP URL, e.g. http://localhost:5454/conexus/mcp/<project>." }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "The URL must start with http:// or https://." }
  }
  const path = url.pathname.replace(/\/+$/, "")
  const m = path.match(/^(.*)\/mcp\/([^/]+)$/)
  if (!m) {
    return { ok: false, error: "That is not a project MCP URL; it must end in /mcp/<project>." }
  }
  const [, prefix, project] = m
  const base = `${url.origin}${prefix}`
  return { ok: true, mcp: `${base}/mcp/${project}`, api: `${base}/api/${project}` }
}
