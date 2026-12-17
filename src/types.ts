import type { Context } from "@opencode/plugin/tui/context"

export type WaterlineScope = "all" | "project"

export type WaterlineView = {
  scope: WaterlineScope
  collapsed: boolean
  expanded: boolean
}

/** User-adjustable settings (persisted in host storage, edited via /waterline or the command palette). */
export type WaterlineSettings = {
  /** Scope used when no view preference exists yet; changing it also switches the current scope. */
  defaultScope: WaterlineScope
  /** Number of unpinned rows shown before "Show all". Pinned rows are always shown. */
  unpinnedLimit: number
  /** Water percentage at which the gauge turns warning/yellow. */
  warnPercent: number
  /** Water percentage at which the gauge turns error/red. Must be greater than warnPercent. */
  dangerPercent: number
  /** Number of cells in the compact water bar. */
  barCells: number
  /** Maximum number of root sessions fetched from the server. */
  maxSessions: number
  /** Fallback polling interval in milliseconds. */
  pollIntervalMs: number
}

export type WaterlineRow = {
  id: string
  title: string
  /** Rounded context-window usage percentage; undefined when there is no water data yet. */
  percent?: number
  /** Context tokens used by the last assistant step (input + output + reasoning + cache read/write). */
  tokens?: number
  pinned: boolean
  /** 1-based global water rank among sessions with data; undefined when unranked. */
  rank?: number
  current: boolean
  running: boolean
}

export type WaterlinePanelProps = {
  theme: Context["theme"]
  /** Already ordered (pinned first, then rank) and limited per the collapsed/expanded view state. */
  rows: readonly WaterlineRow[]
  /** Total sessions in the current scope. */
  totalCount: number
  /** Pinned sessions in the current scope. */
  pinnedCount: number
  /** Unpinned sessions hidden by the collapsed "top N" limit. */
  hiddenCount: number
  /** True when collapsing would actually hide at least one unpinned row. */
  canCollapse: boolean
  scope: WaterlineScope
  collapsed: boolean
  expanded: boolean
  loading: boolean
  error?: string
  /** Settings-driven display parameters. */
  warnPercent: number
  dangerPercent: number
  barCells: number
  onToggleCollapsed: () => void
  onToggleScope: () => void
  onToggleExpanded: () => void
  onTogglePin: (sessionID: string) => void
  onOpen: (sessionID: string) => void
}
