// @vitest-environment jsdom
//
// Rotate-token flow: confirm first (the old token dies immediately), then
// reveal the fresh token exactly once. The token must live only in the
// dialog's own state — never in storage, the URL, or the console.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import { render, cleanup, screen, waitFor } from "@testing-library/react"
import { setupUser } from "@/tests/support/user-event"

const toastError = vi.fn()
vi.mock("@/components/ui/toast", () => ({
  toastError: (...args: unknown[]) => toastError(...args),
  toastSuccess: vi.fn(),
}))

import { RotateTokenDialog } from "@/components/dashboard/agents/rotate-token-dialog"

const NEW_TOKEN = "placeholder-rotated-token"

const renderDialog = (
  props: Partial<React.ComponentProps<typeof RotateTokenDialog>> = {},
) => {
  const onOpenChange = vi.fn()
  const onConfirmed = vi.fn().mockResolvedValue(NEW_TOKEN)
  const utils = render(
    <RotateTokenDialog
      agentId="worker-1"
      open
      onOpenChange={onOpenChange}
      onConfirmed={onConfirmed}
      {...props}
    />,
  )
  return { onOpenChange, onConfirmed, ...utils }
}

beforeEach(() => {
  toastError.mockClear()
  window.localStorage.clear()
  window.sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("<RotateTokenDialog> confirmation", () => {
  it("names the agent and warns the old token stops working immediately", () => {
    renderDialog()
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    expect(screen.getByText(/Rotate token for worker-1\?/)).toBeTruthy()
    expect(screen.getByText(/stops working immediately/i)).toBeTruthy()
    // The connected-client consequence: say what has to be updated.
    expect(screen.getByText(/OpenCode/)).toBeTruthy()
    expect(screen.getByText(/Claude Code/)).toBeTruthy()
    expect(screen.getByText(/new token/i)).toBeTruthy()
  })

  it("does nothing until the operator confirms", () => {
    const { onConfirmed } = renderDialog()
    expect(onConfirmed).not.toHaveBeenCalled()
    expect(screen.queryByText(NEW_TOKEN)).toBeNull()
  })

  it("Cancel closes without rotating", async () => {
    const { onConfirmed, onOpenChange } = renderDialog()
    await setupUser().click(screen.getByRole("button", { name: "Cancel" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onConfirmed).not.toHaveBeenCalled()
  })

  it("is a no-op when no agent is targeted", async () => {
    const { onConfirmed } = renderDialog({ agentId: null })
    await setupUser().click(screen.getByRole("button", { name: "Rotate token" }))
    expect(onConfirmed).not.toHaveBeenCalled()
  })

  it("shows the backend error inline and never reveals a token when rotation fails", async () => {
    const onConfirmed = vi
      .fn()
      .mockRejectedValue(new Error("agent is terminated"))
    const { onOpenChange } = renderDialog({ onConfirmed })
    await setupUser().click(screen.getByRole("button", { name: "Rotate token" }))
    await waitFor(() => expect(screen.getByText("agent is terminated")).toBeTruthy())
    expect(toastError).toHaveBeenCalled()
    // Still on the confirm step so the operator can retry or cancel.
    expect(screen.getByText(/Rotate token for worker-1\?/)).toBeTruthy()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })
})

describe("<RotateTokenDialog> reveal-once", () => {
  const confirmAndReveal = async () => {
    const view = renderDialog()
    await setupUser().click(screen.getByRole("button", { name: "Rotate token" }))
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    return view
  }

  it("replaces the confirm step with the new token and a cannot-be-shown-again warning", async () => {
    const { onConfirmed, onOpenChange } = await confirmAndReveal()
    expect(onConfirmed).toHaveBeenCalledWith("worker-1")
    expect(screen.getByText(/cannot be shown again/i)).toBeTruthy()
    expect(screen.queryByText(/Rotate token for worker-1\?/)).toBeNull()
    // The reveal step must not tell the parent to close.
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it("copies the token to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const user = setupUser()
    // user-event installs its own clipboard stub on setup(); spy on that.
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText)
    renderDialog()
    await user.click(screen.getByRole("button", { name: "Rotate token" }))
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    await user.click(screen.getByRole("button", { name: /Copy token/ }))
    expect(writeText).toHaveBeenCalledWith(NEW_TOKEN)
  })

  it("drops the token from the DOM when closed, and a reopen shows the confirm step", async () => {
    const onOpenChange = vi.fn()
    const onConfirmed = vi.fn().mockResolvedValue(NEW_TOKEN)
    const user = setupUser()
    const view = render(
      <RotateTokenDialog
        agentId="worker-1"
        open
        onOpenChange={onOpenChange}
        onConfirmed={onConfirmed}
      />,
    )
    await user.click(screen.getByRole("button", { name: "Rotate token" }))
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())

    await user.click(screen.getByRole("button", { name: "Done" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Parent closes, then reopens for the same agent.
    view.rerender(
      <RotateTokenDialog
        agentId="worker-1"
        open={false}
        onOpenChange={onOpenChange}
        onConfirmed={onConfirmed}
      />,
    )
    expect(document.body.textContent).not.toContain(NEW_TOKEN)
    view.rerender(
      <RotateTokenDialog
        agentId="worker-1"
        open
        onOpenChange={onOpenChange}
        onConfirmed={onConfirmed}
      />,
    )
    expect(document.body.textContent).not.toContain(NEW_TOKEN)
    expect(screen.getByText(/Rotate token for worker-1\?/)).toBeTruthy()
  })

  it("clears the token when the parent closes the dialog from outside (no Done click)", async () => {
    const onOpenChange = vi.fn()
    const onConfirmed = vi.fn().mockResolvedValue(NEW_TOKEN)
    const view = render(
      <RotateTokenDialog
        agentId="worker-1"
        open
        onOpenChange={onOpenChange}
        onConfirmed={onConfirmed}
      />,
    )
    await setupUser().click(screen.getByRole("button", { name: "Rotate token" }))
    await waitFor(() => expect(screen.getByText(NEW_TOKEN)).toBeTruthy())
    view.rerender(
      <RotateTokenDialog
        agentId={null}
        open={false}
        onOpenChange={onOpenChange}
        onConfirmed={onConfirmed}
      />,
    )
    view.rerender(
      <RotateTokenDialog
        agentId="worker-1"
        open
        onOpenChange={onOpenChange}
        onConfirmed={onConfirmed}
      />,
    )
    expect(document.body.textContent).not.toContain(NEW_TOKEN)
  })

  it("never persists the token: no storage, no URL, no console", async () => {
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map(
      (m) => vi.spyOn(console, m).mockImplementation(() => {}),
    )
    await confirmAndReveal()
    await setupUser().click(screen.getByRole("button", { name: /Copy token/ }))

    const dump = (s: Storage) =>
      JSON.stringify(Object.fromEntries(Object.entries(s)))
    expect(dump(window.localStorage)).not.toContain(NEW_TOKEN)
    expect(dump(window.sessionStorage)).not.toContain(NEW_TOKEN)
    expect(window.location.href).not.toContain(NEW_TOKEN)
    for (const spy of consoleSpies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(NEW_TOKEN)
    }
  })
})
