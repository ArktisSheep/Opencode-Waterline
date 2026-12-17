/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { Store } from "solid-js/store"
import { WaterlinePanel } from "./WaterlinePanel"
import {
  createModelLimits,
  fetchRootSessions,
  fetchSessionByID,
  fetchWater,
  WATER_CONCURRENCY,
  type ModelLimits,
  type RootSession,
} from "./data"
import {
  DEFAULT_SETTINGS,
  SETTINGS_LIMITS,
  buildRows,
  contextTokens,
  isRootSession,
  mapWithConcurrency,
  normalizeScope,
  normalizeSettings,
  parseIntegerInput,
  percentFromLimit,
  type TokenCounts,
  type WaterValue,
} from "./logic"
import type { WaterlineScope, WaterlineSettings, WaterlineView } from "./types"

type EventEnvelope = Parameters<Parameters<Context["data"]["listen"]>[0]>[0]
type WaterlineEvent = EventEnvelope["details"]
type SessionModelRef = NonNullable<RootSession["model"]>

const PLUGIN_ID = "session-waterline"
const SETTINGS_COMMAND_ID = "session-waterline.settings"
const SETTINGS_DIALOG_TITLE = "Waterline settings"

type PinsState = { ids: string[] }
type StoreUpdate<T extends object> = (mutation: (draft: T) => void) => Promise<void>

const SCOPE_LABELS: Record<WaterlineScope, string> = {
  project: "Project",
  all: "All",
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `Refresh failed: ${message}`
}

function sameIDList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ── Settings dialog (/waterline and command palette) ─────────────────────────

type SettingsAction =
  | "defaultScope"
  | "unpinnedLimit"
  | "warnPercent"
  | "dangerPercent"
  | "barCells"
  | "maxSessions"
  | "pollIntervalMs"
  | "reset"

type NumericSettingKey = Exclude<keyof WaterlineSettings, "defaultScope">

type SettingsMenuOption = {
  readonly value: SettingsAction
  readonly title: string
  readonly description: string
  readonly category: string
}

type SettingsStores = {
  settings: Store<WaterlineSettings>
  updateSettings: StoreUpdate<WaterlineSettings>
  view: Store<WaterlineView>
  updateView: StoreUpdate<WaterlineView>
}

/**
 * Native dialog-driven settings editor, created in plugin setup so `/waterline` and the
 * command palette work even while the sidebar panel is not mounted. A loop re-opens the
 * main menu after every change; Esc / cancel in any dialog returns to the menu (Esc on the
 * main menu closes it).
 */
