/**
 * Wiring guard for the Agents page's Rotate-token flow. Behaviour lives in
 * components/dashboard/agents/rotate-token-dialog.test.tsx; this pins the
 * page-level seams that a component test can't see.
 */
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const read = (rel: string) =>
  readFileSync(resolve(__dirname, "..", rel), "utf8")

describe("Agents page rotate-token wiring", () => {
  const page = read("components/dashboard/agents-dashboard.tsx")

  it("opens the confirm dialog from the detail dialog instead of rotating directly", () => {
    expect(page).toContain("<RotateTokenDialog")
    expect(page).toMatch(/rotateDialog\.open\(agent\.agent_id\)/)
  })

  it("lets rotation errors reach the dialog (no swallowing catch) and keeps the token out of the page", () => {
    const handler = page.slice(
      page.indexOf("const handleRotateToken"),
      page.indexOf("const handleDisconnectAll"),
    )
    expect(handler).toContain("apiClient.rotateAgentToken(agentId)")
    expect(handler).not.toContain("catch")
    expect(handler).not.toMatch(/useState|localStorage|sessionStorage|console\./)
    // The success toast must not carry the secret.
    expect(handler).not.toMatch(/toastSuccess\([^)]*agent_token/)
  })
})
