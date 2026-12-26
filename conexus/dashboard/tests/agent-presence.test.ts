/**
 * Presence vocabulary (ADR-0033): the tooltip and the detail panel say WHY an
 * agent is online, from the server's `presence` breakdown, and degrade to the
 * pre-ADR-0033 fields when an older backend does not send it.
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  PRESENCE_SOURCE_LABEL,
  presenceTitle,
  presenceViaLabels,
} from "@/components/dashboard/agents/agent-presence"
import {
  agentPresence,
  type Agent,
  type AgentPresenceInfo,
  type PresenceSource,
} from "@/lib/api"

const SOURCES: PresenceSource[] = ["mcp_connection", "mcp_recent", "delivery"]

function info(over: Partial<AgentPresenceInfo> = {}): AgentPresenceInfo {
  return {
    online: true,
    paused: false,
    via: ["delivery"],
    last_seen: "2026-12-26T12:00:00.000Z",
    waiting: false,
    ...over,
  }
}

function agent(over: Partial<Agent> = {}): Agent {
  return {
    agent_id: "alice",
    status: "running",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  }
}

describe("presence sources", () => {
  it("gives every source a distinct, non-empty operator-facing label", () => {
    const labels = SOURCES.map((s) => PRESENCE_SOURCE_LABEL[s])
    for (const label of labels) expect(label).toEqual(expect.stringMatching(/\S/))
    expect(new Set(labels).size).toBe(SOURCES.length)
  })

  it("lists the labels of the sources in the order the server sent them", () => {
    expect(
      presenceViaLabels(agent({ presence: info({ via: ["mcp_connection", "delivery"] }) })),
    ).toEqual([PRESENCE_SOURCE_LABEL.mcp_connection, PRESENCE_SOURCE_LABEL.delivery])
  })

  it("lists nothing for an older backend that sends no breakdown", () => {
    expect(presenceViaLabels(agent())).toEqual([])
  })

  it("passes an unknown future source through rather than rendering nothing", () => {
    const future = info({ via: ["websocket" as PresenceSource] })
    expect(presenceViaLabels(agent({ presence: future }))).toEqual(["websocket"])
  })
})

describe("presenceTitle", () => {
  it("says why an agent is online", () => {
    const a = agent({ online: true, presence: info({ via: ["delivery"] }) })
    expect(presenceTitle(agentPresence(a), a)).toBe(
      `Online via ${PRESENCE_SOURCE_LABEL.delivery}.`,
    )
  })

  it("joins several sources", () => {
    const a = agent({
      online: true,
      presence: info({ via: ["mcp_connection", "delivery"] }),
    })
    expect(presenceTitle("online", a)).toContain(", ")
    expect(presenceTitle("online", a)).toContain(PRESENCE_SOURCE_LABEL.mcp_connection)
    expect(presenceTitle("online", a)).toContain(PRESENCE_SOURCE_LABEL.delivery)
  })

  it("still reads sensibly from an older backend", () => {
    expect(presenceTitle("online", agent({ online: true }))).toBe("Connected.")
  })

  it("reports the last-seen time of an offline agent", () => {
    const a = agent({
      online: false,
      last_mcp_connection: "2026-12-26T11:00:00.000Z",
      presence: info({ online: false, via: [], last_seen: "2026-12-26T11:00:00.000Z" }),
    })
    expect(agentPresence(a)).toBe("offline")
    expect(presenceTitle("offline", a)).toContain(
      new Date("2026-12-26T11:00:00.000Z").toLocaleString(),
    )
  })

  it("explains a paused agent that is still connected", () => {
    const a = agent({
      online: false,
      auto_event_loop: false,
      last_mcp_connection: "2026-12-26T12:00:00.000Z",
      presence: info({ online: false, paused: true, via: ["delivery"] }),
    })
    expect(agentPresence(a)).toBe("offline")
    const title = presenceTitle("offline", a)
    expect(title).toContain("Paused")
    expect(title).toContain(PRESENCE_SOURCE_LABEL.delivery)
  })

  it("tells a never-seen agent apart from one seen before", () => {
    const never = agent({ presence: info({ online: false, via: [], last_seen: null }) })
    expect(agentPresence(never)).toBe("pending")
    expect(presenceTitle("pending", never)).toContain("since this project")
    expect(presenceTitle("pending", never)).not.toContain("Last seen")
  })

  it("never calls a terminated agent online, whatever the breakdown says", () => {
    const a = agent({ status: "terminated", online: true, presence: info() })
    expect(agentPresence(a)).toBe("terminated")
    expect(presenceTitle("terminated", a)).toContain("Soft-deleted")
  })
})

describe("the Agents page", () => {
  const read = (rel: string) =>
    readFileSync(resolve(__dirname, "..", rel), "utf8")

  it("explains the presence badge on the mobile card too, not just on desktop", () => {
    expect(read("components/dashboard/agents-mobile-list.tsx")).toContain(
      "presenceTitle(presence, agent)",
    )
  })

  it("derives the online dot from the backend verdict, not from a stream-only field", () => {
    expect(
      agentPresence(agent({ online: true, presence: info({ via: ["delivery"] }) })),
    ).toBe("online")
    expect(agentPresence(agent({ online: false, last_mcp_connection: null }))).toBe(
      "pending",
    )
  })
})

describe("the Overview page", () => {
  it("counts online agents from presence, not from the legacy spawn-lifecycle status", () => {
    const src = readFileSync(
      resolve(__dirname, "..", "components/dashboard/overview-dashboard.tsx"),
      "utf8",
    )
    expect(src).toContain("agentPresence(a) === 'online'")
    expect(src).not.toMatch(/status === 'running'/)
  })
})
