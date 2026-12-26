import { test } from "node:test"
import assert from "node:assert/strict"
import { runConnect, type Api, type Ui, type StateInfo } from "./wizard.ts"

type Step = { kind: "select" | "prompt" | "confirm" | "alert"; title: string; options?: string[]; message?: string }
function script(answers: Array<string | boolean | undefined>) {
  const steps: Step[] = []
  const toasts: Array<{ message: string; variant?: string }> = []
  const q = [...answers]
  const ui: Ui = {
    select: async (o) => (steps.push({ kind: "select", title: o.title, options: o.options.map((x) => x.value) }), q.shift() as string | undefined),
    prompt: async (o) => (steps.push({ kind: "prompt", title: o.title }), q.shift() as string | undefined),
    confirm: async (o) => (steps.push({ kind: "confirm", title: o.title, message: o.message }), q.shift() as boolean | undefined),
    alert: async (o) => void steps.push({ kind: "alert", title: o.title, message: o.message }),
    toast: (o) => void toasts.push(o),
  }
  return { ui, steps, toasts, left: () => q.length }
}
function fakeApi(state: StateInfo) {
  const calls: Array<{ name: string; arg: any }> = []
  const rec = (name: string, result: any) => async (arg: any) => (calls.push({ name, arg }), result)
  const api: Api = {
    state: async () => state,
    connect: rec("connect", { ok: true }),
    update: rec("update", { ok: true }),
    disconnect: rec("disconnect", { ok: true }),
    takeOver: rec("takeOver", { ok: true }),
    claim: rec("claim", { ok: true }),
    test: rec("test", { ok: true, detail: "CoNexus answered HTTP 200." }),
  }
  return { api, calls }
}
const ctx = { dir: "/work/foo", sessionID: "S1" }
const URL = "http://localhost:5454/conexus/mcp/p"

test("FREE: scope, URL, token and the wakeUnattached explanation, then connect (directory)", async () => {
  const s = script(["directory", URL, "tok", "off"])
  const { api, calls } = fakeApi({ view: "free" })
  await runConnect(s.ui, api, ctx)
  assert.deepEqual(s.steps.map((x) => x.kind), ["select", "prompt", "prompt", "alert", "select"])
  assert.deepEqual(s.steps[0]!.options, ["directory", "session"])
  assert.deepEqual(calls.map((c) => c.name), ["state", "connect"].filter((n) => n !== "state"))
  assert.deepEqual(calls[0]!.arg, { dir: "/work/foo", sessionID: "S1", scope: "directory", mcpUrl: URL, token: "tok", wakeUnattached: false })
  assert.equal(s.toasts.at(-1)!.variant, "success")
})

test("FREE: choosing wake on sends wakeUnattached true", async () => {
  const s = script(["session", URL, "tok", "on"])
  const { api, calls } = fakeApi({ view: "free" })
  await runConnect(s.ui, api, ctx)
  assert.equal(calls[0]!.arg.scope, "session")
  assert.equal(calls[0]!.arg.wakeUnattached, true)
})

// A select row is clipped to the dialog width (20-30 characters of description on a normal terminal), so the
// explanation goes in an alert, which wraps, and the select rows carry no description.
test("the wakeUnattached explanation is shown in a wrapping dialog before the question, not in clipped option rows", async () => {
  const s = script(["directory", URL, "tok", "off"])
  const { api } = fakeApi({ view: "free" })
  const rows: Array<string | undefined> = []
  const orig = s.ui.select
  s.ui.select = async (o) => (o.title.startsWith("Wake") && rows.push(...o.options.map((x) => x.description)), orig(o))
  await runConnect(s.ui, api, ctx)
  assert.deepEqual(s.steps.map((x) => x.kind), ["select", "prompt", "prompt", "alert", "select"])
  assert.match(s.steps[3]!.message!, /no UI/i)
  assert.deepEqual(rows, [undefined, undefined])
})

test("FREE: cancelling any step (undefined) stops without connecting", async () => {
  for (const answers of [[undefined], ["directory", undefined], ["directory", URL, undefined], ["directory", URL, "tok", undefined]]) {
    const s = script(answers as any)
    const { api, calls } = fakeApi({ view: "free" })
    await runConnect(s.ui, api, ctx)
    assert.equal(calls.length, 0, JSON.stringify(answers))
  }
})

test("FREE: a rejected connect shows the reason in an alert", async () => {
  const s = script(["directory", URL, "tok", "off"])
  const { api } = fakeApi({ view: "free" })
  api.connect = async () => ({ ok: false, error: "This token is already held by another connection." })
  await runConnect(s.ui, api, ctx)
  const alert = s.steps.findLast((x) => x.kind === "alert")!
  assert.match(alert.message!, /already held/)
})

