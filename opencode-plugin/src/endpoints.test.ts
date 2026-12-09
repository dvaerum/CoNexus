import { test } from "node:test"
import assert from "node:assert/strict"
import { deriveEndpoints } from "./endpoints.ts"

test("derives the delivery API base from the project's MCP URL", () => {
  assert.deepEqual(deriveEndpoints("http://localhost:5454/conexus/mcp/myproj"), {
    ok: true,
    mcp: "http://localhost:5454/conexus/mcp/myproj",
    api: "http://localhost:5454/conexus/api/myproj",
  })
})

test("a trailing slash and surrounding whitespace are tolerated", () => {
  const r = deriveEndpoints("  https://h.example/conexus/mcp/p/  ")
  assert.deepEqual(r, { ok: true, mcp: "https://h.example/conexus/mcp/p", api: "https://h.example/conexus/api/p" })
})

test("works without a mount prefix", () => {
  assert.deepEqual(deriveEndpoints("https://h.example/mcp/p"), {
    ok: true,
    mcp: "https://h.example/mcp/p",
    api: "https://h.example/api/p",
  })
})

test("keeps an encoded project name encoded", () => {
  const r = deriveEndpoints("https://h.example/conexus/mcp/my%20proj")
  assert.equal(r.ok && r.api, "https://h.example/conexus/api/my%20proj")
})

test("only the last /mcp/ segment is rewritten", () => {
  const r = deriveEndpoints("https://h.example/mcp/conexus/mcp/p")
  assert.equal(r.ok && r.api, "https://h.example/mcp/conexus/api/p")
})

test("rejects anything that is not an http(s) URL", () => {
  for (const bad of ["", "   ", "not a url", "ftp://h/mcp/p", "localhost:5454/mcp/p"]) {
    const r = deriveEndpoints(bad)
    assert.equal(r.ok, false, bad)
    assert.match(r.ok ? "" : r.error, /URL/i, bad)
  }
})

test("rejects a URL that is not a project MCP URL", () => {
  for (const bad of ["https://h.example/", "https://h.example/api/p", "https://h.example/mcp/", "https://h.example/mcp"]) {
    const r = deriveEndpoints(bad)
    assert.equal(r.ok, false, bad)
    assert.match(r.ok ? "" : r.error, /\/mcp\/<project>/, bad)
  }
})

test("drops a query string or fragment from the derived URLs", () => {
  const r = deriveEndpoints("https://h.example/conexus/mcp/p?x=1#frag")
  assert.deepEqual(r, { ok: true, mcp: "https://h.example/conexus/mcp/p", api: "https://h.example/conexus/api/p" })
})
