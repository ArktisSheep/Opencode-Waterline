/** @jsxImportSource @opentui/solid */
import { For, Show, createMemo, createSignal } from "solid-js"
import { TextAttributes, type MouseEvent } from "@opentui/core"
import type { WaterlinePanelProps, WaterlineRow } from "./types"

type Theme = WaterlinePanelProps["theme"]
type PanelStatus = "error" | "loading" | "empty" | "ready"

/** Cells in the compact water bar; user settings pick the count (1..12 guards against a bad value). */
const BAR_CELL_MIN = 1
const BAR_CELL_MAX = 12
const BAR_CELL_FALLBACK = 5

/**
 * Click handling for text controls. OpenTUI turns a wheel tick into `scroll`, but a terminal's
 * wheel release (`\x1b[<64;...m`) arrives as an `up` event with button 0 — identical to a left
 * button release. Require a primary press on the same control first; leaving, re-entering or
 * releasing without a press clears it.
 */
function clickTarget(onActivate: () => void) {
  let pressed = false
  return {
    onMouseDown: (event: MouseEvent) => {
      pressed = event.type === "down" && event.button === 0
    },
    onMouseUp: (event: MouseEvent) => {
      const activate = pressed && event.type === "up" && event.button === 0
      pressed = false
      if (!activate) return
      event.stopPropagation()
      onActivate()
    },
    reset: () => {
      pressed = false
    },
  }
}

function normalizePercent(percent: number | undefined): number | undefined {
  if (percent === undefined || !Number.isFinite(percent)) return undefined
  return Math.max(0, Math.round(percent))
}

function levelColor(theme: Theme, percent: number, warnPercent: number, dangerPercent: number) {
  if (percent >= dangerPercent) return theme.text.feedback.error.base
  if (percent >= warnPercent) return theme.text.feedback.warning.base
  return theme.text.feedback.success.base
}

function barCellCount(barCells: number): number {
  if (!Number.isFinite(barCells)) return BAR_CELL_FALLBACK
  return Math.max(BAR_CELL_MIN, Math.min(BAR_CELL_MAX, Math.floor(barCells)))
}

function filledCells(percent: number, cells: number): number {
  if (percent <= 0) return 0
  return Math.min(cells, Math.max(1, Math.round((percent / 100) * cells)))
}

function ScopeChip(props: { theme: Theme; scope: WaterlinePanelProps["scope"]; onToggle: () => void }) {
  const [hovered, setHovered] = createSignal(false)
  const click = clickTarget(() => props.onToggle())

  return (
    <text
      flexShrink={0}
      wrapMode="none"
      selectable={false}
      bg={hovered() ? props.theme.background.raised.max : props.theme.background.raised.high}
      fg={hovered() ? props.theme.text.base : props.theme.text.muted}
      onMouseDown={click.onMouseDown}
      onMouseUp={click.onMouseUp}
      onMouseOver={() => {
        click.reset()
        setHovered(true)
      }}
      onMouseOut={() => {
        click.reset()
        setHovered(false)
      }}
    >
      {props.scope === "project" ? " Project " : " All "}
    </text>
  )
}

function Row(props: {
  row: WaterlineRow
  theme: Theme
  warnPercent: number
  dangerPercent: number
  barCells: number
  onOpen: (sessionID: string) => void
  onTogglePin: (sessionID: string) => void
}) {
  const [starHover, setStarHover] = createSignal(false)
  const [titleHover, setTitleHover] = createSignal(false)
  const starClick = clickTarget(() => props.onTogglePin(props.row.id))
  const titleClick = clickTarget(() => props.onOpen(props.row.id))

  const cells = createMemo(() => barCellCount(props.barCells))
  const percent = createMemo(() => normalizePercent(props.row.percent))
  const level = createMemo(() => {
    const value = percent()
    return value === undefined
      ? undefined
      : levelColor(props.theme, value, props.warnPercent, props.dangerPercent)
  })
  const filled = createMemo(() => {
    const value = percent()
    return value === undefined ? 0 : filledCells(value, cells())
  })
  const title = createMemo(() => {
    const raw = props.row.title
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : "Untitled session"
  })
  const starColor = () => {
    if (props.row.pinned) return starHover() ? props.theme.text.muted : props.theme.text.base
    return starHover() ? props.theme.text.base : props.theme.text.muted
  }
  const titleColor = () => (percent() === undefined ? props.theme.text.muted : props.theme.text.base)
  const titleAttributes = () =>
    (props.row.current ? TextAttributes.BOLD : 0) | (titleHover() ? TextAttributes.UNDERLINE : 0)

  return (
    <box flexDirection="row" gap={1} minWidth={0} flexShrink={0}>
      <text
        flexShrink={0}
        wrapMode="none"
        selectable={false}
        fg={starColor()}
        onMouseDown={starClick.onMouseDown}
        onMouseUp={starClick.onMouseUp}
        onMouseOver={() => {
          starClick.reset()
          setStarHover(true)
        }}
        onMouseOut={() => {
          starClick.reset()
          setStarHover(false)
        }}
      >
        {props.row.pinned ? "★" : "☆"}
      </text>
      <text flexShrink={0} width={4} wrapMode="none" textAlign="right" fg={props.theme.text.muted}>
        {props.row.rank === undefined ? " " : `#${props.row.rank}`}
      </text>
      <text
        flexGrow={1}
        flexShrink={1}
        minWidth={0}
        wrapMode="none"
        truncate
        selectable={false}
        fg={titleColor()}
        attributes={titleAttributes()}
        onMouseDown={titleClick.onMouseDown}
        onMouseUp={titleClick.onMouseUp}
        onMouseOver={() => {
          titleClick.reset()
          setTitleHover(true)
        }}
        onMouseOut={() => {
          titleClick.reset()
          setTitleHover(false)
        }}
      >
        {title()}
      </text>
      <text flexShrink={0} wrapMode="none" selectable={false}>
        <span style={{ fg: level() ?? props.theme.text.faint }}>{"█".repeat(filled())}</span>
        <span style={{ fg: props.theme.text.faint }}>{"░".repeat(cells() - filled())}</span>
      </text>
      <text
        flexShrink={0}
        width={4}
        wrapMode="none"
        textAlign="right"
        selectable={false}
        fg={level() ?? props.theme.text.muted}
      >
        {percent() === undefined ? "—" : `${percent()}%`}
      </text>
    </box>
  )
}

