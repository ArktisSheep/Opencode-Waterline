import assert from "node:assert/strict"
import test from "node:test"
import {
  DEFAULT_SETTINGS,
  SETTINGS_LIMITS,
  UNPINNED_LIMIT,
  UNTITLED_SESSION,
  buildRows,
  clampInteger,
  computeWaterFromLatest,
  contextTokens,
  findModelLimit,
  formatPercent,
  isRootSession,
  mapWithConcurrency,
  matchesScope,
  missingPinnedIDs,
  normalizeScope,
  normalizeSettings,
  parseIntegerInput,
  percentFromLimit,
  pickLastAssistantWithUsage,
  scanUsagePage,
  selectLatestUsage,
  startUsageScan,
  type ModelLimitLike,
  type SessionLike,
  type TokenCounts,
  type WaterMessageLike,
  type WaterValue,
} from "../src/logic.js"
import type { WaterlineSettings } from "../src/types.js"

// ── helpers ──────────────────────────────────────────────────────────────────

function tok(input: number, extra: Partial<{ output: number; reasoning: number; read: number; write: number }> = {}): TokenCounts {
  return {
    input,
    output: extra.output ?? 0,
    reasoning: extra.reasoning ?? 0,
    cache: { read: extra.read ?? 0, write: extra.write ?? 0 },
  }
}

function assistant(id: string, created: number | undefined, tokens?: TokenCounts, model?: { providerID: string; id: string }): WaterMessageLike {
  const message: WaterMessageLike = { id, type: "assistant" }
  if (created !== undefined) message.time = { created }
  if (tokens !== undefined) message.tokens = tokens
  if (model) message.model = model
  return message
}

function compaction(id: string, created: number | undefined, status: "completed" | "running" | "failed" = "completed"): WaterMessageLike {
  const message: WaterMessageLike = { id, type: "compaction", status }
  if (created !== undefined) message.time = { created }
  return message
}

function session(id: string, updated: number, extra: Partial<SessionLike> = {}): SessionLike {
  return {
    id,
    title: `Session ${id}`,
    projectID: "p1",
    time: { created: 1, updated },
    location: { directory: "/work/a" },
    ...extra,
  }
}

function water(percent: number, tokens = 1000): WaterValue {
  return { tokens, percent }
}

// ── token math ───────────────────────────────────────────────────────────────

test("contextTokens sums input + output + reasoning + cache read/write", () => {
  assert.equal(contextTokens({ input: 100, output: 20, reasoning: 5, cache: { read: 1000, write: 30 } }), 1155)
  assert.equal(contextTokens(tok(1)), 1)
})

test("contextTokens tolerates undefined / null / NaN / negative parts", () => {
  assert.equal(contextTokens(undefined), 0)
  assert.equal(contextTokens(null), 0)
  assert.equal(contextTokens({}), 0)
  assert.equal(contextTokens({ input: Number.NaN, output: 10, reasoning: undefined, cache: { read: Number.NaN, write: 2 } }), 12)
  assert.equal(contextTokens({ input: -5, output: 10, cache: { read: 1, write: 0 } }), 11)
  assert.equal(contextTokens({ input: Number.POSITIVE_INFINITY, output: 7 }), 7)
  assert.equal(contextTokens({ cache: null }), 0)
})

test("percentFromLimit rounds like native Math.round(tokens / limit * 100)", () => {
  assert.equal(percentFromLimit(1250, 4000), 31) // 31.25
  assert.equal(percentFromLimit(5, 8), 63) // 62.5
  assert.equal(percentFromLimit(1, 3), 33) // 33.33
  assert.equal(percentFromLimit(500, 250), 200) // native formula does not clamp
  assert.equal(percentFromLimit(1000, 1000), 100)
})

test("percentFromLimit returns undefined without usable tokens or limit", () => {
  assert.equal(percentFromLimit(0, 1000), undefined)
  assert.equal(percentFromLimit(-5, 1000), undefined)
  assert.equal(percentFromLimit(Number.NaN, 1000), undefined)
  assert.equal(percentFromLimit(100, 0), undefined)
  assert.equal(percentFromLimit(100, -10), undefined)
  assert.equal(percentFromLimit(100, Number.NaN), undefined)
  assert.equal(percentFromLimit(100, undefined), undefined)
  assert.equal(percentFromLimit(100, null), undefined)
})

test("formatPercent renders a percentage or em dash", () => {
  assert.equal(formatPercent(43), "43%")
  assert.equal(formatPercent(0), "0%")
  assert.equal(formatPercent(undefined), "—")
  assert.equal(formatPercent(Number.NaN), "—")
})

test("findModelLimit matches providerID + id", () => {
  const models: ModelLimitLike[] = [
    { providerID: "a", id: "m1", limit: { context: 1000 } },
    { providerID: "b", id: "m1", limit: { context: 2000 } },
    { providerID: "a", id: "m2", limit: { context: 0 } },
    { providerID: "a", id: "m3", limit: null },
  ]
  assert.equal(findModelLimit(models, { providerID: "a", id: "m1" }), 1000)
  assert.equal(findModelLimit(models, { providerID: "b", id: "m1" }), 2000)
  assert.equal(findModelLimit(models, { providerID: "a", id: "m2" }), undefined)
  assert.equal(findModelLimit(models, { providerID: "a", id: "m3" }), undefined)
  assert.equal(findModelLimit(models, { providerID: "a", id: "missing" }), undefined)
  assert.equal(findModelLimit(models, { providerID: undefined, id: "m1" }), undefined)
  assert.equal(findModelLimit(models, undefined), undefined)
  assert.equal(findModelLimit(undefined, { providerID: "a", id: "m1" }), undefined)
})

