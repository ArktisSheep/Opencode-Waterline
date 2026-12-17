import type { WaterlineRow, WaterlineScope, WaterlineSettings } from "./types"

/** Default number of unpinned rows shown while the panel is not expanded. */
export const UNPINNED_LIMIT = 8
/** Placeholder title used when a session has no (or a blank) title. */
export const UNTITLED_SESSION = "Untitled session"

// ── Settings (defaults, ranges, normalization) ───────────────────────────────

/** Built-in defaults for every user-adjustable setting. */
export const DEFAULT_SETTINGS: WaterlineSettings = {
  defaultScope: "project",
  unpinnedLimit: 8,
  warnPercent: 30,
  dangerPercent: 40,
  barCells: 5,
  maxSessions: 100,
  pollIntervalMs: 30000,
}

/** Inclusive integer ranges accepted for each numeric setting. */
export const SETTINGS_LIMITS = {
  unpinnedLimit: { min: 1, max: 50 },
  warnPercent: { min: 1, max: 98 },
  dangerPercent: { min: 2, max: 99 },
  barCells: { min: 1, max: 12 },
  maxSessions: { min: 10, max: 500 },
  pollIntervalMs: { min: 5000, max: 600000 },
} as const satisfies Record<string, { min: number; max: number }>

/** Round to the nearest integer and clamp into `[min, max]`. */
export function clampInteger(value: number, min: number, max: number): number {
  const rounded = Math.round(value)
  return Math.min(max, Math.max(min, rounded))
}

/** Strict integer input parser for settings prompts (`"12"` ok, `"3.5"` / `"abc"` / `""` rejected). */
export function parseIntegerInput(input: unknown): number | undefined {
  if (typeof input !== "string") return undefined
  const trimmed = input.trim()
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.length === 0) return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function normalizeInteger(value: unknown, range: { min: number; max: number }, fallback: number): number {
  const parsed = coerceNumber(value)
  if (parsed === undefined) return fallback
  return clampInteger(parsed, range.min, range.max)
}

/** Normalize an arbitrary scope value (`"all"` / `"project"`, trimmed and case-insensitive). */
export function normalizeScope(value: unknown): WaterlineScope {
  const scopeText = typeof value === "string" ? value.trim().toLowerCase() : ""
  return scopeText === "all" || scopeText === "project" ? scopeText : DEFAULT_SETTINGS.defaultScope
}

/**
 * Coerce arbitrary input (e.g. `context.options` or a hand-edited storage file) into a
 * complete, valid `WaterlineSettings`:
 * - non-object input is treated as `{}`;
 * - numbers and numeric strings are rounded to integers and clamped into their range
 *   (invalid, non-finite, boolean or missing values fall back to the default);
 * - `defaultScope` only accepts `"all"` / `"project"` (trimmed, case-insensitive), else default;
 * - when `warnPercent >= dangerPercent` both fall back to defaults (30 / 40).
 */
export function normalizeSettings(raw: unknown): WaterlineSettings {
  const source: Record<string, unknown> =
    raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

  const defaultScope = normalizeScope(source.defaultScope)

  const unpinnedLimit = normalizeInteger(source.unpinnedLimit, SETTINGS_LIMITS.unpinnedLimit, DEFAULT_SETTINGS.unpinnedLimit)
  const barCells = normalizeInteger(source.barCells, SETTINGS_LIMITS.barCells, DEFAULT_SETTINGS.barCells)
  const maxSessions = normalizeInteger(source.maxSessions, SETTINGS_LIMITS.maxSessions, DEFAULT_SETTINGS.maxSessions)
  const pollIntervalMs = normalizeInteger(source.pollIntervalMs, SETTINGS_LIMITS.pollIntervalMs, DEFAULT_SETTINGS.pollIntervalMs)

  let warnPercent = normalizeInteger(source.warnPercent, SETTINGS_LIMITS.warnPercent, DEFAULT_SETTINGS.warnPercent)
  let dangerPercent = normalizeInteger(source.dangerPercent, SETTINGS_LIMITS.dangerPercent, DEFAULT_SETTINGS.dangerPercent)
  if (warnPercent >= dangerPercent) {
    warnPercent = DEFAULT_SETTINGS.warnPercent
    dangerPercent = DEFAULT_SETTINGS.dangerPercent
  }

  return { defaultScope, unpinnedLimit, warnPercent, dangerPercent, barCells, maxSessions, pollIntervalMs }
}

// ── Token / water math ───────────────────────────────────────────────────────

