// Hide and block layers for non-owner sessions (ADR-0032 §2). Pure.
//
// OpenCode runs plugin and MCP tools through Code Mode: the model sees one
// `execute` tool and a catalog line per tool group in the system prompt, and
// each inner call raises an `execute.before` hook event named
// `<group>_<tool>`. We hide the catalog line (cosmetic: it is OpenCode's own
// wording) and reject the call (the guarantee) for sessions that may not use
// that group.
import type { View } from "./state.ts"

/** The native MCP server registered for directory scope; its tools are `conexus_<tool>`. */
export const NATIVE_SERVER = "conexus"
export const NATIVE_PREFIX = `${NATIVE_SERVER}_`
/**
 * The proxy-tool namespace for session scope; its tools are `cnx_<tool>`.
 * Deliberately not prefixed by NATIVE_PREFIX so a session-scope session cannot
 * pass the check for the folder's native tools, and the reverse.
 */
export const PROXY_NAMESPACE = "cnx"
export const PROXY_PREFIX = `${PROXY_NAMESPACE}_`

export type Decision = { block: false } | { block: true; message: string }

const NOT_CONNECTED = "CoNexus is not connected in this session. Run /conexus-connect in the TUI."
const HELD_ELSEWHERE =
  "CoNexus is held by another session in this folder. Run /conexus-connect there, or take over."
const OWN_CONNECTION =
  "This session uses its own CoNexus connection; the folder's shared CoNexus tools are not available here."
const NOT_SESSION_SCOPE =
  "This session uses the folder's shared CoNexus connection; session-scope tools are not available here."

export function decideToolCall(view: View, toolName: string): Decision {
  if (toolName.startsWith(NATIVE_PREFIX)) {
    if (view === "owner") return { block: false }
    if (view === "other") return { block: true, message: HELD_ELSEWHERE }
    if (view === "session") return { block: true, message: OWN_CONNECTION }
    return { block: true, message: NOT_CONNECTED }
  }
  if (toolName.startsWith(PROXY_PREFIX)) {
    if (view === "session") return { block: false }
    if (view === "free" || view === "unclaimed") return { block: true, message: NOT_CONNECTED }
    return { block: true, message: NOT_SESSION_SCOPE }
  }
  return { block: false }
}

const catalogLine = (name: string) => new RegExp(`^- ${name} \\(.*$\\n?`, "m")

/** Remove the Code Mode catalog line(s) a session may not use. Text without our lines is returned unchanged. */
export function stripCatalog(text: string, view: View): string {
  let out = text
  if (view !== "owner") out = out.replace(catalogLine(NATIVE_SERVER), "")
  if (view !== "session") out = out.replace(catalogLine(PROXY_NAMESPACE), "")
  return out
}