function createSettingsDialog(context: Context, stores: SettingsStores) {
  let isOpen = false
  // The host hides toasts while a dialog is open, so keep the main menu closed briefly
  // after an action that shows a toast (the panel behind stays live during the hold).
  let toastHoldUntil = 0

  function toast(message: string, variant: "info" | "success" | "warning" | "error", duration: number): void {
    context.ui.toast.show({ title: SETTINGS_DIALOG_TITLE, message, variant, duration })
    toastHoldUntil = Date.now() + (variant === "error" ? 1600 : 1200)
  }

  function toastSuccess(message: string): void {
    toast(message, "success", 2000)
  }

  function toastError(message: string): void {
    toast(message, "error", 3200)
  }

  /** Effective settings snapshot; tolerates hand-edited storage files. */
  function currentSettings(): WaterlineSettings {
    return normalizeSettings({ ...stores.settings })
  }

  const SETTING_KEYS: readonly (keyof WaterlineSettings)[] = [
    "defaultScope",
    "unpinnedLimit",
    "warnPercent",
    "dangerPercent",
    "barCells",
    "maxSessions",
    "pollIntervalMs",
  ]

  function assignSettings(draft: WaterlineSettings, source: WaterlineSettings): void {
    draft.defaultScope = source.defaultScope
    draft.unpinnedLimit = source.unpinnedLimit
    draft.warnPercent = source.warnPercent
    draft.dangerPercent = source.dangerPercent
    draft.barCells = source.barCells
    draft.maxSessions = source.maxSessions
    draft.pollIntervalMs = source.pollIntervalMs
  }

  async function writeSettings(apply: (next: WaterlineSettings) => void): Promise<boolean> {
    const previous = currentSettings()
    const next = currentSettings()
    apply(next)
    // Persist the fully normalized result so the storage file always stays valid.
    const final = normalizeSettings(next)
    try {
      await stores.updateSettings((draft) => {
        assignSettings(draft, final)
      })
      return true
    } catch (error) {
      console.error("[session-waterline] failed to save settings", error)
      toastError("Failed to save settings. Please try again.")
      // Roll back the optimistic store update, but only fields that still hold the failed value.
      try {
        await stores.updateSettings((draft) => {
          for (const key of SETTING_KEYS) {
            if (draft[key] === final[key] && previous[key] !== final[key]) {
              ;(draft as Record<string, unknown>)[key] = previous[key]
            }
          }
        })
      } catch (rollbackError) {
        console.error("[session-waterline] failed to roll back settings", rollbackError)
      }
      return false
    }
  }

  async function writeScope(scope: WaterlineScope): Promise<boolean> {
    const previous = normalizeScope(stores.view.scope)
    try {
      await stores.updateView((draft) => {
        draft.scope = scope
      })
      return true
    } catch (error) {
      console.error("[session-waterline] failed to save scope", error)
      toastError("Failed to save scope. Please try again.")
      try {
        await stores.updateView((draft) => {
          if (normalizeScope(draft.scope) === scope && previous !== scope) draft.scope = previous
        })
      } catch (rollbackError) {
        console.error("[session-waterline] failed to roll back the scope", rollbackError)
      }
      return false
    }
  }

  async function editDefaultScope(): Promise<void> {
    const snapshot = currentSettings()
    const next = await context.ui.dialog.select<WaterlineScope>({
      title: `${SETTINGS_DIALOG_TITLE} · Default scope`,
      placeholder: "Select the default scope",
      current: snapshot.defaultScope,
      options: [
        { value: "project", title: "Project", description: "Count sessions in the current project only (default)" },
        { value: "all", title: "All", description: "Count sessions across all projects" },
      ],
    })
    if (next === undefined) return
    if (!(await writeSettings((draft) => (draft.defaultScope = next)))) return
    if (!(await writeScope(next))) return
    toastSuccess(`Default scope set to "${SCOPE_LABELS[next]}"; current scope switched`)
  }

  async function editNumber(options: {
    field: NumericSettingKey
    label: string
    description: string
    unit?: string
    currentDisplay: number
    min: number
    max: number
    validate?: (value: number, latest: WaterlineSettings) => string | undefined
    describe: (value: number) => string
  }): Promise<void> {
    const entered = await context.ui.dialog.prompt({
      title: `${options.label} (${options.min}–${options.max}${options.unit ?? ""})`,
      description: options.description,
      placeholder: `${options.min}–${options.max}`,
      value: String(options.currentDisplay),
    })
    if (entered === undefined) return
    const parsed = parseIntegerInput(entered)
    if (parsed === undefined || parsed < options.min || parsed > options.max) {
      toastError(`Enter an integer between ${options.min} and ${options.max}`)
      return
    }
    const problem = options.validate?.(parsed, currentSettings())
    if (problem) {
      toastError(problem)
      return
    }
    const valueMs = options.field === "pollIntervalMs" ? parsed * 1000 : parsed
    const ok = await writeSettings((draft) => {
      draft[options.field] = valueMs
    })
    if (!ok) return
    toastSuccess(`${options.label} set to ${options.describe(parsed)}`)
  }

  async function resetDefaults(): Promise<void> {
    const confirmed = await context.ui.dialog.confirm({
      title: "Reset to defaults",
      message: "This resets all settings (pins are kept) and switches the current scope back to Project. Continue?",
      label: { confirm: "Reset", cancel: "Cancel" },
    })
    if (confirmed !== true) return
    const reset = await writeSettings((draft) => {
      draft.defaultScope = DEFAULT_SETTINGS.defaultScope
      draft.unpinnedLimit = DEFAULT_SETTINGS.unpinnedLimit
      draft.warnPercent = DEFAULT_SETTINGS.warnPercent
      draft.dangerPercent = DEFAULT_SETTINGS.dangerPercent
      draft.barCells = DEFAULT_SETTINGS.barCells
      draft.maxSessions = DEFAULT_SETTINGS.maxSessions
      draft.pollIntervalMs = DEFAULT_SETTINGS.pollIntervalMs
    })
    if (!reset) return
    if (!(await writeScope(DEFAULT_SETTINGS.defaultScope))) return
    toastSuccess(`Settings reset to defaults; current scope switched to "${SCOPE_LABELS[DEFAULT_SETTINGS.defaultScope]}"`)
  }

  async function runAction(action: SettingsAction): Promise<void> {
    switch (action) {
      case "defaultScope":
        return editDefaultScope()
      case "unpinnedLimit": {
        const snapshot = currentSettings()
        return editNumber({
          field: "unpinnedLimit",
          label: "Unpinned rows shown",
          description: `Unpinned sessions shown by default; pinned sessions are always shown (current ${snapshot.unpinnedLimit})`,
          currentDisplay: snapshot.unpinnedLimit,
          min: SETTINGS_LIMITS.unpinnedLimit.min,
          max: SETTINGS_LIMITS.unpinnedLimit.max,
          describe: (value) => `${value} rows`,
        })
      }
      case "barCells": {
        const snapshot = currentSettings()
        return editNumber({
          field: "barCells",
          label: "Water bar cells",
          description: `Cells shown in the water bar (current ${snapshot.barCells})`,
          currentDisplay: snapshot.barCells,
          min: SETTINGS_LIMITS.barCells.min,
          max: SETTINGS_LIMITS.barCells.max,
          describe: (value) => `${value} cells`,
        })
      }
      case "warnPercent": {
        const snapshot = currentSettings()
        return editNumber({
          field: "warnPercent",
          label: "Warning threshold",
          description: `Water level at or above this percentage turns yellow; must be below the danger threshold (current ${snapshot.warnPercent}%, danger ${snapshot.dangerPercent}%)`,
          unit: "%",
          currentDisplay: snapshot.warnPercent,
          min: SETTINGS_LIMITS.warnPercent.min,
          max: SETTINGS_LIMITS.warnPercent.max,
          validate: (value, latest) =>
            value < latest.dangerPercent ? undefined : `Warning threshold must be below the danger threshold (currently ${latest.dangerPercent}%)`,
          describe: (value) => `${value}%`,
        })
      }
      case "dangerPercent": {
        const snapshot = currentSettings()
        return editNumber({
          field: "dangerPercent",
          label: "Danger threshold",
          description: `Water level at or above this percentage turns red; must be above the warning threshold (current ${snapshot.dangerPercent}%, warning ${snapshot.warnPercent}%)`,
          unit: "%",
          currentDisplay: snapshot.dangerPercent,
          min: SETTINGS_LIMITS.dangerPercent.min,
          max: SETTINGS_LIMITS.dangerPercent.max,
          validate: (value, latest) =>
            value > latest.warnPercent ? undefined : `Danger threshold must be above the warning threshold (currently ${latest.warnPercent}%)`,
          describe: (value) => `${value}%`,
        })
      }
      case "maxSessions": {
        const snapshot = currentSettings()
        return editNumber({
          field: "maxSessions",
          label: "Max sessions",
          description: `Maximum number of root sessions fetched from the server (current ${snapshot.maxSessions})`,
          currentDisplay: snapshot.maxSessions,
          min: SETTINGS_LIMITS.maxSessions.min,
          max: SETTINGS_LIMITS.maxSessions.max,
          describe: (value) => `${value} sessions`,
        })
      }
      case "pollIntervalMs": {
        const snapshot = currentSettings()
        const seconds = Math.round(snapshot.pollIntervalMs / 1000)
        return editNumber({
          field: "pollIntervalMs",
          label: "Poll interval",
          description: `Fallback refresh interval, entered in seconds (current ${seconds} s)`,
          unit: " s",
          currentDisplay: seconds,
          min: SETTINGS_LIMITS.pollIntervalMs.min / 1000,
          max: SETTINGS_LIMITS.pollIntervalMs.max / 1000,
          describe: (value) => `${value} s`,
        })
      }
      case "reset":
        return resetDefaults()
    }
  }

  function menuOptions(settings: WaterlineSettings): SettingsMenuOption[] {
    const pollSeconds = Math.round(settings.pollIntervalMs / 1000)
    const pollMin = SETTINGS_LIMITS.pollIntervalMs.min / 1000
    const pollMax = SETTINGS_LIMITS.pollIntervalMs.max / 1000
    return [
      {
        value: "defaultScope",
        title: `Default scope: ${SCOPE_LABELS[settings.defaultScope]}`,
        description: "Also switches the current scope immediately; the header chip only changes the current scope",
        category: "Display",
      },
      {
        value: "unpinnedLimit",
        title: `Unpinned rows shown: ${settings.unpinnedLimit}`,
        description: `${SETTINGS_LIMITS.unpinnedLimit.min}–${SETTINGS_LIMITS.unpinnedLimit.max}; pinned sessions are always shown`,
        category: "Display",
      },
      {
        value: "barCells",
        title: `Water bar cells: ${settings.barCells}`,
        description: `${SETTINGS_LIMITS.barCells.min}–${SETTINGS_LIMITS.barCells.max} cells`,
        category: "Display",
      },
      {
        value: "warnPercent",
        title: `Warning threshold: ${settings.warnPercent}%`,
        description: `${SETTINGS_LIMITS.warnPercent.min}–${SETTINGS_LIMITS.warnPercent.max}; must be below the danger threshold (${settings.dangerPercent}%)`,
        category: "Thresholds",
      },
      {
        value: "dangerPercent",
        title: `Danger threshold: ${settings.dangerPercent}%`,
        description: `${SETTINGS_LIMITS.dangerPercent.min}–${SETTINGS_LIMITS.dangerPercent.max}; must be above the warning threshold (${settings.warnPercent}%)`,
        category: "Thresholds",
      },
      {
        value: "maxSessions",
        title: `Max sessions: ${settings.maxSessions}`,
        description: `${SETTINGS_LIMITS.maxSessions.min}–${SETTINGS_LIMITS.maxSessions.max}; root sessions fetched from the server`,
        category: "Data",
      },
      {
        value: "pollIntervalMs",
        title: `Poll interval: ${pollSeconds} s`,
        description: `${pollMin}–${pollMax} s; fallback refresh interval`,
        category: "Other",
      },
      {
        value: "reset",
        title: "Reset to defaults",
        description: "Reset all settings (pins are kept) and switch the current scope to Project",
        category: "Other",
      },
    ]
  }

  async function open(): Promise<void> {
    if (isOpen) return
    isOpen = true
    try {
      for (;;) {
        const snapshot = currentSettings()
        const action = await context.ui.dialog.select<SettingsAction>({
          title: SETTINGS_DIALOG_TITLE,
          placeholder: "Select a setting to change (Esc to close)",
          options: menuOptions(snapshot),
        })
        if (action === undefined) break
        toastHoldUntil = 0
        await runAction(action)
        const hold = toastHoldUntil - Date.now()
        if (hold > 0) await sleep(hold)
      }
    } catch (error) {
      console.error("[session-waterline] settings dialog failed", error)
      toastError("Settings dialog error. Please try again.")
    } finally {
      isOpen = false
    }
  }

  return { open }
}

