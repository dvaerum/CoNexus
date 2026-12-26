import { test } from "node:test"
import assert from "node:assert/strict"
import { requestAt, sessionDirectory } from "./location.ts"

test("a session's folder is the directory of its own location", () => {
  assert.equal(sessionDirectory({ location: { directory: "/work/b" } }, "/work/a"), "/work/b")
})

test("an unknown session falls back to the TUI's own folder", () => {
  assert.equal(sessionDirectory(undefined, "/work/a"), "/work/a")
})

test("a session without a usable location falls back to the TUI's own folder", () => {
  assert.equal(sessionDirectory({}, "/work/a"), "/work/a")
  assert.equal(sessionDirectory({ location: {} }, "/work/a"), "/work/a")
  assert.equal(sessionDirectory({ location: { directory: "" } }, "/work/a"), "/work/a")
})

test("requestAt addresses the plugin instance of one folder", () => {
  assert.deepEqual(requestAt("/work/b"), { location: { directory: "/work/b" } })
})
