# opencode-session-waterline

An OpenCode v2.2.6+ TUI plugin that shows a session context-window **waterline leaderboard** in the right-hand session sidebar.

The panel is rendered at the end of the sidebar content area (`sidebar.content`), directly below the existing content blocks (such as the native Context / MCP sections). It defaults to the current project, supports switching between project and all-sessions views, pinning, collapsing/expanding, configurable color thresholds, and a settings command.

## Features

- **Native-identical waterline metric**: same formula as the native sidebar `contextUsage` / `lastAssistantWithUsage`:
  - `tokens = input + output + reasoning + cache.read + cache.write` of the newest assistant message with `tokens` defined;
  - that message must come after the latest completed compaction and before the revert boundary (exclusive, matched by message id);
  - `percent = Math.round(tokens / model.limit.context * 100)` (not clamped), resolved by the assistant message's model `providerID` + `id` from the per-directory model list;
  - messages are scanned newest→older from `message.list` mixed pages (30 per page, cursor-paged until the first decisive message or the end of history, no fixed page cap); message order — not timestamps — decides compaction/boundary ordering, so equal timestamps resolve exactly like the native chronological list;
  - a newer streaming assistant without `tokens` is skipped (falls back to the previous assistant with tokens); tokens `<= 0` yields no water (no fallback to older steps); a completed compaction encountered first yields no water; an unresolvable revert boundary (never found) yields no water instead of pre-revert data.
- **Ranking & pinning**: sessions with water data receive a 1-based `#N` rank (percent descending, ties by `time.updated` descending, then id); pinned (`★`) sessions are always listed first and keep their rank; sessions without water (`—`) are unranked and sorted after ranked rows. Pinned sessions missing from the fetched root-session list (newest 100 by default) are fetched individually. The list query sends `parentID: null` and `archived: false` so the server returns root, non-archived sessions only (the local root/archived filter is kept as well).
- **Scopes**: `Project` (default; matches `projectID`, falling back to `location.directory`) and `All` (root sessions across all projects). The header chip toggles the current scope and is persisted. Hand-edited invalid scope values are normalized to `project` consistently in filtering and in the chip.
- **Display limits**: by default all pinned rows plus the first 8 unpinned rows are shown, with a footer `Show all (+N)` to expand and `Collapse` to fold back. `Collapse` is shown only when collapsing would actually hide at least one unpinned row (keeping the current session visible beyond the limit is not counted as hidden). The currently viewed session always stays visible even if it falls outside the limit.
- **Configurable display**: `barCells` (1–12) controls the compact water-bar width; color thresholds default to yellow at `>= 30%` and red at `>= 40%` (otherwise green; no data is muted).
- **Live updates**: listens to host events — `session.step.started` / `session.step.ended` / `session.step.failed` (updates water immediately from the step tokens and step model), `session.compaction.ended` (clears water until the next assistant step), `session.created` / `session.renamed` / `session.deleted` / `session.archived` / `session.unarchived` / `session.moved` / `session.model.selected` / `session.revert.staged` / `session.revert.cleared` / `session.revert.committed` / `session.usage.updated`, plus a fallback polling timer that refreshes the session list (default 30 s, configurable). Running status comes from `data.session.status`.
- **Persistence & rollback**: view, pins and settings are stored in the host plugin storage (`plugin.session-waterline.view`, `plugin.session-waterline.pins`, `plugin.session-waterline.preferences`), surviving restarts and syncing across multiple TUI instances. Failed writes roll back the in-memory store (pins, settings, scope and collapsed/expanded toggles roll back only fields that still hold the failed value) and log errors; settings/scope failures also show a toast.
- **Interaction**: click the header to collapse/expand the panel, click the `Project`/`All` chip to switch scope, click `★/☆` to pin/unpin, click a session title to navigate to that session. Wheel and drag gestures do not trigger clicks.

## Installation

Requirements: **OpenCode `>=2.2.6 <3`** (V2 TUI plugin API). The plugin has no runtime dependencies and needs no build step; `@opencode/plugin`, `@opentui/core`, `@opentui/solid` and `solid-js` are supplied by the host (declared as `peerDependencies`).

1. Clone the repository somewhere stable, for example:

   ```bash
   git clone https://github.com/ArktisSheep/Opencode-Waterline.git "$HOME/opencode-plugins/opencode-session-waterline"
   ```

2. Add the plugin directory's **absolute path** to `plugins` in `~/.config/opencode-v2/opencode/cli.json`:

   ```json
   {
     "plugins": [
       "/absolute/path/to/opencode-session-waterline"
     ]
   }
   ```

   (Use the actual absolute path on your machine; `~` is not expanded inside JSON strings.)

3. Restart the OpenCode TUI (or reload the config). Open any session and make sure the right sidebar is visible. The `Waterline` panel appears at the end of the sidebar content area, below the preceding content blocks.