export type TokenCounts = {
  input?: number | null
  output?: number | null
  reasoning?: number | null
  cache?: { read?: number | null; write?: number | null } | null
} | null | undefined

export type ModelRefLike = {
  providerID?: string | null
  id?: string | null
}

export type ModelLimitLike = {
  providerID?: string | null
  id?: string | null
  limit?: { context?: number | null } | null
}

/** Water value for one session, mirroring the native sidebar `contextUsage` result. */
export type WaterValue = {
  tokens: number
  /** Rounded percentage; undefined when the model limit is unknown. */
  percent?: number
}

export type WaterMessageLike = {
  id?: string
  type?: string
  status?: string
  tokens?: TokenCounts
  time?: { created?: number | null } | null
  model?: ModelRefLike | null
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function tokenPart(value: unknown): number {
  const n = finiteNumber(value)
  return n !== undefined && n > 0 ? n : 0
}

/**
 * Context tokens of a single assistant step:
 * `input + output + reasoning + cache.read + cache.write`.
 * Missing, non-finite or negative parts count as 0.
 */
export function contextTokens(tokens: TokenCounts): number {
  if (!tokens) return 0
  return (
    tokenPart(tokens.input) +
    tokenPart(tokens.output) +
    tokenPart(tokens.reasoning) +
    tokenPart(tokens.cache?.read) +
    tokenPart(tokens.cache?.write)
  )
}

/**
 * `Math.round(tokens / limit * 100)`; undefined when tokens or limit are unusable.
 * Matches the native formula (no clamping).
 */
export function percentFromLimit(tokens: number, limit: number | null | undefined): number | undefined {
  const total = finiteNumber(tokens)
  const max = finiteNumber(limit)
  if (total === undefined || total <= 0) return undefined
  if (max === undefined || max <= 0) return undefined
  return Math.round((total / max) * 100)
}

/**
 * Exact port of `@opencode/client/solid` `lastAssistantWithUsage`:
 * given messages in chronological order (oldest first), return the last assistant
 * with `tokens` defined that sits after the last completed compaction and before
 * the revert boundary (exclusive, matched by message id).
 */
export function pickLastAssistantWithUsage<M extends WaterMessageLike>(
  messages: readonly M[],
  boundaryID?: string | null,
): M | undefined {
  const boundaryIndex = boundaryID ? messages.findIndex((message) => message.id === boundaryID) : -1
  if (boundaryID && boundaryIndex === -1) return undefined
  const end = boundaryIndex === -1 ? messages.length : boundaryIndex
  const compactionIndex = messages.findLastIndex(
    (message, index) => message.type === "compaction" && message.status === "completed" && index < end,
  )
  return messages.findLast(
    (message, index) =>
      message.type === "assistant" && message.tokens !== undefined && message.tokens !== null && index > compactionIndex && index < end,
  )
}

export type LatestWaterInput = {
  /** Assistant messages ordered newest first (as returned by the API with `order: "desc"`). */
  assistants: readonly WaterMessageLike[]
  /** Compaction messages ordered newest first. */
  compactions?: readonly WaterMessageLike[]
  /** `time.created` of the revert boundary message; messages at/after it are ignored. */
  boundaryCreatedAt?: number | null
  /** True when a revert boundary exists but could not be resolved: never fall back to pre-boundary water. */
  boundaryUnresolved?: boolean
}

export type LatestUsage = {
  tokens: number
  model?: ModelRefLike
  created?: number
}

/**
 * Lightweight descendant of `lastAssistantWithUsage` for the desc-ordered pages the
 * TUI plugin fetches:
 * - newest completed compaction within the boundary vs the newest assistant with tokens
 *   within the boundary;
 * - the assistant must be strictly newer than that compaction, otherwise there is no water;
 * - tokens <= 0 yields no water at all.
 */
export function selectLatestUsage(input: LatestWaterInput): LatestUsage | undefined {
  if (input.boundaryUnresolved) return undefined
  const hasBoundary = input.boundaryCreatedAt !== undefined && input.boundaryCreatedAt !== null
  const boundary = hasBoundary ? finiteNumber(input.boundaryCreatedAt) : undefined
  if (hasBoundary && boundary === undefined) return undefined
  const withinBoundary = (created: number | undefined): boolean => {
    if (!hasBoundary) return true
    return created !== undefined && boundary !== undefined && created < boundary
  }

  let hasCompaction = false
  let compactionTime: number | undefined
  for (const message of input.compactions ?? []) {
    if (message.type !== undefined && message.type !== "compaction") continue
    if (message.status !== "completed") continue
    const created = finiteNumber(message.time?.created)
    if (hasBoundary && !withinBoundary(created)) continue
    hasCompaction = true
    compactionTime = created
    break
  }

  let picked: WaterMessageLike | undefined
  for (const message of input.assistants) {
    if (message.type !== undefined && message.type !== "assistant") continue
    if (message.tokens === undefined || message.tokens === null) continue
    const created = finiteNumber(message.time?.created)
    if (hasBoundary && !withinBoundary(created)) continue
    picked = message
    break
  }
  if (!picked) return undefined

  const tokens = contextTokens(picked.tokens)
  if (tokens <= 0) return undefined

  const assistantTime = finiteNumber(picked.time?.created)
  if (hasCompaction) {
    // The assistant has to be strictly newer than the latest completed compaction.
    if (assistantTime === undefined || compactionTime === undefined || assistantTime <= compactionTime) return undefined
  }

  const usage: LatestUsage = { tokens }
  if (picked.model) usage.model = picked.model
  if (assistantTime !== undefined) usage.created = assistantTime
  return usage
}

/**
 * Stateful scan over newest-first mixed message pages, mirroring `pickLastAssistantWithUsage`
 * without relying on timestamps: walk messages newer→older, skip everything up to and
 * including the revert boundary (when set), then stop at the first relevant message:
 * - the newest assistant with `tokens` defined wins (tokens <= 0 means no water);
 * - a completed compaction encountered first means no assistant follows it, so no water;
 * - running/failed compactions and assistants without tokens are skipped.
 * Order within a page resolves equal timestamps exactly like the native chronological list.
 */
export type UsageScanState = {
  readonly boundaryID?: string
  readonly boundarySeen: boolean
  readonly done: boolean
  readonly usage?: LatestUsage
}

export function startUsageScan(boundaryID?: string | null): UsageScanState {
  const id = typeof boundaryID === "string" && boundaryID.length > 0 ? boundaryID : undefined
  return { boundaryID: id, boundarySeen: id === undefined, done: false }
}

export function scanUsagePage(state: UsageScanState, messages: readonly WaterMessageLike[]): UsageScanState {
  if (state.done) return state
  let boundarySeen = state.boundarySeen
  for (const message of messages) {
    if (!boundarySeen) {
      if (message.id === state.boundaryID) boundarySeen = true
      continue
    }
    if (message.type === "compaction") {
      if (message.status === "completed") return { boundaryID: state.boundaryID, boundarySeen, done: true }
      continue
    }
    if (message.type !== "assistant") continue
    if (message.tokens === undefined || message.tokens === null) continue
    const tokens = contextTokens(message.tokens)
    if (tokens <= 0) return { boundaryID: state.boundaryID, boundarySeen, done: true }
    const usage: LatestUsage = { tokens }
    if (message.model) usage.model = message.model
    const created = finiteNumber(message.time?.created)
    if (created !== undefined) usage.created = created
    return { boundaryID: state.boundaryID, boundarySeen, done: true, usage }
  }
  return { boundaryID: state.boundaryID, boundarySeen, done: false }
}

export type WaterFromLatestInput = LatestWaterInput & {
  modelLimit?: number | null
}

/**
 * Water value from newest-first message pages:
 * `percent = Math.round(tokens / limit * 100)`, or `percent: undefined` when the
 * model limit is missing / not positive. Returns undefined when there is no water
 * (no assistant with tokens, tokens <= 0, or compaction newer than the assistant).
 */
export function computeWaterFromLatest(input: WaterFromLatestInput): WaterValue | undefined {
  const usage = selectLatestUsage(input)
  if (!usage) return undefined
  const percent = percentFromLimit(usage.tokens, input.modelLimit)
  return percent === undefined ? { tokens: usage.tokens } : { tokens: usage.tokens, percent }
}

/** Match a model ref (`providerID` + `id`) against a model list and return `limit.context`. */
export function findModelLimit(
  models: readonly ModelLimitLike[] | null | undefined,
  model: ModelRefLike | null | undefined,
): number | undefined {
  if (!models || !model || !model.providerID || !model.id) return undefined
  for (const item of models) {
    if (!item || item.providerID !== model.providerID || item.id !== model.id) continue
    const limit = finiteNumber(item.limit?.context)
    return limit !== undefined && limit > 0 ? limit : undefined
  }
  return undefined
}

/** Format helper used by tests / optional diagnostics: `43%` or `—`. */
export function formatPercent(percent: number | null | undefined): string {
  const value = finiteNumber(percent)
  return value === undefined ? "—" : `${value}%`
}

// ── Session list helpers ─────────────────────────────────────────────────────

export type RootSessionLike = {
  parentID?: string | null
  time?: { archived?: number | null } | null
}

/** Top-level (non-subagent), non-archived session. */
export function isRootSession(session: RootSessionLike | null | undefined): boolean {
  if (!session) return false
  if (session.parentID) return false
  return session.time?.archived === undefined || session.time?.archived === null
}

/** Pinned ids that are not part of the fetched session list (deduped, input order). */
export function missingPinnedIDs(sessions: readonly { id: string }[], pinnedIDs: readonly string[]): string[] {
  const present = new Set<string>()
  for (const session of sessions) present.add(session.id)
  const seen = new Set<string>()
  const missing: string[] = []
  for (const id of pinnedIDs) {
    if (typeof id !== "string" || id.length === 0) continue
    if (present.has(id) || seen.has(id)) continue
    seen.add(id)
    missing.push(id)
  }
  return missing
}

export type ScopeSessionLike = {
  projectID?: string | null
  location?: { directory?: string | null } | null
}

/**
 * Scope filter: `"all"` keeps everything; `"project"` matches `projectID` and falls
 * back to `location.directory` when the current session has no project id.
 * Without any info about the current session nothing is hidden.
 */
export function matchesScope(
  session: ScopeSessionLike,
  current: ScopeSessionLike | null | undefined,
  scope: WaterlineScope,
): boolean {
  if (scope === "all") return true
  if (!current) return true
  if (current.projectID) return session.projectID === current.projectID
  if (current.location?.directory) return session.location?.directory === current.location.directory
  return true
}

// ── Row building (ordering, ranking, pinning, limits) ────────────────────────

export type SessionLike = ScopeSessionLike & {
  id: string
  title?: string | null
  parentID?: string | null
  model?: ModelRefLike | null
  time?: { created?: number | null; updated?: number | null; archived?: number | null } | null
  revert?: { messageID?: string | null } | null
}

export type BuildRowsInput = {
  sessions: readonly SessionLike[]
  water: ReadonlyMap<string, WaterValue | undefined>
  /** Durable pinned ids; duplicates and unknown ids are ignored for display. */
  pinnedIDs: readonly string[]
  currentSessionID?: string
  /** Optional snapshot of the current session when it is not in `sessions` yet. */
  currentSession?: SessionLike
  scope: WaterlineScope
  expanded: boolean
  isRunning?: (sessionID: string) => boolean
  unpinnedLimit?: number
}

export type BuildRowsResult = {
  rows: WaterlineRow[]
  totalCount: number
  pinnedCount: number
  hiddenCount: number
  /** True when collapsing would actually hide at least one unpinned row. */
  collapsible: boolean
}

type Entry = {
  id: string
  session: SessionLike
  water?: WaterValue
  percent?: number
  rank?: number
  pinned: boolean
  updated: number
}

function compareIDs(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Ranked first by percent desc, unknown last, tie by updated desc, then id asc (stable). */
function compareEntries(a: Entry, b: Entry): number {
  const aHas = a.percent !== undefined
  const bHas = b.percent !== undefined
  if (aHas && bHas) {
    const byPercent = (b.percent as number) - (a.percent as number)
    if (byPercent !== 0) return byPercent
  } else if (aHas !== bHas) {
    return aHas ? -1 : 1
  }
  if (b.updated !== a.updated) return b.updated - a.updated
  return compareIDs(a.id, b.id)
}

function toRow(entry: Entry, currentID: string | undefined, isRunning?: (sessionID: string) => boolean): WaterlineRow {
  const rawTitle = entry.session.title
  const title = typeof rawTitle === "string" && rawTitle.trim().length > 0 ? rawTitle.trim() : UNTITLED_SESSION
  const row: WaterlineRow = {
    id: entry.id,
    title,
    pinned: entry.pinned,
    current: entry.id === currentID,
    running: isRunning ? Boolean(isRunning(entry.id)) : false,
  }
  if (entry.percent !== undefined) row.percent = entry.percent
  const tokens = finiteNumber(entry.water?.tokens)
  if (tokens !== undefined) row.tokens = tokens
  if (entry.rank !== undefined) row.rank = entry.rank
  return row
}

/**
 * Build the final ordered/limited row list for `WaterlinePanel`.
 *
 * Rules:
 * - candidates: top-level, non-archived sessions in scope (+ current session snapshot if missing);
 * - rank: 1-based global rank among sessions with a percent, percent desc then updated desc;
 * - order: pinned first, then unpinned; inside each group ranked (percent desc) then unknown,
 *   tie broken by updated desc, then id asc for determinism;
 * - limit: `expanded=false` shows all pinned + top `UNPINNED_LIMIT` unpinned, plus the current
 *   session when it is in scope but would otherwise be hidden; `hiddenCount` only counts
 *   unpinned rows that are actually not shown;
 * - `title` falls back to `UNTITLED_SESSION`.
 */
export function buildRows(input: BuildRowsInput): BuildRowsResult {
  const currentID = input.currentSessionID
  const pinSet = new Set(input.pinnedIDs)
  const currentFromList = currentID ? input.sessions.find((s) => s.id === currentID) : undefined
  const currentFromParam = input.currentSession && input.currentSession.id === currentID ? input.currentSession : undefined
  const currentInfo = currentFromList ?? currentFromParam

  const candidates: SessionLike[] = []
  const seen = new Set<string>()
  for (const session of input.sessions) {
    if (!session || typeof session.id !== "string" || session.id.length === 0) continue
    if (seen.has(session.id)) continue
    if (!isRootSession(session)) continue
    seen.add(session.id)
    candidates.push(session)
  }
  if (currentFromParam && !seen.has(currentFromParam.id) && isRootSession(currentFromParam)) {
    seen.add(currentFromParam.id)
    candidates.push(currentFromParam)
  }

  const scoped = candidates.filter((session) => matchesScope(session, currentInfo, input.scope))

  const entries: Entry[] = scoped.map((session) => {
    const water = input.water.get(session.id)
    const rawPercent = finiteNumber(water?.percent)
    return {
      id: session.id,
      session,
      water,
      percent: rawPercent,
      pinned: pinSet.has(session.id),
      updated: finiteNumber(session.time?.updated) ?? 0,
    }
  })

  // Global ranking among sessions with water data (percent defined).
  const ranked = entries.filter((entry) => entry.percent !== undefined).sort(compareEntries)
  ranked.forEach((entry, index) => {
    entry.rank = index + 1
  })

  const pinned = entries.filter((entry) => entry.pinned).sort(compareEntries)
  const unpinned = entries.filter((entry) => !entry.pinned).sort(compareEntries)

  const limitValue = input.unpinnedLimit === undefined ? UNPINNED_LIMIT : Math.floor(input.unpinnedLimit)
  const limit = Number.isFinite(limitValue) ? Math.max(0, limitValue) : UNPINNED_LIMIT

  let collapsedVisible = unpinned.slice(0, limit)
  if (currentID && !collapsedVisible.some((entry) => entry.id === currentID)) {
    const currentEntry = unpinned.find((entry) => entry.id === currentID)
    if (currentEntry) collapsedVisible = [...collapsedVisible, currentEntry]
  }
  const hiddenWhenCollapsed = unpinned.length - collapsedVisible.length

  const visibleUnpinned = input.expanded ? unpinned : collapsedVisible
  const hiddenCount = input.expanded ? 0 : hiddenWhenCollapsed

  const rows = [...pinned, ...visibleUnpinned].map((entry) => toRow(entry, currentID, input.isRunning))
  return {
    rows,
    totalCount: scoped.length,
    pinnedCount: pinned.length,
    hiddenCount,
    collapsible: hiddenWhenCollapsed > 0,
  }
}

// ── Async utility ────────────────────────────────────────────────────────────

/** Run `worker` over `items` with at most `limit` concurrent tasks, preserving output order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  if (items.length === 0) return results
  const width = Math.max(1, Math.min(items.length, Number.isFinite(limit) ? Math.floor(limit) : 1))
  let cursor = 0
  let failed = false
  let firstError: unknown

  const runners: Promise<void>[] = []
  for (let workerIndex = 0; workerIndex < width; workerIndex++) {
    runners.push(
      (async () => {
        for (;;) {
          if (failed) return
          const index = cursor++
          if (index >= items.length) return
          try {
            results[index] = await worker(items[index], index)
          } catch (error) {
            if (!failed) {
              failed = true
              firstError = error
            }
            return
          }
        }
      })(),
    )
  }
  await Promise.all(runners)
  if (failed) throw firstError
  return results
}
