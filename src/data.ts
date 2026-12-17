import type { Context } from "@opencode/plugin/tui/context"
import {
  SETTINGS_LIMITS,
  clampInteger,
  findModelLimit,
  isRootSession,
  mapWithConcurrency,
  missingPinnedIDs,
  percentFromLimit,
  scanUsagePage,
  startUsageScan,
  type ModelLimitLike,
  type ModelRefLike,
  type WaterValue,
} from "./logic"

// Types are derived from the plugin Context so this package never imports @opencode/client directly.
type Client = Context["client"]

export type RootSession = Awaited<ReturnType<Client["session"]["list"]>>["data"][number]
export type SessionMessage = Awaited<ReturnType<Client["message"]["list"]>>["data"][number]
export type ModelInfo = Awaited<ReturnType<Client["model"]["list"]>>["data"][number]

/** Default max root sessions fetched for the leaderboard (the settings `maxSessions` default). */
export const ROOT_SESSION_LIMIT = 100
/**
 * The API expects the literal string `"null"` for `parentID` to mean "root sessions only";
 * the client SDK encodes `null` as `"null"`. Without this filter the newest entries are
 * dominated by subagent child sessions and many older root sessions would be missing.
 */
const ROOT_SESSION_PARENT_FILTER = null
/** Sanitize a requested root-session limit into the supported `maxSessions` range (10–500). */
export function clampSessionLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return ROOT_SESSION_LIMIT
  return clampInteger(limit, SETTINGS_LIMITS.maxSessions.min, SETTINGS_LIMITS.maxSessions.max)
}
/** Concurrency used while loading water levels during the initial pass. */
export const WATER_CONCURRENCY = 6
const PINNED_FETCH_CONCURRENCY = 4

/** Messages per page while scanning newest-first; scanning stops at the first decisive message. */
const MESSAGE_PAGE_LIMIT = 30
/** An empty but successfully resolved model list is cached briefly so it can recover later. */
const EMPTY_MODEL_CACHE_TTL_MS = 30_000

export type WaterSessionRef = {
  id: string
  location?: { directory?: string | null } | null
  revert?: { messageID?: string | null } | null
  model?: ModelRefLike | null
}

// ── Sessions ─────────────────────────────────────────────────────────────────

