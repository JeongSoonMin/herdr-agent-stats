// Agent Stats (agent-stats): local coding-agent token, cost, session,
// tool-call, activity chart, and 12-week heatmap dashboard for Herdr.
// Supports three mount modes:
//   - Sidebar chip (default for a layout block, or `props: { chip: true }`):
//     compact Today summary + 7d mini bars
//   - Side panel (`props: { panel: true }`): full dashboard without window chrome
//   - Window overlay (`mod.open:agent-stats`, 840×680): full interactive dashboard
//
// Sources (strictly read-only):
//   OpenCode (opencode.db), Claude Code (~/.claude/projects/*.jsonl),
//   Codex (~/.codex/sessions/**/*.jsonl), Hermes (~/.hermes/state.db),
//   and Antigravity (~/.gemini/antigravity-cli/brain/.../transcript.jsonl).
import * as fs from "fs/promises";
import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  appHome, checking, closeOverlay, exec, home, layout, props, run,
  setShared, shared, terminals, theme, window, settings,
} from "herdr";
import * as L from "./logic.js";

const POLL_MS = 60_000;
const LOAD_TIMEOUT_MS = 45_000; // a load slower than this is treated as stuck (see watchdog in refresh)
const TRANSCRIPT_DAYS = 90;    // covers 12-week heatmap (84 days) + margin
const TRANSCRIPT_FILES = 120;  // per source; unchanged files hit the stat cache
const MAX_OPENCODE_MSGS = 6000;
const MAX_HERMES_SESSIONS = 500;
const PING_KEY = "agent-stats.ping";

// Shared module-level snapshot & caches so chip + panel + window share data
// without re-running sqlite3 or re-reading unchanged transcripts.
let sharedSnapshot = null;
const claudeCache = new Map();
const codexCache = new Map();
const agyCache = { files: new Map(), meta: null, metaKey: null };
let loadInFlight = null;
let loadGen = 0; // bumped on every new load and on watchdog invalidation

// Drop the in-flight marker so the next refresh starts a fresh load instead
// of joining one that may never settle. A stale load's `finally` is guarded
// by generation, so it cannot clear the replacement flight.
function invalidateLoad() {
  loadGen++;
  loadInFlight = null;
}

// ------------------------------------------------------------------ loaders

function firstLine(s) {
  return String(s ?? "").trim().split("\n")[0];
}

let shAvailable = null;
// Native Windows has no POSIX sh, but WSL keeps platform "windows" while the
// home is a Linux distro — there sh/find/stat exist.
function isNativeWindows() {
  try {
    if (window()?.platform !== "windows") return false;
    // WSL: platform stays "windows" but settings().wsl says it's a distro.
    return !settings()?.wsl;
  } catch {
    return false;
  }
}

async function posixSh() {
  if (isNativeWindows()) return false;
  if (shAvailable === null) {
    try {
      const r = await exec("sh", ["-c", "exit 0"], { timeout: 5000 });
      shAvailable = r.code === 0;
    } catch {
      shAvailable = false;
    }
  }
  return shAvailable;
}

async function scanTranscripts(root, pattern, days, limit) {
  let stdout = "";
  if (await posixSh()) {
    try {
      const r = await exec(
        "sh",
        ["-c", `d="$1"; [ -d "$d" ] || exit 0
find "$d" -type f -name "$2" -mtime -"$3" 2>/dev/null | while IFS= read -r f; do
  s=$(stat -c '%Y %s' "$f" 2>/dev/null || stat -f '%m %z' "$f" 2>/dev/null) || continue
  printf '%s\\t%s\\n' "$s" "$f"
done | sort -rn | head -"$4"`, "agent-stats-scan", root, pattern, String(days), String(limit)],
        { timeout: 20000 },
      );
      if (r.code !== 0) return [];
      stdout = r.stdout ?? "";
    } catch {
      return [];
    }
  } else {
    try {
      const r = await exec(
        "powershell",
        ["-NoProfile", "-Command", `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference='SilentlyContinue'
$cut=(Get-Date).AddDays(-${days})
Get-ChildItem -LiteralPath '${root.replace(/'/g, "''")}' -Recurse -Depth 5 -File |
  Where-Object { $_.Name -like '${pattern.replace(/'/g, "''")}' -and $_.LastWriteTime -ge $cut } |
  Sort-Object LastWriteTime -Descending | Select-Object -First ${limit} |
  ForEach-Object { '{0} {1}\t{2}' -f [Math]::Floor(($_.LastWriteTimeUtc - [datetime]'1970-01-01').TotalSeconds), $_.Length, $_.FullName }`],
        { timeout: 20000 },
      );
      if (!r || r.code !== 0) return [];
      stdout = r.stdout ?? "";
    } catch {
      return [];
    }
  }
  const found = [];
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const parts = line.slice(0, tab).trim().split(/\s+/);
    // PowerShell prints CRLF; strip the trailing "\r" from the path.
    const path = line.slice(tab + 1).replace(/\r$/, "");
    if (!path || parts.length < 2) continue;
    const epoch = Number(parts[0]);
    const size = Number(parts[1]);
    if (!Number.isFinite(epoch) || !Number.isFinite(size)) continue;
    found.push({ path, mtimeMs: epoch * 1000, key: `${epoch * 1000}:${size}` });
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found;
}

async function statInfo(path) {
  if (await posixSh()) {
    try {
      const r = await exec(
        "sh",
        ["-c", 'stat -c "%Y %s" "$1" 2>/dev/null || stat -f "%m %z" "$1" 2>/dev/null', "agent-stats-stat", path],
        { timeout: 5000 },
      );
      if (r.code !== 0) return null;
      return L.parseStatOut(r.stdout);
    } catch {
      return null;
    }
  }
  try {
    const r = await exec(
      "powershell",
      ["-NoProfile", "-Command", `$ErrorActionPreference='Stop'; try { $i = Get-Item -LiteralPath '${path.replace(/'/g, "''")}' -Force; Write-Output (([Math]::Floor(($i.LastWriteTimeUtc - [datetime]'1970-01-01').TotalSeconds)).ToString() + ' ' + $i.Length) } catch { exit 5 }`],
      { timeout: 10000 },
    );
    if (!r || r.code !== 0) return null;
    return L.parseStatOut(r.stdout);
  } catch {
    return null;
  }
}

// On Windows `sqlite3` is not on PATH by default, so the mod ships an official
// Win64 sqlite3 CLI (mods/agent-stats/bin/sqlite3.exe) and tries it first.
// A system `sqlite3` still works as a fallback or on macOS/Linux.
let sqliteCommand = null;

function sqliteCandidates() {
  let app = null;
  try { app = appHome(); } catch { /* appHome unavailable */ }
  return L.sqliteExecutableCandidates(window()?.platform, app);
}

async function execSqlite(args) {
  if (sqliteCommand) return exec(sqliteCommand, args, { timeout: 20000 });
  let lastErr = null;
  for (const cmd of sqliteCandidates()) {
    try {
      const r = await exec(cmd, args, { timeout: 20000 });
      // Only remember a candidate that actually ran successfully, so a
      // bundled exe that spawns but errors (e.g. blocked) still falls back.
      if (r.code === 0) sqliteCommand = cmd;
      return r;
    } catch (e) {
      lastErr = e;
    }
  }
  const msg = String(lastErr?.message ?? lastErr ?? "sqlite3 failed");
  if (/sqlite3|ENOENT|not found|no such file|cannot find|not recognized/i.test(msg)) {
    throw new Error("sqlite3 is not available (bundled Windows sqlite3.exe missing?)");
  }
  throw new Error(firstLine(msg));
}

