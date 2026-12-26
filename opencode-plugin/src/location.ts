// OpenCode runs one plugin instance per folder (location). An RPC call that names no location goes to
// the instance of the SERVER's working directory, not the session's, so the TUI must address the
// session's own folder on every call; the claim, the MCP server and the tool hooks all live there.

export type Location = { directory: string }

/** The folder a session lives in; the TUI's own folder when the session is not known (yet). */
export function sessionDirectory(session: { location?: { directory?: string } } | undefined, fallback: string): string {
  return session?.location?.directory || fallback
}

/** The per-call request options that route an RPC call to one folder's plugin instance. */
export function requestAt(directory: string): { location: Location } {
  return { location: { directory } }
}
