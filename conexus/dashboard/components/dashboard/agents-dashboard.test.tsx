// @vitest-environment jsdom
//
// Page-level coverage for the Agents page's Rotate-token flow: how the
// confirm / reveal dialogs sit on top of the agent detail dialog, and what
// the detail dialog shows once the token has been rotated.
//
// Behaviour of the confirm + reveal dialogs themselves lives in
// agents/rotate-token-dialog.test.tsx; this pins the hand-offs a component
// test can't see (the page owns which dialog is open).
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import { render, cleanup, screen, waitFor, within } from "@testing-library/react"
import { setupUser } from "@/tests/support/user-event"
import { setMatchMedia } from "@/tests/support/match-media"

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
  ResizeObserverStub

const NEW_TOKEN = "placeholder-rotated-token"
const OLD_TOKEN = "placeholder-previous-zzzz"
const FRESH_TOKEN = "placeholder-refetched-yyyy"

const baseAgent = {
  agent_id: "worker-1",
  status: "created",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  working_directory: "/tmp/placeholder",
}

// Mutable so a test can play the part of the `/all-data` refetch.
const store = {
  agents: [{ ...baseAgent }] as Array<Record<string, unknown>>,
  dataUpdatedAt: 1_000,
}

const rotateAgentToken = vi.fn()
const toastError = vi.fn()
const toastSuccess = vi.fn()
const scheduleDashboardRefresh = vi.fn()

vi.mock("@/lib/stores/server-store", () => ({
  useServerStore: () => ({
    servers: [{ id: "s1", name: "proj", status: "connected" }],
    activeServerId: "s1",
  }),
}))
vi.mock("@/lib/queries/all-data", () => ({
  useAllData: () => ({
    agents: store.agents,
    tasks: [],
    timestamp: "2026-01-01T00:00:00Z",
  }),
  useAllDataStatus: () => ({
    loading: false,
    isRefreshing: false,
    error: null,
    refresh: vi.fn(),
    dataUpdatedAt: store.dataUpdatedAt,
  }),
  useActiveAgents: () => store.agents,
  useAgentTasks: () => [],
}))
vi.mock("@/lib/mcp-notifications", () => ({
  scheduleDashboardRefresh: () => scheduleDashboardRefresh(),
}))
vi.mock("@/components/ui/toast", () => ({
  toastError: (...args: unknown[]) => toastError(...args),
  toastSuccess: (...args: unknown[]) => toastSuccess(...args),
}))
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    apiClient: {
      rotateAgentToken: (...args: unknown[]) => rotateAgentToken(...args),
      terminateAgent: vi.fn(),
      getSettingsSchema: vi.fn().mockResolvedValue({ schema: [] }),
    },
  }
})

import { AgentsDashboard } from "@/components/dashboard/agents-dashboard"

const rerenderPage = (view: ReturnType<typeof render>) =>
  view.rerender(<AgentsDashboard />)

const openDetail = async (user: ReturnType<typeof setupUser>) => {
  await user.click(screen.getAllByRole("button", { name: /View details/ })[0]!)
  await screen.findByRole("dialog", { name: /Agent worker-1/ })
}

const startRotate = async (user: ReturnType<typeof setupUser>) => {
  await user.click(screen.getByRole("button", { name: "Rotate token" }))
  await screen.findByRole("alertdialog")
}

const confirmButton = () =>
  within(screen.getByRole("alertdialog")).getByRole("button", { name: "Rotate token" })

const detailDialog = () => screen.queryByRole("dialog", { name: /Agent worker-1/ })

beforeEach(() => {
  setMatchMedia(false)
  window.localStorage.clear()
  window.sessionStorage.clear()
  store.agents = [{ ...baseAgent }]
  store.dataUpdatedAt = 1_000
  rotateAgentToken.mockReset()
  rotateAgentToken.mockResolvedValue({ agent_token: NEW_TOKEN })
  toastError.mockClear()
  toastSuccess.mockClear()
  scheduleDashboardRefresh.mockClear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("Agents page: Rotate token on top of the detail dialog", () => {
  it("Cancel returns to the agent's detail dialog and rotates nothing", async () => {
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)

    await user.click(screen.getByRole("button", { name: "Cancel" }))

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(detailDialog()).toBeTruthy()
    expect(rotateAgentToken).not.toHaveBeenCalled()
  })

  it("Esc on the confirm step closes only the confirm, not the detail dialog", async () => {
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)

    await user.keyboard("{Escape}")

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(detailDialog()).toBeTruthy()
  })

  it("the confirm's own X returns to the detail dialog too", async () => {
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)

    const confirm = screen.getByRole("alertdialog")
    await user.click(within(confirm).getByRole("button", { name: "Close" }))

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(detailDialog()).toBeTruthy()
  })

  it("after Done the detail dialog is still there, and the new token is gone from the page", async () => {
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)

    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    expect(rotateAgentToken).toHaveBeenCalledWith("worker-1")

    await user.click(screen.getByRole("button", { name: "Done" }))

    await waitFor(() => expect(screen.queryByText(NEW_TOKEN)).toBeNull())
    expect(detailDialog()).toBeTruthy()
    expect(document.body.textContent).not.toContain(NEW_TOKEN)
    expect(scheduleDashboardRefresh).toHaveBeenCalled()
  })

  it("Esc on the reveal step closes it and lands back on the detail dialog", async () => {
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)
    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())

    await user.keyboard("{Escape}")

    await waitFor(() => expect(screen.queryByText(NEW_TOKEN)).toBeNull())
    expect(detailDialog()).toBeTruthy()
  })

  it("a failed rotation keeps the confirm open over the detail dialog; a retry then reveals", async () => {
    rotateAgentToken
      .mockRejectedValueOnce(new Error("backend unavailable"))
      .mockResolvedValueOnce({ agent_token: NEW_TOKEN })
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)

    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText("backend unavailable")).toBeTruthy())
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    expect(screen.queryByText(NEW_TOKEN)).toBeNull()

    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    expect(rotateAgentToken).toHaveBeenCalledTimes(2)

    await user.click(screen.getByRole("button", { name: "Done" }))
    await waitFor(() => expect(screen.queryByText(NEW_TOKEN)).toBeNull())
    expect(detailDialog()).toBeTruthy()
  })

  it("a terminated agent's detail dialog offers no Rotate token", async () => {
    store.agents = [{ ...baseAgent, status: "terminated" }]
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    expect(screen.queryByRole("button", { name: /Rotate/ })).toBeNull()
  })
})

