// @vitest-environment jsdom
//
// Settings page, end to end through the component: the Delivery card
// renders from the backend schema, its master switch persists through
// the settings API (create on first write, update afterwards), a failed
// save reverts the switch, and a tier-locked caller cannot flip it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, cleanup, screen, waitFor } from "@testing-library/react"
import { setupUser } from "@/tests/support/user-event"

// jsdom ships no ResizeObserver; Radix's Switch measures on mount.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
  ResizeObserverStub

const api = vi.hoisted(() => ({
  getSettingsSchema: vi.fn(),
  getSettingsData: vi.fn(),
  getAllData: vi.fn(),
  updateSetting: vi.fn(),
  createSetting: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ apiClient: api }))
vi.mock("@/lib/stores/server-store", () => ({
  useServerStore: () => ({ servers: [], activeServerId: null }),
}))
vi.mock("@/components/ui/toast", () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}))

import { SettingsDashboard } from "@/components/dashboard/settings-dashboard"
import { toastError } from "@/components/ui/toast"

const delivery = (over: Record<string, unknown> = {}) => ({
  key: "config_delivery_enabled",
  type: "bool",
  default: false,
  tier: "operator",
  group: "delivery",
  title: "Fallback delivery channel",
  description: "Pushes skinny notifications to connected delivery clients.",
  widget: "switch",
  ...over,
})

function seed(opts: {
  entry?: Record<string, unknown>
  rows?: unknown[]
  sysadmin?: boolean
}) {
  api.getSettingsSchema.mockResolvedValue({
    schema: [opts.entry ?? delivery()],
    caller: { sysadmin: opts.sysadmin ?? false, confirmed_operator: true },
  })
  api.getSettingsData.mockResolvedValue({ settings: opts.rows ?? [] })
  api.getAllData.mockResolvedValue({ agents: [] })
}

beforeEach(() => {
  vi.clearAllMocks()
  api.updateSetting.mockResolvedValue({})
  api.createSetting.mockResolvedValue({})
})
afterEach(() => cleanup())

describe("<SettingsDashboard> delivery card", () => {
  it("renders the Delivery card with its explanatory copy and the master switch OFF", async () => {
    seed({})
    render(<SettingsDashboard />)

    expect(await screen.findByText("Message delivery")).toBeTruthy()
    expect(screen.getByText(/off by default/i)).toBeTruthy()
    const toggle = screen.getByRole("switch", { name: "Fallback delivery channel" })
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(screen.getByText(/using default: off/i)).toBeTruthy()
  })

  it("first flip creates config_delivery_enabled=true", async () => {
    seed({})
    render(<SettingsDashboard />)
    const toggle = await screen.findByRole("switch", {
      name: "Fallback delivery channel",
    })
    await setupUser().click(toggle)

    await waitFor(() =>
      expect(api.createSetting).toHaveBeenCalledWith({
        context_key: "config_delivery_enabled",
        context_value: true,
        description: "Fallback delivery channel",
      }),
    )
    expect(api.updateSetting).not.toHaveBeenCalled()
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"))
  })

  it("an existing row is updated, and can be turned back off", async () => {
    seed({ rows: [{ context_key: "config_delivery_enabled", value: "true" }] })
    render(<SettingsDashboard />)
    const toggle = await screen.findByRole("switch", {
      name: "Fallback delivery channel",
    })
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"))
    await setupUser().click(toggle)

    await waitFor(() =>
      expect(api.updateSetting).toHaveBeenCalledWith("config_delivery_enabled", {
        context_value: false,
      }),
    )
    expect(api.createSetting).not.toHaveBeenCalled()
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"))
  })

  it("reverts the switch and reports the error when the save fails", async () => {
    seed({})
    api.createSetting.mockRejectedValue(new Error("403"))
    render(<SettingsDashboard />)
    const toggle = await screen.findByRole("switch", {
      name: "Fallback delivery channel",
    })
    await setupUser().click(toggle)

    await waitFor(() => expect(toastError).toHaveBeenCalled())
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"))
  })

  it("disables the switch for a non-sysadmin when the entry is sysadmin-tier", async () => {
    seed({ entry: delivery({ tier: "sysadmin" }), sysadmin: false })
    render(<SettingsDashboard />)
    const toggle = await screen.findByRole("switch", {
      name: "Fallback delivery channel",
    })
    expect((toggle as HTMLButtonElement).disabled).toBe(true)
    await setupUser().click(toggle)
    expect(api.createSetting).not.toHaveBeenCalled()
  })
})
