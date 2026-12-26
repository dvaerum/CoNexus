// @vitest-environment jsdom
//
// Settings page, end to end through the component: the Delivery card
// renders from the backend schema, its master switch persists through
// the settings API (create on first write, update afterwards), a failed
// save reverts the switch, and a tier-locked caller cannot flip it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, cleanup, screen, waitFor, within } from "@testing-library/react"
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

// ── duration / count rows ───────────────────────────────────────────
//
// Durations are stored as plain SECONDS and the widget must show and save
// exactly that number, whatever unit the operator reads it in. Unit,
// range and the meaning of 0 come from the schema's `constraints`.

const SECONDS = (zero_means: string | null, over: Record<string, unknown> = {}) => ({
  unit: "seconds",
  min: 0,
  max: 315360000,
  zero_means,
  ...over,
})

const durationEntry = (
  key: string,
  title: string,
  def: number,
  constraints: unknown,
  group = "delivery",
) => ({
  key,
  type: "int",
  default: def,
  tier: "operator",
  group,
  title,
  description: `${title} description.`,
  widget: "int_duration",
  constraints,
})

const INITIAL = durationEntry(
  "config_delivery_backoff_initial_seconds",
  "Initial re-ping delay",
  30,
  SECONDS("no backoff (re-pings repeat every post-ping cooldown)"),
)
const IDLE_STOP = durationEntry(
  "config_event_idle_stop_seconds",
  "Stop the event-loop after idle",
  604800,
  SECONDS("never stop (the agent may listen indefinitely)"),
  "event_loop",
)
const MAX_SCHEDULES = {
  key: "config_max_schedules_per_agent",
  type: "int",
  default: 10,
  tier: "operator",
  group: "scheduling",
  title: "Maximum active schedules per agent",
  description: "Cap on active schedules.",
  widget: "int_count",
  constraints: {
    unit: "count",
    min: 0,
    max: null,
    zero_means: "no schedules allowed (agents cannot create active ones)",
  },
}

function seedMany(entries: unknown[], rows: unknown[] = []) {
  api.getSettingsSchema.mockResolvedValue({
    schema: entries,
    caller: { sysadmin: false, confirmed_operator: true },
  })
  api.getSettingsData.mockResolvedValue({ settings: rows })
  api.getAllData.mockResolvedValue({ agents: [] })
}

const row = (key: string, value: number) => ({
  context_key: key,
  value: String(value),
})

async function amountInput(title: string) {
  return (await screen.findByLabelText(`${title} amount`)) as HTMLInputElement
}
const unitSelect = (title: string) =>
  screen.getByLabelText(`${title} unit`) as HTMLSelectElement
const saveButtonFor = (input: HTMLElement) =>
  within(input.closest("div.flex.items-center")!.parentElement!).getByRole(
    "button",
    { name: "Save" },
  ) as HTMLButtonElement

async function typeAmount(input: HTMLInputElement, text: string) {
  const user = setupUser()
  await user.clear(input)
  if (text !== "") await user.type(input, text)
}