> **Do not run `npm install` inside the directory loaded as a plugin, and do not keep a `node_modules` folder there.** The host resolves `solid-js`, `@opentui/*` and `@opencode/plugin` to its own runtime instances; a local `node_modules` in the plugin directory would shadow them and can break the plugin. If you want to typecheck or run the tests, use a separate copy of the repository (see [Development & testing](#development--testing)).

## Usage

- **Header**: `▼ Waterline · N` — click to collapse/expand the panel (`▶` when collapsed); `N` is the number of sessions in the current scope (shown when ready or empty). The right-hand chip shows `Project` or `All` and toggles the scope on click.
- **Rows**: `★/☆` pin toggle, `#N` global rank (blank when unranked), session title (bold for the current session; click to open it), compact water bar (`█` filled / `░` empty cells), and percentage (`—` when there is no water data).
- **Sections**: `Pinned` and `Ranking` headings appear when both pinned and unpinned rows are visible.
- **Footer**: `Show all (+N)` appears when unpinned rows are hidden (N = hidden unpinned rows); `Collapse` appears when expanded and collapsing would actually hide at least one unpinned row.
- **Colors**: `percent >= dangerPercent` red, `percent >= warnPercent` yellow, otherwise green; rows without water are muted/faint.
- **States**: `Loading…` (empty panel during the initial load), `No sessions` (empty scope), and a single red line `Failed to load: …` on refresh errors (plus `Refresh failed: …` details).
- **Initial load**: fetches up to `maxSessions` root sessions (default 100), then loads water for them with 6 concurrent workers and per-directory model-limit caching. Rows render as soon as the list arrives and fill in as water data resolves; one failed session does not affect the others.

### Waterline semantics

- The water value uses the assistant message step `tokens`, **not** the session's lifetime `SessionInfo.tokens`.
- Subagent child sessions are excluded (server query `parentID=null` plus a local root-session check) and archived sessions are excluded server-side (`archived: false`) with a local archived check as well. A pinned session that is archived or deleted is hidden; deleting a session also removes its stored pin id.
- Water is scanned from newest-first mixed message pages (`message.list` with `limit: 30`, no `type` filter, `order: "desc"` on the first page and cursor-only on subsequent pages). Scanning stops at the first decisive message (assistant with tokens, completed compaction, or `tokens <= 0`); cursor paging has cycle protection and continues until a decisive message is found or history ends.
- Ranking is computed among the sessions in the current scope that have a percentage.
- Model limits are resolved per session directory via the host model store → `model.sync` → `client.model.list` and cached: non-empty results permanently, successfully resolved empty lists for 30 seconds (so they can recover later), and total failures are not cached (retried on the next lookup).
- If the model limit is unknown (missing model or directory, or the model list is unavailable), the session keeps its token count internally but has no percentage, is unranked, and displays `—`.
- If a session is in revert state but the boundary message is never found, no water is shown rather than falling back to pre-revert data.

## Settings

Open the settings menu by typing `/waterline` (alias `/waterline-settings`) in the prompt, or press `Ctrl+P` and run **Waterline: Settings** from the command palette.

The dialog is a loop menu: pick a setting, enter a value (or pick an option), and the menu reopens after the change. Every change applies immediately and is persisted. `Esc` / cancel inside a sub-dialog returns to the menu; `Esc` on the main menu closes it. Invalid input shows an error toast and is not written.

| Setting | Default | Range | Description |
| --- | --- | --- | --- |
| Default scope (`defaultScope`) | `project` | `project` / `all` | Scope used for the panel's initial view; changing it also switches the current scope immediately (the header chip only changes the current scope) |
| Unpinned rows shown (`unpinnedLimit`) | `8` | integer `1–50` | Number of unpinned sessions shown by default; pinned sessions are always shown |
| Warning threshold (`warnPercent`) | `30` | integer `1–98` (%) | Water level at or above this percentage is shown in yellow; must be strictly below the danger threshold |
| Danger threshold (`dangerPercent`) | `40` | integer `2–99` (%) | Water level at or above this percentage is shown in red; must be strictly above the warning threshold |
| Water bar cells (`barCells`) | `5` | integer `1–12` | Number of cells in the compact water bar |
| Max sessions (`maxSessions`) | `100` | integer `10–500` | Maximum number of root sessions fetched from `session.list`; changing it refetches the list |
| Poll interval (`pollIntervalMs`) | `30000` (30 s) | integer `5–600` seconds in the dialog (`5000–600000` ms in storage/options) | Fallback polling interval for refreshing the session list; changing it restarts the timer |
| Reset to defaults | — | — | Resets all settings (pins are kept) and switches the current scope to `project`; asks for confirmation first |

- Numeric inputs accept strict integers only; out-of-range, non-integer, or empty input is rejected with an error toast.
- Cross-validation: `warnPercent` must stay strictly below `dangerPercent`, and `dangerPercent` strictly above `warnPercent`.
- Hand-edited or corrupted storage files are tolerated: values are re-normalized on every read (rounded and clamped into range, invalid values fall back to defaults, and `warnPercent >= dangerPercent` resets both to `30` / `40`). Invalid stored scope values behave and display as `project`.
- If persisting an edit fails, the in-memory store is rolled back for fields that still hold the failed value (and an error is logged/toasted), so the panel stays consistent with the saved state.

### Initial options via `cli.json`

Settings can also be seeded from `cli.json` by using the object form of a plugin entry:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-session-waterline",
      "options": {
        "defaultScope": "project",
        "unpinnedLimit": 8,
        "warnPercent": 30,
        "dangerPercent": 40,
        "barCells": 5,
        "maxSessions": 100,
        "pollIntervalMs": 30000
      }
    }
  ]
}
```

`options` are used **only when the preferences store is created for the first time**. After that, values saved through `/waterline` (or Reset to defaults) take precedence. To re-apply `options`, remove the preferences storage file (`plugin.session-waterline.preferences.json`, located in the host's plugin storage directory) or use Reset to defaults and re-save. `options` also go through the same normalization (numeric strings and out-of-range values are rounded/clamped; invalid values fall back to defaults).

### Storage files

The host persists the plugin's stores as `plugin.session-waterline.preferences.json` (settings), `plugin.session-waterline.view.json` (scope, collapsed, expanded) and `plugin.session-waterline.pins.json` (pinned session ids) in its plugin storage directory.

## Notes & compatibility

- Target: OpenCode `>=2.2.6 <3`, V2 TUI plugin API (export `./tui` pointing at `./src/tui.tsx`; the host transpiles TS/TSX directly, no build step).
- The plugin is TUI-only: it reads session/message/model data through the host client and never modifies server data; it only writes its own storage keys.
- Message-list cursor paging has a server constraint: `cursor` cannot be combined with `order` (the cursor already encodes order/direction). The plugin therefore sends `order: "desc"` only on the first page and sends only `cursor` on later pages.
- While scanning newest→older, paging continues until the first decisive message or the end of history (cursor cycles are detected and stop the scan). If a session's revert boundary is missing from history, the scan walks to the end and shows no water.
- The plugin is written in TypeScript/SolidJS for the OpenTUI host renderer and uses the host theme tokens (`theme.text.*`, `theme.background.raised.*`).

## Development & testing

Development requires Node.js 22+ and npm. The dev dependencies are only for local typechecking and tests:

```bash
npm install          # installs TypeScript + type packages (dev only)
npm run typecheck    # tsc --noEmit -p tsconfig.json
npm test             # compiles src/data.ts, src/logic.ts and the tests to a temp dir and runs 60 node --test cases
npm run test:smoke   # optional: read-only live API smoke check, requires the `opencode` CLI
```

- `npm install` is **not** needed to use the plugin. Do not keep `node_modules` inside the directory you load from `cli.json`; run development commands from a separate copy/checkout, or delete `node_modules` before loading the directory as a plugin.
- `npm test` runs 60 tests (55 pure-logic cases in `tests/logic.test.ts` + 5 data-layer mock cases in `tests/data.test.ts`). It writes compiled output under the OS temp directory (`<tmp>/waterline-test-build` by default) and never inside the repository. The compile helper appends `.js` to extensionless relative imports in the emitted JavaScript because Node ESM requires explicit extensions. Environment overrides: `WATERLINE_NODE_MODULES`, `WATERLINE_TSC`, `WATERLINE_TEST_BUILD`.
- `npm run test:smoke` runs `node tests/api-smoke.mjs`, which calls the running OpenCode service via the `opencode` CLI (`opencode api`, GET endpoints only). It mirrors the data layer's mixed-message newest→older scan (page size 30, cursor-only paging without `order`, archived filtered out) and prints statistics plus the top waterline rows. Set `OPENCODE_BIN` to point at a specific `opencode` binary; the CLI must be connected to a running service.
- `src/logic.ts` contains the water math (including the newest-first mixed-message scan and settings/scope normalization), session ranking/row building, and the concurrency pool. `tests/data.test.ts` exercises `fetchRootSessions`, `fetchWater` paging and the model-limit cache with mocked clients.

### Project layout

| Path | Description |
| --- | --- |
| `src/tui.tsx` | Plugin entry (`Plugin.define`), settings/view/pins stores, settings dialog and commands, slot registration on `sidebar.content`, Solid state, event handling, polling, and the sidebar panel wrapper |
| `src/WaterlinePanel.tsx` | Presentational Solid component (no data fetching; consumes `canCollapse`, `warnPercent`, `dangerPercent`, `barCells`) |
| `src/data.ts` | Session/message/model data access, per-directory model-limit cache (30 s TTL for resolved empty lists), newest-first mixed-message water scan |
| `src/logic.ts` | Pure functions: token summation, usage scan, water selection, ranking/pinning/limits/collapsible, `normalizeScope`, `DEFAULT_SETTINGS` / `normalizeSettings`, concurrency pool |
| `src/types.ts` | Shared types (`WaterlineSettings`, `WaterlineRow`, `WaterlinePanelProps`, …) |
| `tests/logic.test.ts` | Unit tests for the pure logic (55 cases) |
| `tests/data.test.ts` | Data-layer mock tests (5 cases) |
| `tests/run.mjs`, `tests/compile.mjs` | Test runner and TypeScript compile helper |
| `tests/api-smoke.mjs` | Optional read-only live API smoke check |

## License

MIT — see [LICENSE](./LICENSE).
