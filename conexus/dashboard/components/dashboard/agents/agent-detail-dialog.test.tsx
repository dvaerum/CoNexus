// @vitest-environment jsdom
//
// Unit tests for the extracted Agent detail dialog — the ~500-line
// component that carried the MCP-onboarding tabs, the token reveal, and
// the in-modal action rules inside the god-file.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import { render, cleanup, screen, waitFor } from "@testing-library/react"
import { setupUser } from "@/tests/support/user-event"

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
  ResizeObserverStub

// Wave 6: the dialog reads the agent's tasks from the shared
// `/all-data` TanStack Query via `useAgentTasks`; stub it so the
// component renders without the app's query wiring.
vi.mock("@/lib/queries/all-data", () => ({
  useAgentTasks: () => [],
}))

import { AgentDetailDialog } from "@/components/dashboard/agents/agent-detail-dialog"
import { ACTIVE_TAB_STORAGE_KEY } from "@/lib/mcp-snippets"
import type { Agent } from "@/lib/api"

const agent = {
  agent_id: "worker-1",
  status: "created",
  created_at: "2026-01-01T00:00:00Z",
  auth_token: "0123456789abcdef0123456789abcdef",
} as unknown as Agent

beforeEach(() => window.localStorage.clear())
afterEach(() => cleanup())

describe("<AgentDetailDialog>", () => {
  it("renders nothing without an agent (the deleted-while-open case)", () => {
    const { container } = render(
      <AgentDetailDialog
        agent={null}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
      />,
    )
    expect(container.textContent).toBe("")
  })

  it("masks the bearer token until Reveal is pressed", async () => {
    render(
      <AgentDetailDialog
        agent={agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
      />,
    )
    expect(screen.getByText("...cdef")).toBeTruthy()
    await setupUser().click(screen.getByRole("button", { name: "Reveal" }))
    expect(screen.getByText(agent.auth_token!)).toBeTruthy()
  })

  it("offers a tab per supported MCP client, wired to this agent's token", () => {
    render(
      <AgentDetailDialog
        agent={agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
      />,
    )
    for (const label of [
      "Claude Code", "OpenCode", "Cursor", "Cline", "Zed",
      "Continue.dev", "Generic JSON",
    ]) {
      expect(screen.getByRole("tab", { name: label })).toBeTruthy()
    }
    // Claude Code's tab ships two blocks (CLI + JSON), both tokened.
    expect(
      screen.getAllByText(new RegExp(`Bearer ${agent.auth_token}`)).length,
    ).toBeGreaterThan(0)
  })

  it("remembers the operator's preferred client across sessions", async () => {
    const { unmount } = render(
      <AgentDetailDialog
        agent={agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
      />,
    )
    await setupUser().click(screen.getByRole("tab", { name: "Zed" }))
    await waitFor(() =>
      expect(window.localStorage.getItem(ACTIVE_TAB_STORAGE_KEY)).toBe("zed"),
    )
    unmount()

    render(
      <AgentDetailDialog
        agent={agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
      />,
    )
    await waitFor(() =>
      expect(
        screen.getByRole("tab", { name: "Zed" }).getAttribute("data-state"),
      ).toBe("active"),
    )
  })

  it("shows Edit/Terminate/Send-directive for a live non-Admin agent", () => {
    render(
      <AgentDetailDialog
        agent={agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
        onEdit={() => {}}
        onTerminate={() => {}}
        onPurge={() => {}}
        onSendDirective={() => {}}
      />,
    )
    expect(screen.getByRole("button", { name: /Send directive/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /Edit/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /Terminate/ })).toBeTruthy()
    expect(screen.queryByRole("button", { name: /Purge/ })).toBeNull()
  })

  it("swaps Terminate for Purge once the agent is terminated", () => {
    render(
      <AgentDetailDialog
        agent={{ ...agent, status: "terminated" } as Agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
        onEdit={() => {}}
        onTerminate={() => {}}
        onPurge={() => {}}
        onSendDirective={() => {}}
      />,
    )
    expect(screen.getByRole("button", { name: /Purge/ })).toBeTruthy()
    expect(screen.queryByRole("button", { name: /Terminate/ })).toBeNull()
    expect(screen.queryByRole("button", { name: /Send directive/ })).toBeNull()
  })

  it("hides every mutating action on the Admin pseudo-agent", () => {
    render(
      <AgentDetailDialog
        agent={{ ...agent, agent_id: "Admin" } as Agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
        onEdit={() => {}}
        onTerminate={() => {}}
        onPurge={() => {}}
        onSendDirective={() => {}}
        onRotateToken={() => {}}
      />,
    )
    for (const name of [/Send directive/, /^Edit$/, /Terminate/, /Purge/, /Rotate/]) {
      expect(screen.queryByRole("button", { name })).toBeNull()
    }
  })

  it("has no Rotate control when onRotateToken isn't wired", () => {
    render(
      <AgentDetailDialog
        agent={agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
      />,
    )
    expect(screen.queryByRole("button", { name: /Rotate/ })).toBeNull()
  })

  it("offers Rotate token in the footer for a live agent and hands off to the parent", async () => {
    const onRotateToken = vi.fn()
    render(
      <AgentDetailDialog
        agent={agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
        onRotateToken={onRotateToken}
      />,
    )
    // The dialog itself mints nothing — the parent owns the confirm +
    // reveal-once dialogs and stacks them on top of this one.
    await setupUser().click(screen.getByRole("button", { name: "Rotate token" }))
    expect(onRotateToken).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/Rotating/)).toBeNull()
  })

  it("has a single Rotate control — the old one-click inline button is gone", () => {
    render(
      <AgentDetailDialog
        agent={agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
        onRotateToken={() => {}}
      />,
    )
    expect(screen.getAllByRole("button", { name: /Rotate/ })).toHaveLength(1)
  })

  it("shows a rotated notice only when the token was rotated", () => {
    const props = { open: true, onOpenChange: () => {}, onTaskClick: () => {} }
    const { rerender } = render(<AgentDetailDialog agent={agent} {...props} />)
    expect(screen.queryByText(/token was rotated/i)).toBeNull()

    rerender(<AgentDetailDialog agent={agent} tokenRotated {...props} />)
    expect(screen.getByText(/token was rotated/i)).toBeTruthy()
    expect(screen.getByText(/shown only once/i)).toBeTruthy()
    expect(screen.getByText(/update every client/i)).toBeTruthy()
  })

  it("shows no token and placeholder snippets when rotated and the row carries none", () => {
    render(
      <AgentDetailDialog
        agent={{ ...agent, auth_token: undefined } as Agent}
        tokenRotated
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
      />,
    )
    expect(screen.getByText(/token was rotated/i)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Reveal" })).toBeNull()
    expect(screen.getAllByText(/Bearer <AGENT_TOKEN>/).length).toBeGreaterThan(0)
  })

  it("hides Rotate token for a terminated agent (the backend refuses it)", () => {
    render(
      <AgentDetailDialog
        agent={{ ...agent, status: "terminated" } as Agent}
        open
        onOpenChange={() => {}}
        onTaskClick={() => {}}
        onRotateToken={() => {}}
      />,
    )
    expect(screen.queryByRole("button", { name: /Rotate/ })).toBeNull()
  })
})