async function sqliteJson(db, sql) {
  const runOnce = (args) => execSqlite(args);
  let r;
  try {
    r = await runOnce(["-readonly", "-json", "-cmd", ".timeout 1500", db, sql]);
    // WAL-mode DBs with no active -shm file fail under `-readonly` with error 14.
    // Query an immutable read-only URI instead: a plain open guarded by
    // `PRAGMA query_only=ON` can still let SQLite create/update -shm/-wal
    // next to the live DB, so the read-only promise would not hold.
    if (r.code !== 0 && /unable to open database file/i.test(`${r.stderr ?? ""}\n${r.stdout ?? ""}`)) {
      const uriPath = String(db).replace(/\\/g, "/").replace(/%/g, "%25").replace(/\?/g, "%3f").replace(/#/g, "%23");
      r = await runOnce(["-json", "-cmd", ".timeout 1500", `file:${uriPath}?mode=ro&immutable=1`, sql]);
    }
  } catch (e) {
    const msg = String(e?.message ?? e ?? "sqlite3 failed");
    if (/sqlite3 is not available|sqlite3|ENOENT|not found|no such file|cannot find|not recognized/i.test(msg)) {
      throw new Error(msg.startsWith("sqlite3 is not available") ? msg : "sqlite3 is not available");
    }
    throw new Error(firstLine(msg));
  }
  if (r.code !== 0) {
    const msg = firstLine(r.stderr) || firstLine(r.stdout) || `sqlite3 exited ${r.code}`;
    if (/unable to open database file/i.test(msg)) return null;
    throw new Error(msg.replace(/^Error:\s*/i, ""));
  }
  const text = (r.stdout ?? "").trim();
  if (!text) return [];
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("sqlite3 returned unreadable JSON");
  }
}

async function tableNames(db) {
  const rows = await sqliteJson(db, "SELECT name FROM sqlite_master WHERE type='table'");
  if (!rows) return null;
  return new Set(rows.map((r) => String(r?.name ?? "")));
}

async function tableColumns(db, table) {
  const rows = await sqliteJson(db, `PRAGMA table_info(${table})`);
  if (!rows) return new Set();
  return new Set(rows.map((r) => String(r?.name ?? "")));
}

// Herdr's cx.spawn tasks stop progressing after roughly a second of
// uninterrupted synchronous work, so long-running parses must yield to the
// host event loop (via cx.timer.after) between batches.
function makeYieldFn(cx) {
  if (!cx?.timer?.after) return null;
  return () => new Promise((resolve) => {
    try { cx.timer.after(0, () => resolve()); } catch { resolve(); }
  });
}

async function loadOpenCode(yieldFn) {
  const db = `${home()}/.local/share/opencode/opencode.db`;
  const tables = await tableNames(db);
  if (!tables) return { events: [], sessions: [], absent: true };

  const sessTable = tables.has("session_v2") ? "session_v2" : (tables.has("session") ? "session" : null);
  const msgTable = tables.has("session_message")
    ? "session_message"
    : (tables.has("message_v2") ? "message_v2" : (tables.has("message") ? "message" : null));
  const partTable = tables.has("session_part") ? "session_part" : (tables.has("part") ? "part" : null);
  if (!msgTable) return { events: [], sessions: [], absent: true };

  const sessCols = sessTable ? await tableColumns(db, sessTable) : new Set();
  const msgCols = await tableColumns(db, msgTable);
  const partCols = partTable ? await tableColumns(db, partTable) : new Set();
  if (!msgCols.has("data")) return { events: [], sessions: [], absent: true };

  const sessSql = sessTable
    ? `SELECT id, ${sessCols.has("title") ? "title" : "NULL"} AS title, ${sessCols.has("directory") ? "directory" : "NULL"} AS dir, ${sessCols.has("time_created") ? "time_created" : "NULL"} AS created, ${sessCols.has("time_updated") ? "time_updated" : "NULL"} AS updated FROM ${sessTable}`
    : null;

  const tsCol = msgCols.has("time_created") ? "time_created" : "NULL";
  const sidCol = msgCols.has("session_id") ? "session_id" : "NULL";
  const hasTypeCol = msgCols.has("type");
  const roleFilter = hasTypeCol
    ? "type = 'assistant'"
    : "json_valid(data) AND json_extract(data,'$.role') = 'assistant'";
  const msgSql = `SELECT id, ${sidCol} AS sid, ${hasTypeCol ? "type" : "NULL"} AS type, ${tsCol} AS ts, data FROM ${msgTable}
WHERE ${roleFilter} AND json_valid(data)
ORDER BY ${msgCols.has("time_created") ? "time_created DESC" : "rowid DESC"} LIMIT ${MAX_OPENCODE_MSGS}`;

  const partFilter = partCols.has("type")
    ? "type = 'tool'"
    : "json_valid(data) AND json_extract(data,'$.type') = 'tool'";
  const partSql = partTable
    ? `SELECT message_id AS mid, COUNT(*) AS cnt FROM ${partTable} WHERE ${partFilter} GROUP BY message_id`
    : null;

  const [sessionsRows, msgRows, toolRows] = await Promise.all([
    sessSql ? sqliteJson(db, sessSql) : Promise.resolve([]),
    sqliteJson(db, msgSql),
    partSql ? sqliteJson(db, partSql).catch(() => []) : Promise.resolve([]),
  ]);

  const parsed = await L.parseOpenCodeStatsAsync(msgRows ?? [], sessionsRows ?? [], toolRows ?? [], { yieldFn });
  return { ...parsed, absent: parsed.events.length === 0 };
}

async function loadHermes() {
  const db = `${home()}/.hermes/state.db`;
  const tables = await tableNames(db);
  if (!tables || !tables.has("sessions")) return { events: [], sessions: [], absent: true };

  const sCols = await tableColumns(db, "sessions");
  const pick = (candidates, alias) => {
    const found = candidates.find((c) => sCols.has(c));
    return `${found ?? "NULL"} AS ${alias}`;
  };
  const orderCol = sCols.has("ended_at") ? "ended_at" : (sCols.has("started_at") ? "started_at" : "rowid");
  const sessSql = `SELECT id,
    ${pick(["started_at", "created_at"], "started_at")},
    ${pick(["ended_at", "updated_at"], "ended_at")},
    ${pick(["cwd"], "cwd")},
    ${pick(["display_name", "title"], "display_name")},
    ${pick(["model"], "model")},
    ${pick(["input_tokens", "prompt_tokens"], "input_tokens")},
    ${pick(["output_tokens", "completion_tokens"], "output_tokens")},
    ${pick(["cache_read_tokens"], "cache_read_tokens")},
    ${pick(["cache_write_tokens"], "cache_write_tokens")},
    ${pick(["reasoning_tokens"], "reasoning_tokens")},
    ${pick(["actual_cost_usd", "estimated_cost_usd", "cost_usd", "cost"], "estimated_cost_usd")},
    ${pick(["message_count"], "message_count")},
    ${pick(["tool_call_count"], "tool_call_count")}
  FROM sessions ORDER BY ${orderCol} DESC LIMIT ${MAX_HERMES_SESSIONS}`;

  let msgSql = null;
  if (tables.has("messages")) {
    const mCols = await tableColumns(db, "messages");
    if (mCols.has("session_id") && mCols.has("role")) {
      const toolExpr = mCols.has("tool_calls")
        ? "SUM(CASE WHEN role = 'assistant' AND tool_calls IS NOT NULL AND json_valid(tool_calls) THEN json_array_length(tool_calls) ELSE 0 END)"
        : "SUM(CASE WHEN role = 'tool' THEN 1 ELSE 0 END)";
      const tsMin = mCols.has("timestamp") ? "MIN(timestamp)" : "NULL";
      const tsMax = mCols.has("timestamp") ? "MAX(timestamp)" : "NULL";
      msgSql = `SELECT session_id AS sid,
        SUM(CASE WHEN role = 'assistant' THEN 1 ELSE 0 END) AS turns,
        ${toolExpr} AS tools,
        ${tsMin} AS first_ts,
        ${tsMax} AS last_ts
      FROM messages GROUP BY session_id`;
    }
  }

  const [sessionRows, msgRows] = await Promise.all([
    sqliteJson(db, sessSql),
    msgSql ? sqliteJson(db, msgSql).catch(() => []) : Promise.resolve([]),
  ]);
  const parsed = L.parseHermesStats(sessionRows ?? [], msgRows ?? []);
  return { ...parsed, absent: parsed.events.length === 0 };
}

