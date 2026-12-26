// The /conexus-connect dialogs (ADR-0032 §3). Pure flow logic over injected
// `Ui` and `Api` ports, so every branch is tested with scripted answers and the
// TUI part stays a thin wrapper. A cancelled dialog (`undefined`) always means
// "stop, change nothing".
import type { View } from "./state.ts"

export type Option = { title: string; value: string; description?: string }
export type Ui = {
  select(o: { title: string; options: Option[] }): Promise<string | undefined>
  prompt(o: { title: string; placeholder?: string }): Promise<string | undefined>
  confirm(o: { title: string; message: string; label?: { confirm: string; cancel: string } }): Promise<boolean | undefined>
  alert(o: { title: string; message: string }): Promise<void>
  toast(o: { message: string; variant?: "success" | "error" | "info" | "warning" }): void
}

export type StateInfo = { view: View; endpoint?: string; wakeUnattached?: boolean }
export type Result = { ok: true } | { ok: false; error: string }
type Where = { dir: string; sessionID: string }
export type Api = {
  state(i: Where): Promise<StateInfo>
  connect(i: Where & { scope: "directory" | "session"; mcpUrl: string; token: string; wakeUnattached: boolean }): Promise<Result>
  update(i: Where & { mcpUrl?: string; token?: string; wakeUnattached?: boolean }): Promise<Result>
  disconnect(i: Where): Promise<Result>
  takeOver(i: Where): Promise<Result>
  claim(i: Where): Promise<Result>
  test(i: Where): Promise<{ ok: boolean; detail: string }>
}

const URL_PLACEHOLDER = "http://localhost:5454/conexus/mcp/<project>"

// The explanation sits in an alert because a select row is clipped to the dialog width (20-30 characters of
// description on a normal terminal) while an alert wraps its message.
async function askWake(ui: Ui): Promise<boolean | undefined> {
  await ui.alert({
    title: "Wake when unattached",
    message:
      "Yes: CoNexus may send messages and tasks to an idle session even when no UI is attached.\n\nNo (recommended): CoNexus waits until you open this session in a TUI; nothing is sent to an idle session with no UI.",
  })
  const wake = await ui.select({
    title: "Wake this session when nobody is looking at it?",
    options: [
      { title: "No (recommended)", value: "off" },
      { title: "Yes", value: "on" },
    ],
  })
  return wake === undefined ? undefined : wake === "on"
}

export async function runConnect(ui: Ui, api: Api, where: Where): Promise<void> {
  try {
    const st = await api.state(where)
    switch (st.view) {
      case "free":
        return await connectWizard(ui, api, where, undefined)
      case "owner":
      case "session":
        return await connectedMenu(ui, api, where, st)
      case "other":
        return await otherMenu(ui, api, where)
      case "unclaimed":
        return await unclaimedMenu(ui, api, where)
    }
  } catch (e) {
    await ui.alert({ title: "CoNexus", message: (e as Error).message })
  }
}

async function report(ui: Ui, r: Result, success: string): Promise<void> {
  if (r.ok) ui.toast({ message: success, variant: "success" })
  else await ui.alert({ title: "CoNexus", message: r.error })
}

/** Connect wizard. `fixedScope` skips the scope question (used by "connect this session separately"). */
async function connectWizard(ui: Ui, api: Api, where: Where, fixedScope: "session" | undefined): Promise<void> {
  const scope =
    fixedScope ??
    ((await ui.select({
      title: "Connect to CoNexus",
      options: [
        { title: "This folder", value: "directory", description: "One agent for every session in this folder, one session at a time" },
        { title: "This session only", value: "session", description: "This session gets its own agent and token" },
      ],
    })) as "directory" | "session" | undefined)
  if (scope === undefined) return
  const mcpUrl = await ui.prompt({ title: "CoNexus MCP URL", placeholder: URL_PLACEHOLDER })
  if (mcpUrl === undefined) return
  const token = await ui.prompt({ title: "Agent token", placeholder: "paste the agent's bearer token" })
  if (token === undefined) return
  const wake = await askWake(ui)
  if (wake === undefined) return
  const r = await api.connect({ ...where, scope, mcpUrl, token, wakeUnattached: wake })
  await report(ui, r, scope === "directory" ? "Connected: this folder uses the CoNexus agent." : "Connected: this session has its own CoNexus agent.")
}

async function connectedMenu(ui: Ui, api: Api, where: Where, st: StateInfo): Promise<void> {
  const choice = await ui.select({
    title: `CoNexus: connected${st.endpoint ? ` (${st.endpoint})` : ""}`,
    options: [
      { title: "Test connection", value: "test" },
      { title: "Change URL and token", value: "credentials" },
      { title: `Wake when unattached: ${st.wakeUnattached ? "on" : "off"}`, value: "wake", description: "Change whether idle sessions with no UI may be woken" },
      { title: "Disconnect", value: "disconnect" },
      { title: "Close", value: "close" },
    ],
  })
  if (choice === "test") {
    const r = await api.test(where)
    ui.toast({ message: r.detail, variant: r.ok ? "success" : "error" })
  } else if (choice === "credentials") {
    const mcpUrl = await ui.prompt({ title: "CoNexus MCP URL", placeholder: URL_PLACEHOLDER })
    if (mcpUrl === undefined) return
    const token = await ui.prompt({ title: "Agent token", placeholder: "paste the agent's bearer token" })
    if (token === undefined) return
    await report(ui, await api.update({ ...where, mcpUrl, token }), "Updated.")
  } else if (choice === "wake") {
    const wake = await askWake(ui)
    if (wake === undefined) return
    await report(ui, await api.update({ ...where, wakeUnattached: wake }), "Updated.")
  } else if (choice === "disconnect") {
    const yes = await ui.confirm({ title: "Disconnect from CoNexus?", message: "This session stops receiving CoNexus deliveries and loses the CoNexus tools.", label: { confirm: "Disconnect", cancel: "Cancel" } })
    if (yes) await report(ui, await api.disconnect(where), "Disconnected.")
  }
}

async function otherMenu(ui: Ui, api: Api, where: Where): Promise<void> {
  const choice = await ui.select({
    title: "CoNexus: held by another session in this folder",
    options: [
      { title: "Take over for this session", value: "takeover", description: "The other session loses the CoNexus tools and its deliveries" },
      { title: "Connect this session separately", value: "separate", description: "Its own agent and token" },
      { title: "Close", value: "close" },
    ],
  })
  if (choice === "takeover") {
    const yes = await ui.confirm({ title: "Take over?", message: "The other session will lose the CoNexus tools and its deliveries.", label: { confirm: "Take over", cancel: "Cancel" } })
    if (yes) await report(ui, await api.takeOver(where), "This session now holds the folder's CoNexus connection.")
  } else if (choice === "separate") {
    await connectWizard(ui, api, where, "session")
  }
}

async function unclaimedMenu(ui: Ui, api: Api, where: Where): Promise<void> {
  const choice = await ui.select({
    title: "CoNexus: configured for this folder, no session holds it",
    options: [
      { title: "Claim for this session", value: "claim" },
      { title: "Remove this folder's connection", value: "remove" },
      { title: "Close", value: "close" },
    ],
  })
  if (choice === "claim") await report(ui, await api.claim(where), "This session now holds the folder's CoNexus connection.")
  else if (choice === "remove") {
    const yes = await ui.confirm({ title: "Remove the folder's CoNexus connection?", message: "The stored endpoint and token are deleted.", label: { confirm: "Remove", cancel: "Cancel" } })
    if (yes) await report(ui, await api.disconnect(where), "Removed.")
  }
}
