import { test } from "node:test"
import assert from "node:assert/strict"
import { decideToolCall, stripCatalog, NATIVE_PREFIX, PROXY_PREFIX } from "./block.ts"

test("tools that are not CoNexus tools are never blocked, in any view", () => {
  for (const view of ["free", "owner", "other", "unclaimed", "session"] as const) {
    assert.deepEqual(decideToolCall(view, "execute"), { block: false })
    assert.deepEqual(decideToolCall(view, "read"), { block: false })
    assert.deepEqual(decideToolCall(view, "conexus"), { block: false }, "no underscore, not a tool of ours")
  }
})

test("the owner may call the native folder tools", () => {
  assert.deepEqual(decideToolCall("owner", `${NATIVE_PREFIX}wait_for_events`), { block: false })
})

test("an OTHER session is told who holds the folder and what to do", () => {
  const d = decideToolCall("other", `${NATIVE_PREFIX}wait_for_events`)
  assert.equal(d.block, true)
  assert.match(d.block ? d.message : "", /held by another session/)
  assert.match(d.block ? d.message : "", /conexus-connect/)
})

test("FREE and UNCLAIMED sessions are told to connect", () => {
  for (const view of ["free", "unclaimed"] as const) {
    const d = decideToolCall(view, `${NATIVE_PREFIX}view_tasks`)
    assert.equal(d.block, true)
    assert.match(d.block ? d.message : "", /not connected/)
  }
})

test("a session-scope session may call its proxy tools but not the folder's native ones", () => {
  assert.deepEqual(decideToolCall("session", `${PROXY_PREFIX}view_tasks`), { block: false })
  const d = decideToolCall("session", `${NATIVE_PREFIX}view_tasks`)
  assert.equal(d.block, true)
  assert.match(d.block ? d.message : "", /own CoNexus connection/)
})

test("the owner and other sessions may not call proxy tools", () => {
  for (const view of ["owner", "other", "free", "unclaimed"] as const) {
    assert.equal(decideToolCall(view, `${PROXY_PREFIX}view_tasks`).block, true, view)
  }
})

test("the two prefixes cannot match each other's tools", () => {
  assert.equal(`${NATIVE_PREFIX}x`.startsWith(PROXY_PREFIX), false)
  assert.equal(`${PROXY_PREFIX}x`.startsWith(NATIVE_PREFIX), false)
})

const catalog = [
  "## Code Mode tools (call only inside `execute`)",
  "",
  "- automation (5 tools, none shown) // Schedule jobs",
  "- conexus (35 tools, none shown)",
  "- cnx (35 tools, none shown)",
  "- opencode (10 tools, 4 shown)",
].join("\n")

test("stripCatalog keeps the native line for the owner and removes the proxy line", () => {
  const out = stripCatalog(catalog, "owner")
  assert.match(out, /- conexus \(35 tools/)
  assert.doesNotMatch(out, /- cnx \(/)
  assert.match(out, /- automation \(/)
  assert.match(out, /- opencode \(/)
})

test("stripCatalog keeps the proxy line for a session-scope session and removes the native line", () => {
  const out = stripCatalog(catalog, "session")
  assert.match(out, /- cnx \(35 tools/)
  assert.doesNotMatch(out, /- conexus \(/)
})

test("stripCatalog removes both lines for other, free and unclaimed sessions", () => {
  for (const view of ["other", "free", "unclaimed"] as const) {
    const out = stripCatalog(catalog, view)
    assert.doesNotMatch(out, /- conexus \(/, view)
    assert.doesNotMatch(out, /- cnx \(/, view)
  }
})

test("stripCatalog leaves text without our lines byte-for-byte unchanged", () => {
  const plain = "no catalog here\n- something (1 tool)"
  assert.equal(stripCatalog(plain, "other"), plain)
})

test("stripCatalog does not touch a similarly named group", () => {
  const t = "- conexus_extra (2 tools, none shown)\n- conexusfoo (1 tool)"
  assert.equal(stripCatalog(t, "other"), t)
})