async function loadClaude(yieldFn) {
  const dir = `${home()}/.claude/projects`;
  const files = await scanTranscripts(dir, "*.jsonl", TRANSCRIPT_DAYS, TRANSCRIPT_FILES);
  if (files.length === 0) return { events: [], sessions: [], absent: true };

  const events = [];
  const sessions = [];
  const seen = new Set();
  for (const { key, path } of files) {
    let entry = claudeCache.get(path);
    if (!entry || entry.key !== key) {
      try {
        const text = await fs.readFile(path, "utf8");
        const seg = path.split(/[\\/]/);
        const base = (seg[seg.length - 1] || "").replace(/\.jsonl$/, "");
        entry = { key, ...L.parseClaudeTranscriptStats(text, { sid: base }) };
      } catch {
        continue;
      }
      claudeCache.set(path, entry);
    }
    seen.add(path);
    events.push(...entry.events);
    sessions.push(...entry.sessions);
    if (yieldFn) await yieldFn();
  }
  for (const p of Array.from(claudeCache.keys())) if (!seen.has(p)) claudeCache.delete(p);
  return { events, sessions, absent: events.length === 0 };
}

async function loadCodex(yieldFn) {
  const dir = `${home()}/.codex/sessions`;
  const files = await scanTranscripts(dir, "*.jsonl", TRANSCRIPT_DAYS, TRANSCRIPT_FILES);
  if (files.length === 0) return { events: [], sessions: [], absent: true };

  const events = [];
  const sessions = [];
  const seen = new Set();
  for (const { key, path } of files) {
    let entry = codexCache.get(path);
    if (!entry || entry.key !== key) {
      try {
        const text = await fs.readFile(path, "utf8");
        entry = { key, ...L.parseCodexTranscriptStats(text) };
      } catch {
        continue;
      }
      codexCache.set(path, entry);
    }
    seen.add(path);
    events.push(...entry.events);
    sessions.push(...entry.sessions);
    if (yieldFn) await yieldFn();
  }
  for (const p of Array.from(codexCache.keys())) if (!seen.has(p)) codexCache.delete(p);
  return { events, sessions, absent: events.length === 0 };
}

async function agyMetadata(base, key) {
  if (!key) return agyCache.meta ?? new Map();
  if (agyCache.metaKey === key && agyCache.meta) return agyCache.meta;
  try {
    const raw = await fs.readFile(`${base}/cache/conversation_metadata.json`, "utf8");
    const convs = JSON.parse(raw)?.conversations ?? {};
    const map = new Map();
    for (const [sid, v] of Object.entries(convs)) {
      const s = v && typeof v === "object" && v.summary && typeof v.summary === "object" ? v.summary : {};
      const title = (typeof s.Title === "string" && s.Title) || (typeof s.Preview === "string" && s.Preview) || null;
      const uri = Array.isArray(s.WorkspaceURIs) ? s.WorkspaceURIs[0] : null;
      map.set(sid, { title, dir: L.fileUriToPath(uri) });
    }
    agyCache.meta = map;
    agyCache.metaKey = key;
    return map;
  } catch {
    return agyCache.meta ?? new Map();
  }
}

async function loadAntigravity(yieldFn) {
  const base = `${home()}/.gemini/antigravity-cli`;
  const root = `${base}/brain`;
  // Prefer compact transcript.jsonl; fall back to transcript_full.jsonl if none found.
  let files = await scanTranscripts(root, "transcript.jsonl", TRANSCRIPT_DAYS, TRANSCRIPT_FILES);
  if (files.length === 0) {
    files = await scanTranscripts(root, "transcript_full.jsonl", TRANSCRIPT_DAYS, TRANSCRIPT_FILES);
  }
  if (files.length === 0) return { events: [], sessions: [], absent: true };

  const metaStat = await statInfo(`${base}/cache/conversation_metadata.json`);
  const meta = await agyMetadata(base, metaStat ? `${metaStat.mtime}:${metaStat.size}` : "");
  const events = [];
  const sessions = [];
  const seen = new Set();
  for (const { key, path } of files) {
    const seg = path.split(/[\\/]/);
    const sid = seg.length >= 4 ? seg[seg.length - 4] : null;
    if (!sid) continue;
    let entry = agyCache.files.get(path);
    if (!entry || entry.key !== key) {
      try {
        const text = await fs.readFile(path, "utf8");
        entry = { key, ...L.parseAgyTranscriptStats(text, { sid }) };
      } catch {
        continue;
      }
      agyCache.files.set(path, entry);
    }
    seen.add(path);
    const m = meta.get(sid) ?? null;
    const title = m?.title ?? null;
    const dir = m?.dir ?? null;
    for (const ev of entry.events) {
      events.push(ev.title === title && ev.dir === dir ? ev : { ...ev, title, dir });
    }
    for (const s of entry.sessions) {
      sessions.push(s.title === title && s.dir === dir ? s : { ...s, title, dir });
    }
    if (yieldFn) await yieldFn();
  }
  for (const p of Array.from(agyCache.files.keys())) if (!seen.has(p)) agyCache.files.delete(p);
  return { events, sessions, absent: events.length === 0 };
}