// ── native message selection (chronological) ─────────────────────────────────

test("pickLastAssistantWithUsage picks the last assistant with tokens", () => {
  const messages: WaterMessageLike[] = [
    { id: "u1", type: "user" },
    assistant("a1", 10, tok(100)),
    assistant("a2", 20, tok(200)),
    { id: "u2", type: "user" },
  ]
  const picked = pickLastAssistantWithUsage(messages)
  assert.equal(picked?.id, "a2")
  assert.equal(contextTokens(picked?.tokens), 200)
})

test("pickLastAssistantWithUsage skips a streaming assistant without tokens", () => {
  const messages: WaterMessageLike[] = [assistant("a1", 10, tok(100)), assistant("a2", 20, undefined)]
  assert.equal(pickLastAssistantWithUsage(messages)?.id, "a1")
})

test("pickLastAssistantWithUsage ignores assistants before the last completed compaction", () => {
  const afterCompaction: WaterMessageLike[] = [
    assistant("a1", 10, tok(100)),
    compaction("c1", 20, "completed"),
    assistant("a2", 30, tok(300)),
    assistant("a3", 40, undefined),
  ]
  assert.equal(pickLastAssistantWithUsage(afterCompaction)?.id, "a2")

  const onlyStreamingAfter: WaterMessageLike[] = [
    assistant("a1", 10, tok(100)),
    compaction("c1", 20, "completed"),
    assistant("a2", 30, undefined),
  ]
  assert.equal(pickLastAssistantWithUsage(onlyStreamingAfter), undefined)
})

test("pickLastAssistantWithUsage ignores running / failed compactions", () => {
  const messages: WaterMessageLike[] = [
    assistant("a1", 10, tok(100)),
    compaction("c1", 20, "running"),
    compaction("c2", 25, "failed"),
  ]
  assert.equal(pickLastAssistantWithUsage(messages)?.id, "a1")
})

test("pickLastAssistantWithUsage respects the revert boundary (exclusive, by id)", () => {
  const messages: WaterMessageLike[] = [
    assistant("a1", 10, tok(100)),
    assistant("a2", 20, tok(200)),
    { id: "u-boundary", type: "user" },
    assistant("a3", 30, tok(300)),
  ]
  assert.equal(pickLastAssistantWithUsage(messages, "u-boundary")?.id, "a2")
  assert.equal(pickLastAssistantWithUsage(messages, "a2")?.id, "a1")
  assert.equal(pickLastAssistantWithUsage(messages, "a1"), undefined)
  assert.equal(pickLastAssistantWithUsage(messages, "missing-boundary"), undefined)
})

test("pickLastAssistantWithUsage ignores compactions at/after the revert boundary", () => {
  const messages: WaterMessageLike[] = [
    assistant("a1", 10, tok(100)),
    compaction("c1", 20, "completed"),
    assistant("a2", 30, tok(200)),
    { id: "boundary", type: "user" },
    compaction("c2", 40, "completed"),
  ]
  // boundary index 3: compaction c1 at index 1 is inside, a2 at index 2 is after c1.
  assert.equal(pickLastAssistantWithUsage(messages, "boundary")?.id, "a2")
  // boundary at c1: compaction c1 is excluded (index < end fails), a1 is before it.
  assert.equal(pickLastAssistantWithUsage(messages, "c1")?.id, "a1")
})

// ── desc pages: computeWaterFromLatest / selectLatestUsage ────────────────────

test("computeWaterFromLatest picks the newest assistant with tokens and applies rounding", () => {
  const result = computeWaterFromLatest({
    assistants: [assistant("a2", 200, { input: 1000, output: 200, reasoning: 34, cache: { read: 0, write: 0 } }), assistant("a1", 100, tok(10))],
    compactions: [],
    modelLimit: 4096,
  })
  assert.deepEqual(result, { tokens: 1234, percent: 30 })
})

test("computeWaterFromLatest skips a newer streaming assistant without tokens", () => {
  const result = computeWaterFromLatest({
    assistants: [assistant("stream", 300, undefined), assistant("done", 200, tok(1000))],
    compactions: [],
    modelLimit: 2000,
  })
  assert.deepEqual(result, { tokens: 1000, percent: 50 })
})

test("computeWaterFromLatest has no water when the latest completed compaction is newer or equal", () => {
  const base = { assistants: [assistant("a1", 200, tok(1000))], modelLimit: 1000 }
  assert.equal(computeWaterFromLatest({ ...base, compactions: [compaction("c1", 250, "completed")] }), undefined)
  assert.equal(computeWaterFromLatest({ ...base, compactions: [compaction("c1", 200, "completed")] }), undefined)
  assert.deepEqual(computeWaterFromLatest({ ...base, compactions: [compaction("c1", 150, "completed")] }), {
    tokens: 1000,
    percent: 100,
  })
})

test("computeWaterFromLatest ignores running/failed compactions newer than the assistant", () => {
  const result = computeWaterFromLatest({
    assistants: [assistant("a1", 200, tok(500))],
    compactions: [compaction("c-run", 300, "running"), compaction("c-fail", 350, "failed"), compaction("c-old", 100, "completed")],
    modelLimit: 1000,
  })
  assert.deepEqual(result, { tokens: 500, percent: 50 })
})

