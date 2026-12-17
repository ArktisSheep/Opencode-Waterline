import type { Context } from "@opencode/plugin/tui/context"
import {
  SETTINGS_LIMITS,
  clampInteger,
  findModelLimit,
  isRootSession,
  mapWithConcurrency,
  missingPinnedIDs,
  percentFromLimit,
  selectLatestUsage,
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

const ASSISTANT_PAGE_LIMIT = 4
const COMPACTION_PAGE_LIMIT = 3
// Revert boundaries are rare: correctness matters more than a couple of extra pages.
const REVERT_FIRST_PAGE_LIMIT = 20
const REVERT_PAGE_LIMIT = 25
const REVERT_MAX_PAGES = 6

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
 * Concurrent loads for one directory share a single in-flight promise.
 */
export function createModelLimits(context: Pick<Context, "client" | "data">): ModelLimits {
  const cache = new Map<string, ModelInfo[]>()
  const inflight = new Map<string, Promise<ModelInfo[]>>()

  async function fetchModels(directory: string): Promise<ModelInfo[]> {
    const location = { directory }
    try {
      const existing = context.data.location.model.list(location)
      if (existing && existing.length > 0) return existing
    } catch (error) {
      console.error("[session-waterline] failed to read the model cache", error)
    }
    try {
      await context.data.location.model.sync(location)
      const synced = context.data.location.model.list(location)
      if (synced && synced.length > 0) return synced
    } catch (error) {
      console.error("[session-waterline] failed to sync the model list", error)
    }
    try {
      const response = await context.client.model.list({ location: { directory } })
      if (Array.isArray(response?.data)) return response.data
    } catch (error) {
      console.error("[session-waterline] failed to fetch the model list", error)
    }
    return []
  }

  async function load(directory: string): Promise<ModelInfo[]> {
    const cached = cache.get(directory)
    if (cached && cached.length > 0) return cached
    const pending = inflight.get(directory)
    if (pending) return pending
    const task = fetchModels(directory).then(
      (models) => {
        inflight.delete(directory)
        if (models.length > 0) cache.set(directory, models)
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
      return cache.get(directory)
    },
    async limitFor(model, directory) {
      if (!model || !model.providerID || !model.id || !directory) return undefined
      const cached = cache.get(directory)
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
  input: { sessionID: string; type: "assistant" | "compaction"; limit: number; cursor?: string },
): Promise<MessagePage> {
  const response = await client.message.list({
    sessionID: input.sessionID,
    type: input.type,
    limit: input.limit,
    order: "desc",
    ...(input.cursor ? { cursor: input.cursor } : {}),
  })
  const data: SessionMessage[] = Array.isArray(response?.data) ? response.data : []
  const next = response?.cursor?.next
  return next ? { data, next } : { data }
}

async function collectMessagePages(
  client: Client,
  sessionID: string,
  type: "assistant" | "compaction",
  done: (messages: readonly SessionMessage[]) => boolean,
): Promise<SessionMessage[]> {
  const collected: SessionMessage[] = []
  let cursor: string | undefined
  for (let page = 0; page < REVERT_MAX_PAGES; page++) {
    const result = await fetchMessagePage(client, {
      sessionID,
      type,
      limit: page === 0 ? REVERT_FIRST_PAGE_LIMIT : REVERT_PAGE_LIMIT,
      cursor,
    })
    collected.push(...result.data)
    if (done(collected)) break
    if (!result.next || result.data.length === 0) break
    cursor = result.next
  }
  return collected
}

function createdTime(message: SessionMessage | undefined): number | undefined {
  const created = message?.time?.created
  return typeof created === "number" && Number.isFinite(created) ? created : undefined
}

/**
 * Resolve the revert boundary timestamp. Returns `{ ok: false }` when the boundary
 * message cannot be read: in that case we prefer showing no water over showing
 * pre-revert water.
 */
async function resolveBoundary(
  client: Client,
  sessionID: string,
  messageID: string,
): Promise<{ ok: true; createdAt: number } | { ok: false }> {
  try {
    const message = await client.session.message.get({ sessionID, messageID })
    const createdAt = createdTime(message as SessionMessage | undefined)
    if (createdAt === undefined) return { ok: false }
    return { ok: true, createdAt }
  } catch {
    return { ok: false }
  }
}

/**
 * Compute the water value for one session using the same formula as the native
 * sidebar (`contextUsage` / `lastAssistantWithUsage`):
 * - newest assistant message with `tokens` defined, strictly newer than the newest
 *   completed compaction, and strictly before the revert boundary (when staged);
 * - tokens = input + output + reasoning + cache.read + cache.write;
 * - model limit from the assistant's `model` ref resolved via the per-directory cache;
 * - percent = Math.round(tokens / limit * 100), undefined without a usable limit.
 */
export async function fetchWater(
  context: Pick<Context, "client">,
  session: WaterSessionRef,
  models: Pick<ModelLimits, "limitFor">,
): Promise<WaterValue | undefined> {
  const client = context.client
  let assistants: SessionMessage[] = []
  let compactions: SessionMessage[] = []
  let boundaryCreatedAt: number | undefined

  const boundaryID = session.revert?.messageID
  if (boundaryID) {
    const boundary = await resolveBoundary(client, session.id, boundaryID)
    if (!boundary.ok) return undefined
    boundaryCreatedAt = boundary.createdAt
    const cutoff = boundary.createdAt
    const olderThanBoundary = (message: SessionMessage): boolean => {
      const created = createdTime(message)
      return created !== undefined && created < cutoff
    }
    const [assistantPages, compactionPages] = await Promise.all([
      collectMessagePages(client, session.id, "assistant", (messages) =>
        messages.some(
          (message) =>
            message.type === "assistant" && message.tokens !== undefined && message.tokens !== null && olderThanBoundary(message),
        ),
      ),
      collectMessagePages(client, session.id, "compaction", (messages) =>
        messages.some((message) => message.type === "compaction" && message.status === "completed" && olderThanBoundary(message)),
      ),
    ])
    assistants = assistantPages
    compactions = compactionPages
  } else {
    const [assistantPage, compactionPage] = await Promise.all([
      fetchMessagePage(client, { sessionID: session.id, type: "assistant", limit: ASSISTANT_PAGE_LIMIT }),
      fetchMessagePage(client, { sessionID: session.id, type: "compaction", limit: COMPACTION_PAGE_LIMIT }),
    ])
    assistants = assistantPage.data
    compactions = compactionPage.data
  }

  const usage = selectLatestUsage({
    assistants,
    compactions,
    boundaryCreatedAt,
  })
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