async function loadAll(cx) {
  if (loadInFlight) return loadInFlight;
  const yieldFn = makeYieldFn(cx);
  const gen = ++loadGen;
  loadInFlight = (async () => {
    const keys = ["claude", "codex", "antigravity", "opencode", "hermes"];
    const results = await Promise.allSettled([
      loadClaude(yieldFn),
      loadCodex(yieldFn),
      loadAntigravity(yieldFn),
      loadOpenCode(yieldFn),
      loadHermes(),
    ]);
    const events = [];
    const sessions = [];
    const errors = [];
    const sourceHealth = {};
    results.forEach((res, i) => {
      const key = keys[i];
      if (res.status === "fulfilled") {
        sourceHealth[key] = { count: res.value.events.length, absent: Boolean(res.value.absent) };
        events.push(...res.value.events);
        sessions.push(...res.value.sessions);
      } else {
        sourceHealth[key] = { count: 0, absent: false, error: firstLine(res.reason?.message ?? res.reason) };
        errors.push(`${L.SOURCE_LABELS[key]}: ${firstLine(res.reason?.message ?? res.reason)}`);
      }
    });
    if (yieldFn) await yieldFn();
    const now = Date.now();
    const rollup = L.rollupEvents(events, now);
    if (yieldFn) await yieldFn();
    // Yield between the two aggregations as well: each rebuilds heatmaps and
    // sorts, and running them back-to-back after rollup can exceed the
    // host's uninterrupted-work budget and stall the spawn task.
    const todayAll = L.aggregateRollup(rollup, sessions, { range: "today", source: "all", now });
    if (yieldFn) await yieldFn();
    const weekAll = L.aggregateRollup(rollup, sessions, { range: "7d", source: "all", now });
    const precomputed = { "today:all": todayAll, "7d:all": weekAll };
    const snap = {
      rollup,
      sessions,
      precomputed,
      eventCount: rollup.rawCount,
      errors,
      sourceHealth,
      updatedAt: now,
    };
    // A watchdog-invalidated load may finish after a fresher one started;
    // publishing it would overwrite the fresh snapshot with stale data.
    if (gen === loadGen) {
      sharedSnapshot = snap;
      try { setShared(PING_KEY, snap.updatedAt); } catch { /* store unavailable */ }
    }
    return snap;
  })().finally(() => {
    if (gen === loadGen) loadInFlight = null;
  });
  return loadInFlight;
}

// ------------------------------------------------------------------ styling

function sourceColor(t, source) {
  if (source === "claude") return t.ansi3 ?? t.accent ?? t.foreground;
  if (source === "codex") return t.ansi2 ?? t.accent ?? t.foreground;
  if (source === "antigravity") return t.ansi4 ?? t.accent ?? t.foreground;
  if (source === "opencode") return t.ansi6 ?? t.accent ?? t.foreground;
  if (source === "hermes") return t.ansi5 ?? t.accent ?? t.foreground;
  return t.accent ?? t.foreground;
}

function heatOpacity(level) {
  if (level <= 0) return 0;
  if (level === 1) return 0.22;
  if (level === 2) return 0.45;
  if (level === 3) return 0.72;
  return 1.0;
}

function projectDisplay(dir) {
  if (!dir) return "(unknown)";
  try { if (dir === home()) return "~"; } catch { /* no home */ }
  return L.baseName(dir) || dir;
}

function tokenBreakdownTip(u) {
  return [
    `Input: ${L.formatInt(u.inputTokens)}`,
    `Output: ${L.formatInt(u.outputTokens)}`,
    `Cache read: ${L.formatInt(u.cacheReadTokens)}`,
    u.cacheWriteTokens ? `Cache write: ${L.formatInt(u.cacheWriteTokens)}` : null,
    u.reasoningTokens ? `Reasoning: ${L.formatInt(u.reasoningTokens)}` : null,
  ].filter(Boolean).join("\n");
}

function stackedBarSegments(t, bySource, total, maxTotal, barHeight) {
  if (total <= 0 || maxTotal <= 0) return [];
  const totalPx = Math.max(2, Math.round((total / maxTotal) * barHeight));
  const active = L.SOURCE_ORDER.filter((s) => (bySource?.[s] || 0) > 0);
  if (active.length === 0) return [];
  let remaining = totalPx;
  return active.map((src, idx) => {
    const isLast = idx === active.length - 1;
    const h = isLast ? Math.max(1, remaining) : Math.max(1, Math.round(((bySource[src] || 0) / total) * totalPx));
    remaining -= h;
    return div().w_full().h(h).flex_none().bg(sourceColor(t, src));
  });
}

// ------------------------------------------------------------------ the mod

export default class AgentStats extends View {
  init(_props, cx) {
    this.p = props() ?? {};
    // A layout block without props defaults to the compact sidebar chip; the
    // full dashboard in a sidebar is what made older/misconfigured layouts
    // look like the detail window. The overlay and explicit panel opt out.
    this.isChip = L.isSidebarChip(this.p);
    this.isWindow = Boolean(this.p.overlay);
    this.range = "7d";
    this.source = "all";
    this.tab = "overview"; // overview | models | projects | sessions
    this.sessionSort = "recent"; // recent | tokens | cost
    this.sessionQuery = "";
    this.loading = false;
    this.loadStartedAt = 0;
    this.refreshSeq = 0;
    this.lastSeenPing = 0;
    this.wasHidden = false;
    this.snap = sharedSnapshot;
    this.statsCache = new Map();
    this.statsCacheKey = "";
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.search = null;

    if (!this.isChip) {
      this.search = InputState.new({ placeholder: "Search sessions, projects, models…" });
      this.search.on("change", (_e, cx) => {
        this.sessionQuery = this.search.value();
        cx.notify();
      });
    }

    if (checking()) return;

    this.refresh(cx);
    cx.timer.every(POLL_MS, (tcx) => {
      // Watchdog: if the previous spawn task never settled (host interrupt
      // budget, a hung exec), `loading` would otherwise stay true forever
      // and every later tick would bail out — freezing the chip on a stale
      // snapshot. Reset and let this tick retry.
      if (this.loading && Date.now() - this.loadStartedAt > LOAD_TIMEOUT_MS) {
        this.loading = false;
        invalidateLoad();
      }
      if (window()?.visible === false) return;
      if (!this.isWindow && !this.panelVisible()) {
        this.wasHidden = true;
        return;
      }
      this.refresh(tcx);
    });
  }

  panelVisible() {
    try {
      return L.isModVisibleInLayout(layout(), "agent-stats");
    } catch {
      return true;
    }
  }

  async close() {
    try { this.search?.release(); } catch { /* already released */ }
    this.search = null;
    try { this.scroll?.release(); } catch { /* already released */ }
    this.scroll = null;
  }

  syncShared() {
    let ping = 0;
    try { ping = Number(shared(PING_KEY) || 0); } catch { /* unavailable */ }
    if (sharedSnapshot && (!this.snap || sharedSnapshot.updatedAt > (this.snap.updatedAt || 0) || ping > this.lastSeenPing)) {
      this.snap = sharedSnapshot;
      this.lastSeenPing = ping;
      this.statsCache.clear();
    }
  }

  getStats(range, source, now) {
    const today = L.dayKey(now);
    const snapKey = `${this.snap?.updatedAt || 0}|${today}`;
    if (this.statsCacheKey !== snapKey) {
      this.statsCache.clear();
      this.statsCacheKey = snapKey;
    }
    const key = `${range}:${source}`;
    if (this.statsCache.has(key)) return this.statsCache.get(key);
    const pre = this.snap?.precomputed?.[key];
    if (pre && this.snap?.rollup?.day === today) {
      this.statsCache.set(key, pre);
      return pre;
    }
    const res = L.aggregateRollup(this.snap?.rollup, this.snap?.sessions ?? [], { range, source, now });
    this.statsCache.set(key, res);
    return res;
  }

