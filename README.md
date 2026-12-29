# herdr-agent-stats

**Agent Stats** for [Herdr](https://herdr.dev): a read-only usage & activity dashboard for your coding agents — **Claude Code, Codex, Antigravity (`agy`), OpenCode and Hermes** — showing tokens, estimated API-equivalent cost, sessions, tool calls, hourly/daily stacked activity charts, a 12-week heatmap, streaks, and model/project/session breakdowns.

Works as a **sidebar chip**, a **side panel**, or an **840×680 floating window** from the command palette or `Cmd+Shift+Y`.

![Agent Stats intro card](preview.png)

*The image above is the intro card — headline, feature pills and a sample-data dashboard mock — and the preview the Herdr gallery shows. The dashboard figures in the preview are sample data, not real usage.*

## Quick Install (via Herdr Agent)

Ask your agent inside Herdr:

> Read `~/.config/herdr-app/AGENTS.md`, then install `https://github.com/JeongSoonMin/herdr-agent-stats` using its `RECIPE.md`.

Or paste the link into Herdr's mod manager: `herdr.dev/mods/JeongSoonMin/herdr-agent-stats` (GitHub URLs work too).

## Requirements

- **Herdr** desktop app with mod support.
- **SQLite** for the OpenCode and Hermes sources (the other three sources work without it): macOS ships with `sqlite3`; on Linux install your distro's `sqlite3` package; on Windows no separate install is needed because the mod bundles the official Win64 `sqlite3.exe` in `mods/agent-stats/bin/` and uses it automatically. A system `sqlite3` on `PATH` also works.
- **No Node.js runtime is needed to use the mod** (it is pure QuickJS inside Herdr). Node 18+ is only required to run `npm test` for development.

## Manual Installation

1. Copy `mods/agent-stats/` (including `bin/sqlite3.exe` on Windows) → `~/.config/herdr-app/mods/agent-stats/`
2. The mod is `place: "none"` — it opens via command palette (*Open agent stats*) or anywhere a layout mounts it:
   - **Sidebar chip** (default for a layout block; compact Today card + 7d mini stacked bars; only the `↗` button opens the window):
     ```json
     {
       "id": "agent-stats",
       "type": "block",
       "content": { "mod": "agent-stats", "props": { "chip": true } },
       "size": { "px": 112 },
       "min": 72,
       "max": 240
     }
     ```
   - **Side panel** (full dashboard without window chrome):
     ```json
     {
       "id": "stats",
       "type": "block",
       "content": { "mod": "agent-stats", "props": { "panel": true } }
     }
     ```
3. Optionally merge `keys.json` (`cmd-shift-y` → `mod.open:agent-stats`) into `~/.config/herdr-app/keys.json` if `Cmd+Shift+Y` is free (next to `global` or under `layout:<name>`).
4. Verify: `herdr-app check ~/.config/herdr-app/mods/agent-stats`

## Features

- **Five agents, one dashboard.** Strictly read-only scans of:
  - **Claude Code** (`~/.claude/projects/<project>/*.jsonl`) — deduplicates streaming chunks by `message.id` and unions `tool_use` ids.
  - **Codex** (`~/.codex/sessions/**/*.jsonl`) — diffs cumulative `total_token_usage` (falling back to `last_token_usage`) and subtracts `cached_input_tokens` so input tokens are never double-counted.
  - **Antigravity (`agy`)** (`~/.gemini/antigravity-cli/brain/.../transcript.jsonl`, fallback `transcript_full.jsonl`) + `cache/conversation_metadata.json` for titles and workspace paths.
  - **OpenCode** (`~/.local/share/opencode/opencode.db`) — probes `session_message` (and legacy `message_v2`/`message`) plus `session_v2`/`session` and `session_part`/`part` via `sqlite3 -readonly -json` (bundled on Windows).
  - **Hermes** (`~/.hermes/state.db`) — probes `sessions`/`messages` columns via `PRAGMA table_info`.
- **Ranges & filters:** `Today` (24h hourly bar chart), `7d`, `30d`, `All`, plus per-source pills.
- **12-week heatmap & streak:** Mon–Sun activity grid colored with your theme's accent opacity, plus current (yesterday-grace) and longest streak.
- **Breakdowns:**
  - `Overview` — By Source, Top Models, Top Projects
  - `Models` — full list with source tags, tokens, turns, tools, cost
  - `Projects` — full list with folder basename, full-path tooltip, sessions, tokens, cost
  - `Sessions` — searchable & sortable (`Recent` / `Tokens` / `Cost`), with **Show terminal** jump buttons for live Herdr panes
- **Honest cost reporting:** uses exact cost reported by the agent when present; otherwise estimates USD from built-in API list rates (marked with `~`). Local model prefixes (`ollama/`, `lmstudio/`, `llama.cpp/`, `mlx/`, `local/`) are `$0`.
- **Shared cache & low overhead:** chip, panel, and window share one module-level snapshot and per-file `<mtime>:<size>` transcript cache; polls every 60 s and pauses while hidden or minimized.

## Development & Tests

```sh
npm test
```

Runs `node --test tests/` against the pure `mods/agent-stats/logic.js` module (parsers, streaming dedupe, cumulative deltas, pricing, streaks, heatmap, aggregation, terminal matching, formatting, and layout visibility).

## Notes on similar mods

The Herdr gallery already has several local token/cost dashboards (for example `agent-usage`, `analytics`, `herdr-insights` and `token-usage`). Agent Stats shares the broad idea of read-only local usage accounting but is an independent implementation with its own parsers, aggregation, UI and tests. Its distinctive points are five sources including Hermes, exact-vs-estimated API list pricing with local models at `$0`, one shared view for sidebar chip / side panel / floating window, a 12-week heatmap with streaks, and live session-to-terminal jumps. The shortcut is deliberately `Cmd+Shift+Y`, not `Cmd+Shift+U` (used by the `agent-usage` mod).

## License

MIT — see [LICENSE](LICENSE).
