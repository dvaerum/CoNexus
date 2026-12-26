// Text of the sidebar status block (pure, so it is tested without OpenTUI).

export type SidebarState = { view: string; wakeUnattached?: boolean; stream?: string }

const streamLines = (stream: string | undefined): string => {
  switch (stream) {
    case "stalled":
      return "\n  ! stream stalled (no data)\n    proxy buffering? see log"
    case "connecting":
    case "reconnecting":
      return `\n  stream: ${stream}`
    default:
      return "" // connected, or a server part that predates the field
  }
}

export function sidebarText(st: SidebarState): string {
  const wake = `wake unattached: ${st.wakeUnattached ? "on" : "off"}`
  switch (st.view) {
    case "owner":
      return `CoNexus\n✓ connected (folder)\n  ${wake}${streamLines(st.stream)}`
    case "session":
      return `CoNexus\n✓ connected (this session)\n  ${wake}${streamLines(st.stream)}`
    case "other":
      return "CoNexus\n! held by another session\n  tools hidden here"
    case "unclaimed":
      return "CoNexus\n… folder configured\n  no session holds it"
    default:
      return "CoNexus\n✗ not connected"
  }
}