export async function fetchSessionByID(
  context: Pick<Context, "client">,
  sessionID: string,
): Promise<RootSession | undefined> {
  try {
    const session = await context.client.session.get({ sessionID })
    return session ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Fetch top-level, non-archived sessions (newest `limit` root sessions across projects,
 * default 100, clamped to 10–500) and backfill pinned sessions that are missing from that
 * page (older than the newest `limit` root sessions, or outside the limit).
 * `parentID: null` makes the API filter to root sessions server-side (sent as `parentID=null`);
 * without it the newest entries include subagent child sessions, leaving far fewer roots.
 * `archived: false` keeps archived sessions from consuming page slots server-side.
 * Missing pinned sessions that cannot be fetched are silently ignored.
 */
export async function fetchRootSessions(
  context: Pick<Context, "client">,
  pinnedIDs: readonly string[] = [],
  limit: number = ROOT_SESSION_LIMIT,
): Promise<RootSession[]> {
  const response = await context.client.session.list({
    limit: clampSessionLimit(limit),
    order: "desc",
    parentID: ROOT_SESSION_PARENT_FILTER,
    archived: false,
  })
  const listed: RootSession[] = Array.isArray(response?.data) ? response.data : []
  const roots = listed.filter((session) => isRootSession(session))

  const missing = missingPinnedIDs(listed, pinnedIDs)
  if (missing.length === 0) return roots

  const extras = await mapWithConcurrency(missing, PINNED_FETCH_CONCURRENCY, async (sessionID) => {
    try {
      const session = await context.client.session.get({ sessionID })
      return session && isRootSession(session) ? session : undefined
    } catch {
      return undefined
    }
  })

  const seen = new Set(roots.map((session) => session.id))
  for (const session of extras) {
    if (!session || seen.has(session.id)) continue
    seen.add(session.id)
    roots.push(session)
  }
  return roots
}

// ── Model limits (cached per directory) ──────────────────────────────────────

export type ModelLimits = {
  /** Load (or return cached) model list for a session directory. */
  load(directory: string): Promise<readonly ModelInfo[]>
  /** Synchronous cache peek; undefined when the directory was not loaded yet. */
  peek(directory: string): readonly ModelInfo[] | undefined
  /** Resolve `limit.context` for a model ref at a directory, loading the list on demand. */
  limitFor(model: ModelRefLike | null | undefined, directory: string | null | undefined): Promise<number | undefined>
  clear(directory?: string): void
}

/**
 * Per-directory model cache:
 * 1. `context.data.location.model.list(location)` (already synced reactive store);
 * 2. `context.data.location.model.sync(location)` then list again;
 * 3. fallback `context.client.model.list({ location: { directory } })`.
 * Concurrent loads for one directory share a single in-flight promise. Non-empty
 * results are cached for the plugin lifetime; a resolved empty list is cached only
 * briefly, and a total failure is not cached so it is retried on the next lookup.
 */
export function createModelLimits(context: Pick<Context, "client" | "data">): ModelLimits {
  type CacheEntry = { models: ModelInfo[]; expiresAt?: number }
  const cache = new Map<string, CacheEntry>()
  const inflight = new Map<string, Promise<ModelInfo[]>>()

  function readCache(directory: string): ModelInfo[] | undefined {
    const entry = cache.get(directory)
    if (!entry) return undefined
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      cache.delete(directory)
      return undefined
    }
    return entry.models
  }

  function writeCache(directory: string, models: ModelInfo[]): void {
    if (models.length > 0) cache.set(directory, { models })
    else cache.set(directory, { models, expiresAt: Date.now() + EMPTY_MODEL_CACHE_TTL_MS })
  }

  async function fetchModels(directory: string): Promise<{ models: ModelInfo[]; resolved: boolean }> {
    const location = { directory }
    try {
      const existing = context.data.location.model.list(location)
      if (existing && existing.length > 0) return { models: existing, resolved: true }
    } catch (error) {
      console.error("[session-waterline] failed to read the model cache", error)
    }
    try {
      await context.data.location.model.sync(location)
      const synced = context.data.location.model.list(location)
      if (synced && synced.length > 0) return { models: synced, resolved: true }
    } catch (error) {
      console.error("[session-waterline] failed to sync the model list", error)
    }
    try {
      const response = await context.client.model.list({ location: { directory } })
      if (Array.isArray(response?.data)) return { models: response.data, resolved: true }
    } catch (error) {
      console.error("[session-waterline] failed to fetch the model list", error)
    }
    return { models: [], resolved: false }
  }

  async function load(directory: string): Promise<ModelInfo[]> {
    const cached = readCache(directory)
    if (cached) return cached
    const pending = inflight.get(directory)
    if (pending) return pending
    const task = fetchModels(directory).then(
      ({ models, resolved }) => {
        inflight.delete(directory)
        if (resolved) writeCache(directory, models)
        return models
      },
      (error) => {
        inflight.delete(directory)
        throw error
      },
    )
    inflight.set(directory, task)
    return task
  }

  return {
    load,
    peek(directory) {
      return readCache(directory)
    },
    async limitFor(model, directory) {
      if (!model || !model.providerID || !model.id || !directory) return undefined
      const cached = readCache(directory)
      if (cached) return findModelLimit(cached as ModelLimitLike[], model)
      const models = await load(directory)
      return findModelLimit(models as ModelLimitLike[], model)
    },
    clear(directory) {
      if (directory === undefined) {
        cache.clear()
        inflight.clear()
        return
      }
      cache.delete(directory)
      inflight.delete(directory)
    },
  }
}

// ── Messages → water ─────────────────────────────────────────────────────────

type MessagePage = { data: SessionMessage[]; next?: string }

async function fetchMessagePage(
  client: Client,
  input: { sessionID: string; limit: number; cursor?: string },
): Promise<MessagePage> {
  // The API rejects `cursor` combined with `order`; the cursor already encodes order/direction.
  const response = await client.message.list({
    sessionID: input.sessionID,
    limit: input.limit,
    ...(input.cursor ? { cursor: input.cursor } : { order: "desc" }),
  })
  const data: SessionMessage[] = Array.isArray(response?.data) ? response.data : []
  const next = response?.cursor?.next
  return next ? { data, next } : { data }
}

/**
 * Compute the water value for one session using the same formula as the native
 * sidebar (`contextUsage` / `lastAssistantWithUsage`):
 * - newest assistant message with `tokens` defined, newer than the newest completed
 *   compaction, and before the revert boundary (exclusive, matched by message id);
 * - tokens = input + output + reasoning + cache.read + cache.write;
 * - model limit from the assistant's `model` ref resolved via the per-directory cache;
 * - percent = Math.round(tokens / limit * 100), undefined without a usable limit.
 *
 * Scans newest-first pages of mixed messages so message order (not timestamps)
 * decides compaction/boundary ordering, and keeps paging until the first decisive
 * message (or the end of history) instead of stopping at a fixed recent window.
 */
export async function fetchWater(
  context: Pick<Context, "client">,
  session: WaterSessionRef,
  models: Pick<ModelLimits, "limitFor">,
): Promise<WaterValue | undefined> {
  const client = context.client
  const boundaryID = session.revert?.messageID
  let scan = startUsageScan(boundaryID)
  let cursor: string | undefined
  const seenCursors = new Set<string>()
  while (!scan.done) {
    const page = await fetchMessagePage(client, { sessionID: session.id, limit: MESSAGE_PAGE_LIMIT, cursor })
    scan = scanUsagePage(scan, page.data)
    if (scan.done || page.data.length === 0 || !page.next || seenCursors.has(page.next)) break
    seenCursors.add(page.next)
    cursor = page.next
  }

  const usage = scan.done ? scan.usage : undefined
  if (!usage) return undefined

  const directory = session.location?.directory
  let modelLimit: number | undefined
  if (usage.model && directory) {
    try {
      modelLimit = await models.limitFor(usage.model, directory)
    } catch (error) {
      console.error("[session-waterline] failed to resolve the model context limit", error)
    }
  }
  const percent = percentFromLimit(usage.tokens, modelLimit)
  return percent === undefined ? { tokens: usage.tokens } : { tokens: usage.tokens, percent }
}