test("computeWaterFromLatest returns no water for tokens <= 0 (does not fall back to older steps)", () => {
  const zero = computeWaterFromLatest({
    assistants: [assistant("a-new", 200, { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }), assistant("a-old", 100, tok(500))],
    compactions: [],
    modelLimit: 1000,
  })
  assert.equal(zero, undefined)
  assert.equal(computeWaterFromLatest({ assistants: [assistant("a", 200, undefined)], compactions: [], modelLimit: 1000 }), undefined)
})

test("computeWaterFromLatest keeps tokens with percent undefined when the model limit is missing/<=0", () => {
  const input = { assistants: [assistant("a1", 200, tok(1234))], compactions: [] }
  for (const modelLimit of [undefined, null, 0, -5, Number.NaN]) {
    const result = computeWaterFromLatest({ ...input, modelLimit })
    assert.deepEqual(result, { tokens: 1234 })
    assert.equal(result?.percent, undefined)
  }
})

test("selectLatestUsage exposes the model ref and created time of the picked assistant", () => {
  const model = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
  const usage = selectLatestUsage({
    assistants: [assistant("stream", 300, undefined), assistant("a1", 200, tok(42), model)],
    compactions: [],
  })
  assert.deepEqual(usage, { tokens: 42, model, created: 200 })
})

test("computeWaterFromLatest respects boundaryCreatedAt for both assistants and compactions", () => {
  const assistants = [assistant("a-after", 300, tok(900)), assistant("a-before", 100, tok(600)), assistant("a-older", 50, tok(100))]
  // Newest assistant after the boundary is skipped → a-before wins; compaction after boundary is ignored.
  const result = computeWaterFromLatest({
    assistants,
    compactions: [compaction("c-after", 250, "completed"), compaction("c-before", 80, "completed")],
    boundaryCreatedAt: 200,
    modelLimit: 1200,
  })
  assert.deepEqual(result, { tokens: 600, percent: 50 })

  // Compaction before the boundary is newer than the picked assistant → no water.
  assert.equal(
    computeWaterFromLatest({
      assistants,
      compactions: [compaction("c-before", 150, "completed")],
      boundaryCreatedAt: 200,
      modelLimit: 1200,
    }),
    undefined,
  )

  // Boundary equals the assistant's timestamp: boundary messages are exclusive.
  assert.deepEqual(
    computeWaterFromLatest({
      assistants: [assistant("a-before", 200, tok(600)), assistant("a-older", 100, tok(300))],
      compactions: [],
      boundaryCreatedAt: 200,
      modelLimit: 1200,
    }),
    { tokens: 300, percent: 25 },
  )

  // Everything at/after the boundary → no water.
  assert.equal(
    computeWaterFromLatest({
      assistants: [assistant("a-after", 300, tok(900))],
      compactions: [],
      boundaryCreatedAt: 200,
      modelLimit: 1200,
    }),
    undefined,
  )

  // Unresolved revert boundary never falls back to pre-boundary water.
  assert.equal(
    computeWaterFromLatest({
      assistants: [assistant("a-before", 100, tok(600))],
      compactions: [],
      boundaryCreatedAt: 200,
      boundaryUnresolved: true,
      modelLimit: 1200,
    }),
    undefined,
  )
})

// ── desc mixed-message usage scan (newest-first pages) ───────────────────────

test("scanUsagePage picks the newest assistant with tokens and skips streaming/failed messages", () => {
  const messages: WaterMessageLike[] = [
    { id: "u1", type: "user", time: { created: 400 } },
    assistant("stream", 300, undefined),
    assistant("a1", 200, tok(42), { providerID: "p", id: "m" }),
    assistant("a0", 100, tok(99)),
  ]
  let state = startUsageScan()
  state = scanUsagePage(state, messages)
  assert.equal(state.done, true)
  assert.deepEqual(state.usage, { tokens: 42, model: { providerID: "p", id: "m" }, created: 200 })
  assert.equal(state.boundarySeen, true)
})

test("scanUsagePage stops with no water when a completed compaction comes first", () => {
  const beforeCompaction: WaterMessageLike[] = [
    compaction("c1", 300, "completed"),
    assistant("a1", 200, tok(500)),
  ]
  const decided = scanUsagePage(startUsageScan(), beforeCompaction)
  assert.equal(decided.done, true)
  assert.equal(decided.usage, undefined)
  assert.equal(decided.boundarySeen, true)

  // Running/failed compactions are ignored; an assistant after an older compaction is valid.
  const afterCompaction: WaterMessageLike[] = [
    compaction("c-failed", 500, "failed"),
    compaction("c-running", 450, "running"),
    assistant("a2", 400, tok(200)),
    compaction("c0", 100, "completed"),
  ]
  const usage = scanUsagePage(startUsageScan(), afterCompaction)
  assert.equal(usage.done, true)
  assert.deepEqual(usage.usage, { tokens: 200, created: 400 })
})

test("scanUsagePage resolves equal timestamps by message order, not timestamps", () => {
  const compactionFirst = scanUsagePage(startUsageScan(), [
    compaction("c1", 100, "completed"),
    assistant("a1", 100, tok(100)),
  ])
  assert.equal(compactionFirst.done, true)
  assert.equal(compactionFirst.usage, undefined)

  const assistantFirst = scanUsagePage(startUsageScan(), [
    assistant("a2", 100, tok(100)),
    compaction("c1", 100, "completed"),
  ])
  assert.equal(assistantFirst.done, true)
  assert.deepEqual(assistantFirst.usage, { tokens: 100, created: 100 })
})