// ── Sidebar panel component ──────────────────────────────────────────────────

type WaterlineProps = {
  context: Context
  sessionID: string
  pins: Store<PinsState>
  updatePins: StoreUpdate<PinsState>
  view: Store<WaterlineView>
  updateView: StoreUpdate<WaterlineView>
  settings: Store<WaterlineSettings>
  updateSettings: StoreUpdate<WaterlineSettings>
}

function Waterline(props: WaterlineProps) {
  const context = props.context

  // Effective settings and scope: re-normalized on every read so hand-edited/legacy storage stays safe.
  const effectiveSettings = createMemo<WaterlineSettings>(() => normalizeSettings({ ...props.settings }))
  const effectiveScope = createMemo<WaterlineScope>(() => normalizeScope(props.view.scope))

  // Component-owned reactive state.
  const [sessions, setSessions] = createSignal<RootSession[]>([])
  const [water, setWater] = createSignal<ReadonlyMap<string, WaterValue>>(new Map())
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | undefined>(undefined)

  const modelLimits: ModelLimits = createModelLimits(context)

  // Non-reactive bookkeeping (safe to mutate from async callbacks and events).
  let disposed = false
  let listRefreshSeq = 0
  let listRefreshTimer: ReturnType<typeof setTimeout> | undefined
  let lastMaxSessions: number | undefined
  const pendingWater = new Set<string>()
  const waterFetched = new Set<string>()
  const waterVersion = new Map<string, number>()
  const waterRefetchTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const stepModels = new Map<string, SessionModelRef>()
  const lastStepModels = new Map<string, SessionModelRef>()

  function pinnedIDs(): string[] {
    const ids = props.pins.ids
    return Array.isArray(ids) ? ids : []
  }

  function findSession(sessionID: string): RootSession | undefined {
    return sessions().find((session) => session.id === sessionID) ?? context.data.session.get(sessionID)
  }

  // ── water state helpers (per-session version prevents stale async writes) ──

  function bumpWaterVersion(sessionID: string): number {
    const next = (waterVersion.get(sessionID) ?? 0) + 1
    waterVersion.set(sessionID, next)
    return next
  }

  function isCurrentWaterVersion(sessionID: string, version: number): boolean {
    return waterVersion.get(sessionID) === version
  }

  function writeWater(sessionID: string, value: WaterValue | undefined): void {
    if (disposed) return
    setWater((previous) => {
      const next = new Map(previous)
      if (value) next.set(sessionID, value)
      else next.delete(sessionID)
      return next
    })
  }

  /** Authoritative fetch for one session; applies only when no newer update happened meanwhile. */
  async function refreshWaterFromServer(sessionID: string, session: RootSession): Promise<boolean> {
    const version = bumpWaterVersion(sessionID)
    let result: WaterValue | undefined
    try {
      result = await fetchWater(context, session, modelLimits)
    } catch (fetchError) {
      console.error(`[session-waterline] failed to fetch water for session ${sessionID}`, fetchError)
      return false
    }
    if (disposed || !isCurrentWaterVersion(sessionID, version)) return false
    writeWater(sessionID, result)
    waterFetched.add(sessionID)
    return true
  }

  async function loadWaterBatch(targets: readonly RootSession[]): Promise<void> {
    const items: RootSession[] = []
    for (const session of targets) {
      if (!session || !isRootSession(session)) continue
      if (pendingWater.has(session.id) || waterFetched.has(session.id)) continue
      pendingWater.add(session.id)
      items.push(session)
    }
    if (items.length === 0) return
    try {
      await mapWithConcurrency(items, WATER_CONCURRENCY, async (session) => {
        if (disposed) return
        try {
          await refreshWaterFromServer(session.id, session)
        } finally {
          pendingWater.delete(session.id)
        }
      })
    } catch (batchError) {
      console.error("[session-waterline] batch water refresh failed", batchError)
    } finally {
      for (const session of items) pendingWater.delete(session.id)
    }
  }

  function ensureWater(session: RootSession | undefined): void {
    if (disposed || !session || !isRootSession(session)) return
    if (pendingWater.has(session.id) || waterFetched.has(session.id)) return
    void loadWaterBatch([session])
  }

  async function refetchWaterByID(sessionID: string, options: { fresh?: boolean } = {}): Promise<void> {
    if (disposed) return
    let session: RootSession | undefined
    if (options.fresh) {
      session = (await fetchSessionByID(context, sessionID)) ?? findSession(sessionID)
    } else {
      session = findSession(sessionID) ?? (await fetchSessionByID(context, sessionID))
    }
    if (disposed || !session) return
    if (!isRootSession(session)) {
      bumpWaterVersion(sessionID)
      writeWater(sessionID, undefined)
      waterFetched.delete(sessionID)
      return
    }
    await refreshWaterFromServer(sessionID, session)
  }

  // ── session list refresh + timers ───────────────────────────────────────────

  async function refreshSessions(waitForWater = false): Promise<void> {
    const seq = ++listRefreshSeq
    try {
      const maxSessions = effectiveSettings().maxSessions
      const list = await fetchRootSessions(context, pinnedIDs(), maxSessions)
      if (disposed || seq !== listRefreshSeq) return
      setSessions(list)
      setError(undefined)

      const currentID = props.sessionID
      const listedIDs = new Set(list.map((session) => session.id))
      // Sessions dropped by a smaller maxSessions refetch water when they re-enter the list.
      for (const id of [...waterFetched]) {
        if (!listedIDs.has(id) && id !== currentID) waterFetched.delete(id)
      }

      const batch: RootSession[] = []
      for (const session of list) {
        if (waterFetched.has(session.id) || pendingWater.has(session.id)) continue
        batch.push(session)
      }
      if (currentID && !listedIDs.has(currentID)) {
        const live = context.data.session.get(currentID)
        if (live && isRootSession(live) && !waterFetched.has(live.id) && !pendingWater.has(live.id)) batch.push(live)
      }
      if (batch.length > 0) {
        const task = loadWaterBatch(batch)
        if (waitForWater) await task
      }
    } catch (refreshError) {
      if (disposed || seq !== listRefreshSeq) return
      setError(errorText(refreshError))
    }
  }

  function scheduleListRefresh(delay = 200): void {
    if (disposed) return
    if (listRefreshTimer !== undefined) clearTimeout(listRefreshTimer)
    listRefreshTimer = setTimeout(() => {
      listRefreshTimer = undefined
      void refreshSessions(false)
    }, delay)
  }

  function scheduleWaterRefetch(sessionID: string, delay = 250, options: { fresh?: boolean } = {}): void {
    if (disposed) return
    const existing = waterRefetchTimers.get(sessionID)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      waterRefetchTimers.delete(sessionID)
      void refetchWaterByID(sessionID, options)
    }, delay)
    waterRefetchTimers.set(sessionID, timer)
  }

  // ── live step updates ───────────────────────────────────────────────────────

  function resolveStepModel(sessionID: string, assistantMessageID: string | undefined): SessionModelRef | undefined {
    if (assistantMessageID) {
      const byMessage = stepModels.get(assistantMessageID)
      if (byMessage) return byMessage
    }
    return lastStepModels.get(sessionID) ?? findSession(sessionID)?.model
  }

  /**
   * Apply `session.step.ended` / failed tokens directly. The model limit comes from the
   * cached per-directory model list; when it is not loaded yet, `limitFor` loads it on
   * demand (sync store → client fallback) and the write is dropped if a newer event for
   * the same session arrived in the meantime.
   */
  async function applyStepWater(sessionID: string, rawTokens: TokenCounts, model: SessionModelRef | undefined): Promise<void> {
    if (disposed) return
    const total = contextTokens(rawTokens)
    const version = bumpWaterVersion(sessionID)
    if (total <= 0) {
      if (isCurrentWaterVersion(sessionID, version)) {
        writeWater(sessionID, undefined)
        waterFetched.add(sessionID)
      }
      return
    }
    const session = findSession(sessionID)
    const directory = session?.location?.directory ?? context.location?.directory
    let limit: number | undefined
    if (model && directory) {
      try {
        limit = await modelLimits.limitFor(model, directory)
      } catch (limitError) {
        console.error("[session-waterline] failed to read the step model limit", limitError)
      }
      if (disposed || !isCurrentWaterVersion(sessionID, version)) return
    }
    const percent = percentFromLimit(total, limit)
    writeWater(sessionID, percent === undefined ? { tokens: total } : { tokens: total, percent })
    waterFetched.add(sessionID)
    if (!session) scheduleListRefresh(150)
  }

  function handleEvent(event: WaterlineEvent): void {
    switch (event.type) {
      case "session.step.started": {
        const data = event.data
        stepModels.set(data.assistantMessageID, data.model)
        lastStepModels.set(data.sessionID, data.model)
        break
      }
      case "session.step.ended": {
        const data = event.data
        const model = resolveStepModel(data.sessionID, data.assistantMessageID)
        stepModels.delete(data.assistantMessageID)
        void applyStepWater(data.sessionID, data.tokens, model)
        scheduleListRefresh(800)
        break
      }
      case "session.step.failed": {
        const data = event.data
        const model = resolveStepModel(data.sessionID, data.assistantMessageID)
        stepModels.delete(data.assistantMessageID)
        if (data.tokens) void applyStepWater(data.sessionID, data.tokens, model)
        else scheduleWaterRefetch(data.sessionID, 200)
        scheduleListRefresh(800)
        break
      }
      case "session.compaction.ended": {
        const sessionID = event.data.sessionID
        // After a completed compaction the native formula yields no water until the next assistant step.
        bumpWaterVersion(sessionID)
        writeWater(sessionID, undefined)
        waterFetched.add(sessionID)
        scheduleWaterRefetch(sessionID, 500)
        scheduleListRefresh(600)
        break
      }
      case "session.created": {
        if (event.data.parentID) break
        scheduleListRefresh(150)
        break
      }
      case "session.renamed": {
        const data = event.data
        setSessions((previous) =>
          previous.map((session) => (session.id === data.sessionID ? { ...session, title: data.title } : session)),
        )
        break
      }
      case "session.model.selected": {
        const data = event.data
        lastStepModels.set(data.sessionID, data.model)
        setSessions((previous) =>
          previous.map((session) => (session.id === data.sessionID ? { ...session, model: data.model } : session)),
        )
        break
      }
      case "session.deleted": {
        const sessionID = event.data.sessionID
        bumpWaterVersion(sessionID)
        writeWater(sessionID, undefined)
        waterFetched.delete(sessionID)
        setSessions((previous) => previous.filter((session) => session.id !== sessionID))
        scheduleListRefresh(300)
        if (pinnedIDs().includes(sessionID)) {
          // Best-effort cleanup so missing-pinned backfill stops querying the deleted session.
          void props
            .updatePins((draft) => {
              const ids = Array.isArray(draft.ids) ? draft.ids : []
              if (ids.includes(sessionID)) draft.ids = ids.filter((id) => id !== sessionID)
            })
            .catch((pinError) => console.error("[session-waterline] failed to clean up the pin for a deleted session", pinError))
        }
        break
      }
      case "session.archived": {
        const sessionID = event.data.sessionID
        bumpWaterVersion(sessionID)
        writeWater(sessionID, undefined)
        waterFetched.delete(sessionID)
        setSessions((previous) => previous.filter((session) => session.id !== sessionID))
        scheduleListRefresh(250)
        break
      }
      case "session.unarchived": {
        const sessionID = event.data.sessionID
        waterFetched.delete(sessionID)
        scheduleListRefresh(200)
        scheduleWaterRefetch(sessionID, 600, { fresh: true })
        break
      }
      case "session.moved": {
        const sessionID = event.data.sessionID
        scheduleListRefresh(200)
        scheduleWaterRefetch(sessionID, 300, { fresh: true })
        break
      }
      case "session.revert.staged":
      case "session.revert.cleared":
      case "session.revert.committed": {
        const sessionID = event.data.sessionID
        scheduleWaterRefetch(sessionID, 150, { fresh: true })
        scheduleListRefresh(300)
        break
      }
      case "session.usage.updated": {
        // Lifetime totals changed (cost/updated timestamp); water itself is handled by step/compaction events.
        scheduleListRefresh(1000)
        break
      }
      default:
        break
    }
  }

  // ── reactive view model ─────────────────────────────────────────────────────

  const currentSession = createMemo<RootSession | undefined>(() => {
    const sessionID = props.sessionID
    if (!sessionID) return undefined
    return sessions().find((session) => session.id === sessionID) ?? context.data.session.get(sessionID)
  })

  const viewModel = createMemo(() =>
    buildRows({
      sessions: sessions(),
      water: water(),
      pinnedIDs: pinnedIDs(),
      currentSessionID: props.sessionID,
      currentSession: currentSession(),
      scope: effectiveScope(),
      expanded: props.view.expanded,
      unpinnedLimit: effectiveSettings().unpinnedLimit,
      // Reactive read: `data.session.status` updates the running flag in place.
      isRunning: (sessionID) => context.data.session.status(sessionID) === "running",
    }),
  )

  // Keep water loaded for the viewed session when it only exists in the data store
  // (older than the newest root-session page or list request still pending).
  createEffect(() => {
    if (disposed) return
    const sessionID = props.sessionID
    if (!sessionID) return
    const list = sessions()
    const live = context.data.session.get(sessionID)
    if (!live || !isRootSession(live)) return
    if (list.some((session) => session.id === live.id)) return
    ensureWater(live)
  })

  // Refetch the session list when `maxSessions` changes (skip the initial run: onMount loads once).
  createEffect(() => {
    const maxSessions = effectiveSettings().maxSessions
    if (disposed) return
    if (lastMaxSessions === undefined) {
      lastMaxSessions = maxSessions
      return
    }
    if (lastMaxSessions === maxSessions) return
    lastMaxSessions = maxSessions
    void refreshSessions(false)
  })

  // Fallback polling: restart the interval whenever `pollIntervalMs` changes.
  createEffect(() => {
    const interval = effectiveSettings().pollIntervalMs
    if (disposed) return
    const timer = setInterval(() => {
      if (disposed) return
      void refreshSessions(false)
    }, interval)
    onCleanup(() => clearInterval(timer))
  })

  // ── callbacks ───────────────────────────────────────────────────────────────

  function toggleCollapsed(): void {
    const previous = props.view.collapsed
    const next = !previous
    void props
      .updateView((draft) => {
        draft.collapsed = next
      })
      .catch((viewError) => {
        console.error("[session-waterline] failed to save the collapsed state", viewError)
        void props
          .updateView((draft) => {
            if (draft.collapsed === next) draft.collapsed = previous
          })
          .catch((rollbackError) => console.error("[session-waterline] failed to roll back the collapsed state", rollbackError))
      })
  }

  function toggleScope(): void {
    const previous = effectiveScope()
    const next: WaterlineScope = previous === "all" ? "project" : "all"
    void props
      .updateView((draft) => {
        draft.scope = next
      })
      .catch((viewError) => {
        console.error("[session-waterline] failed to save the scope", viewError)
        void props
          .updateView((draft) => {
            if (normalizeScope(draft.scope) === next) draft.scope = previous
          })
          .catch((rollbackError) => console.error("[session-waterline] failed to roll back the scope", rollbackError))
      })
  }

  function toggleExpanded(): void {
    const previous = props.view.expanded
    const next = !previous
    void props
      .updateView((draft) => {
        draft.expanded = next
      })
      .catch((viewError) => {
        console.error("[session-waterline] failed to save the expanded state", viewError)
        void props
          .updateView((draft) => {
            if (draft.expanded === next) draft.expanded = previous
          })
          .catch((rollbackError) => console.error("[session-waterline] failed to roll back the expanded state", rollbackError))
      })
  }

  function togglePin(sessionID: string): void {
    if (!sessionID) return
    const previous = [...pinnedIDs()]
    const next = previous.includes(sessionID) ? previous.filter((id) => id !== sessionID) : [...previous, sessionID]
    // Optimistic: the storage store updates immediately, persistence is awaited here.
    void props
      .updatePins((draft) => {
        draft.ids = next
      })
      .catch((pinError) => {
        console.error("[session-waterline] failed to save the pin", pinError)
        // Roll back only when the failed value is still the current one.
        void props
          .updatePins((draft) => {
            if (sameIDList(draft.ids, next)) draft.ids = previous
          })
          .catch((rollbackError) => console.error("[session-waterline] failed to roll back the pin", rollbackError))
      })
  }

  function openSession(sessionID: string): void {
    if (!sessionID) return
    context.ui.router.navigate({ type: "session", sessionID })
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────

  onMount(() => {
    const stopListening = context.data.listen(({ details }) => {
      if (disposed) return
      handleEvent(details)
    })
    onCleanup(stopListening)

    void (async () => {
      setLoading(true)
      await refreshSessions(true)
      if (disposed) return
      setLoading(false)
    })()

    onCleanup(() => {
      disposed = true
      if (listRefreshTimer !== undefined) {
        clearTimeout(listRefreshTimer)
        listRefreshTimer = undefined
      }
      for (const timer of waterRefetchTimers.values()) clearTimeout(timer)
      waterRefetchTimers.clear()
    })
  })

  const settings = () => effectiveSettings()

  return (
    <WaterlinePanel
      theme={context.theme}
      rows={viewModel().rows}
      totalCount={viewModel().totalCount}
      pinnedCount={viewModel().pinnedCount}
      hiddenCount={viewModel().hiddenCount}
      canCollapse={viewModel().collapsible}
      scope={effectiveScope()}
      collapsed={props.view.collapsed}
      expanded={props.view.expanded}
      loading={loading()}
      error={error()}
      warnPercent={settings().warnPercent}
      dangerPercent={settings().dangerPercent}
      barCells={settings().barCells}
      onToggleCollapsed={toggleCollapsed}
      onToggleScope={toggleScope}
      onToggleExpanded={toggleExpanded}
      onTogglePin={togglePin}
      onOpen={openSession}
    />
  )
}

