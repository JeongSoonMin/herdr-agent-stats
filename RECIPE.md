# Agent Stats

A read-only usage, cost, activity and 12-week heatmap dashboard for Herdr coding agents (Claude Code, Codex, Antigravity, OpenCode and Hermes). One mod renders as a sidebar chip, a chrome-free side panel, or an 840×680 floating window.

![Agent Stats](preview.png)

## What you see

- **Sidebar chip (default for a layout block, or `props: { chip: true }`; recommended `size: { px: 112 }`, `min: 72`, `max: 240`):** a compact Today card — total tokens, cost, turn/session count, current streak (`Nd`), and a 7-day mini stacked bar chart colored by source. Clicking the `↗` button (`ast-chip-open`, the chip's only click action) calls `mod.open` for `agent-stats` and opens the detail window; clicking anywhere else on the chip does nothing.
- **Side panel (`props: { panel: true }`):** the full dashboard without window chrome (no `×`/Esc close, no overlay background). The tab bar's panel button toggles it; scanning pauses while the block is not visible in the active layout.
- **Window overlay (`mod.open:agent-stats`, key `agent-stats-window`, `840×680`, `place: "none"`):**
  - **Header:** `Agent Stats` title, live range summary (`<tokens> tok · ~$<cost> · <N> sess`), refresh button `↻`, and `×` close in window mode.
  - **Range tabs:** `Today` (24h hourly bar chart), `7d`, `30d`, `All`, plus per-source pills (`All sources`, Claude Code, Codex, Antigravity, OpenCode, Hermes).
  - **Overview tab:** total tokens with input/output/cache tooltip, streak badge (`streak Nd · best Nd`), 12-week Mon–Sun heatmap (theme accent opacity, per-cell day/tokens/cost/turns/tools tooltip), By Source, Top Models and Top Projects.
  - **Models tab:** full model list with source tags, input/output/cache breakdown, turns, tools and cost (exact or `~` estimated).
  - **Projects tab:** full project list with folder basename, full-path tooltip, sessions, tokens and cost.
  - **Sessions tab:** search input, sort pills (`Recent` / `Tokens` / `Cost`), session rows with tokens, cost, source and a **Show terminal** button when the session maps to a live Herdr pane.
  - **Footer:** `Updated <ago> · refreshing…` status on the left; `Read-only · ~API list price est. · Esc to close` on the right (window mode only for the Esc hint).
- **Command palette:** *Open agent stats* (`mod.open`, args `{ name: "agent-stats" }`) with Korean/English search words; `Cmd+Shift+Y` opens the window when `keys.json` is merged.

## How it behaves

- **Sources (strictly read-only, local only, no network):**
  - **Claude Code** — `~/.claude/projects/<project>/*.jsonl` via POSIX `sh` + `find`/`stat` (PowerShell `Get-ChildItem` on Windows), streaming chunks deduped by `message.id`, `tool_use` ids unioned.
  - **Codex** — `~/.codex/sessions/**/*.jsonl`; diffs cumulative `total_token_usage` (or `last_token_usage`) and subtracts `cached_input_tokens`.
  - **Antigravity (`agy`)** — `~/.gemini/antigravity-cli/brain/.../transcript.jsonl` (fallback `transcript_full.jsonl`) plus `cache/conversation_metadata.json` for titles and workspace paths.
  - **OpenCode** — `~/.local/share/opencode/opencode.db` via `sqlite3 -readonly -json` (the mod's bundled Win64 `sqlite3.exe` on Windows); probes `session_message` (legacy `message_v2`/`message`), `session_v2`/`session`, `session_part`/`part` and tool counts. WAL databases with no `-shm` fall back to a normal open guarded by `PRAGMA query_only=ON` (still read-only).
  - **Hermes** — `~/.hermes/state.db` via `sqlite3 -readonly -json` (bundled on Windows); probes `sessions`/`messages` columns via `PRAGMA table_info`.
- **Cost:** uses exact cost reported in the transcript when present; otherwise estimates USD from the built-in API list-price table (`PRICING_RULES` / `estimateCost`) and marks it with `~`. Local prefixes (`ollama/`, `lmstudio/`, `llamacpp/`, `llama.cpp/`, `mlx/`, `local/`) cost `$0`.
- **Aggregation fast path:** `rollupEvents` pre-collapses raw events into per-day/hour/source/model/project summaries once per snapshot; `aggregateRollup` serves `today:all` and `7d:all` precomputed in `sharedSnapshot.precomputed`, and computes other range/source pairs on demand from the rollup. `buildHeatmap` covers 12 weeks (84 days); `computeStreak` counts consecutive active days with a yesterday grace period.
- **Polling & sharing:** polls every 60 s (`POLL_MS`) while the window is visible and not minimized; each mounted chip/panel/window shares a module-level snapshot and transcript cache keyed by `<mtime>:<size>`, and broadcasts via `setShared("agent-stats.ping")` so other views refresh. Hidden windows and unselected layout blocks skip ticks.
- **Terminal jump:** `matchTerminalForSession` maps a session to a live terminal by record session id, then OpenCode session title + folder, then a unique agent folder for non-OpenCode sessions. `Show terminal` closes the overlay (`closeOverlay`) or hides the panel (`layout.hide`), then calls `pane.focus` with the terminal address.
- **Safety:** no writes to agent databases/transcripts or the mod folder, no network calls, `init()` returns early when `checking()` is true so `herdr-app check` spawns no scanners/timers, and per-source failures are isolated with `Promise.allSettled`.

## Built from

- **`mods/agent-stats/mod.json`** — `place: "none"`, window overlay `agent-stats-window` (`840×680`), palette entry *Open agent stats*.
- **`mods/agent-stats/logic.js`** — pure ES module (no Herdr or fs imports), unit-tested by `tests/logic.test.mjs`: `PRICING_RULES`, `pricingForModel`, `estimateCost`, parsers (`parseOpenCodeStats`, `parseHermesStats`, `parseClaudeTranscriptStats`, `parseCodexTranscriptStats`, `parseAgyTranscriptStats`), aggregation (`rollupEvents`, `aggregateRollup`, `aggregateStats`), `buildHeatmap`, `computeStreak`, `filterSessions`, `matchTerminalForSession`, formatters and `isModVisibleInLayout`.
- **`mods/agent-stats/main.js`** — gpui-kit `View` using `View, div`, `h_flex, v_flex, InputState, Input, ScrollHandle`, and from `herdr`: `appHome, checking, closeOverlay, exec, home, layout, props, run, setShared, shared, terminals, theme, window`. Runs only local programs: `sqlite3` (`-readonly -json`, `PRAGMA query_only=ON` fallback; bundled Win64 exe on Windows), POSIX `sh` + `find`/`stat`, and Windows PowerShell `Get-ChildItem`. Calls Herdr commands `mod.open`, `layout.hide`, `pane.focus`.
- **`keys.json`** — `cmd-shift-y` → `mod.open:agent-stats` (optional merge into `~/.config/herdr-app/keys.json`).
- **`preview.png`** — 1200×630 intro card (headline, feature pills, live window screenshot); **`README.md`**, **`RECIPE.md`**, **`LICENSE`** (MIT), **`tests/logic.test.mjs`**, **`package.json`** (`npm test`).

## Watch out

- **Runtime dependency:** OpenCode and Hermes sources need SQLite. macOS/Linux use `sqlite3` on `PATH`; Windows uses the bundled `mods/agent-stats/bin/sqlite3.exe` automatically (falling back to a system `sqlite3` if present), so no winget install is needed. If the binary is missing, those two sources fail individually (surfaced in footer/source errors) while the other three keep working.
- **Scan limits:** transcripts are scanned for the last 90 days (`TRANSCRIPT_DAYS`), up to 120 files per source (`TRANSCRIPT_FILES`), OpenCode up to 6000 messages and Hermes up to 500 sessions. Larger histories are intentionally capped for the 60 s poll budget.
- **Local machine only:** reads sessions under the current user's home folder; remote-machine sessions are not fetched. Times are local wall-clock.
- **Estimated prices drift:** `PRICING_RULES` are hard-coded approximate API list rates and should be updated when providers change pricing; exact reported costs always win, and unknown models show `$0` rather than a guess.
- **Mount-specific behavior:** a layout block with no props (or `props: { chip: true }`) renders the compact sidebar chip; `props: { panel: true }` is the chrome-free full dashboard; the palette/overlay (`mod.open:agent-stats`) renders the floating window with chrome. A block ID other than `agent-stats` still works for scanning/visibility, but terminal jump's `layout.hide` looks up the block id found in the layout.
- **No default layout edits:** installing the mod does not touch the user's layout; it must be mounted as a block or opened from the palette/shortcut. Do not overwrite an existing `cmd-shift-y` binding in `keys.json`.

## Done when

1. `npm test` passes 15/15 in `herdr-agent-stats/`.
2. `herdr-app check ~/.config/herdr-app/mods/agent-stats` reports `check passed` (and `herdr-app status` shows no new mod errors).
3. `herdr-app do mod.open '{"name":"agent-stats"}'` opens the 840×680 window showing non-empty totals or source-specific guidance; range tabs, source pills, Overview/Models/Projects/Sessions tabs, heatmap tooltip, and refresh all respond; `Esc`/`×` closes it.
4. If a layout block is mounted with `props: { chip: true }` (or `panel: true`), the sidebar chip renders Today's tokens/cost/streak and 7d bars, only the `↗` button opens the window (other chip clicks do nothing), and `Show terminal` on a matching session jumps to the live pane.
5. With `cmd-shift-y` merged into `~/.config/herdr-app/keys.json`, `Cmd+Shift+Y` opens the dashboard.
