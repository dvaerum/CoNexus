// OpenCode TUI part of the CoNexus plugin (ADR-0032 §3-4): the /conexus-connect dialogs, the
// "attached" heartbeat, and a sidebar status block. Everything that needs the token goes to the
// server part over RPC; nothing here persists a secret.
import { createElement, insert, setProp } from "@opentui/solid"
import { createSignal, onCleanup } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { Conexus } from "./rpc.ts"
import { requestAt, sessionDirectory } from "./location.ts"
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
    // The session's folder, not this TUI's: the server part runs one instance per folder (location.ts).
    const dirOf = (sessionID: string) => sessionDirectory(context.data.session.get(sessionID), dir)
    const api: Api = {
      state: (i) => rpc.state(i, requestAt(i.dir)),
      connect: (i) => rpc.connect(i, requestAt(i.dir)),
      update: (i) => rpc.update(i, requestAt(i.dir)),
      disconnect: (i) => rpc.disconnect(i, requestAt(i.dir)),
      takeOver: (i) => rpc.takeOver(i, requestAt(i.dir)),
      claim: (i) => rpc.claim(i, requestAt(i.dir)),
      test: (i) => rpc.test(i, requestAt(i.dir)),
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
      await runConnect(ui, api, { dir: dirOf(sessionID), sessionID })
    }

    // The server's /conexus-connect command emits this event; the TUI that is showing the session takes it.
    // Events arrive as an envelope: the payload is `event.data`, the emitting instance's folder `event.location`;
    // the acknowledgement goes back to that instance, the one that is waiting for it.
    const stopEvent = rpc.events.on("connectRequested", (e: { data: { sessionID: string }; location?: { directory: string } }) => {
      const sessionID = e.data.sessionID
      if (sessionID !== currentSession()) return
      const at = e.location?.directory ? requestAt(e.location.directory) : requestAt(dirOf(sessionID))
      void rpc.connectHandled({ sessionID }, at).catch(() => undefined)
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
      rpc.heartbeat({ sessionID, attached }, requestAt(dirOf(sessionID))).catch(() => undefined) // best effort: the next tick retries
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
            const d = dirOf(props.sessionID)
            const st = await rpc.state({ dir: d, sessionID: props.sessionID }, requestAt(d))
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