test("scanUsagePage tokens <= 0 decides no water (does not fall back to older assistants)", () => {
  const state = scanUsagePage(startUsageScan(), [
    assistant("a-zero", 200, { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }),
    assistant("a-old", 100, tok(900)),
  ])
  assert.equal(state.done, true)
  assert.equal(state.usage, undefined)
})

test("scanUsagePage skips the revert boundary and everything newer than it", () => {
  const state = scanUsagePage(startUsageScan("boundary"), [
    assistant("a-after", 300, tok(900)),
    compaction("c-after", 250, "completed"),
    { id: "boundary", type: "user", time: { created: 200 } },
    assistant("a-before", 100, tok(600)),
    assistant("a-older", 50, tok(300)),
  ])
  assert.equal(state.boundarySeen, true)
  assert.equal(state.done, true)
  assert.deepEqual(state.usage, { tokens: 600, created: 100 })

  // A completed compaction between the boundary and the candidate blocks the water.
  const blocked = scanUsagePage(startUsageScan("boundary"), [
    { id: "boundary", type: "user" },
    compaction("c1", 150, "completed"),
    assistant("a-before", 100, tok(600)),
  ])
  assert.equal(blocked.done, true)
  assert.equal(blocked.usage, undefined)
})

test("scanUsagePage is stateful across pages and unresolved boundaries yield no water", () => {
  let state = startUsageScan("boundary")
  state = scanUsagePage(state, [assistant("a-after", 300, tok(900)), { id: "x", type: "user" }])
  assert.equal(state.boundarySeen, false)
  assert.equal(state.done, false)
  // Stopping early without seeing the boundary must not resolve water.
  assert.equal(state.usage, undefined)

  state = scanUsagePage(state, [{ id: "boundary", type: "user" }, assistant("a-before", 100, tok(600))])
  assert.equal(state.boundarySeen, true)
  assert.equal(state.done, true)
  assert.deepEqual(state.usage, { tokens: 600, created: 100 })

  // Extra pages are ignored once decided.
  const unchanged = scanUsagePage(state, [assistant("new", 999, tok(1))])
  assert.equal(unchanged, state)
})

// ── session helpers ──────────────────────────────────────────────────────────

test("isRootSession filters child and archived sessions", () => {
  assert.equal(isRootSession({}), true)
  assert.equal(isRootSession({ parentID: "parent" }), false)
  assert.equal(isRootSession({ time: { archived: 123 } }), false)
  assert.equal(isRootSession({ time: { archived: null } }), true)
  assert.equal(isRootSession({ time: {} }), true)
  assert.equal(isRootSession(undefined), false)
})

test("missingPinnedIDs lists pinned ids absent from the list (deduped, order kept)", () => {
  const sessions = [{ id: "a" }, { id: "b" }]
  assert.deepEqual(missingPinnedIDs(sessions, ["b", "c", "a", "c", "d", ""]), ["c", "d"])
  assert.deepEqual(missingPinnedIDs(sessions, []), [])
  assert.deepEqual(missingPinnedIDs([], ["x", "x"]), ["x"])
})

test("matchesScope matches projectID and falls back to directory", () => {
  const s1 = { projectID: "p1", location: { directory: "/a" } }
  const s2 = { projectID: "p2", location: { directory: "/b" } }
  const current = { projectID: "p1", location: { directory: "/a" } }
  assert.equal(matchesScope(s1, current, "all"), true)
  assert.equal(matchesScope(s2, current, "all"), true)
  assert.equal(matchesScope(s1, current, "project"), true)
  assert.equal(matchesScope(s2, current, "project"), false)
  // No projectID on the current session → directory fallback.
  const noProject = { location: { directory: "/b" } }
  assert.equal(matchesScope(s2, noProject, "project"), true)
  assert.equal(matchesScope(s1, noProject, "project"), false)
  // No info at all about the current session → nothing hidden.
  assert.equal(matchesScope(s1, undefined, "project"), true)
})

// ── buildRows ────────────────────────────────────────────────────────────────

test("buildRows: pinned first, rank is global among sessions with data, unknown last", () => {
  const sessions = [
    session("s1", 10),
    session("s2", 20),
    session("s3", 30),
    session("s4", 40),
    session("s5", 50),
  ]
  const waterMap = new Map<string, WaterValue>([
    ["s1", water(50, 500)],
    ["s2", water(50, 500)],
    ["s3", water(90, 900)],
    ["s5", water(70, 700)],
  ])
  const result = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: ["s1", "s4"],
    currentSessionID: "s2",
    scope: "all",
    expanded: false,
  })
  assert.deepEqual(
    result.rows.map((row) => row.id),
    ["s1", "s4", "s3", "s5", "s2"],
  )
  const byId = new Map(result.rows.map((row) => [row.id, row]))
  assert.equal(byId.get("s3")?.rank, 1)
  assert.equal(byId.get("s5")?.rank, 2)
  assert.equal(byId.get("s2")?.rank, 3) // tie with s1 at 50%, newer updated wins
  assert.equal(byId.get("s1")?.rank, 4)
  assert.equal(byId.get("s1")?.pinned, true)
  assert.equal(byId.get("s4")?.pinned, true)
  assert.equal(byId.get("s4")?.rank, undefined)
  assert.equal(byId.get("s4")?.percent, undefined)
  assert.equal("percent" in (byId.get("s4") ?? {}), false)
  assert.equal("tokens" in (byId.get("s4") ?? {}), false)
  assert.equal("rank" in (byId.get("s4") ?? {}), false)
  assert.equal(byId.get("s2")?.current, true)
  assert.equal(byId.get("s3")?.current, false)
  assert.equal(byId.get("s2")?.tokens, 500)
  assert.equal(byId.get("s2")?.percent, 50)
  assert.equal(byId.get("s2")?.running, false)
  assert.equal(result.totalCount, 5)
  assert.equal(result.pinnedCount, 2)
  assert.equal(result.hiddenCount, 0)
})

