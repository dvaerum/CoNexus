"use client"

import * as React from "react"
import { Shield, Cpu, Database, Terminal } from "lucide-react"
import { cn } from "@/lib/utils"
import type { Agent, AgentPresence, PresenceSource } from "@/lib/api"

/**
 * Presence vocabulary shared by the Agents desktop columns, the mobile
 * card, and the detail dialog.
 *
 * Pre-extraction `PRESENCE_LABEL` existed TWICE — once in
 * `agents-dashboard.tsx` and once in `agents-mobile-list.tsx` — with a
 * `// kept in sync with the desktop PRESENCE_LABEL` comment standing in
 * for a shared module (architecture review, Class 6: the mobile twin
 * drifts because parity is enforced socially). One owner now; both
 * surfaces import it.
 *
 * Display label per presence state. `pending` (not seen since the backend
 * started) and `offline` (seen, now unreachable) both read as "OFFLINE": presence
 * is in memory, so after a restart every agent is `pending` until it
 * reconnects, and the two cannot be told apart reliably. The tooltip says
 * which one it is. The `pending` KEY stays in the logic for that.
 */
export const PRESENCE_LABEL: Record<AgentPresence, string> = {
  online: "ONLINE",
  pending: "OFFLINE",
  offline: "OFFLINE",
  terminated: "TERMINATED",
}

/** Desktop badge tone (px-3 py-1.5 pill on the agents table). */
export const PRESENCE_BADGE_CLASS: Record<AgentPresence, string> = {
  online: "bg-primary/15 text-primary ring-1 ring-primary/20",
  // pending collapses into offline's look (see PRESENCE_LABEL).
  pending: "bg-muted/50 text-muted-foreground ring-1 ring-border",
  offline: "bg-muted/50 text-muted-foreground ring-1 ring-border",
  terminated: "bg-muted/50 text-muted-foreground ring-1 ring-border",
}

/** Mobile card badge tone (denser pill; `bg-muted` rather than /50). */
export const PRESENCE_TONE: Record<AgentPresence, string> = {
  online: "bg-primary/15 text-primary ring-1 ring-primary/20",
  pending: "bg-muted text-muted-foreground ring-1 ring-border",
  offline: "bg-muted text-muted-foreground ring-1 ring-border",
  terminated: "bg-muted text-muted-foreground ring-1 ring-border",
}

/** How each presence source reads to an operator (ADR-0033). */
export const PRESENCE_SOURCE_LABEL: Record<PresenceSource, string> = {
  mcp_connection: "an open MCP connection",
  mcp_recent: "a recent MCP request",
  delivery: "its delivery runtime",
}

/** The sources an agent is reachable through right now, as sentences parts. */
export function presenceViaLabels(agent: Pick<Agent, "presence">): string[] {
  return (agent.presence?.via ?? []).map((s) => PRESENCE_SOURCE_LABEL[s] ?? s)
}

function formatSeen(iso: string | null | undefined): string {
  if (!iso) return "unknown"
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

/** Hover rationale for the presence badge: says WHY, from the server's breakdown. */
export function presenceTitle(
  presence: AgentPresence,
  agent: Pick<Agent, "presence" | "last_mcp_connection">,
): string {
  const via = presenceViaLabels(agent)
  const lastSeen = agent.presence?.last_seen ?? agent.last_mcp_connection
  switch (presence) {
    case "pending":
      return "Not seen since this project’s backend started. Paste the snippet into the user’s claude .mcp.json, or connect its delivery runtime, to bring this agent online."
    case "offline":
      if (agent.presence?.paused && via.length > 0) {
        return `Paused by the operator (Disconnect); still connected via ${via.join(", ")}. Reconnect to resume.`
      }
      return `Not connected. Last seen: ${formatSeen(lastSeen)}`
    case "online":
      return via.length > 0
        ? `Online via ${via.join(", ")}.`
        : "Connected."
    default:
      return "Soft-deleted via the Terminate action. Restore or Purge from the row actions."
  }
}

// Presence-driven dot. The legacy `Agent['status']` values (running /
// pending / terminated / failed) were spawn-lifecycle artefacts; the dot
// follows `agentPresence()` in `lib/api/agents.ts` (ADR-0033).
export const StatusDot = React.memo(function StatusDot({
  presence,
}: {
  presence: AgentPresence
}) {
  const config: Record<AgentPresence, string> = {
    online: "bg-primary shadow-primary/50 shadow-md",
    // pending collapses into offline's look (see PRESENCE_LABEL).
    pending: "bg-muted-foreground shadow-muted-foreground/50 shadow-md",
    offline: "bg-muted-foreground shadow-muted-foreground/50 shadow-md",
    terminated: "bg-muted-foreground shadow-muted-foreground/50 shadow-md",
  }
  return <div className={cn("w-2.5 h-2.5 rounded-full", config[presence])} />
})

export const AgentTypeIcon = React.memo(function AgentTypeIcon({
  agentId,
}: {
  agentId: string
}) {
  const getIcon = () => {
    if (agentId.includes("admin")) return Shield
    if (agentId.includes("worker")) return Cpu
    if (agentId.includes("analysis")) return Database
    if (agentId.includes("security")) return Shield
    return Terminal
  }

  const Icon = getIcon()
  return <Icon className="h-4 w-4 text-muted-foreground" />
})