describe("Agents page: what the detail dialog shows after a rotation", () => {
  it("says so when the token was rotated, and only after it was", async () => {
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    expect(screen.queryByText(/token was rotated/i)).toBeNull()

    await startRotate(user)
    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    await user.click(screen.getByRole("button", { name: "Done" }))

    const detail = await screen.findByRole("dialog", { name: /Agent worker-1/ })
    expect(within(detail).getByText(/token was rotated/i)).toBeTruthy()
    expect(within(detail).getByText(/update every client/i)).toBeTruthy()
  })

  it("never shows the pre-rotation token while the agent data is older than the rotation", async () => {
    store.agents = [{ ...baseAgent, auth_token: OLD_TOKEN }]
    const user = setupUser()
    const view = render(<AgentsDashboard />)
    await openDetail(user)
    // Sanity: before rotating, the current token is displayed (masked tail).
    expect(
      within(screen.getByRole("dialog", { name: /Agent worker-1/ })).getByText(
        `...${OLD_TOKEN.slice(-4)}`,
      ),
    ).toBeTruthy()

    await startRotate(user)
    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    await user.click(screen.getByRole("button", { name: "Done" }))

    // The refetch hasn't landed: `store` still carries the revoked token.
    rerenderPage(view)
    const detail = await screen.findByRole("dialog", { name: /Agent worker-1/ })
    expect(detail.textContent).not.toContain(OLD_TOKEN)
    expect(detail.textContent).not.toContain(OLD_TOKEN.slice(-4))
    // Snippets fall back to the placeholder instead of the revoked token.
    expect(detail.textContent).toContain("<AGENT_TOKEN>")
    expect(detail.textContent).toContain("none")
  })

  it("shows what the backend reports once the data has been refetched", async () => {
    store.agents = [{ ...baseAgent, auth_token: OLD_TOKEN }]
    const user = setupUser()
    const view = render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)
    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    await user.click(screen.getByRole("button", { name: "Done" }))

    // The refetch lands (a backend that exposes tokens to this caller):
    // the dialog follows the live row, which now carries the new token.
    store.agents = [{ ...baseAgent, auth_token: FRESH_TOKEN }]
    store.dataUpdatedAt = Date.now() + 10_000
    rerenderPage(view)

    const detail = await screen.findByRole("dialog", { name: /Agent worker-1/ })
    expect(detail.textContent).toContain(`...${FRESH_TOKEN.slice(-4)}`)
    expect(detail.textContent).not.toContain(OLD_TOKEN.slice(-4))
  })

  it("keeps the rotated notice for an agent that never exposes a token (masked backend)", async () => {
    const user = setupUser()
    const view = render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)
    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    await user.click(screen.getByRole("button", { name: "Done" }))

    store.dataUpdatedAt = Date.now() + 10_000
    rerenderPage(view)

    const detail = await screen.findByRole("dialog", { name: /Agent worker-1/ })
    expect(within(detail).getByText(/token was rotated/i)).toBeTruthy()
    expect(detail.textContent).toContain("<AGENT_TOKEN>")
  })

  it("never lets the new token reach storage, the URL, the console, or a later dialog", async () => {
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map(
      (m) => vi.spyOn(console, m).mockImplementation(() => {}),
    )
    const user = setupUser()
    render(<AgentsDashboard />)
    await openDetail(user)
    await startRotate(user)
    await user.click(confirmButton())
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    await user.click(screen.getByRole("button", { name: "Done" }))
    await waitFor(() => expect(screen.queryByText(NEW_TOKEN)).toBeNull())

    const dump = (s: Storage) =>
      JSON.stringify(Object.fromEntries(Object.entries(s)))
    expect(dump(window.localStorage)).not.toContain(NEW_TOKEN)
    expect(dump(window.sessionStorage)).not.toContain(NEW_TOKEN)
    expect(window.location.href).not.toContain(NEW_TOKEN)
    for (const spy of consoleSpies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(NEW_TOKEN)
    }
    expect(JSON.stringify(toastSuccess.mock.calls)).not.toContain(NEW_TOKEN)

    // Rotating again starts at the confirm step, not on the old reveal.
    await startRotate(user)
    expect(document.body.textContent).not.toContain(NEW_TOKEN)
  })
})