test("buildRows: deterministic tie-breaking (percent desc, updated desc, id asc)", () => {
  const sessions = [session("c", 200), session("a", 100), session("b", 200)]
  const waterMap = new Map<string, WaterValue>([
    ["a", water(50)],
    ["b", water(50)],
    ["c", water(50)],
  ])
  const build = (list: SessionLike[]) =>
    buildRows({ sessions: list, water: waterMap, pinnedIDs: [], scope: "all", expanded: false })
  const expectedIds = ["b", "c", "a"]
  assert.deepEqual(build(sessions).rows.map((row) => row.id), expectedIds)
  assert.deepEqual(build([...sessions].reverse()).rows.map((row) => row.id), expectedIds)
  assert.deepEqual(build(sessions).rows.map((row) => row.rank), [1, 2, 3])
})

test("buildRows: default limit shows all pinned + top 8 unpinned, hiddenCount counts hidden unpinned", () => {
  const sessions: SessionLike[] = []
  const waterMap = new Map<string, WaterValue>()
  for (let i = 1; i <= 12; i++) {
    sessions.push(session(`u${i}`, 100 - i))
    waterMap.set(`u${i}`, water(100 - i, (100 - i) * 10))
  }
  sessions.push(session("p1", 1), session("p2", 2))
  waterMap.set("p1", water(1, 10))

  const collapsed = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: ["p1", "p2"],
    currentSessionID: "u1",
    scope: "all",
    expanded: false,
  })
  assert.equal(UNPINNED_LIMIT, 8)
  assert.equal(collapsed.totalCount, 14)
  assert.equal(collapsed.pinnedCount, 2)
  assert.equal(collapsed.hiddenCount, 4)
  assert.deepEqual(
    collapsed.rows.map((row) => row.id),
    ["p1", "p2", "u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8"],
  )
  const rankById = new Map(collapsed.rows.map((row) => [row.id, row.rank]))
  assert.equal(rankById.get("u1"), 1)
  assert.equal(rankById.get("u8"), 8)
  assert.equal(rankById.get("p1"), 13) // pinned rows keep their global rank
  assert.equal(rankById.get("p2"), undefined)
  assert.equal(rankById.get("p1") !== undefined && rankById.get("p1")! > 12, true)

  const expanded = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: ["p1", "p2"],
    currentSessionID: "u1",
    scope: "all",
    expanded: true,
  })
  assert.equal(expanded.hiddenCount, 0)
  assert.equal(expanded.rows.length, 14)
  assert.equal(expanded.rows[0]?.id, "p1")
  assert.equal(expanded.rows[1]?.id, "p2")
  assert.deepEqual(
    expanded.rows.slice(2).map((row) => row.id),
    ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10", "u11", "u12"],
  )
})

test("buildRows: current session stays visible when it would fall outside the top 8", () => {
  const sessions: SessionLike[] = []
  const waterMap = new Map<string, WaterValue>()
  for (let i = 1; i <= 12; i++) {
    sessions.push(session(`u${i}`, 100 - i))
    waterMap.set(`u${i}`, water(100 - i))
  }
  const result = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: [],
    currentSessionID: "u12",
    scope: "all",
    expanded: false,
  })
  assert.deepEqual(
    result.rows.map((row) => row.id),
    ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u12"],
  )
  assert.equal(result.rows.at(-1)?.current, true)
  assert.equal(result.rows.at(-1)?.rank, 12)
  assert.equal(result.hiddenCount, 3) // u9, u10, u11 are hidden
  assert.equal(result.rows.length + result.hiddenCount, result.totalCount)
})

test("buildRows: current session snapshot is merged when the list does not contain it yet (even beyond top 8)", () => {
  const sessions = Array.from({ length: 10 }, (_, index) => session(`u${index + 1}`, 100 - index))
  const waterMap = new Map<string, WaterValue>(sessions.map((s, index) => [s.id, water(100 - index)]))
  const current: SessionLike = {
    id: "cur",
    title: "",
    projectID: "p1",
    time: { updated: 5 },
    location: { directory: "/work/a" },
  }
  const result = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: [],
    currentSessionID: "cur",
    currentSession: current,
    scope: "all",
    expanded: false,
  })
  assert.equal(result.totalCount, 11)
  assert.equal(result.rows.length, 9) // top 8 + current
  const row = result.rows.at(-1)
  assert.equal(row?.id, "cur")
  assert.equal(row?.title, UNTITLED_SESSION)
  assert.equal(row?.current, true)
  assert.equal(row?.rank, undefined)
  assert.equal(result.hiddenCount, 2)
})