describe("<SettingsDashboard> duration rows", () => {
  it("shows the 30-second default as 30 seconds, not 1 minutes", async () => {
    seedMany([INITIAL])
    render(<SettingsDashboard />)
    const input = await amountInput("Initial re-ping delay")
    expect(input.value).toBe("30")
    expect(unitSelect("Initial re-ping delay").value).toBe("seconds")
    expect(screen.getByText(/using default: 30 seconds/i)).toBeTruthy()
    expect(screen.queryByText(/minutes\b.*= 60/)).toBeNull()
  })

  it("a stored 30 stays 30 on screen and Save stays disabled until changed", async () => {
    seedMany([INITIAL], [row(INITIAL.key, 30)])
    render(<SettingsDashboard />)
    const input = await amountInput("Initial re-ping delay")
    expect(input.value).toBe("30")
    expect(unitSelect("Initial re-ping delay").value).toBe("seconds")
    expect(saveButtonFor(input).disabled).toBe(true)
  })

  it("saving the default row without touching the number writes exactly 30", async () => {
    seedMany([INITIAL])
    render(<SettingsDashboard />)
    const input = await amountInput("Initial re-ping delay")
    // Wander away and come back: the written number is the seconds value.
    await typeAmount(input, "31")
    await typeAmount(input, "30")
    await setupUser().click(saveButtonFor(input))
    await waitFor(() =>
      expect(api.createSetting).toHaveBeenCalledWith(
        expect.objectContaining({ context_key: INITIAL.key, context_value: 30 }),
      ),
    )
  })

  it("an edit in seconds saves the typed number of seconds", async () => {
    seedMany([INITIAL], [row(INITIAL.key, 30)])
    render(<SettingsDashboard />)
    const input = await amountInput("Initial re-ping delay")
    await typeAmount(input, "45")
    await setupUser().click(saveButtonFor(input))
    await waitFor(() =>
      expect(api.updateSetting).toHaveBeenCalledWith(
        INITIAL.key,
        expect.objectContaining({ context_value: 45 }),
      ),
    )
  })

  it("90 seconds is shown as 90 seconds (no rounding to minutes) and round-trips", async () => {
    seedMany([INITIAL], [row(INITIAL.key, 90)])
    render(<SettingsDashboard />)
    const input = await amountInput("Initial re-ping delay")
    expect(input.value).toBe("90")
    expect(unitSelect("Initial re-ping delay").value).toBe("seconds")
    await typeAmount(input, "91")
    await typeAmount(input, "90")
    expect(saveButtonFor(input).disabled).toBe(true)
  })

  it("switching the unit recomputes the stored seconds", async () => {
    seedMany([INITIAL], [row(INITIAL.key, 30)])
    render(<SettingsDashboard />)
    const input = await amountInput("Initial re-ping delay")
    await setupUser().selectOptions(unitSelect("Initial re-ping delay"), "minutes")
    expect(screen.getByText(/= 1800 seconds/)).toBeTruthy()
    await setupUser().click(saveButtonFor(input))
    await waitFor(() =>
      expect(api.updateSetting).toHaveBeenCalledWith(
        INITIAL.key,
        expect.objectContaining({ context_value: 1800 }),
      ),
    )
    expect(input.value).toBe("30")
  })

  it("minute / hour / day values display and save as before (regression guard)", async () => {
    seedMany(
      [
        durationEntry("config_a", "Minutes row", 120, SECONDS(null)),
        durationEntry("config_b", "Hours row", 3600, SECONDS(null)),
        IDLE_STOP,
      ],
      [row("config_a", 120), row("config_b", 7200)],
    )
    render(<SettingsDashboard />)
    expect((await amountInput("Minutes row")).value).toBe("2")
    expect(unitSelect("Minutes row").value).toBe("minutes")
    expect((await amountInput("Hours row")).value).toBe("2")
    expect(unitSelect("Hours row").value).toBe("hours")
    // Not stored: the 7-day default.
    const idle = await amountInput("Stop the event-loop after idle")
    expect(idle.value).toBe("7")
    expect(unitSelect("Stop the event-loop after idle").value).toBe("days")
    expect(screen.getByText(/using default: 7 days/i)).toBeTruthy()

    await typeAmount(idle, "8")
    await setupUser().click(saveButtonFor(idle))
    await waitFor(() =>
      expect(api.createSetting).toHaveBeenCalledWith(
        expect.objectContaining({ context_key: IDLE_STOP.key, context_value: 691200 }),
      ),
    )
  })

  describe("meaning of zero comes from the schema", () => {
    it("the idle-stop row says 0 = never stop", async () => {
      seedMany([IDLE_STOP], [row(IDLE_STOP.key, 0)])
      render(<SettingsDashboard />)
      await amountInput("Stop the event-loop after idle")
      expect(screen.getByText(/0 = never stop/i)).toBeTruthy()
    })

    it("a delivery row never claims 'never stop' at 0 and shows its own meaning", async () => {
      seedMany([INITIAL], [row(INITIAL.key, 0)])
      render(<SettingsDashboard />)
      await amountInput("Initial re-ping delay")
      expect(screen.queryByText(/never stop/i)).toBeNull()
      expect(screen.getByText(/0 = no backoff/i)).toBeTruthy()
    })

    it("an entry with no zero meaning shows no zero hint at all", async () => {
      const plain = durationEntry("config_plain", "Plain row", 60, SECONDS(null))
      seedMany([plain], [row("config_plain", 0)])
      render(<SettingsDashboard />)
      await amountInput("Plain row")
      expect(screen.queryByText(/0 =/)).toBeNull()
      expect(screen.queryByText(/never stop/i)).toBeNull()
    })

    it("no hint is shown for a non-zero value", async () => {
      seedMany([IDLE_STOP], [row(IDLE_STOP.key, 3600)])
      render(<SettingsDashboard />)
      await amountInput("Stop the event-loop after idle")
      expect(screen.queryByText(/0 =/)).toBeNull()
    })

    it("a default of 0 is described by the schema, not 'never stop'", async () => {
      const zeroDefault = durationEntry("config_z", "Zero default", 0, SECONDS("off"))
      seedMany([zeroDefault])
      render(<SettingsDashboard />)
      await amountInput("Zero default")
      expect(screen.getByText(/using default: 0 \(off\)/)).toBeTruthy()
    })

    it("saving 0 writes 0 when the schema allows zero", async () => {
      seedMany([INITIAL], [row(INITIAL.key, 30)])
      render(<SettingsDashboard />)
      const input = await amountInput("Initial re-ping delay")
      await typeAmount(input, "0")
      await setupUser().click(saveButtonFor(input))
      await waitFor(() =>
        expect(api.updateSetting).toHaveBeenCalledWith(
          INITIAL.key,
          expect.objectContaining({ context_value: 0 }),
        ),
      )
    })
  })

  describe("validation", () => {
    it("an empty amount is an error and cannot be saved (not silently 0)", async () => {
      seedMany([IDLE_STOP], [row(IDLE_STOP.key, 3600)])
      render(<SettingsDashboard />)
      const input = await amountInput("Stop the event-loop after idle")
      await typeAmount(input, "")
      expect(screen.getByRole("alert").textContent).toMatch(/enter a number/i)
      expect(saveButtonFor(input).disabled).toBe(true)
      expect(api.updateSetting).not.toHaveBeenCalled()
    })

    it("a fractional amount is rejected, not floored", async () => {
      seedMany([INITIAL], [row(INITIAL.key, 30)])
      render(<SettingsDashboard />)
      const input = await amountInput("Initial re-ping delay")
      await typeAmount(input, "1.5")
      expect(screen.getByRole("alert").textContent).toMatch(/whole number/i)
      expect(saveButtonFor(input).disabled).toBe(true)
    })

    it("an amount above the schema max is rejected with the max spelled out", async () => {
      seedMany([INITIAL], [row(INITIAL.key, 30)])
      render(<SettingsDashboard />)
      const input = await amountInput("Initial re-ping delay")
      await typeAmount(input, "999999999")
      expect(screen.getByRole("alert").textContent).toMatch(/at most 3650 days/i)
      expect(saveButtonFor(input).disabled).toBe(true)
    })

    it("a value below the schema min is rejected with the min spelled out", async () => {
      const floor = durationEntry(
        "config_floor",
        "Floor row",
        60,
        SECONDS(null, { min: 10 }),
      )
      seedMany([floor], [row("config_floor", 90)])
      render(<SettingsDashboard />)
      const input = await amountInput("Floor row")
      await typeAmount(input, "5")
      expect(screen.getByRole("alert").textContent).toMatch(/at least 10 seconds/i)
      expect(saveButtonFor(input).disabled).toBe(true)
      await typeAmount(input, "0")
      expect(screen.getByRole("alert").textContent).toMatch(/at least 10 seconds/i)
    })

    it("an entry without constraints (older backend) still renders and saves", async () => {
      const legacy = durationEntry("config_legacy", "Legacy row", 3600, undefined)
      seedMany([legacy], [row("config_legacy", 3600)])
      render(<SettingsDashboard />)
      const input = await amountInput("Legacy row")
      expect(unitSelect("Legacy row").value).toBe("hours")
      await typeAmount(input, "2")
      await setupUser().click(saveButtonFor(input))
      await waitFor(() =>
        expect(api.updateSetting).toHaveBeenCalledWith(
          "config_legacy",
          expect.objectContaining({ context_value: 7200 }),
        ),
      )
    })
  })

  it("reports a failed save and keeps the edit on screen", async () => {
    seedMany([INITIAL], [row(INITIAL.key, 30)])
    api.updateSetting.mockRejectedValue(new Error("500"))
    render(<SettingsDashboard />)
    const input = await amountInput("Initial re-ping delay")
    await typeAmount(input, "45")
    await setupUser().click(saveButtonFor(input))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(input.value).toBe("45")
  })
})