test("OWNER menu: test connection reports the result", async () => {
  const s = script(["test"])
  const { api, calls } = fakeApi({ view: "owner", endpoint: URL, wakeUnattached: false })
  await runConnect(s.ui, api, ctx)
  assert.deepEqual(calls.map((c) => c.name), ["test"])
  assert.match(s.toasts.at(-1)!.message, /HTTP 200/)
})

test("OWNER menu: change wake option sends only that field", async () => {
  const s = script(["wake", "on"])
  const { api, calls } = fakeApi({ view: "owner", endpoint: URL, wakeUnattached: false })
  await runConnect(s.ui, api, ctx)
  assert.deepEqual(calls[0], { name: "update", arg: { dir: "/work/foo", sessionID: "S1", wakeUnattached: true } })
})

test("OWNER menu: change URL and token sends both", async () => {
  const s = script(["credentials", URL, "newtok"])
  const { api, calls } = fakeApi({ view: "owner", endpoint: URL, wakeUnattached: false })
  await runConnect(s.ui, api, ctx)
  assert.deepEqual(calls[0], { name: "update", arg: { dir: "/work/foo", sessionID: "S1", mcpUrl: URL, token: "newtok" } })
})

test("OWNER menu: disconnect asks for confirmation first", async () => {
  const yes = script(["disconnect", true])
  const a = fakeApi({ view: "owner", endpoint: URL, wakeUnattached: false })
  await runConnect(yes.ui, a.api, ctx)
  assert.deepEqual(a.calls.map((c) => c.name), ["disconnect"])
  const no = script(["disconnect", false])
  const b = fakeApi({ view: "owner", endpoint: URL, wakeUnattached: false })
  await runConnect(no.ui, b.api, ctx)
  assert.equal(b.calls.length, 0)
})

test("SESSION-scope menu behaves like the owner menu", async () => {
  const s = script(["test"])
  const { api, calls } = fakeApi({ view: "session", endpoint: URL, wakeUnattached: true })
  await runConnect(s.ui, api, ctx)
  assert.deepEqual(calls.map((c) => c.name), ["test"])
})

test("OTHER: take over asks for confirmation and warns the old owner loses the tools", async () => {
  const s = script(["takeover", true])
  const { api, calls } = fakeApi({ view: "other", endpoint: URL })
  await runConnect(s.ui, api, ctx)
  const confirm = s.steps.find((x) => x.kind === "confirm")!
  assert.match(confirm.message!, /lose/i)
  assert.deepEqual(calls.map((c) => c.name), ["takeOver"])
})

test("OTHER: connect separately runs the session-scope wizard", async () => {
  const s = script(["separate", URL, "tok2", "off"])
  const { api, calls } = fakeApi({ view: "other", endpoint: URL })
  await runConnect(s.ui, api, ctx)
  assert.equal(calls[0]!.name, "connect")
  assert.equal(calls[0]!.arg.scope, "session")
  assert.equal(s.steps.filter((x) => x.kind === "select").length, 2, "menu + wake question, no scope question")
})

test("UNCLAIMED: claim for this session", async () => {
  const s = script(["claim"])
  const { api, calls } = fakeApi({ view: "unclaimed", endpoint: URL })
  await runConnect(s.ui, api, ctx)
  assert.deepEqual(calls.map((c) => c.name), ["claim"])
})

test("UNCLAIMED: remove the folder's connection asks for confirmation", async () => {
  const s = script(["remove", true])
  const { api, calls } = fakeApi({ view: "unclaimed", endpoint: URL })
  await runConnect(s.ui, api, ctx)
  assert.deepEqual(calls.map((c) => c.name), ["disconnect"])
})

test("closing a menu does nothing", async () => {
  for (const view of ["owner", "other", "unclaimed", "session"] as const) {
    const s = script(["close"])
    const { api, calls } = fakeApi({ view, endpoint: URL, wakeUnattached: false })
    await runConnect(s.ui, api, ctx)
    assert.equal(calls.length, 0, view)
  }
})

test("a failing API call becomes an alert, never an exception", async () => {
  const s = script(["claim"])
  const { api } = fakeApi({ view: "unclaimed", endpoint: URL })
  api.claim = async () => {
    throw new Error("RPC down")
  }
  await runConnect(s.ui, api, ctx)
  assert.match(s.steps.find((x) => x.kind === "alert")!.message!, /RPC down/)
})
