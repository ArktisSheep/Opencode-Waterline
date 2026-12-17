// Read-only live API smoke check.
// Mirrors the data layer against the running OpenCode service via `opencode api`
// (GET endpoints only; nothing is written or modified) and prints the top
// waterline rows so the algorithm can be sanity-checked on real sessions.
//
// Usage: node tests/api-smoke.mjs            (optionally OPENCODE_BIN=/path/to/opencode)
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { compileFiles, outputURL } from "./compile.mjs"

const execFileAsync = promisify(execFile)
const opencodeBin = process.env.OPENCODE_BIN ?? "opencode"

/** @param {string[]} args */
async function api(args) {
  const { stdout } = await execFileAsync(opencodeBin, ["api", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
  return JSON.parse(stdout)
}

/** @param {Record<string, string | number | undefined>} params */
function paramArgs(params) {
  const args = []
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    args.push("--param", `${key}=${value}`)
  }
  return args
}

/**
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function mapPool(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = []
  for (let i = 0; i < Math.max(1, Math.min(items.length, limit)); i++) {
    runners.push(
      (async () => {
        for (;;) {
          const index = cursor++
          if (index >= items.length) return
          results[index] = await worker(items[index])
        }
      })(),
    )
  }
  await Promise.all(runners)
  return results
}

async function listMessages(sessionID, type, limit, cursor) {
  const response = await api([
    "session.message.list",
    ...paramArgs({ sessionID, type, limit, order: "desc", cursor }),
  ])
  const data = Array.isArray(response?.data) ? response.data : []
  const next = response?.cursor?.next
  return next ? { data, next } : { data }
}

async function collectMessages(sessionID, type, done) {
  const collected = []
  let cursor
  for (let page = 0; page < 6; page++) {
    const result = await listMessages(sessionID, type, page === 0 ? 20 : 25, cursor)
    collected.push(...result.data)
    if (done(collected)) break
    if (!result.next || result.data.length === 0) break
    cursor = result.next
  }
  return collected
}

async function main() {
  const startedAt = performance.now()
  compileFiles(["src/logic.ts"])
  const logic = await import(outputURL("src/logic.js"))

  // `parentID=null` (literal string, matching the client SDK's encoding of `null`) makes the
  // API return root sessions only; without it the newest 100 entries are mostly subagent
  // child sessions and many older root sessions are missing from the list.
  const listResponse = await api(["session.list", ...paramArgs({ limit: 100, order: "desc", parentID: "null" })])
  const listed = Array.isArray(listResponse?.data) ? listResponse.data : []
  const roots = listed.filter((session) => logic.isRootSession(session))

  const modelResponse = await api(["model.list"])
  const models = Array.isArray(modelResponse?.data) ? modelResponse.data : []

  async function waterFor(session) {
    let assistants = []
    let compactions = []
    let boundaryCreatedAt

    const boundaryID = session.revert?.messageID
    if (boundaryID) {
      let boundary
      try {
        boundary = await api(["session.message.get", ...paramArgs({ sessionID: session.id, messageID: boundaryID })])
      } catch {
        return undefined
      }
      const createdAt = boundary?.time?.created
      if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return undefined
      boundaryCreatedAt = createdAt
      const olderThanBoundary = (message) => {
        const created = message?.time?.created
        return typeof created === "number" && Number.isFinite(created) && created < createdAt
      }
      const [assistantPages, compactionPages] = await Promise.all([
        collectMessages(session.id, "assistant", (messages) =>
          messages.some((m) => m.type === "assistant" && m.tokens != null && olderThanBoundary(m)),
        ),
        collectMessages(session.id, "compaction", (messages) =>
          messages.some((m) => m.type === "compaction" && m.status === "completed" && olderThanBoundary(m)),
        ),
      ])
      assistants = assistantPages
      compactions = compactionPages
    } else {
      const [assistantPage, compactionPage] = await Promise.all([
        listMessages(session.id, "assistant", 4),
        listMessages(session.id, "compaction", 3),
      ])
      assistants = assistantPage.data
      compactions = compactionPage.data
    }

    const usage = logic.selectLatestUsage({ assistants, compactions, boundaryCreatedAt })
    if (!usage) return undefined
    const directory = session.location?.directory
    const modelLimit = directory ? logic.findModelLimit(models, usage.model) : undefined
    const percent = logic.percentFromLimit(usage.tokens, modelLimit)
    return percent === undefined ? { tokens: usage.tokens } : { tokens: usage.tokens, percent }
  }

  const results = await mapPool(roots, 8, async (session) => {
    try {
      return { session, water: await waterFor(session) }
    } catch (error) {
      return { session, water: undefined, error: error instanceof Error ? error.message : String(error) }
    }
  })

  const failures = results.filter((entry) => entry.error)
  const water = new Map()
  for (const entry of results) {
    if (entry.water) water.set(entry.session.id, entry.water)
  }
  const tokensOnly = [...water.values()].filter((value) => value.percent === undefined).length

  const preferredCurrent = process.env.WATERLINE_SMOKE_SESSION
  const currentSessionID = roots.find((session) => session.id === preferredCurrent)?.id ?? roots[0]?.id
  const view = logic.buildRows({
    sessions: roots,
    water,
    pinnedIDs: [],
    currentSessionID,
    scope: "all",
    expanded: true,
  })
  const ranked = view.rows.filter((row) => row.rank !== undefined).sort((a, b) => a.rank - b.rank)

  const clean = (text) => String(text ?? "").replace(/\s+/g, " ").trim()
  const elapsed = ((performance.now() - startedAt) / 1000).toFixed(2)
  console.log(`listed=${listed.length} rootSessions=${roots.length} models=${models.length} elapsed=${elapsed}s`)
  console.log(
    `water=${water.size} ranked=${ranked.length} tokensWithoutPercent=${tokensOnly} noWater=${roots.length - water.size} failures=${failures.length}`,
  )
  if (failures.length > 0) {
    for (const failure of failures.slice(0, 5)) {
      console.log(`  failed ${failure.session.id}: ${failure.error}`)
    }
  }
  console.log("Top 5 waterlines (rank | percent | tokens | id | title):")
  for (const row of ranked.slice(0, 5)) {
    console.log(`#${row.rank} | ${logic.formatPercent(row.percent)} | ${row.tokens} | ${row.id} | ${clean(row.title)}`)
  }
  console.log("Next 5:")
  for (const row of ranked.slice(5, 10)) {
    console.log(`#${row.rank} | ${logic.formatPercent(row.percent)} | ${row.tokens} | ${row.id} | ${clean(row.title)}`)
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