  refresh(cx) {
    // Same stuck-load guard as the poll timer, so a manual refresh can also
    // recover instead of being swallowed by a `loading` flag that never clears.
    if (this.loading && Date.now() - this.loadStartedAt > LOAD_TIMEOUT_MS) {
      this.loading = false;
      invalidateLoad();
    }
    if (this.loading) return;
    this.loading = true;
    this.loadStartedAt = Date.now();
    const token = ++this.refreshSeq;
    if (this.wasHidden) this.wasHidden = false;
    try { cx.notify(); } catch { /* view gone */ }
    cx.spawn(async (acx) => {
      try {
        const snap = await loadAll(acx);
        if (token !== this.refreshSeq) return; // superseded by a watchdog retry
        this.snap = snap;
        this.lastSeenPing = snap.updatedAt;
        this.statsCache.clear();
      } catch (e) {
        if (token !== this.refreshSeq) return;
        const prev = this.snap ?? { rollup: null, sessions: [], precomputed: {}, eventCount: 0, sourceHealth: {} };
        this.snap = { ...prev, errors: [`agent-stats: ${firstLine(e?.message ?? e)}`], updatedAt: Date.now() };
      }
      if (token !== this.refreshSeq) return;
      this.loading = false;
      try { acx.notify(); } catch { /* view gone */ }
    });
  }

  openDashboard() {
    try { run("mod.open", { name: "agent-stats" }); } catch { /* unavailable */ }
  }

  openTerminal(address) {
    if (this.p.overlay) {
      try { closeOverlay(this.p.overlay); } catch { /* already closed */ }
    } else if (this.p.panel) {
      let blockId = null;
      try {
        const walk = (node) => {
          if (!node || typeof node !== "object" || blockId) return;
          if (node.type === "block" && node.content?.mod === "agent-stats" && node.id) {
            blockId = node.id;
            return;
          }
          for (const child of node.children ?? []) walk(child);
        };
        walk(layout());
      } catch { /* unavailable */ }
      try { run("layout.hide", { id: blockId ?? "panel" }); } catch { /* unavailable */ }
    }
    try { run("pane.focus", { terminal: address }); } catch { /* gone */ }
  }

  // ----------------------------------------------------------------- helpers