test("buildRows: current-only session is shown alone in project scope, other projects are filtered out", () => {
  const sessions = [session("a", 10), session("b", 20)]
  const current: SessionLike = { id: "cur", projectID: "p9", time: { updated: 1 }, location: { directory: "/other" } }
  const result = buildRows({
    sessions,
    water: new Map(),
    pinnedIDs: [],
    currentSessionID: "cur",
    currentSession: current,
    scope: "project",
    expanded: false,
  })
  assert.equal(result.totalCount, 1)
  assert.deepEqual(
    result.rows.map((row) => [row.id, row.current]),
    [["cur", true]],
  )
})

test("buildRows: scope project filters by projectID and re-ranks inside the scope", () => {
  const sessions = [
    session("a", 10),
    session("b", 20),
    session("c", 30, { projectID: "p2", location: { directory: "/work/b" } }),
  ]
  const waterMap = new Map<string, WaterValue>([
    ["a", water(20)],
    ["b", water(80)],
    ["c", water(50)],
  ])
  const all = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: [],
    currentSessionID: "a",
    scope: "all",
    expanded: false,
  })
  assert.deepEqual(
    all.rows.map((row) => [row.id, row.rank]),
    [
      ["b", 1],
      ["c", 2],
      ["a", 3],
    ],
  )
  const project = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: ["c"],
    currentSessionID: "a",
    scope: "project",
    expanded: false,
  })
  assert.equal(project.totalCount, 2)
  assert.equal(project.pinnedCount, 0) // pinned session belongs to another project
  assert.deepEqual(
    project.rows.map((row) => [row.id, row.rank, row.pinned]),
    [
      ["b", 1, false],
      ["a", 2, false],
    ],
  )
})

test("buildRows: scope project falls back to directory when the current session has no projectID", () => {
  const sessions = [
    session("a", 10, { projectID: "p1", location: { directory: "/work/a" } }),
    session("b", 20, { projectID: "p2", location: { directory: "/work/b" } }),
  ]
  const current: SessionLike = { id: "b", location: { directory: "/work/b" }, time: { updated: 20 } }
  const result = buildRows({
    sessions,
    water: new Map(),
    pinnedIDs: [],
    currentSessionID: "b",
    currentSession: current,
    scope: "project",
    expanded: false,
  })
  assert.deepEqual(result.rows.map((row) => row.id), ["b"])
})

test("buildRows: filters subagent/archived sessions, dedupes ids, falls back for blank titles", () => {
  const sessions: SessionLike[] = [
    session("root", 10, { title: "  Root title  " }),
    session("blank", 11, { title: "   " }),
    session("missing-title", 12, { title: undefined }),
    session("child", 13, { parentID: "root" }),
    session("archived", 14, { time: { created: 1, updated: 14, archived: 99 } }),
    session("root", 10, { title: "duplicate" }),
  ]
  const waterMap = new Map<string, WaterValue>([
    ["root", water(40, 400)],
    ["blank", water(30, 300)],
    ["missing-title", water(20, 200)],
    ["child", water(99, 990)],
    ["archived", water(98, 980)],
  ])
  const result = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: ["missing-pinned", "child"],
    currentSessionID: "root",
    scope: "all",
    expanded: false,
  })
  assert.equal(result.totalCount, 3)
  assert.equal(result.pinnedCount, 0)
  assert.deepEqual(
    result.rows.map((row) => row.id),
    ["root", "blank", "missing-title"],
  )
  const byId = new Map(result.rows.map((row) => [row.id, row]))
  assert.equal(byId.get("root")?.title, "Root title")
  assert.equal(byId.get("blank")?.title, UNTITLED_SESSION)
  assert.equal(byId.get("missing-title")?.title, UNTITLED_SESSION)
  assert.equal(byId.get("root")?.rank, 1)
  assert.equal(byId.get("blank")?.rank, 2)
  assert.equal(byId.get("missing-title")?.rank, 3)
})

test("buildRows: water without percent (unknown model limit) is unranked and sorted after ranked rows", () => {
  const sessions = [session("tokens-only", 50), session("no-data", 40), session("ranked", 30)]
  const waterMap = new Map<string, WaterValue>([
    ["tokens-only", { tokens: 5000 }],
    ["ranked", water(60, 600)],
  ])
  const result = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: [],
    currentSessionID: "no-data",
    scope: "all",
    expanded: false,
  })
  assert.deepEqual(
    result.rows.map((row) => [row.id, row.rank, row.percent, row.tokens]),
    [
      ["ranked", 1, 60, 600],
      ["tokens-only", undefined, undefined, 5000],
      ["no-data", undefined, undefined, undefined],
    ],
  )
  assert.equal("no-data" in Object.fromEntries(result.rows.map((row) => [row.id, true])), true)
})

test("buildRows: running callback is forwarded per row", () => {
  const sessions = [session("a", 10), session("b", 20), session("c", 30)]
  const result = buildRows({
    sessions,
    water: new Map(),
    pinnedIDs: [],
    currentSessionID: "a",
    scope: "all",
    expanded: false,
    isRunning: (id) => id === "b",
  })
  assert.deepEqual(
    result.rows.map((row) => [row.id, row.running]),
    [
      ["c", false],
      ["b", true],
      ["a", false],
    ],
  )
})

