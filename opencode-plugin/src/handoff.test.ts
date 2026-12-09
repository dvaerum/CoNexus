import { test } from "node:test"
import assert from "node:assert/strict"
import { Handoff } from "./handoff.ts"

test("resolves true as soon as a TUI says it handled the request", async () => {
  const h = new Handoff()
  const p = h.expect("S1", 500)
  setTimeout(() => h.handled("S1"), 10)
  assert.equal(await p, true)
})

test("resolves false when nobody handles it within the window", async () => {
  const h = new Handoff()
  assert.equal(await h.expect("S1", 30), false)
})

test("a handled() for another session does not satisfy the wait", async () => {
  const h = new Handoff()
  const p = h.expect("S1", 40)
  h.handled("S2")
  assert.equal(await p, false)
})

test("handled() with no pending wait is ignored", () => {
  const h = new Handoff()
  assert.doesNotThrow(() => h.handled("S1"))
})

test("two overlapping waits for the same session both resolve on one handled()", async () => {
  const h = new Handoff()
  const a = h.expect("S1", 500)
  const b = h.expect("S1", 500)
  h.handled("S1")
  assert.deepEqual(await Promise.all([a, b]), [true, true])
})

test("a wait does not keep the process alive after it has been satisfied", async () => {
  const h = new Handoff()
  const p = h.expect("S1", 60_000)
  h.handled("S1")
  assert.equal(await p, true) // would hang the test run for a minute if the timer were left armed
})
