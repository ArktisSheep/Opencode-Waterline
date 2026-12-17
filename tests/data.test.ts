import assert from "node:assert/strict"
import test from "node:test"
import { createModelLimits, fetchRootSessions, fetchWater } from "../src/data.js"
import type { ModelLimits } from "../src/data.js"

// ── helpers ──────────────────────────────────────────────────────────────────

type Message = {
  id: string
  type: string
  status?: string
  tokens?: unknown
  model?: { providerID: string; id: string }
  time?: { created: number }
}

function message(id: string, type: string, extra: Partial<Message> = {}): Message {
  return { id, type, time: { created: 100 }, ...extra }
}

function tokens(input: number) {
  return { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
}

function modelsWithLimit(limit: number | undefined): Pick<ModelLimits, "limitFor"> {
  return { limitFor: async () => limit }
}

// ── fetchRootSessions ────────────────────────────────────────────────────────

test("fetchRootSessions filters archived server-side and still backfills missing pinned sessions", async () => {
  const listCalls: Array<Record<string, unknown>> = []
  const getCalls: Array<Record<string, unknown>> = []
  const context = {
    client: {
      session: {
        list: async (input: Record<string, unknown>) => {
          listCalls.push(input)
          return {
            data: [
              { id: "active", parentID: null, time: { updated: 3 } },
              { id: "child", parentID: "active", time: { updated: 2 } },
              { id: "archived", parentID: null, time: { archived: 10, updated: 1 } },
            ],
            cursor: {},
          }
        },
        get: async (input: Record<string, unknown>) => {
          getCalls.push(input)
          return { id: input.sessionID, parentID: null, time: { updated: 0 } }
        },
      },
    },
  } as never

  const roots = await fetchRootSessions(context, ["pinned-old"], 25)
  assert.deepEqual(listCalls[0], { limit: 25, order: "desc", parentID: null, archived: false })
  assert.deepEqual(
    roots.map((session) => session.id).sort(),
    ["active", "pinned-old"],
  )
  assert.deepEqual(getCalls, [{ sessionID: "pinned-old" }])
})

// ── fetchWater ───────────────────────────────────────────────────────────────

test("fetchWater omits order when sending a cursor and scans newest-first pages", async () => {
  const calls: Array<Record<string, unknown>> = []
  const pages: Record<string, { data: Message[]; cursor: { next?: string } }> = {
    first: {
      data: [
        message("user-new", "user"),
        message("streaming", "assistant", { tokens: undefined }),
      ],
      cursor: { next: "cursor-2" },
    },
    "cursor-2": {
      data: [
        message("boundary", "user"),
        message("assistant-before", "assistant", { tokens: tokens(600), model: { providerID: "p", id: "m" } }),
        message("assistant-older", "assistant", { tokens: tokens(100), model: { providerID: "p", id: "m" } }),
      ],
      cursor: {},
    },
  }
  const context = {
    client: {
      message: {
        list: async (input: Record<string, unknown>) => {
          calls.push(input)
          return pages[input.cursor ? String(input.cursor) : "first"]
        },
      },
    },
  } as never

  const result = await fetchWater(
    context,
    {
      id: "s1",
      location: { directory: "/work" },
      revert: { messageID: "boundary" },
      model: { providerID: "p", id: "m" },
    },
    modelsWithLimit(1000),
  )

  assert.deepEqual(result, { tokens: 600, percent: 60 })
  assert.equal(calls.length, 2)
  assert.equal("type" in calls[0], false)
  assert.equal(calls[0].order, "desc")
  assert.equal("cursor" in calls[0], false)
  assert.equal(calls[1].cursor, "cursor-2")
  assert.equal("order" in calls[1], false)
  assert.equal(calls[1].limit, 30)
})

test("fetchWater stops on the first decisive page and returns no water for a completed compaction first", async () => {
  let calls = 0
  const context = {
    client: {
      message: {
        list: async () => {
          calls++
          return {
            data: [
              message("c1", "compaction", { status: "completed" }),
              message("a1", "assistant", { tokens: tokens(900) }),
            ],
            cursor: { next: "unused" },
          }
        },
      },
    },
  } as never

  const result = await fetchWater(context, { id: "s1", location: { directory: "/work" } }, modelsWithLimit(1000))
  assert.equal(result, undefined)
  assert.equal(calls, 1)
})

test("fetchWater guards against cursor cycles and yields no water when history is exhausted", async () => {
  const cursors: Array<string | undefined> = []
  const nextByCursor: Record<string, string> = { a: "b", b: "a" }
  const context = {
    client: {
      message: {
        list: async (input: Record<string, unknown>) => {
          cursors.push(input.cursor as string | undefined)
          const current = input.cursor as string | undefined
          return {
            data: [message(`user-${current ?? "first"}`, "user")],
            cursor: { next: current ? nextByCursor[current] : "a" },
          }
        },
      },
    },
  } as never

  const result = await fetchWater(context, { id: "s1", location: { directory: "/work" } }, modelsWithLimit(1000))
  assert.equal(result, undefined)
  assert.deepEqual(cursors, [undefined, "a", "b"])
})

test("createModelLimits caches resolved empty lists briefly and retries uncached failures", async () => {
  const originalNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    let clientCalls = 0
    let models: Array<{ providerID: string; id: string; limit: { context: number } }> = []
    let listThrows = true
    const context = {
      client: {
        model: {
          list: async () => {
            clientCalls++
            if (listThrows) throw new Error("offline")
            return { data: models }
          },
        },
      },
      data: {
        location: {
          model: {
            list: () => [],
            sync: async () => {
              if (listThrows) throw new Error("offline")
            },
          },
        },
      },
    } as never

    const limits = createModelLimits(context)
    // Failure is not cached: every lookup retries.
    await limits.load("/work")
    await limits.load("/work")
    assert.equal(clientCalls, 2)

    // Resolved empty list is cached for the TTL window.
    listThrows = false
    clientCalls = 0
    assert.deepEqual(await limits.load("/work"), [])
    assert.deepEqual(await limits.load("/work"), [])
    assert.equal(clientCalls, 1)
    assert.deepEqual(limits.peek("/work"), [])

    // After the TTL expires the directory is reloaded and can recover.
    now += 30_001
    models = [{ providerID: "p", id: "m", limit: { context: 1000 } }]
    const refreshed = await limits.load("/work")
    assert.equal(refreshed.length, 1)
    assert.equal(clientCalls, 2)
    assert.equal(await limits.limitFor({ providerID: "p", id: "m" }, "/work"), 1000)
  } finally {
    Date.now = originalNow
  }
})