test("buildRows: collapsible is false when the only row past the limit is the preserved current session", () => {
  const sessions = Array.from({ length: 9 }, (_, index) => session(`u${index + 1}`, 100 - index))
  const waterMap = new Map<string, WaterValue>(sessions.map((s, index) => [s.id, water(100 - index)]))
  const onlyCurrentExtra = buildRows({
    sessions,
    water: waterMap,
    pinnedIDs: [],
    currentSessionID: "u9",
    scope: "all",
    expanded: true,
  })
  assert.equal(onlyCurrentExtra.rows.length, 9) // top 8 + current; collapsing shows the same rows
  assert.equal(onlyCurrentExtra.hiddenCount, 0)
  assert.equal(onlyCurrentExtra.collapsible, false)

  const withMoreHidden = buildRows({
    sessions: [...sessions, session("u10", 1)],
    water: new Map([...waterMap, ["u10", water(1)]]),
    pinnedIDs: [],
    currentSessionID: "u10",
    scope: "all",
    expanded: true,
  })
  assert.equal(withMoreHidden.rows.length, 10)
  assert.equal(withMoreHidden.collapsible, true)

  const collapsed = buildRows({
    sessions: [...sessions, session("u10", 1)],
    water: new Map([...waterMap, ["u10", water(1)]]),
    pinnedIDs: [],
    currentSessionID: "u10",
    scope: "all",
    expanded: false,
  })
  assert.equal(collapsed.rows.length, 9) // top 8 + current u10; u9 is hidden
  assert.equal(collapsed.hiddenCount, 1)
  assert.equal(collapsed.collapsible, true)
})

test("buildRows: empty input yields an empty result", () => {
  const result = buildRows({ sessions: [], water: new Map(), pinnedIDs: ["x"], scope: "all", expanded: false })
  assert.deepEqual(result, { rows: [], totalCount: 0, pinnedCount: 0, hiddenCount: 0, collapsible: false })
})

// ── async helper ─────────────────────────────────────────────────────────────

test("mapWithConcurrency limits concurrency and preserves result order", async () => {
  const items = Array.from({ length: 20 }, (_, index) => index)
  let active = 0
  let peak = 0
  const output = await mapWithConcurrency(items, 4, async (item) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, (item % 3) + 1))
    active -= 1
    return item * 2
  })
  assert.deepEqual(output, items.map((item) => item * 2))
  assert.ok(peak <= 4, `peak concurrency ${peak} exceeded limit`)
  assert.ok(peak >= 2, `expected some concurrency, peak was ${peak}`)
})

test("mapWithConcurrency rejects with the first worker error", async () => {
  await assert.rejects(
    () =>
      mapWithConcurrency([1, 2, 3, 4], 2, async (item) => {
        if (item === 3) throw new Error("boom")
        return item
      }),
    /boom/,
  )
})

test("mapWithConcurrency handles empty input and limit < 1", async () => {
  assert.deepEqual(await mapWithConcurrency([], 3, async () => 1), [])
  assert.deepEqual(await mapWithConcurrency([1, 2], 0, async (item) => item + 1), [2, 3])
})

// ── settings: defaults, normalization, ranges ────────────────────────────────

test("DEFAULT_SETTINGS exposes the documented defaults", () => {
  assert.deepEqual(DEFAULT_SETTINGS, {
    defaultScope: "project",
    unpinnedLimit: 8,
    warnPercent: 30,
    dangerPercent: 40,
    barCells: 5,
    maxSessions: 100,
    pollIntervalMs: 30000,
  })
  assert.equal(UNPINNED_LIMIT, DEFAULT_SETTINGS.unpinnedLimit)
})

test("normalizeSettings fills missing fields with defaults and returns a fresh object", () => {
  const empty = normalizeSettings({})
  assert.deepEqual(empty, DEFAULT_SETTINGS)
  assert.notEqual(empty, DEFAULT_SETTINGS)
  empty.barCells = 9
  assert.equal(DEFAULT_SETTINGS.barCells, 5)

  for (const raw of [undefined, null, 42, "nope", true, [1, 2, 3]]) {
    assert.deepEqual(normalizeSettings(raw), DEFAULT_SETTINGS)
  }
  assert.deepEqual(normalizeSettings({ barCells: 3 }), { ...DEFAULT_SETTINGS, barCells: 3 })
  assert.deepEqual(normalizeSettings({ defaultScope: "all" }), { ...DEFAULT_SETTINGS, defaultScope: "all" })
})

test("normalizeSettings keeps a valid full custom object unchanged", () => {
  const custom: WaterlineSettings = {
    defaultScope: "all",
    unpinnedLimit: 12,
    warnPercent: 60,
    dangerPercent: 85,
    barCells: 9,
    maxSessions: 300,
    pollIntervalMs: 15000,
  }
  assert.deepEqual(normalizeSettings(custom), custom)
})

test("normalizeScope accepts only all/project (trimmed, case-insensitive) and defaults to project", () => {
  assert.equal(normalizeScope("all"), "all")
  assert.equal(normalizeScope(" ALL "), "all")
  assert.equal(normalizeScope("Project"), "project")
  assert.equal(normalizeScope(" other "), "project")
  assert.equal(normalizeScope(123), "project")
  assert.equal(normalizeScope(null), "project")
  assert.equal(normalizeScope(undefined), "project")
})

test("normalizeSettings parses loose numeric strings, rounds decimals and trims defaultScope", () => {
  const result = normalizeSettings({
    defaultScope: " ALL ",
    unpinnedLimit: "3",
    warnPercent: " 75 ",
    dangerPercent: "95.4",
    barCells: "7.6",
    maxSessions: "250",
    pollIntervalMs: " 45000 ",
  })
  assert.deepEqual(result, {
    defaultScope: "all",
    unpinnedLimit: 3,
    warnPercent: 75,
    dangerPercent: 95,
    barCells: 8,
    maxSessions: 250,
    pollIntervalMs: 45000,
  })
  assert.equal(normalizeSettings({ defaultScope: "Project" }).defaultScope, "project")
  assert.equal(normalizeSettings({ defaultScope: "other" }).defaultScope, "project")
  assert.equal(normalizeSettings({ defaultScope: 123 }).defaultScope, "project")
})