function FooterAction(props: { theme: Theme; label: string; onToggle: () => void }) {
  const [hovered, setHovered] = createSignal(false)
  const click = clickTarget(() => props.onToggle())

  return (
    <text
      flexShrink={0}
      wrapMode="none"
      selectable={false}
      fg={hovered() ? props.theme.text.base : props.theme.text.muted}
      attributes={hovered() ? TextAttributes.UNDERLINE : 0}
      onMouseDown={click.onMouseDown}
      onMouseUp={click.onMouseUp}
      onMouseOver={() => {
        click.reset()
        setHovered(true)
      }}
      onMouseOut={() => {
        click.reset()
        setHovered(false)
      }}
    >
      {props.label}
    </text>
  )
}

export function WaterlinePanel(props: WaterlinePanelProps) {
  const headerClick = clickTarget(() => props.onToggleCollapsed())
  const pinnedRows = createMemo(() => props.rows.filter((row) => row.pinned))
  const otherRows = createMemo(() => props.rows.filter((row) => !row.pinned))
  const grouped = createMemo(() => pinnedRows().length > 0 && otherRows().length > 0)

  // Rows stay visible during silent refreshes; the loading line only fills an otherwise empty panel.
  const status = createMemo<PanelStatus>(() => {
    if (props.rows.length > 0) return "ready"
    if (props.error) return "error"
    if (props.loading) return "loading"
    return "empty"
  })

  // Pinned rows are always visible, so collapsing only ever hides unpinned rows beyond the limit.
  const unpinnedLimit = () => {
    const value = props.unpinnedLimit
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
  }
  const canCollapse = createMemo(() => props.expanded && props.totalCount - props.pinnedCount > unpinnedLimit())

  const footerLabel = createMemo(() => {
    if (canCollapse()) return "Collapse"
    if (!props.expanded && props.hiddenCount > 0) return `Show all (+${props.hiddenCount})`
    return undefined
  })

  const showCount = () => status() === "ready" || status() === "empty"

  return (
    <box flexShrink={0} minWidth={0}>
      <box flexDirection="row" gap={1} justifyContent="space-between" minWidth={0} flexShrink={0}>
        <box flexDirection="row" gap={1} minWidth={0} flexShrink={1}>
          <text
            flexShrink={0}
            wrapMode="none"
            selectable={false}
            fg={props.theme.text.base}
            onMouseDown={headerClick.onMouseDown}
            onMouseUp={headerClick.onMouseUp}
            onMouseOver={() => headerClick.reset()}
            onMouseOut={() => headerClick.reset()}
          >
            {(props.collapsed ? "▶" : "▼") + " "}
            <b>Waterline</b>
          </text>
          <Show when={showCount()}>
            <text fg={props.theme.text.muted} wrapMode="none" flexShrink={0}>
              {`· ${props.totalCount}`}
            </text>
          </Show>
        </box>
        <ScopeChip theme={props.theme} scope={props.scope} onToggle={() => props.onToggleScope()} />
      </box>

      <Show when={!props.collapsed}>
        <Show when={props.error}>
          <text
            fg={props.theme.text.feedback.error.base}
            wrapMode="none"
            truncate
            flexShrink={1}
            minWidth={0}
          >
            {`Failed to load: ${props.error}`}
          </text>
        </Show>
        <Show when={status() === "loading"}>
          <text fg={props.theme.text.muted} wrapMode="none" flexShrink={0}>
            Loading…
          </text>
        </Show>
        <Show when={status() === "empty"}>
          <text fg={props.theme.text.muted} wrapMode="none" flexShrink={0}>
            No sessions
          </text>
        </Show>
        <Show when={status() === "ready"}>
          <Show when={grouped()}>
            <text fg={props.theme.text.muted} wrapMode="none" flexShrink={0}>
              Pinned
            </text>
          </Show>
          <For each={pinnedRows()}>
            {(row) => (
              <Row
                row={row}
                theme={props.theme}
                warnPercent={props.warnPercent}
                dangerPercent={props.dangerPercent}
                barCells={props.barCells}
                onOpen={(sessionID) => props.onOpen(sessionID)}
                onTogglePin={(sessionID) => props.onTogglePin(sessionID)}
              />
            )}
          </For>
          <Show when={grouped()}>
            <text fg={props.theme.text.muted} wrapMode="none" flexShrink={0}>
              Ranking
            </text>
          </Show>
          <For each={otherRows()}>
            {(row) => (
              <Row
                row={row}
                theme={props.theme}
                warnPercent={props.warnPercent}
                dangerPercent={props.dangerPercent}
                barCells={props.barCells}
                onOpen={(sessionID) => props.onOpen(sessionID)}
                onTogglePin={(sessionID) => props.onTogglePin(sessionID)}
              />
            )}
          </For>
          <Show when={footerLabel() !== undefined}>
            <FooterAction
              theme={props.theme}
              label={footerLabel() ?? ""}
              onToggle={() => props.onToggleExpanded()}
            />
          </Show>
        </Show>
      </Show>
    </box>
  )
}
