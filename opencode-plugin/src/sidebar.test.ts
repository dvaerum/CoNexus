import { test } from "node:test"
import assert from "node:assert/strict"
import { sidebarText } from "./sidebar.ts"

test("a connected folder or session shows the wake option", () => {
  assert.equal(sidebarText({ view: "owner", wakeUnattached: true }), "CoNexus\n✓ connected (folder)\n  wake unattached: on")
  assert.equal(sidebarText({ view: "session", wakeUnattached: false }), "CoNexus\n✓ connected (this session)\n  wake unattached: off")
})

test("a healthy stream adds nothing; an old server part that sends no stream field looks the same", () => {
  const plain = sidebarText({ view: "owner", wakeUnattached: false })
  assert.equal(sidebarText({ view: "owner", wakeUnattached: false, stream: "connected" }), plain)
})

test("a stream that is not delivering says so, and a stall names the likely cause", () => {
  assert.match(sidebarText({ view: "owner", wakeUnattached: false, stream: "stalled" }), /stream stalled[\s\S]*proxy[\s\S]*log/)
  assert.match(sidebarText({ view: "session", wakeUnattached: false, stream: "reconnecting" }), /stream: reconnecting/)
  assert.match(sidebarText({ view: "owner", wakeUnattached: false, stream: "connecting" }), /stream: connecting/)
})

test("views without a connection of their own never show a stream line", () => {
  assert.equal(sidebarText({ view: "other", stream: "stalled" }), "CoNexus\n! held by another session\n  tools hidden here")
  assert.equal(sidebarText({ view: "unclaimed" }), "CoNexus\n… folder configured\n  no session holds it")
  assert.equal(sidebarText({ view: "free" }), "CoNexus\n✗ not connected")
})