  iconBtn(t, id, label, tip, onClick) {
    return h_flex().id(id).h(22).px(6).flex_none().items_center().justify_center().rounded(5).text_size(11)
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .tooltip(tip).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stopPropagation?.(); onClick(_e, cx); }).child(label);
  }

  pill(t, id, label, active, onClick, tip) {
    return h_flex().id(id).h(23).px(9).flex_none().items_center().rounded(6).border_1()
      .when(active, (el) => el.bg(t.accent).border_color(t.accent).text_color(t.solid_foreground).font_semibold())
      .when(!active, (el) => el.bg(t.raised).border_color(t.border).text_color(t.muted).font_medium()
        .hover((s) => s.bg(t.hover).border_color(t.input).text_color(t.foreground)))
      .text_size(10.5).cursor_pointer()
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stopPropagation?.(); onClick(_e, cx); })
      .child(label);
  }

  subTab(t, id, label, active, onClick) {
    return h_flex().id(id).h(25).px(10).flex_none().items_center().rounded(6).border_1()
      .when(active, (el) => el.bg(t.surface ?? t.raised).border_color(t.accent).text_color(t.foreground).font_semibold())
      .when(!active, (el) => el.bg(t.background).border_color(t.border).text_color(t.muted).font_medium()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .text_size(11).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stopPropagation?.(); onClick(_e, cx); })
      .child(label);
  }

  // ------------------------------------------------------------ sidebar chip

  renderChip(t) {
    this.syncShared();
    const now = Date.now();
    const todayStats = this.getStats("today", "all", now);
    const weekStats = this.getStats("7d", "all", now);
    const maxDay = Math.max(1, ...weekStats.daily.map((d) => d.tokens));
    const displaySources = todayStats.bySource.length ? todayStats.bySource : weekStats.bySource;

    const bars = weekStats.daily.map((d, i) => {
      const segs = stackedBarSegments(t, d.bySource, d.tokens, maxDay, 16);
      const isToday = i === weekStats.daily.length - 1;
      const tip = `${d.day}: ${L.formatTokens(d.tokens)} tokens · ${L.formatUsd(d.costUsd)} · ${d.turns} turns`;
      return v_flex().id(`ast-chip-bar-${i}`).flex_1().h(16).justify_end().rounded(2)
        .bg(isToday ? (t.hover ?? t.raised) : (t.background ?? t.raised))
        .tooltip(tip)
        .children(segs);
    });

    return v_flex().id("agent-stats-chip").size_full().min_h(0).px(10).py(7).gap(4)
      .justify_between()
      .child(h_flex().items_center().justify_between().gap(6)
        .child(h_flex().items_center().gap(5).min_w(0)
          .child(div().text_size(11).font_semibold().text_color(t.foreground).truncate().child("Agent Stats"))
          .when(todayStats.streak.current > 0, (el) => el.child(
            div().px(4).h(13).flex_none().rounded(3).bg(t.raised).text_size(8.5).text_color(t.accent)
              .child(`${todayStats.streak.current}d`))))
        .child(h_flex().items_center().gap(4).flex_none()
          .child(div().text_size(10).font_medium().text_color(t.muted)
            .child(this.snap ? `${todayStats.totals.costEstimated ? "~" : ""}${L.formatCompactUsd(todayStats.totals.costUsd)}` : "…"))
          .child(h_flex().id("ast-chip-open").h(16).px(4).flex_none().items_center().justify_center().rounded(4)
            .text_size(9.5).text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
            .tooltip("Open Agent Stats window")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stopPropagation?.(); this.openDashboard(); })
            .child("↗"))))
      .child(h_flex().items_baseline().gap(5)
        .child(div().text_size(14).font_semibold().text_color(t.foreground)
          .child(this.snap ? L.formatTokens(todayStats.totals.totalTokens) : "—"))
        .child(div().text_size(9.5).text_color(t.dim).truncate()
          .child(this.snap ? `today · ${todayStats.totals.sessions}s · ${todayStats.totals.toolCalls} tools` : "scanning…")))
      .child(h_flex().gap(2).items_end().h(16).w_full().children(bars))
      .when(displaySources.length > 0, (el) => el.child(
        h_flex().gap(6).items_center().overflow_hidden()
          .children(displaySources.slice(0, 4).map((sb) =>
            h_flex().gap(3).items_center().flex_none()
              .child(div().w(5).h(5).rounded(3).bg(sourceColor(t, sb.source)))
              .child(div().text_size(9).text_color(t.muted)
                .child(`${L.SOURCE_SHORT[sb.source] ?? sb.source} ${L.formatTokens(sb.totalTokens)}`))))));
  }

  // ----------------------------------------------------------------- widgets

  renderKpiCard(t, id, label, value, sub, tip) {
    return v_flex().id(id).flex_1().min_w(0).rounded(8).border_1().border_color(t.border)
      .bg(t.surface ?? t.background).px(10).py(8).gap(2)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .child(div().text_size(10).font_medium().text_color(t.dim).truncate().child(label))
      .child(div().text_size(17).font_semibold().text_color(t.foreground).truncate().child(value))
      .child(div().text_size(9.5).text_color(t.muted).truncate().child(sub));
  }

  renderActivityChart(t, stats) {
    const isToday = stats.range === "today";
    const series = isToday ? stats.hourly : stats.daily;
    const maxVal = Math.max(1, ...series.map((d) => d.tokens));
    const barH = 74;

    const bars = series.map((d, i) => {
      const segs = stackedBarSegments(t, d.bySource, d.tokens, maxVal, barH);
      const labelText = isToday
        ? (d.hour % 6 === 0 ? `${d.hour}h` : "")
        : (series.length <= 7
          ? L.formatDayShort(d.day)
          : (i === 0 || i === series.length - 1 || i % 7 === 0 ? L.formatDayShort(d.day) : ""));
      const tip = isToday
        ? `${String(d.hour).padStart(2, "0")}:00\n${L.formatTokens(d.tokens)} tokens · ${L.formatUsd(d.costUsd)}\n${d.turns} turns · ${d.toolCalls} tools`
        : `${d.day}\n${L.formatTokens(d.tokens)} tokens · ${L.formatUsd(d.costUsd)}\n${d.turns} turns · ${d.toolCalls} tools`;
      return v_flex().id(`ast-bar-${i}`).flex_1().min_w(2).gap(3).items_center().tooltip(tip)
        .child(v_flex().w_full().h(barH).justify_end().rounded(2).bg(t.background ?? t.raised)
          .children(segs))
        .child(div().h(12).text_size(8.5).text_color(t.dim).truncate().child(labelText));
    });

    const title = isToday ? "HOURLY ACTIVITY (TODAY)" : `DAILY ACTIVITY (${series.length}D)`;
    const legend = stats.bySource.map((sb) =>
      h_flex().gap(4).items_center()
        .child(div().w(6).h(6).rounded(3).bg(sourceColor(t, sb.source)))
        .child(div().text_size(9).text_color(t.muted).child(sb.label)));

    return v_flex().flex_1().min_w(0).rounded(8).border_1().border_color(t.border)
      .bg(t.surface ?? t.background).p(10).gap(6)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().text_size(9.5).font_semibold().text_color(t.dim).child(title))
        .child(h_flex().gap(8).items_center().flex_wrap().children(legend)))
      .child(h_flex().gap(series.length > 14 ? 2 : 5).items_end().w_full().children(bars));
  }

  renderHeatmapCard(t, stats) {
    const hm = stats.heatmap;
    const cellSize = 11;
    const gap = 2;
    const dowLabels = ["M", "", "W", "", "F", "", "S"];

    const labelCol = v_flex().gap(gap).flex_none().pr(2)
      .children(dowLabels.map((lbl) =>
        div().h(cellSize).w(10).text_size(8.5).text_color(t.dim).child(lbl)));

    const cols = hm.columns.map((week, wi) =>
      v_flex().gap(gap).flex_none()
        .children(week.map((cell, di) => {
          const op = heatOpacity(cell.level);
          const tip = cell.future
            ? cell.day
            : `${cell.day}\n${L.formatTokens(cell.tokens)} tokens · ${L.formatUsd(cell.costUsd)}\n${cell.turns} turns · ${cell.toolCalls} tools`;
          return div().id(`ast-hm-${wi}-${di}`).w(cellSize).h(cellSize).rounded(2)
            .bg(cell.future ? (t.surface ?? t.background) : (t.raised ?? t.background))
            .when(!cell.future && cell.level === 0, (el) => el.border_1().border_color(t.border))
            .when(!cell.future, (el) => el.tooltip(tip))
            .when(!cell.future && op > 0, (el) => el.child(
              div().size_full().rounded(2).bg(t.accent).opacity(op)));
        })));

    const legendCells = [0, 1, 2, 3, 4].map((lvl) =>
      div().w(8).h(8).rounded(2).bg(t.raised ?? t.background)
        .when(lvl === 0, (el) => el.border_1().border_color(t.border))
        .when(lvl > 0, (el) => el.child(div().size_full().rounded(2).bg(t.accent).opacity(heatOpacity(lvl)))));

    return v_flex().flex_none().rounded(8).border_1().border_color(t.border)
      .bg(t.surface ?? t.background).p(10).gap(6)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(div().text_size(9.5).font_semibold().text_color(t.dim).child("12-WEEK HEATMAP"))
        .child(div().text_size(9.5).text_color(t.accent)
          .child(stats.streak.current > 0 ? `streak ${stats.streak.current}d` : `best ${stats.streak.longest}d`)))
      .child(h_flex().items_center().child(labelCol).child(h_flex().gap(gap).children(cols)))
      .child(h_flex().items_center().justify_between().gap(6)
        .child(div().text_size(8.5).text_color(t.dim).child(L.formatDayShort(hm.startDay)))
        .child(h_flex().gap(3).items_center()
          .child(div().text_size(8.5).text_color(t.dim).child("Less"))
          .children(legendCells)
          .child(div().text_size(8.5).text_color(t.dim).child("More"))));
  }

  renderBarListRow(t, id, color, title, sub, rightTop, rightBottom, share, tip) {
    const pct = Math.max(0, Math.min(1, share || 0));
    const fillW = pct > 0 ? Math.max(3, Math.round(pct * 100)) : 0;
    const restW = 100 - fillW;
    return v_flex().id(id).gap(3).py(4)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .child(h_flex().items_center().justify_between().gap(8)
        .child(h_flex().items_center().gap(6).flex_1().min_w(0)
          .child(div().w(6).h(6).rounded(3).flex_none().bg(color))
          .child(div().text_size(11.5).font_medium().text_color(t.foreground).truncate().child(title))
          .when(Boolean(sub), (el) => el.child(div().text_size(10).text_color(t.dim).truncate().child(sub))))
        .child(h_flex().items_center().gap(8).flex_none()
          .child(div().text_size(11).font_medium().text_color(t.foreground).child(rightTop))
          .when(Boolean(rightBottom), (el) => el.child(div().min_w(44).text_size(10).text_color(t.muted).child(rightBottom)))))
      .child(h_flex().w_full().h(4).rounded(2).bg(t.background ?? t.raised).overflow_hidden()
        .when(fillW > 0, (el) => el.child(div().h_full().rounded(2).bg(color).flex_grow(fillW)))
        .when(restW > 0, (el) => el.child(div().h_full().flex_grow(restW))));
  }

  // ------------------------------------------------------------------ tabs

  renderOverviewTab(t, stats) {
    const srcCard = v_flex().flex_1().min_w(0).rounded(8).border_1().border_color(t.border)
      .bg(t.surface ?? t.background).p(10).gap(4)
      .child(div().text_size(9.5).font_semibold().text_color(t.dim).child("BY SOURCE"))
      .when(stats.bySource.length === 0, (el) => el.child(div().text_size(11).text_color(t.dim).py(6).child("No activity in this range.")))
      .children(stats.bySource.map((sb) =>
        this.renderBarListRow(
          t, `ast-ov-src-${sb.source}`, sourceColor(t, sb.source),
          sb.label, `${sb.sessionCount}s · ${sb.turns}t`,
          L.formatTokens(sb.totalTokens), `${sb.costEstimated ? "~" : ""}${L.formatUsd(sb.costUsd)}`,
          sb.share,
          `${sb.label}\n${tokenBreakdownTip(sb)}\nTools: ${sb.toolCalls}`,
        )));

    const modelCard = v_flex().flex_1().min_w(0).rounded(8).border_1().border_color(t.border)
      .bg(t.surface ?? t.background).p(10).gap(4)
      .child(div().text_size(9.5).font_semibold().text_color(t.dim).child("TOP MODELS"))
      .when(stats.byModel.length === 0, (el) => el.child(div().text_size(11).text_color(t.dim).py(6).child("No models yet.")))
      .children(stats.byModel.slice(0, 5).map((mb, i) =>
        this.renderBarListRow(
          t, `ast-ov-mdl-${i}`, sourceColor(t, mb.sources[0]),
          L.shortModelName(mb.model), `${Math.round(mb.share * 100)}%`,
          L.formatTokens(mb.totalTokens), `${mb.costEstimated ? "~" : ""}${L.formatUsd(mb.costUsd)}`,
          mb.share,
          `${mb.model}\n${tokenBreakdownTip(mb)}`,
        )));

    const projCard = v_flex().flex_1().min_w(0).rounded(8).border_1().border_color(t.border)
      .bg(t.surface ?? t.background).p(10).gap(4)
      .child(div().text_size(9.5).font_semibold().text_color(t.dim).child("TOP PROJECTS"))
      .when(stats.byProject.length === 0, (el) => el.child(div().text_size(11).text_color(t.dim).py(6).child("No projects yet.")))
      .children(stats.byProject.slice(0, 5).map((pb, i) =>
        this.renderBarListRow(
          t, `ast-ov-prj-${i}`, t.accent ?? t.foreground,
          projectDisplay(pb.dir), `${pb.sessionCount}s`,
          L.formatTokens(pb.totalTokens), `${pb.costEstimated ? "~" : ""}${L.formatUsd(pb.costUsd)}`,
          pb.share,
          `${pb.dir ?? "(unknown)"}\n${tokenBreakdownTip(pb)}`,
        )));

    return h_flex().gap(8).items_start().w_full()
      .child(srcCard).child(modelCard).child(projCard);
  }

  renderModelsTab(t, stats) {
    return v_flex().w_full().rounded(8).border_1().border_color(t.border)
      .bg(t.surface ?? t.background).p(10).gap(2)
      .when(stats.byModel.length === 0, (el) => el.child(div().text_size(11.5).text_color(t.dim).py(8).child("No models recorded in this range.")))
      .children(stats.byModel.map((mb, i) =>
        this.renderBarListRow(
          t, `ast-mdl-${i}`, sourceColor(t, mb.sources[0]),
          L.shortModelName(mb.model),
          `${mb.sources.map((s) => L.SOURCE_SHORT[s] ?? s).join("/")} · ${mb.turns} turns · ${mb.toolCalls} tools`,
          L.formatTokens(mb.totalTokens),
          `${mb.costEstimated ? "~" : ""}${L.formatUsd(mb.costUsd)}`,
          mb.share,
          `${mb.model}\n${tokenBreakdownTip(mb)}`,
        )));
  }

  renderProjectsTab(t, stats) {
    return v_flex().w_full().rounded(8).border_1().border_color(t.border)
      .bg(t.surface ?? t.background).p(10).gap(2)
      .when(stats.byProject.length === 0, (el) => el.child(div().text_size(11.5).text_color(t.dim).py(8).child("No projects recorded in this range.")))
      .children(stats.byProject.map((pb, i) =>
        this.renderBarListRow(
          t, `ast-prj-${i}`, t.accent ?? t.foreground,
          projectDisplay(pb.dir),
          `${pb.sessionCount} sessions · ${pb.turns} turns · ${pb.toolCalls} tools`,
          L.formatTokens(pb.totalTokens),
          `${pb.costEstimated ? "~" : ""}${L.formatUsd(pb.costUsd)}`,
          pb.share,
          `${pb.dir ?? "(unknown)"}\n${tokenBreakdownTip(pb)}`,
        )));
  }

  renderSessionsTab(t, stats) {
    const now = Date.now();
    const ts = terminals();
    const list = L.filterSessions(stats.sessions, this.sessionQuery, this.sessionSort);

    const controls = h_flex().gap(6).items_center().flex_none()
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
        try { this.search?.focus(); } catch { /* closing */ }
      })
      .when(Boolean(this.search), (el) => el.child(
        Input.new(this.search).h(28).flex_1().min_w(0).px(8).rounded(7).border_1().border_color(t.input)
          .bg(t.background).text_size(11.5).text_color(t.foreground)))
      .child(this.pill(t, "ast-sort-recent", "Recent", this.sessionSort === "recent", (_e, cx) => { this.sessionSort = "recent"; cx.notify(); }))
      .child(this.pill(t, "ast-sort-tokens", "Tokens", this.sessionSort === "tokens", (_e, cx) => { this.sessionSort = "tokens"; cx.notify(); }))
      .child(this.pill(t, "ast-sort-cost", "Cost", this.sessionSort === "cost", (_e, cx) => { this.sessionSort = "cost"; cx.notify(); }));

    const rows = list.slice(0, 80).map((s) => {
      const addr = L.matchTerminalForSession(s, ts);
      const label = s.title || projectDisplay(s.dir) || s.sid;
      return h_flex().id(`ast-ses-${L.shortHash(s.id)}`).rounded(7).border_1().border_color(t.border)
        .bg(t.surface ?? t.background).px(9).py(6).gap(8).items_center()
        .tooltip(`${L.SOURCE_LABELS[s.source] ?? s.source} · ${s.sid}\n${s.dir ?? ""}\n${tokenBreakdownTip(s)}`)
        .child(div().w(7).h(7).rounded(4).flex_none().bg(sourceColor(t, s.source)))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(h_flex().gap(6).items_center()
            .child(div().text_size(11.5).font_medium().text_color(t.foreground).truncate().child(label))
            .child(div().text_size(9.5).text_color(sourceColor(t, s.source)).flex_none().child(L.SOURCE_LABELS[s.source] ?? s.source)))
          .child(h_flex().gap(8).items_center().text_size(9.5).text_color(t.dim)
            .child(div().truncate().child(projectDisplay(s.dir)))
            .child(div().flex_none().child(L.shortModelName(s.model)))
            .child(div().flex_none().child(`${s.turns}t · ${s.toolCalls} tools`))
            .child(div().flex_none().child(L.formatWhen(s.lastAt, now)))))
        .child(v_flex().flex_none().items_end().gap(1)
          .child(div().text_size(11).font_semibold().text_color(t.foreground).child(L.formatTokens(s.totalTokens)))
          .child(div().text_size(9.5).text_color(t.muted).child(`${s.costEstimated ? "~" : ""}${L.formatUsd(s.costUsd)}`)))
        .when(Boolean(addr), (el) => el.child(
          h_flex().id(`ast-goto-${L.shortHash(s.id)}`).h(22).px(7).flex_none().items_center().rounded(5)
            .border_1().border_color(t.input).bg(t.raised).text_size(9.5).font_medium().text_color(t.foreground)
            .cursor_pointer().hover((st) => st.border_color(t.accent))
            .tooltip(`Focus terminal ${addr}`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stopPropagation?.(); this.openTerminal(addr); })
            .child(addr)));
    });

    return v_flex().w_full().gap(6)
      .child(controls)
      .when(rows.length === 0, (el) => el.child(
        div().py(14).text_size(11.5).text_color(t.dim).child("No sessions match these filters.")))
      .children(rows);
  }

  // ------------------------------------------------------------- dashboard

  renderDashboard(t) {
    this.syncShared();
    const now = Date.now();
    const errors = this.snap?.errors ?? [];
    const eventCount = this.snap?.eventCount ?? 0;
    const stats = this.getStats(this.range, this.source, now);
    if (this.source !== stats.source) this.source = stats.source;

    const overlayId = this.p.overlay;
    const close = () => { try { closeOverlay(overlayId); } catch { /* closed */ } };
    const tot = stats.totals;
    const loaded = Boolean(this.snap);

    const header = h_flex().items_center().gap(8).flex_none()
      .child(div().text_size(15).font_semibold().child("Agent Stats"))
      .child(div().text_size(11).text_color(t.muted).truncate()
        .child(!loaded ? "scanning…" : tot.totalTokens === 0 ? "no usage in range" : `${L.formatTokens(tot.totalTokens)} tok · ${tot.costEstimated ? "~" : ""}${L.formatUsd(tot.costUsd)} · ${tot.sessions} sess`))
      .child(div().flex_1())
      .child(this.iconBtn(t, "ast-refresh", this.loading ? "·" : "↻", "Refresh stats", (_e, cx) => this.refresh(cx)))
      .when(this.isWindow, (el) => el.child(this.iconBtn(t, "ast-close", "×", "Close (Esc)", () => close())));

    const filterRow = h_flex().gap(10).items_center().flex_wrap().flex_none()
      .child(h_flex().gap(5).items_center()
        .child(div().text_size(10).text_color(t.dim).child("Range"))
        .children(L.RANGE_ORDER.map((r) =>
          this.pill(t, `ast-range-${r}`, L.RANGE_LABELS[r], this.range === r, (_e, cx) => {
            this.range = r;
            cx.notify();
          }))))
      .child(h_flex().gap(5).items_center().flex_wrap()
        .child(div().text_size(10).text_color(t.dim).child("Source"))
        .child(this.pill(t, "ast-src-all", "All", stats.source === "all", (_e, cx) => {
          this.source = "all";
          cx.notify();
        }))
        .children(stats.availableSources.map((src) =>
          this.pill(
            t, `ast-src-${src}`,
            `${L.SOURCE_LABELS[src] ?? src} ${stats.rangeSessionCounts[src] ?? 0}`,
            stats.source === src,
            (_e, cx) => { this.source = src; cx.notify(); },
          ))));

    const kpis = h_flex().gap(8).w_full().flex_none()
      .child(this.renderKpiCard(
        t, "ast-kpi-tokens", "TOTAL TOKENS",
        loaded ? L.formatTokens(tot.totalTokens) : "—",
        `in ${L.formatTokens(tot.inputTokens)} · out ${L.formatTokens(tot.outputTokens)} · cache ${L.formatTokens(tot.cacheReadTokens + tot.cacheWriteTokens)}`,
        tokenBreakdownTip(tot),
      ))
      .child(this.renderKpiCard(
        t, "ast-kpi-cost", "EST. COST",
        loaded ? `${tot.costEstimated ? "~" : ""}${L.formatUsd(tot.costUsd)}` : "—",
        tot.costEstimated ? "API-equivalent estimate" : (tot.costUsd > 0 ? "Reported by tool" : "Local / unpriced"),
        "Approximate USD cost using API list prices when an agent does not report exact cost. Subscriptions are not billed per token.",
      ))
      .child(this.renderKpiCard(
        t, "ast-kpi-sessions", "SESSIONS",
        loaded ? L.formatInt(tot.sessions) : "—",
        `${L.formatInt(tot.turns)} assistant turns · ${tot.activeDays} active d`,
        null,
      ))
      .child(this.renderKpiCard(
        t, "ast-kpi-tools", "TOOL CALLS",
        loaded ? L.formatInt(tot.toolCalls) : "—",
        `streak ${stats.streak.current}d · best ${stats.streak.longest}d`,
        null,
      ));

    const charts = h_flex().gap(8).w_full().flex_none().items_stretch()
      .child(this.renderActivityChart(t, stats))
      .child(this.renderHeatmapCard(t, stats));

    const tabBar = h_flex().gap(6).items_center().flex_none()
      .child(this.subTab(t, "ast-tab-overview", "Overview", this.tab === "overview", (_e, cx) => { this.tab = "overview"; cx.notify(); }))
      .child(this.subTab(t, "ast-tab-models", `Models (${stats.byModel.length})`, this.tab === "models", (_e, cx) => { this.tab = "models"; cx.notify(); }))
      .child(this.subTab(t, "ast-tab-projects", `Projects (${stats.byProject.length})`, this.tab === "projects", (_e, cx) => { this.tab = "projects"; cx.notify(); }))
      .child(this.subTab(t, "ast-tab-sessions", `Sessions (${stats.sessions.length})`, this.tab === "sessions", (_e, cx) => { this.tab = "sessions"; cx.notify(); }));

    let content;
    if (!loaded) {
      content = v_flex().py(32).items_center().justify_center()
        .child(div().text_size(12).text_color(t.dim).child("Scanning local agent transcripts and databases (read-only)…"));
    } else if (eventCount === 0) {
      content = v_flex().py(32).items_center().justify_center().gap(6)
        .child(div().text_size(13).font_medium().child("No local agent usage data found"))
        .child(div().text_size(11).text_color(t.dim).child("Scanned Claude Code, Codex, Antigravity, OpenCode, and Hermes read-only (last 90 days)."))
        .when(errors.length > 0, (el) => el.children(errors.map((e) => div().text_size(10.5).text_color(t.ansi1 ?? t.blocked).child(e))));
    } else if (this.tab === "models") {
      content = this.renderModelsTab(t, stats);
    } else if (this.tab === "projects") {
      content = this.renderProjectsTab(t, stats);
    } else if (this.tab === "sessions") {
      content = this.renderSessionsTab(t, stats);
    } else {
      content = this.renderOverviewTab(t, stats);
    }

    const body = v_flex().id("ast-body").flex_1().min_h(0).gap(10).overflow_y_scrollbar().mode("hover")
      .track_scroll(this.scroll)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(kpis)
      .child(charts)
      .child(tabBar)
      .child(content);

    const upd = this.snap?.updatedAt ? L.formatAgo(this.snap.updatedAt, now) : "";
    const footerLeft = errors.length > 0
      ? `Sources: ${errors.join(" · ")}`
      : !loaded ? "Loading…" : upd === "now" ? "Updated just now" : `Updated ${upd} ago${this.loading ? " · refreshing…" : ""}`;

    const footer = h_flex().flex_none().gap(8).items_center().justify_between().text_size(10).text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate()
        .when(errors.length > 0, (el) => el.text_color(t.ansi1 ?? t.blocked))
        .tooltip(errors.length > 0 ? errors.join("\n") : "Sources: Claude Code, Codex, Antigravity, OpenCode, Hermes")
        .child(footerLeft))
      .child(div().flex_none().child(`Read-only · ~API list price est.${this.isWindow ? " · Esc to close" : ""}`));

    return v_flex().id(this.isWindow ? "agent-stats-window" : "agent-stats-panel").size_full().min_h(0).p(14).gap(10)
      .when(this.isWindow, (el) => el.track_focus(this.handle).bg(t.popover))
      .text_color(t.foreground).text_size(12)
      .when(this.isWindow, (el) => el.on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          close();
        }
      }))
      .child(header)
      .child(filterRow)
      .child(body)
      .child(footer);
  }

  render() {
    const t = theme();
    if (this.isChip) return this.renderChip(t);
    return this.renderDashboard(t);
  }
}