export default Plugin.define({
  id: PLUGIN_ID,
  setup(context) {
    // Stores live in plugin setup so settings commands work even when the sidebar is closed.
    const initialSettings = normalizeSettings(context.options)
    // Settings are seeded from `context.options` the first time this store is created;
    // later edits made through `/waterline` are persisted here and take precedence.
    const [settings, updateSettings] = context.storage.store<WaterlineSettings>("preferences", {
      initial: initialSettings,
    })
    const [view, updateView] = context.storage.store<WaterlineView>("view", {
      initial: { scope: initialSettings.defaultScope, collapsed: false, expanded: false },
    })
    const [pins, updatePins] = context.storage.store<PinsState>("pins", { initial: { ids: [] } })

    const dialog = createSettingsDialog(context, { settings, updateSettings, view, updateView })

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: SETTINGS_COMMAND_ID,
          title: "Waterline: Settings",
          group: "Waterline",
          palette: true,
          slash: { name: "waterline", aliases: ["waterline-settings"] },
          run: () => dialog.open(),
        },
      ],
    }))

    return context.ui.slot({
      // Last section of the sidebar content, directly below the preceding section.
      append: "sidebar.content",
      render: (input) => (
        <Waterline
          context={context}
          sessionID={input.sessionID}
          pins={pins}
          updatePins={updatePins}
          view={view}
          updateView={updateView}
          settings={settings}
          updateSettings={updateSettings}
        />
      ),
    })
  },
})
