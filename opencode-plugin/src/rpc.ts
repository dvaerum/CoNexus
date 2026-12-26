// The RPC contract between the plugin's TUI part and its server part (ADR-0032 §3).
// The token travels only on this channel (TUI -> server part), never through a session transcript.
import { Rpc } from "@opencode/plugin/rpc"

const str = { type: "string" }
const bool = { type: "boolean" }
const obj = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

const where = { dir: str, sessionID: str }
const result = obj({ ok: bool, error: str }, ["ok"])

export const Conexus = Rpc.define({
  id: "conexus",
  methods: {
    state: {
      input: obj(where),
      // `stream` (delivery stream health) is optional: a TUI from before it ignores it.
      output: obj({ view: str, endpoint: str, wakeUnattached: bool, stream: str }, ["view"]),
    },
    connect: {
      input: obj({ ...where, scope: str, mcpUrl: str, token: str, wakeUnattached: bool }),
      output: result,
    },
    update: {
      input: obj({ ...where, mcpUrl: str, token: str, wakeUnattached: bool }, ["dir", "sessionID"]),
      output: result,
    },
    disconnect: { input: obj(where), output: result },
    takeOver: { input: obj(where), output: result },
    claim: { input: obj(where), output: result },
    test: { input: obj(where), output: obj({ ok: bool, detail: str }) },
    heartbeat: { input: obj({ sessionID: str, attached: bool }), output: obj({}) },
    // A TUI calls this when it took a `connectRequested` event, so the server does not post the fallback note.
    connectHandled: { input: obj({ sessionID: str }), output: obj({}) },
  },
  events: {
    // The /conexus-connect command asks every TUI to open the connect dialogs for this session.
    connectRequested: { schema: obj({ sessionID: str, dir: str }) },
  },
})
