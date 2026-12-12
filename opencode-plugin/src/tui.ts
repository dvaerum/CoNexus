// OpenCode TUI part of the CoNexus plugin (ADR-0032 §3-4): the /conexus-connect dialogs, the
// "attached" heartbeat, and a sidebar status block. Everything that needs the token goes to the
// server part over RPC; nothing here persists a secret.
import { createElement, insert, setProp } from "@opentui/solid"
import { createSignal, onCleanup } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { Conexus } from "./rpc.ts"
import { runConnect, type Api, type Ui } from "./wizard.ts"

const ROUTE_POLL_MS = 1_000
const HEARTBEAT_MS = 10_000
const SIDEBAR_POLL_MS = 5_000

export default Plugin.define({
  id: "conexus-tui",
  setup(context: any) {
    const rpc: any = context.client.rpc(Conexus)
    const dir: string = context.location.directory

    const ui: Ui = {
      select: (o) => context.ui.dialog.select(o),
      prompt: (o) => context.ui.dialog.prompt(o),
      confirm: (o) => context.ui.dialog.confirm(o),
      alert: (o) => context.ui.dialog.alert(o),
      toast: (o) => context.ui.toast.show(o),
    }
    const api: Api = {
      state: (i) => rpc.state(i),
      connect: (i) => rpc.connect(i),
      update: (i) => rpc.update(i),
      disconnect: (i) => rpc.disconnect(i),
      takeOver: (i) => rpc.takeOver(i),
      claim: (i) => rpc.claim(i),
      test: (i) => rpc.test(i),
    }

    const currentSession = (): string | undefined => {
      const cur = context.ui.router.current()
      return cur?.type === "session" ? cur.sessionID : undefined
    }

    const openConnect = async () => {
      const sessionID = currentSession()
      if (!sessionID) {
        context.ui.toast.show({ message: "Open a session first, then connect to CoNexus.", variant: "warning" })
        return
      }
      await runConnect(ui, api, { dir, sessionID })
    }

    // The server's /conexus-connect command emits this event; the TUI that is showing the session takes it.
    // Events arrive as an envelope: the payload is `event.data`.
    const stopEvent = rpc.events.on("connectRequested", (e: { data: { sessionID: string } }) => {
      const sessionID = e.data.sessionID
      if (sessionID !== currentSession()) return
      void rpc.connectHandled({ sessionID }).catch(() => undefined)
      void openConnect()
    })

    // A palette entry too (no slash: the server command already provides /conexus-connect).
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [{ id: "conexus.connect", title: "Connect to CoNexus", group: "CoNexus", palette: true, run: openConnect }],
      bindings: [],
    }))

    // Attached heartbeat: tell the server part which session a UI is looking at, now and every 10 s.
    let attachedTo: string | undefined
    let lastBeat = 0
    const beat = (sessionID: string, attached: boolean) =>
      rpc.heartbeat({ sessionID, attached }).catch(() => undefined) // best effort: the next tick retries
    const timer = setInterval(() => {
      const now = currentSession()
      if (now !== attachedTo) {
        if (attachedTo) void beat(attachedTo, false)
        attachedTo = now
        lastBeat = 0
      }
      if (attachedTo && Date.now() - lastBeat >= HEARTBEAT_MS) {
        lastBeat = Date.now()
        void beat(attachedTo, true)
      }
    }, ROUTE_POLL_MS)

    const unslot = context.ui.slot({
      append: "sidebar.content",
      render: (props: { sessionID: string }) => {
        const el = createElement("text")
        setProp(el, "fg", context.theme?.text?.base)
        const [text, setText] = createSignal("CoNexus\n…")
        insert(el, text)
        const refresh = async () => {
          try {
            const st = await rpc.state({ dir, sessionID: props.sessionID })
            setText(sidebarText(st))
          } catch {
            setText("CoNexus\n? unavailable")
          }
        }
        void refresh()
        const t = setInterval(() => void refresh(), SIDEBAR_POLL_MS)
        onCleanup(() => clearInterval(t))
        return el
      },
    })

    return () => {
      stopEvent?.()
      clearInterval(timer)
      if (attachedTo) void beat(attachedTo, false)
      unslot?.()
    }
  },
})

function sidebarText(st: { view: string; wakeUnattached?: boolean }): string {
  const wake = `wake unattached: ${st.wakeUnattached ? "on" : "off"}`
  switch (st.view) {
    case "owner":
      return `CoNexus\n✓ connected (folder)\n  ${wake}`
    case "session":
      return `CoNexus\n✓ connected (this session)\n  ${wake}`
    case "other":
      return "CoNexus\n! held by another session\n  tools hidden here"
    case "unclaimed":
      return "CoNexus\n… folder configured\n  no session holds it"
    default:
      return "CoNexus\n✗ not connected"
  }
}
