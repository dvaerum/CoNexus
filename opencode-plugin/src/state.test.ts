import { test } from "node:test"
import assert from "node:assert/strict"
import {
  emptyStore,
  viewOf,
  connectDirectory,
  connectSession,
  disconnect,
  takeOver,
  claimFree,
  onSessionRemoved,
  reconcile,
  tokenHolder,
  canUseTools,
  type Config,
} from "./state.ts"

const cfg = (token: string, wake = false): Config => ({ endpoint: "https://c.example/p", token, wakeUnattached: wake })
const D = "/work/foo"

test("a folder with no config is FREE for every session", () => {
  const s = emptyStore()
  assert.equal(viewOf(s, D, "S1"), "free")
  assert.equal(canUseTools(s, D, "S1"), false)
})

test("connecting in directory scope makes the connecting session OWNER and others OTHER", () => {
  const s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  assert.equal(viewOf(s, D, "S1"), "owner")
  assert.equal(viewOf(s, D, "S2"), "other")
  assert.equal(canUseTools(s, D, "S1"), true)
  assert.equal(canUseTools(s, D, "S2"), false)
})

test("directories are independent", () => {
  const s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  assert.equal(viewOf(s, "/work/bar", "S1"), "free")
})

test("take over moves the claim and keeps the config", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = takeOver(s, D, "S2")
  assert.equal(viewOf(s, D, "S2"), "owner")
  assert.equal(viewOf(s, D, "S1"), "other")
  assert.equal(s.dirs[D]!.config.token, "t1")
})

test("take over in a folder without a claim is a no-op for FREE folders", () => {
  const s = takeOver(emptyStore(), D, "S2")
  assert.equal(viewOf(s, D, "S2"), "free")
})

test("owner removed: claim drops, config stays, folder is UNCLAIMED", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = onSessionRemoved(s, "S1")
  assert.equal(s.dirs[D]!.claim, undefined)
  assert.equal(viewOf(s, D, "S1"), "unclaimed")
  assert.equal(viewOf(s, D, "S2"), "unclaimed")
  assert.equal(canUseTools(s, D, "S2"), false)
})

test("removing a non-owner session changes nothing", () => {
  const s0 = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  assert.deepEqual(onSessionRemoved(s0, "S2"), s0)
})

test("claiming an UNCLAIMED folder makes the claimant OWNER", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = onSessionRemoved(s, "S1")
  s = claimFree(s, D, "S3")
  assert.equal(viewOf(s, D, "S3"), "owner")
})

test("claimFree does not steal a held claim", () => {
  const s0 = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  assert.deepEqual(claimFree(s0, D, "S2"), s0)
})

test("disconnect deletes config and claim", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = disconnect(s, D, "S1")
  assert.equal(viewOf(s, D, "S1"), "free")
  assert.equal(s.dirs[D], undefined)
})

test("session scope: own agent and token, tools usable only in that session", () => {
  const s = connectSession(emptyStore(), "S9", cfg("t9"))
  assert.equal(viewOf(s, D, "S9"), "session")
  assert.equal(canUseTools(s, D, "S9"), true)
  assert.equal(canUseTools(s, D, "S8"), false)
})

test("a session can hold a session-scope connection next to an OTHER directory claim", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = connectSession(s, "S2", cfg("t2"))
  assert.equal(viewOf(s, D, "S2"), "session")
  assert.equal(viewOf(s, D, "S1"), "owner")
  assert.equal(canUseTools(s, D, "S2"), true)
})

test("disconnecting a session-scope connection removes only that one", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = connectSession(s, "S2", cfg("t2"))
  s = disconnect(s, D, "S2")
  assert.equal(viewOf(s, D, "S2"), "other")
  assert.equal(viewOf(s, D, "S1"), "owner")
})

test("a removed session-scope session loses its connection", () => {
  let s = connectSession(emptyStore(), "S9", cfg("t9"))
  s = onSessionRemoved(s, "S9")
  assert.equal(s.sessions["S9"], undefined)
})

test("tokenHolder finds who holds a token, directory or session", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = connectSession(s, "S2", cfg("t2"))
  assert.deepEqual(tokenHolder(s, "t1"), { kind: "directory", dir: D, owner: "S1" })
  assert.deepEqual(tokenHolder(s, "t2"), { kind: "session", sessionID: "S2" })
  assert.equal(tokenHolder(s, "nope"), undefined)
})

test("tokenHolder reports an UNCLAIMED directory config too", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = onSessionRemoved(s, "S1")
  assert.deepEqual(tokenHolder(s, "t1"), { kind: "directory", dir: D, owner: undefined })
})

test("reconcile drops claims and session connections whose session no longer exists", () => {
  let s = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  s = connectSession(s, "S2", cfg("t2"))
  s = reconcile(s, new Set(["S2"]))
  assert.equal(s.dirs[D]!.claim, undefined)
  assert.ok(s.sessions["S2"])
  s = reconcile(s, new Set())
  assert.equal(s.sessions["S2"], undefined)
})

test("operations never mutate their input", () => {
  const s0 = connectDirectory(emptyStore(), D, "S1", cfg("t1"))
  const frozen = JSON.stringify(s0)
  takeOver(s0, D, "S2")
  disconnect(s0, D, "S1")
  onSessionRemoved(s0, "S1")
  assert.equal(JSON.stringify(s0), frozen)
})