test("normalizeSettings clamps out-of-range values into their limits", () => {
  const low = normalizeSettings({
    unpinnedLimit: 0,
    warnPercent: 0,
    dangerPercent: 2,
    barCells: -5,
    maxSessions: 1,
    pollIntervalMs: 10,
  })
  assert.equal(low.unpinnedLimit, 1)
  assert.equal(low.warnPercent, 1)
  assert.equal(low.dangerPercent, 2)
  assert.equal(low.barCells, 1)
  assert.equal(low.maxSessions, 10)
  assert.equal(low.pollIntervalMs, 5000)

  const high = normalizeSettings({
    unpinnedLimit: 999,
    warnPercent: 150,
    dangerPercent: 200,
    barCells: 50,
    maxSessions: 10000,
    pollIntervalMs: 9_999_999,
  })
  assert.equal(high.unpinnedLimit, 50)
  assert.equal(high.warnPercent, 98)
  assert.equal(high.dangerPercent, 99)
  assert.equal(high.barCells, 12)
  assert.equal(high.maxSessions, 500)
  assert.equal(high.pollIntervalMs, 600000)
})

test("normalizeSettings resets warn/danger to 30/40 whenever warn >= danger", () => {
  const invalid: Array<Record<string, unknown>> = [
    { warnPercent: 40, dangerPercent: 40 },
    { warnPercent: 45, dangerPercent: 40 },
    { warnPercent: 45 }, // default danger 40
    { warnPercent: 35, dangerPercent: 30 },
    { dangerPercent: 30 }, // default warn 30 >= 30
    { dangerPercent: 2 }, // default warn 30 >= 2
    { warnPercent: 98, dangerPercent: 2 },
    { warnPercent: "99", dangerPercent: "10" },
  ]
  for (const raw of invalid) {
    const result = normalizeSettings(raw)
    assert.equal(result.warnPercent, 30, JSON.stringify(raw))
    assert.equal(result.dangerPercent, 40, JSON.stringify(raw))
  }

  const warnOnly = normalizeSettings({ warnPercent: 35 })
  assert.equal(warnOnly.warnPercent, 35)
  assert.equal(warnOnly.dangerPercent, 40)

  const dangerOnly = normalizeSettings({ dangerPercent: 70 })
  assert.equal(dangerOnly.warnPercent, 30)
  assert.equal(dangerOnly.dangerPercent, 70)

  const boundary = normalizeSettings({ warnPercent: 1, dangerPercent: 2 })
  assert.equal(boundary.warnPercent, 1)
  assert.equal(boundary.dangerPercent, 2)

  const top = normalizeSettings({ warnPercent: 98, dangerPercent: 99 })
  assert.equal(top.warnPercent, 98)
  assert.equal(top.dangerPercent, 99)
})

test("normalizeSettings falls back to defaults for NaN, infinities, booleans and garbage", () => {
  const result = normalizeSettings({
    defaultScope: "invalid",
    unpinnedLimit: Number.NaN,
    warnPercent: Number.POSITIVE_INFINITY,
    dangerPercent: Number.NEGATIVE_INFINITY,
    barCells: "abc",
    maxSessions: true,
    pollIntervalMs: Number.NaN,
  })
  assert.deepEqual(result, DEFAULT_SETTINGS)

  const garbage = normalizeSettings({
    defaultScope: null,
    unpinnedLimit: "",
    warnPercent: "   ",
    dangerPercent: "90abc",
    barCells: null,
    maxSessions: {},
    pollIntervalMs: [],
  })
  assert.deepEqual(garbage, DEFAULT_SETTINGS)

  // One broken field does not invalidate the others.
  const partial = normalizeSettings({ unpinnedLimit: Number.NaN, barCells: 4, defaultScope: "all" })
  assert.deepEqual(partial, { ...DEFAULT_SETTINGS, barCells: 4, defaultScope: "all" })
})

test("clampInteger rounds and clamps", () => {
  assert.equal(clampInteger(8.4, 1, 50), 8)
  assert.equal(clampInteger(8.5, 1, 50), 9)
  assert.equal(clampInteger(-3, 1, 50), 1)
  assert.equal(clampInteger(999, 1, 50), 50)
  assert.equal(SETTINGS_LIMITS.pollIntervalMs.min, 5000)
  assert.equal(SETTINGS_LIMITS.pollIntervalMs.max, 600000)
})

test("parseIntegerInput accepts only strict integer strings for prompts", () => {
  assert.equal(parseIntegerInput("12"), 12)
  assert.equal(parseIntegerInput("  7  "), 7)
  assert.equal(parseIntegerInput("+5"), 5)
  assert.equal(parseIntegerInput("-1"), -1)
  assert.equal(parseIntegerInput("0"), 0)
  for (const bad of ["", "  ", "3.5", "1e2", "abc", "12px", "0x10", "NaN", "Infinity", "١٢", 12, null, undefined]) {
    assert.equal(parseIntegerInput(bad), undefined, `expected ${String(bad)} to be rejected`)
  }
})
