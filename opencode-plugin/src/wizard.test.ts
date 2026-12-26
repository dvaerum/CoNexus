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
  assert.deepEqual(s.steps.map((x) => x.kind), ["select", "prompt", "prompt", "select"])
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

// A select row is clipped to the dialog width (20-30 characters of description on a normal terminal), while
// the dialog title wraps, so the explanation lives in the title and the option rows carry no description.
test("the wakeUnattached explanation is in the question's own title, not in clipped option rows", async () => {
  const s = script(["directory", URL, "tok", "off"])
  const { api } = fakeApi({ view: "free" })
  let wake: Parameters<Ui["select"]>[0] | undefined
  const orig = s.ui.select
  s.ui.select = async (o) => ((wake = o.title.startsWith("Wake") ? o : wake), orig(o))
  await runConnect(s.ui, api, ctx)
  assert.ok(wake)
  assert.match(wake.title, /Yes:.*no UI/is)
  assert.match(wake.title, /No \(recommended\):.*TUI/is)
  assert.deepEqual(wake.options.map((x) => x.description), [undefined, undefined])
})

// Observed in a 110-column TUI: a description is cut at the row's right edge after about 20-30 characters,
// without an ellipsis. Anything longer than this belongs in the select's title, which wraps.
const MAX_DESCRIPTION = 20
const SELECT_PATHS: Array<{ view: StateInfo["view"]; answers: Array<string | undefined> }> = [
  { view: "free", answers: ["directory", URL, "tok", "off"] },
  { view: "owner", answers: ["wake", "on"] },
  { view: "session", answers: ["close"] },
  { view: "other", answers: ["separate", URL, "tok", "off"] },
  { view: "unclaimed", answers: ["close"] },
]

test("no select option carries a description that a dialog row would clip", async () => {
  const seen: Array<Parameters<Ui["select"]>[0]> = []
  for (const { view, answers } of SELECT_PATHS) {
    const s = script(answers)
    const orig = s.ui.select
    s.ui.select = async (o) => (seen.push(o), orig(o))
    await runConnect(s.ui, fakeApi({ view, endpoint: URL, wakeUnattached: false }).api, ctx)
  }
  assert.ok(seen.length >= 6)
  for (const o of seen) for (const opt of o.options) assert.ok((opt.description ?? "").length <= MAX_DESCRIPTION, `${o.title.split("\n")[0]} / ${opt.title}: ${opt.description}`)
})

test("the scope question explains both choices in its title", async () => {
  const s = script([undefined])
  let scope: Parameters<Ui["select"]>[0] | undefined
  const orig = s.ui.select
  s.ui.select = async (o) => ((scope = o), orig(o))
  await runConnect(s.ui, fakeApi({ view: "free" }).api, ctx)
  assert.ok(scope)
  assert.match(scope.title, /This folder:.*every session in this folder, one session at a time/is)
  assert.match(scope.title, /This session only:.*own agent and token/is)
  assert.deepEqual(scope.options.map((x) => x.value), ["directory", "session"])
})

test("the take-over menu explains both choices in its title", async () => {
  const s = script(["close"])
  let menu: Parameters<Ui["select"]>[0] | undefined
  const orig = s.ui.select
  s.ui.select = async (o) => ((menu = o), orig(o))
  await runConnect(s.ui, fakeApi({ view: "other", endpoint: URL }).api, ctx)
  assert.ok(menu)
  assert.match(menu.title, /Take over:.*other session loses the CoNexus tools and its deliveries/is)
  assert.match(menu.title, /Connect separately:.*own agent and token/is)
  assert.deepEqual(menu.options.map((x) => x.value), ["takeover", "separate", "close"])
})

test("the connected menu's wake row is readable on its own: the question explains itself", async () => {
  const s = script(["wake", undefined])
  const { api, calls } = fakeApi({ view: "owner", endpoint: URL, wakeUnattached: true })
  let menu: Parameters<Ui["select"]>[0] | undefined
  const orig = s.ui.select
  s.ui.select = async (o) => ((menu ??= o), orig(o))
  await runConnect(s.ui, api, ctx)
  assert.equal(menu!.options.find((x) => x.value === "wake")!.title, "Wake when unattached: on")
  assert.equal(calls.length, 0, "cancelling the wake question changes nothing")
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
  const alert = s.steps.find((x) => x.kind === "alert")!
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