describe("<SettingsDashboard> count row (max schedules)", () => {
  it("is a plain number, not minutes", async () => {
    seedMany([MAX_SCHEDULES])
    render(<SettingsDashboard />)
    const input = (await screen.findByLabelText(
      "Maximum active schedules per agent",
    )) as HTMLInputElement
    expect(input.value).toBe("10")
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(screen.queryByText(/minutes|seconds|days|hours/i)).toBeNull()
    expect(screen.getByText(/using default: 10\)/i)).toBeTruthy()
  })

  it("saves the typed count unchanged", async () => {
    seedMany([MAX_SCHEDULES], [row(MAX_SCHEDULES.key, 10)])
    render(<SettingsDashboard />)
    const input = (await screen.findByLabelText(
      "Maximum active schedules per agent",
    )) as HTMLInputElement
    await typeAmount(input, "12")
    await setupUser().click(saveButtonFor(input))
    await waitFor(() =>
      expect(api.updateSetting).toHaveBeenCalledWith(
        MAX_SCHEDULES.key,
        expect.objectContaining({ context_value: 12 }),
      ),
    )
  })

  it("shows its own zero meaning at 0 and rejects blank / fractional input", async () => {
    seedMany([MAX_SCHEDULES], [row(MAX_SCHEDULES.key, 0)])
    render(<SettingsDashboard />)
    const input = (await screen.findByLabelText(
      "Maximum active schedules per agent",
    )) as HTMLInputElement
    expect(screen.getByText(/0 = no schedules allowed/i)).toBeTruthy()
    await typeAmount(input, "")
    expect(screen.getByRole("alert").textContent).toMatch(/enter a number/i)
    expect(saveButtonFor(input).disabled).toBe(true)
    await typeAmount(input, "2.5")
    expect(screen.getByRole("alert").textContent).toMatch(/whole number/i)
  })
})
