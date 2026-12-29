// Pure logic for the agent-stats mod: parsing token/cost/session/tool-call
// records from local coding-agent stores, estimating API-equivalent costs,
// aggregating daily/hourly/heatmap/streak/model/project/session stats, and
// formatting values for display. Zero herdr/fs imports — unit-testable in Node.

export const SOURCE_LABELS = {
  opencode: "OpenCode",
  claude: "Claude Code",
  codex: "Codex",
  hermes: "Hermes",
  antigravity: "Antigravity",
};

export const SOURCE_SHORT = {
  opencode: "OC",
  claude: "CC",
  codex: "CX",
  hermes: "HM",
  antigravity: "AG",
};

export const SOURCE_ORDER = ["claude", "codex", "antigravity", "opencode", "hermes"];

export const RANGE_ORDER = ["today", "7d", "30d", "all"];
export const RANGE_LABELS = {
  today: "Today",
  "7d": "7d",
  "30d": "30d",
  all: "All",
};

// ------------------------------------------------------------------ utilities

export function normalizeTs(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return 0;
    return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return 0;
    const n = Number(trimmed);
    if (Number.isFinite(n)) return normalizeTs(n);
    const p = Date.parse(trimmed);
    return Number.isFinite(p) ? p : 0;
  }
  return 0;
}

export function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function intNum(v) {
  return Math.trunc(num(v));
}

export function shortHash(str) {
  let h = 5381;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export function baseName(path) {
  const parts = String(path ?? "").split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

export function fileUriToPath(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
  let p = uri.slice("file://".length);
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  return p || null;
}

export function parseStatOut(stdout) {
  const p = String(stdout ?? "").trim().split(/\s+/);
  if (p.length < 2) return null;
  const mtime = Number(p[0]);
  const size = Number(p[1]);
  return Number.isFinite(mtime) && Number.isFinite(size) ? { mtime, size } : null;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function dayKey(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function hourOfDay(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return -1;
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return -1;
  return d.getHours();
}

export function addDays(key, delta) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ""));
  if (!m) return "";
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function startOfLocalDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function weekdayMon0(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ""));
  if (!m) return 0;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return (d.getDay() + 6) % 7; // Mon=0 .. Sun=6
}

// ------------------------------------------------------------------ pricing

// Approximate API list prices in USD per 1M tokens:
// { input, output, cacheRead, cacheWrite }
// Only used as a fallback when a tool does not record its own cost.
const PRICING_RULES = [
  // Local / free models
  { match: /^(ollama|lmstudio|llamacpp|llama\.cpp|mlx|local)\//i, price: [0, 0, 0, 0], local: true },
  // Anthropic Claude
  { match: /claude[-_ ]?opus[-_ ]?4/i, price: [15, 75, 1.5, 18.75] },
  { match: /claude[-_ ]?(sonnet[-_ ]?4|3[-._]7[-_ ]?sonnet|3[-._]5[-_ ]?sonnet)/i, price: [3, 15, 0.3, 3.75] },
  { match: /claude[-_ ]?(haiku[-_ ]?4|3[-._]5[-_ ]?haiku)/i, price: [0.8, 4, 0.08, 1.0] },
  { match: /claude[-_ ]?3[-_ ]?opus/i, price: [15, 75, 1.5, 18.75] },
  { match: /claude[-_ ]?3[-_ ]?haiku/i, price: [0.25, 1.25, 0.03, 0.3] },
  // OpenAI / Codex
  { match: /gpt[-_ ]?5[-_ ]?codex|codex[-_ ]?mini/i, price: [1.5, 6, 0.375, 0] },
  { match: /gpt[-_ ]?5([-_ ]?pro)?$/i, price: [1.25, 10, 0.125, 0] },
  { match: /gpt[-_ ]?5[-_ ]?mini/i, price: [0.25, 2, 0.025, 0] },
  { match: /gpt[-_ ]?5[-_ ]?nano/i, price: [0.05, 0.4, 0.005, 0] },
  { match: /o3[-_ ]?mini|o4[-_ ]?mini/i, price: [1.1, 4.4, 0.275, 0] },
  { match: /o3[-_ ]?pro/i, price: [20, 80, 5, 0] },
  { match: /\bo3\b/i, price: [2, 8, 0.5, 0] },
  { match: /\bo1\b/i, price: [15, 60, 7.5, 0] },
  { match: /gpt[-_ ]?4\.1[-_ ]?mini/i, price: [0.4, 1.6, 0.1, 0] },
  { match: /gpt[-_ ]?4\.1[-_ ]?nano/i, price: [0.1, 0.4, 0.025, 0] },
  { match: /gpt[-_ ]?4\.1/i, price: [2, 8, 0.5, 0] },
  { match: /gpt[-_ ]?4o[-_ ]?mini/i, price: [0.15, 0.6, 0.075, 0] },
  { match: /gpt[-_ ]?4o/i, price: [2.5, 10, 1.25, 0] },
  // Google Gemini / Antigravity
  { match: /gemini[-_ ]?(2\.5|3)[-_ ]?pro/i, price: [1.25, 10, 0.31, 0] },
  { match: /gemini[-_ ]?(2\.5|3)[-_ ]?flash[-_ ]?lite/i, price: [0.1, 0.4, 0.025, 0] },
  { match: /gemini[-_ ]?(2\.5|3)[-_ ]?flash/i, price: [0.3, 2.5, 0.075, 0] },
  { match: /gemini[-_ ]?helium/i, price: [1.25, 10, 0.31, 0] },
  { match: /gemini[-_ ]?hydrogen/i, price: [0.3, 2.5, 0.075, 0] },
  { match: /gemini[-_ ]?2\.0[-_ ]?flash/i, price: [0.1, 0.4, 0.025, 0] },
  // DeepSeek
  { match: /deepseek[-_ ]?(r1|reasoner)/i, price: [0.55, 2.19, 0.14, 0] },
  { match: /deepseek[-_ ]?(v3|chat|coder)/i, price: [0.27, 1.1, 0.07, 0] },
  // Kimi / Qwen / GLM (hosted API rough rates)
  { match: /kimi[-_ ]?k2/i, price: [0.6, 2.5, 0.15, 0] },
  { match: /glm[-_ ]?4/i, price: [0.6, 2.2, 0.11, 0] },
  { match: /qwen.*coder/i, price: [0.3, 1.2, 0.06, 0] },
];

export function pricingForModel(model) {
  const m = String(model ?? "").trim();
  if (!m) return null;
  for (const rule of PRICING_RULES) {
    if (rule.match.test(m)) return rule;
  }
  return null;
}

export function estimateCost(model, usage = {}) {
  const reported = usage.reportedCost;
  if (typeof reported === "number" && Number.isFinite(reported) && reported > 0) {
    return { usd: reported, estimated: false, matched: true };
  }
  const rule = pricingForModel(model);
  if (!rule) return { usd: 0, estimated: false, matched: false };
  const [inRate, outRate, crRate, cwRate] = rule.price;
  const input = num(usage.inputTokens);
  const output = num(usage.outputTokens) + num(usage.reasoningTokens);
  const cacheRead = num(usage.cacheReadTokens);
  const cacheWrite = num(usage.cacheWriteTokens);
  const usd = (input * inRate + output * outRate + cacheRead * crRate + cacheWrite * cwRate) / 1_000_000;
  return { usd, estimated: !rule.local && usd > 0, matched: true };
}

export function totalTokensOf(u) {
  return (
    num(u?.inputTokens) +
    num(u?.outputTokens) +
    num(u?.cacheReadTokens) +
    num(u?.cacheWriteTokens) +
    num(u?.reasoningTokens)
  );
}

function cleanModel(m) {
  if (typeof m !== "string") return "unknown";
  const s = m.trim();
  return s || "unknown";
}

function addIntoFast(target, ev) {
  target.inputTokens += ev.inputTokens || 0;
  target.outputTokens += ev.outputTokens || 0;
  target.cacheReadTokens += ev.cacheReadTokens || 0;
  target.cacheWriteTokens += ev.cacheWriteTokens || 0;
  target.reasoningTokens += ev.reasoningTokens || 0;
  target.toolCalls += ev.toolCalls || 0;
  target.turns += ev.turns || 0;
  target.costUsd += ev.costUsd || 0;
  if (ev.costEstimated) target.costEstimated = true;
}

function addInto(target, ev) {
  target.inputTokens += num(ev.inputTokens);
  target.outputTokens += num(ev.outputTokens);
  target.cacheReadTokens += num(ev.cacheReadTokens);
  target.cacheWriteTokens += num(ev.cacheWriteTokens);
  target.reasoningTokens += num(ev.reasoningTokens);
  target.toolCalls += intNum(ev.toolCalls);
  target.turns += intNum(ev.turns || 1);
  target.costUsd += num(ev.costUsd);
  if (ev.costEstimated) target.costEstimated = true;
}

function emptyCounters() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    toolCalls: 0,
    turns: 0,
    costUsd: 0,
    costEstimated: false,
  };
}

function finalizeEvent(raw) {
  const ts = normalizeTs(raw.ts);
  if (!ts) return null;
  const model = cleanModel(raw.model);
  const inputTokens = intNum(raw.inputTokens);
  const outputTokens = intNum(raw.outputTokens);
  const cacheReadTokens = intNum(raw.cacheReadTokens);
  const cacheWriteTokens = intNum(raw.cacheWriteTokens);
  const reasoningTokens = intNum(raw.reasoningTokens);
  const toolCalls = intNum(raw.toolCalls);
  const turns = raw.turns == null ? 1 : intNum(raw.turns);
  const reportedCost = typeof raw.reportedCost === "number" && Number.isFinite(raw.reportedCost) && raw.reportedCost > 0
    ? raw.reportedCost
    : 0;
  const c = estimateCost(model, {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    reportedCost,
  });
  return {
    source: raw.source,
    sid: raw.sid ? String(raw.sid) : null,
    ts,
    day: dayKey(ts),
    hour: hourOfDay(ts),
    model,
    dir: typeof raw.dir === "string" && raw.dir ? raw.dir : null,
    title: typeof raw.title === "string" && raw.title ? raw.title : null,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    toolCalls,
    turns,
    costUsd: c.usd,
    costEstimated: c.estimated,
    costMatched: c.matched,
  };
}

function accumulateSessions(map, events, metaBySid, source) {
  for (const ev of events) {
    if (!ev) continue;
    const sid = ev.sid || `unknown:${ev.day}`;
    let s = map.get(sid);
    if (!s) {
      const m = metaBySid.get(sid) || {};
      s = {
        id: `${source}:${sid}`,
        source,
        sid,
        startedAt: ev.ts,
        lastAt: ev.ts,
        dir: ev.dir || m.dir || null,
        title: ev.title || m.title || null,
        modelCounts: new Map(),
        model: ev.model,
        ...emptyCounters(),
      };
      map.set(sid, s);
    }
    if (ev.ts < s.startedAt) s.startedAt = ev.ts;
    if (ev.ts > s.lastAt) s.lastAt = ev.ts;
    if (ev.dir && !s.dir) s.dir = ev.dir;
    if (ev.title) s.title = ev.title;
    const prevM = s.modelCounts.get(ev.model) || 0;
    s.modelCounts.set(ev.model, prevM + Math.max(1, totalTokensOf(ev)));
    addInto(s, ev);
  }
}

function finalizeSessionMap(map) {
  const out = [];
  for (const s of map.values()) {
    let bestModel = "unknown";
    let bestScore = -1;
    for (const [m, sc] of s.modelCounts.entries()) {
      if (m !== "unknown" && sc > bestScore) {
        bestModel = m;
        bestScore = sc;
      }
    }
    if (bestModel === "unknown" && s.modelCounts.size > 0) {
      bestModel = Array.from(s.modelCounts.keys())[0];
    }
    out.push({
      id: s.id,
      source: s.source,
      sid: s.sid,
      startedAt: s.startedAt,
      lastAt: s.lastAt,
      dir: s.dir,
      title: s.title,
      model: bestModel,
      turns: s.turns,
      toolCalls: s.toolCalls,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cacheReadTokens: s.cacheReadTokens,
      cacheWriteTokens: s.cacheWriteTokens,
      reasoningTokens: s.reasoningTokens,
      totalTokens: totalTokensOf(s),
      costUsd: s.costUsd,
      costEstimated: s.costEstimated,
    });
  }
  return out;
}

function buildSessionsFromEvents(source, events, metaBySid = new Map()) {
  const map = new Map();
  accumulateSessions(map, Array.isArray(events) ? events : [], metaBySid, source);
  return finalizeSessionMap(map);
}

// Async variant for Herdr's runtime: yields between batches so a large
// history (5k+ events) never stalls a cx.spawn task.
export async function buildSessionsFromEventsAsync(source, events, metaBySid = new Map(), { batchSize = 500, yieldFn = null } = {}) {
  const map = new Map();
  const rows = Array.isArray(events) ? events : [];
  for (let i = 0; i < rows.length; i += batchSize) {
    accumulateSessions(map, rows.slice(i, Math.min(i + batchSize, rows.length)), metaBySid, source);
    if (yieldFn && i + batchSize < rows.length) await yieldFn();
  }
  return finalizeSessionMap(map);
}

// ------------------------------------------------------------- source parsers

/**
 * OpenCode SQLite messages + sessions (+ optional tool counts per message).
 * Handles both v2 (`session_v2`/`message_v2`/`session_part`) and v1 (`session`/`message`/`part`) shapes.
 */
function openCodeParseContext(sessionRows, toolCountRows) {
  const metaBySid = new Map();
  for (const s of Array.isArray(sessionRows) ? sessionRows : []) {
    if (!s || !s.id) continue;
    metaBySid.set(String(s.id), {
      title: typeof s.title === "string" && s.title ? s.title : null,
      dir: typeof s.dir === "string" && s.dir ? s.dir : null,
      startedAt: normalizeTs(s.created),
      lastAt: normalizeTs(s.updated) || normalizeTs(s.created),
    });
  }
  const toolsByMsg = new Map();
  for (const r of Array.isArray(toolCountRows) ? toolCountRows : []) {
    if (!r || !r.mid) continue;
    toolsByMsg.set(String(r.mid), intNum(r.cnt));
  }
  return { metaBySid, toolsByMsg, seenMsgs: new Set() };
}

function openCodeRowToEvent(row, ctx) {
  if (!row || typeof row !== "object") return null;
  const mid = row.id != null ? String(row.id) : null;
  if (mid) {
    if (ctx.seenMsgs.has(mid)) return null;
    ctx.seenMsgs.add(mid);
  }
  let data = row.data;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return null; }
  }
  if (!data || typeof data !== "object") return null;
  const role = String(row.type ?? data.role ?? "").toLowerCase();
  if (role !== "assistant") return null;

  const sid = row.sid != null ? String(row.sid) : (data.sessionID ? String(data.sessionID) : null);
  const meta = sid ? ctx.metaBySid.get(sid) : null;
  const ts = normalizeTs(row.ts) || normalizeTs(data.time?.completed) || normalizeTs(data.time?.created) || meta?.lastAt || 0;
  if (!ts) return null;

  const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : {};
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  const modelRaw =
    (typeof data.modelID === "string" && data.modelID) ||
    (typeof data.model === "string" && data.model) ||
    (typeof data.model?.modelID === "string" && data.model.modelID) ||
    (typeof data.model?.id === "string" && data.model.id) ||
    "unknown";
  const providerRaw =
    (typeof data.providerID === "string" && data.providerID) ||
    (typeof data.model?.providerID === "string" && data.model.providerID) ||
    "";
  const providerPrefix = providerRaw ? `${providerRaw}/` : "";
  const model = modelRaw.includes("/") ? modelRaw : `${providerPrefix}${modelRaw}`;
  const reportedCost = num(data.cost);

  return finalizeEvent({
    source: "opencode",
    sid,
    ts,
    model,
    dir: meta?.dir || (typeof data.path?.cwd === "string" ? data.path.cwd : null),
    title: meta?.title || null,
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cacheReadTokens: cache.read ?? tokens.cacheRead ?? tokens.cache_read,
    cacheWriteTokens: cache.write ?? tokens.cacheWrite ?? tokens.cache_write,
    reasoningTokens: tokens.reasoning,
    toolCalls: mid ? (ctx.toolsByMsg.get(mid) ?? 0) : 0,
    turns: 1,
    reportedCost: reportedCost > 0 ? reportedCost : undefined,
  });
}

export function parseOpenCodeStats(msgRows, sessionRows = [], toolCountRows = []) {
  const ctx = openCodeParseContext(sessionRows, toolCountRows);
  const events = [];
  for (const row of Array.isArray(msgRows) ? msgRows : []) {
    const ev = openCodeRowToEvent(row, ctx);
    if (ev) events.push(ev);
  }
  return { events, sessions: buildSessionsFromEvents("opencode", events, ctx.metaBySid) };
}

// Async variant for Herdr's runtime: its cx.spawn tasks stop progressing after
// roughly a second of uninterrupted synchronous work, so large parses must
// yield (via `yieldFn`, e.g. a cx.timer.after(0) promise) between batches.
export async function parseOpenCodeStatsAsync(msgRows, sessionRows = [], toolCountRows = [], { batchSize = 250, yieldFn = null } = {}) {
  const ctx = openCodeParseContext(sessionRows, toolCountRows);
  const events = [];
  const rows = Array.isArray(msgRows) ? msgRows : [];
  for (let i = 0; i < rows.length; i += batchSize) {
    for (let j = i; j < Math.min(i + batchSize, rows.length); j++) {
      const ev = openCodeRowToEvent(rows[j], ctx);
      if (ev) events.push(ev);
    }
    if (yieldFn && i + batchSize < rows.length) await yieldFn();
  }
  const sessions = await buildSessionsFromEventsAsync("opencode", events, ctx.metaBySid, { yieldFn });
  return { events, sessions };
}

/**
 * Hermes SQLite `sessions` (+ optional `messages` aggregate rows).
 * Uses per-session rows when token columns live on `sessions`, and enriches
 * turn/tool counts from `msgStatsRows` (`{ sid, turns, tools, last_ts }`).
 */
export function parseHermesStats(sessionRows, msgStatsRows = []) {
  const msgBySid = new Map();
  for (const r of Array.isArray(msgStatsRows) ? msgStatsRows : []) {
    if (!r || !r.sid) continue;
    msgBySid.set(String(r.sid), {
      turns: intNum(r.turns),
      tools: intNum(r.tools),
      lastTs: normalizeTs(r.last_ts),
      firstTs: normalizeTs(r.first_ts),
    });
  }

  const events = [];
  const metaBySid = new Map();
  for (const r of Array.isArray(sessionRows) ? sessionRows : []) {
    if (!r || typeof r !== "object") continue;
    const sid = r.id != null ? String(r.id) : null;
    if (!sid) continue;
    const ms = msgBySid.get(sid);
    const startedAt = normalizeTs(r.started_at ?? r.created_at) || ms?.firstTs || 0;
    const lastAt = normalizeTs(r.ended_at ?? r.updated_at) || ms?.lastTs || startedAt;
    const ts = lastAt || startedAt;
    if (!ts) continue;
    const dir = typeof r.cwd === "string" && r.cwd ? r.cwd : null;
    const title = typeof r.display_name === "string" && r.display_name
      ? r.display_name
      : (typeof r.title === "string" && r.title ? r.title : null);
    metaBySid.set(sid, { dir, title, startedAt: startedAt || ts, lastAt: ts });

    const inputTokens = intNum(r.input_tokens ?? r.prompt_tokens);
    const outputTokens = intNum(r.output_tokens ?? r.completion_tokens);
    const cacheReadTokens = intNum(r.cache_read_tokens);
    const cacheWriteTokens = intNum(r.cache_write_tokens);
    const reasoningTokens = intNum(r.reasoning_tokens);
    const reportedCost = num(r.estimated_cost_usd ?? r.cost_usd ?? r.cost);
    const turns = ms?.turns || intNum(r.message_count) || 1;
    const toolCalls = ms?.tools || intNum(r.tool_call_count);

    const ev = finalizeEvent({
      source: "hermes",
      sid,
      ts,
      model: typeof r.model === "string" && r.model ? r.model : "unknown",
      dir,
      title,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      toolCalls,
      turns,
      reportedCost: reportedCost > 0 ? reportedCost : undefined,
    });
    if (ev) events.push(ev);
  }

  return { events, sessions: buildSessionsFromEvents("hermes", events, metaBySid) };
}

/**
 * Claude Code transcript JSONL (`~/.claude/projects/<project>/<session>.jsonl`).
 * Streaming assistant chunks can share the same `message.id`; we deduplicate
 * by keeping the record with the highest output/total tokens (and unioning
 * distinct tool_use ids) so tokens are never double-counted.
 */
export function parseClaudeTranscriptStats(text, meta = {}) {
  let sid = meta.sid || null;
  let dir = meta.dir || null;
  let title = meta.title || null;

  const byMsgKey = new Map();
  const order = [];
  let syntheticIdx = 0;

  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object") continue;

    if (o.sessionId && !sid) sid = String(o.sessionId);
    if (typeof o.cwd === "string" && o.cwd) dir = o.cwd;
    if (o.type === "custom-title" && typeof o.customTitle === "string" && o.customTitle) title = o.customTitle;
    else if (o.type === "agent-name" && typeof o.agentName === "string" && o.agentName && !title) title = o.agentName;

    const msg = o.message && typeof o.message === "object" ? o.message : null;
    if (!msg) continue;
    if (o.type !== "assistant" && msg.role !== "assistant") continue;

    const usage = msg.usage && typeof msg.usage === "object" ? msg.usage : null;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const toolIds = [];
    for (const b of content) {
      if (b && typeof b === "object" && b.type === "tool_use") {
        toolIds.push(b.id ? String(b.id) : `anon:${syntheticIdx++}`);
      }
    }
    if (!usage && toolIds.length === 0) continue;

    const ts = normalizeTs(o.timestamp);
    if (!ts) continue;

    const msgKey = (typeof msg.id === "string" && msg.id)
      ? msg.id
      : (typeof o.uuid === "string" && o.uuid ? o.uuid : `line:${syntheticIdx++}`);

    const inputTokens = intNum(usage?.input_tokens);
    const outputTokens = intNum(usage?.output_tokens);
    const cacheReadTokens = intNum(usage?.cache_read_input_tokens);
    const cacheWriteTokens = intNum(usage?.cache_creation_input_tokens);
    const reportedCost = num(o.costUSD);
    const model = typeof msg.model === "string" && msg.model ? msg.model : "unknown";
    const total = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    if (model === "<synthetic>" && total === 0 && toolIds.length === 0) continue;

    const prev = byMsgKey.get(msgKey);
    if (!prev) {
      byMsgKey.set(msgKey, {
        ts,
        model,
        dir,
        title,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reportedCost,
        toolIds: new Set(toolIds),
        total,
      });
      order.push(msgKey);
    } else {
      if (total >= prev.total) {
        prev.inputTokens = inputTokens;
        prev.outputTokens = outputTokens;
        prev.cacheReadTokens = cacheReadTokens;
        prev.cacheWriteTokens = cacheWriteTokens;
        prev.total = total;
        if (model !== "unknown") prev.model = model;
        if (ts > prev.ts) prev.ts = ts;
      }
      if (reportedCost > prev.reportedCost) prev.reportedCost = reportedCost;
      if (dir) prev.dir = dir;
      if (title) prev.title = title;
      for (const tid of toolIds) prev.toolIds.add(tid);
    }
  }

  const events = [];
  for (const key of order) {
    const r = byMsgKey.get(key);
    const ev = finalizeEvent({
      source: "claude",
      sid,
      ts: r.ts,
      model: r.model,
      dir: r.dir || dir,
      title: title || r.title,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      cacheWriteTokens: r.cacheWriteTokens,
      reasoningTokens: 0,
      toolCalls: r.toolIds.size,
      turns: 1,
      reportedCost: r.reportedCost > 0 ? r.reportedCost : undefined,
    });
    if (ev) events.push(ev);
  }
  const metaBySid = new Map();
  if (sid) metaBySid.set(sid, { dir, title });
  return { events, sessions: buildSessionsFromEvents("claude", events, metaBySid) };
}

/**
 * Codex rollout JSONL (`~/.codex/sessions/.../rollout-*.jsonl`).
 * Tracks `turn_context.model`, counts `response_item` function_call entries,
 * and reads `event_msg.token_count` using `last_token_usage` when available or
 * delta of consecutive cumulative `total_token_usage` snapshots.
 * In Codex payloads `input_tokens` includes `cached_input_tokens`, so we
 * subtract `cached_input_tokens` to avoid double-counting.
 */
export function parseCodexTranscriptStats(text, meta = {}) {
  let sid = meta.sid || null;
  let dir = meta.dir || null;
  let title = meta.title || null;
  let model = "unknown";
  let pendingTools = 0;
  let lastCumulative = null;
  let lastTs = 0;
  const events = [];

  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    const ts = normalizeTs(o.timestamp);
    if (ts > lastTs) lastTs = ts;
    const payload = o.payload && typeof o.payload === "object" ? o.payload : null;
    if (!payload) continue;

    if (o.type === "session_meta") {
      if (typeof payload.id === "string" && payload.id) sid = payload.id;
      if (typeof payload.cwd === "string" && payload.cwd) dir = payload.cwd;
      continue;
    }
    if (o.type === "turn_context") {
      if (typeof payload.model === "string" && payload.model) model = payload.model;
      continue;
    }
    if (o.type === "response_item" && payload.type === "function_call") {
      pendingTools++;
      continue;
    }
    if (o.type === "event_msg" && payload.type === "token_count" && payload.info && typeof payload.info === "object") {
      const info = payload.info;
      const last = info.last_token_usage && typeof info.last_token_usage === "object" ? info.last_token_usage : null;
      const tot = info.total_token_usage && typeof info.total_token_usage === "object" ? info.total_token_usage : null;

      let rawIn = 0;
      let rawCached = 0;
      let rawOut = 0;
      let rawReason = 0;

      if (tot) {
        const curTot = {
          in: intNum(tot.input_tokens),
          cached: intNum(tot.cached_input_tokens),
          out: intNum(tot.output_tokens),
          reason: intNum(tot.reasoning_output_tokens),
        };
        if (lastCumulative && curTot.in >= lastCumulative.in && curTot.out >= lastCumulative.out) {
          rawIn = curTot.in - lastCumulative.in;
          rawCached = Math.max(0, curTot.cached - lastCumulative.cached);
          rawOut = curTot.out - lastCumulative.out;
          rawReason = Math.max(0, curTot.reason - lastCumulative.reason);
        } else if (last) {
          rawIn = intNum(last.input_tokens);
          rawCached = intNum(last.cached_input_tokens);
          rawOut = intNum(last.output_tokens);
          rawReason = intNum(last.reasoning_output_tokens);
        } else {
          rawIn = curTot.in;
          rawCached = curTot.cached;
          rawOut = curTot.out;
          rawReason = curTot.reason;
        }
        lastCumulative = curTot;
      } else if (last) {
        rawIn = intNum(last.input_tokens);
        rawCached = intNum(last.cached_input_tokens);
        rawOut = intNum(last.output_tokens);
        rawReason = intNum(last.reasoning_output_tokens);
      } else {
        continue;
      }

      if (rawIn === 0 && rawOut === 0 && rawCached === 0 && rawReason === 0) continue;

      const cacheReadTokens = Math.min(rawCached, rawIn || rawCached);
      const inputTokens = Math.max(0, rawIn - cacheReadTokens);
      const reasoningTokens = Math.min(rawReason, rawOut || rawReason);
      const outputTokens = Math.max(0, rawOut - reasoningTokens);

      const ev = finalizeEvent({
        source: "codex",
        sid,
        ts: ts || lastTs,
        model,
        dir,
        title,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        reasoningTokens,
        toolCalls: pendingTools,
        turns: 1,
      });
      pendingTools = 0;
      if (ev) events.push(ev);
    }
  }

  // If a session had tool calls after the last token_count, attribute them safely
  if (pendingTools > 0 && lastTs) {
    const ev = finalizeEvent({
      source: "codex",
      sid,
      ts: lastTs,
      model,
      dir,
      title,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      toolCalls: pendingTools,
      turns: 0,
    });
    if (ev) events.push(ev);
  }

  const metaBySid = new Map();
  if (sid) metaBySid.set(sid, { dir, title });
  return { events, sessions: buildSessionsFromEvents("codex", events, metaBySid) };
}

/**
 * Antigravity CLI (`agy`) `transcript.jsonl` / `transcript_full.jsonl`.
 * Each PLANNER_RESPONSE carries `model`, `input_tokens`, `cache_read_tokens`,
 * `output_tokens`, `created_at`, and `tool_calls`.
 */
export function parseAgyTranscriptStats(text, meta = {}) {
  const sid = meta.sid ?? null;
  const dir = meta.dir ?? null;
  const title = meta.title ?? null;
  const events = [];

  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    if (o.type !== "PLANNER_RESPONSE") continue;

    const ts = normalizeTs(o.created_at);
    if (!ts) continue;
    const toolCalls = Array.isArray(o.tool_calls) ? o.tool_calls.length : 0;
    const inputTokens = intNum(o.input_tokens);
    const cacheReadTokens = intNum(o.cache_read_tokens);
    const outputTokens = intNum(o.output_tokens);

    if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0 && toolCalls === 0) continue;

    const ev = finalizeEvent({
      source: "antigravity",
      sid,
      ts,
      model: typeof o.model === "string" && o.model ? o.model : "unknown",
      dir,
      title,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      toolCalls,
      turns: 1,
    });
    if (ev) events.push(ev);
  }

  const metaBySid = new Map();
  if (sid) metaBySid.set(sid, { dir, title });
  return { events, sessions: buildSessionsFromEvents("antigravity", events, metaBySid) };
}

// --------------------------------------------------------------- aggregation

export function rangeStartDay(range, now = Date.now()) {
  const today = dayKey(now);
  if (range === "today") return today;
  if (range === "7d") return addDays(today, -6);
  if (range === "30d") return addDays(today, -29);
  return "";
}

function inRange(ev, range, today, startDay) {
  if (!ev || !ev.day) return false;
  if (range === "all") return true;
  if (range === "today") return ev.day === today;
  return ev.day >= startDay && ev.day <= today;
}

/** Compute current and longest daily streak from a Set of YYYY-MM-DD keys. */
export function computeStreak(activeDaysSet, now = Date.now()) {
  if (!activeDaysSet || activeDaysSet.size === 0) return { current: 0, longest: 0 };
  const sorted = Array.from(activeDaysSet).filter(Boolean).sort();
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of sorted) {
    if (prev && addDays(prev, 1) === d) run++;
    else run = 1;
    if (run > longest) longest = run;
    prev = d;
  }

  const today = dayKey(now);
  const yesterday = addDays(today, -1);
  let cursor = activeDaysSet.has(today) ? today : (activeDaysSet.has(yesterday) ? yesterday : "");
  let current = 0;
  while (cursor && activeDaysSet.has(cursor)) {
    current++;
    cursor = addDays(cursor, -1);
  }
  return { current, longest };
}

/** Quantile-ish level 0..4 for heatmap cell shading. */
export function heatmapLevel(value, maxVal) {
  const v = num(value);
  if (v <= 0 || maxVal <= 0) return 0;
  const r = v / maxVal;
  if (r <= 0.15) return 1;
  if (r <= 0.4) return 2;
  if (r <= 0.7) return 3;
  return 4;
}

/**
 * Build a 12-week heatmap grid (array of week columns, each 7 rows Mon..Sun).
 * Future days after today are marked `future: true`.
 */
export function buildHeatmap(events, { weeks = 12, source = "all", now = Date.now() } = {}) {
  const today = dayKey(now);
  const todayDow = weekdayMon0(today); // Mon=0..Sun=6
  const endMonday = addDays(today, -todayDow);
  const startDay = addDays(endMonday, -(weeks - 1) * 7);

  const byDay = new Map();
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || !ev.day) continue;
    if (source !== "all" && ev.source !== source) continue;
    if (ev.day < startDay || ev.day > today) continue;
    let b = byDay.get(ev.day);
    if (!b) {
      b = { tokens: 0, turns: 0, costUsd: 0, toolCalls: 0 };
      byDay.set(ev.day, b);
    }
    b.tokens += totalTokensOf(ev);
    b.turns += intNum(ev.turns);
    b.costUsd += num(ev.costUsd);
    b.toolCalls += intNum(ev.toolCalls);
  }

  let maxTokens = 0;
  for (const b of byDay.values()) {
    if (b.tokens > maxTokens) maxTokens = b.tokens;
  }

  const columns = [];
  for (let w = 0; w < weeks; w++) {
    const col = [];
    for (let d = 0; d < 7; d++) {
      const key = addDays(startDay, w * 7 + d);
      const b = byDay.get(key) || { tokens: 0, turns: 0, costUsd: 0, toolCalls: 0 };
      const future = key > today;
      col.push({
        day: key,
        future,
        tokens: b.tokens,
        turns: b.turns,
        costUsd: b.costUsd,
        toolCalls: b.toolCalls,
        level: future ? -1 : heatmapLevel(b.tokens, maxTokens),
      });
    }
    columns.push(col);
  }
  return { columns, maxTokens, startDay, endDay: today };
}

export function aggregateStats(allEvents, allSessions, { range = "7d", source = "all", now = Date.now() } = {}) {
  const today = dayKey(now);
  const startDay = rangeStartDay(range, now);
  const events = Array.isArray(allEvents) ? allEvents : [];
  const sessionsRaw = Array.isArray(allSessions) ? allSessions : [];

  // Counts of which sources have any events in this range (for tab pills)
  const sourceCounts = {};
  const rangeEventsAllSources = [];
  for (const ev of events) {
    if (!inRange(ev, range, today, startDay)) continue;
    rangeEventsAllSources.push(ev);
    sourceCounts[ev.source] = (sourceCounts[ev.source] || 0) + 1;
  }

  const activeSource = source !== "all" && rangeEventsAllSources.length > 0 && !(sourceCounts[source] > 0)
    ? "all"
    : source;

  const filtered = activeSource === "all"
    ? rangeEventsAllSources
    : rangeEventsAllSources.filter((ev) => ev.source === activeSource);

  const totals = emptyCounters();
  const activeDaysSet = new Set();
  const sourceMap = new Map();
  const modelMap = new Map();
  const projectMap = new Map();
  const dayMap = new Map();
  const hourBuckets = Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    tokens: 0,
    costUsd: 0,
    turns: 0,
    toolCalls: 0,
    bySource: {},
  }));
  const sessionIdsInRange = new Set();

  // For global streak, consider all dates for activeSource (not clipped by range tab)
  const streakDays = new Set();
  for (const ev of events) {
    if (!ev || !ev.day) continue;
    if (activeSource !== "all" && ev.source !== activeSource) continue;
    if (totalTokensOf(ev) > 0 || ev.turns > 0) streakDays.add(ev.day);
  }

  for (const ev of filtered) {
    addInto(totals, ev);
    const tok = totalTokensOf(ev);
    if (tok > 0 || ev.turns > 0) activeDaysSet.add(ev.day);
    if (ev.sid) sessionIdsInRange.add(`${ev.source}:${ev.sid}`);

    // by source
    let sb = sourceMap.get(ev.source);
    if (!sb) { sb = { source: ev.source, label: SOURCE_LABELS[ev.source] || ev.source, sessions: new Set(), ...emptyCounters() }; sourceMap.set(ev.source, sb); }
    addInto(sb, ev);
    if (ev.sid) sb.sessions.add(ev.sid);

    // by model
    const mk = ev.model || "unknown";
    let mb = modelMap.get(mk);
    if (!mb) { mb = { model: mk, sources: new Set(), ...emptyCounters() }; modelMap.set(mk, mb); }
    addInto(mb, ev);
    mb.sources.add(ev.source);

    // by project
    const pk = ev.dir || "(unknown)";
    let pb = projectMap.get(pk);
    if (!pb) { pb = { dir: ev.dir || null, name: ev.dir ? baseName(ev.dir) : "(unknown)", sessions: new Set(), ...emptyCounters() }; projectMap.set(pk, pb); }
    addInto(pb, ev);
    if (ev.sid) pb.sessions.add(`${ev.source}:${ev.sid}`);

    // by day
    let db = dayMap.get(ev.day);
    if (!db) { db = { day: ev.day, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {} }; dayMap.set(ev.day, db); }
    db.tokens += tok;
    db.costUsd += num(ev.costUsd);
    db.turns += intNum(ev.turns);
    db.toolCalls += intNum(ev.toolCalls);
    db.bySource[ev.source] = (db.bySource[ev.source] || 0) + tok;

    // by hour (for Today view)
    if (ev.hour >= 0 && ev.hour < 24) {
      const hb = hourBuckets[ev.hour];
      hb.tokens += tok;
      hb.costUsd += num(ev.costUsd);
      hb.turns += intNum(ev.turns);
      hb.toolCalls += intNum(ev.toolCalls);
      hb.bySource[ev.source] = (hb.bySource[ev.source] || 0) + tok;
    }
  }

  const grandTokens = totalTokensOf(totals);

  const bySource = SOURCE_ORDER
    .filter((s) => sourceMap.has(s))
    .map((s) => {
      const b = sourceMap.get(s);
      const t = totalTokensOf(b);
      return {
        ...b,
        sessionCount: b.sessions.size,
        totalTokens: t,
        share: grandTokens > 0 ? t / grandTokens : 0,
      };
    });

  const byModel = Array.from(modelMap.values())
    .map((b) => {
      const t = totalTokensOf(b);
      return {
        ...b,
        sources: Array.from(b.sources),
        totalTokens: t,
        share: grandTokens > 0 ? t / grandTokens : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);

  const byProject = Array.from(projectMap.values())
    .map((b) => {
      const t = totalTokensOf(b);
      return {
        ...b,
        sessionCount: b.sessions.size,
        totalTokens: t,
        share: grandTokens > 0 ? t / grandTokens : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);

  // Build contiguous daily series
  const daily = [];
  if (range === "7d" || range === "30d") {
    const span = range === "7d" ? 7 : 30;
    for (let i = span - 1; i >= 0; i--) {
      const dk = addDays(today, -i);
      daily.push(dayMap.get(dk) || { day: dk, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {} });
    }
  } else if (range === "all") {
    const keys = Array.from(dayMap.keys()).sort();
    const earliest = keys.length ? keys[0] : addDays(today, -29);
    const cappedStart = addDays(today, -29) > earliest ? addDays(today, -29) : earliest;
    let cur = cappedStart;
    let guard = 0;
    while (cur && cur <= today && guard < 31) {
      daily.push(dayMap.get(cur) || { day: cur, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {} });
      cur = addDays(cur, 1);
      guard++;
    }
  } else {
    // today: 1 daily entry
    daily.push(dayMap.get(today) || { day: today, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {} });
  }

  // Sessions inside the active range & source
  const sessions = sessionsRaw
    .filter((s) => s && sessionIdsInRange.has(s.id) && (activeSource === "all" || s.source === activeSource))
    .sort((a, b) => b.lastAt - a.lastAt);

  // Always rebuild range-scoped session counts if we filtered events
  const sessionCount = sessionIdsInRange.size || sessions.length;

  const heatmap = buildHeatmap(events, { weeks: 12, source: activeSource, now });
  const streak = computeStreak(streakDays, now);

  // Per-source session counts across range (for tab pills)
  const rangeSourceSessions = {};
  for (const ev of rangeEventsAllSources) {
    if (!rangeSourceSessions[ev.source]) rangeSourceSessions[ev.source] = new Set();
    if (ev.sid) rangeSourceSessions[ev.source].add(ev.sid);
  }
  const availableSources = SOURCE_ORDER.filter((s) => (sourceCounts[s] || 0) > 0 || activeSource === s);

  return {
    range,
    source: activeSource,
    totals: {
      ...totals,
      totalTokens: grandTokens,
      sessions: sessionCount,
      activeDays: activeDaysSet.size,
    },
    sourceCounts,
    availableSources,
    bySource,
    byModel,
    byProject,
    daily,
    hourly: hourBuckets,
    heatmap,
    streak,
    sessions,
    rangeSessionCounts: Object.fromEntries(
      Object.entries(rangeSourceSessions).map(([k, v]) => [k, v.size])
    ),
  };
}

/**
 * Collapse raw per-turn events (often 10k-20k+ across 90 days) into compact
 * `(day, source, model, dir)` rollups plus today's `(hour, source, model, dir)`
 * rollups. Running this once at load time keeps `render()` well inside
 * QuickJS's interrupt budget even with heavy histories.
 */
export function rollupEvents(allEvents, now = Date.now()) {
  const today = dayKey(now);
  const dailyMap = new Map();
  const hourlyMap = new Map();
  const streakDays = new Set();
  let rawCount = 0;

  for (const ev of Array.isArray(allEvents) ? allEvents : []) {
    if (!ev || !ev.day) continue;
    rawCount++;
    const tok =
      (ev.inputTokens || 0) +
      (ev.outputTokens || 0) +
      (ev.cacheReadTokens || 0) +
      (ev.cacheWriteTokens || 0) +
      (ev.reasoningTokens || 0);
    if (tok > 0 || (ev.turns || 0) > 0) streakDays.add(ev.day);

    const dk = `${ev.day}\0${ev.source}\0${ev.model || "unknown"}\0${ev.dir || ""}`;
    let db = dailyMap.get(dk);
    if (!db) {
      db = {
        day: ev.day,
        source: ev.source,
        model: ev.model || "unknown",
        dir: ev.dir || null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        toolCalls: 0,
        turns: 0,
        costUsd: 0,
        costEstimated: false,
        sids: [],
        _sidSet: new Set(),
        count: 0,
      };
      dailyMap.set(dk, db);
    }
    addIntoFast(db, ev);
    db.count++;
    if (ev.sid && !db._sidSet.has(ev.sid)) {
      db._sidSet.add(ev.sid);
      db.sids.push(ev.sid);
    }

    if (ev.day === today && ev.hour >= 0 && ev.hour < 24) {
      const hk = `${ev.hour}\0${ev.source}`;
      let hb = hourlyMap.get(hk);
      if (!hb) {
        hb = { hour: ev.hour, source: ev.source, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0 };
        hourlyMap.set(hk, hb);
      }
      hb.tokens += tok;
      hb.costUsd += ev.costUsd || 0;
      hb.turns += ev.turns || 0;
      hb.toolCalls += ev.toolCalls || 0;
    }
  }

  const daily = Array.from(dailyMap.values(), (b) => {
    delete b._sidSet;
    b.totalTokens =
      b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.reasoningTokens;
    return b;
  });
  const hourly = Array.from(hourlyMap.values());
  return {
    day: today,
    rawCount,
    daily,
    hourly,
    streakDays: Array.from(streakDays),
  };
}

/** Fast aggregation over a `rollupEvents()` result — exact same shape as `aggregateStats()`. */
export function aggregateRollup(rollup, allSessions, { range = "7d", source = "all", now = Date.now() } = {}) {
  const today = dayKey(now);
  const startDay = rangeStartDay(range, now);
  const rows = Array.isArray(rollup?.daily) ? rollup.daily : [];
  const sessionsRaw = Array.isArray(allSessions) ? allSessions : [];

  const sourceCounts = {};
  const rangeRows = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!inRange(r, range, today, startDay)) continue;
    rangeRows.push(r);
    sourceCounts[r.source] = (sourceCounts[r.source] || 0) + (r.count || 1);
  }

  const activeSource = source !== "all" && rangeRows.length > 0 && !(sourceCounts[source] > 0)
    ? "all"
    : source;

  const totals = emptyCounters();
  const activeDaysSet = new Set();
  const sourceMap = new Map();
  const modelMap = new Map();
  const projectMap = new Map();
  const dayMap = new Map();
  const sessionIdsInRange = new Set();
  const rangeSourceSessions = {};

  for (let i = 0; i < rangeRows.length; i++) {
    const r = rangeRows[i];
    const sids = r.sids || [];
    if (sids.length) {
      let ss = rangeSourceSessions[r.source];
      if (!ss) { ss = new Set(); rangeSourceSessions[r.source] = ss; }
      for (let j = 0; j < sids.length; j++) ss.add(sids[j]);
    }
    if (activeSource !== "all" && r.source !== activeSource) continue;

    addIntoFast(totals, r);
    const tok = r.totalTokens != null ? r.totalTokens : totalTokensOf(r);
    if (tok > 0 || r.turns > 0) activeDaysSet.add(r.day);
    for (let j = 0; j < sids.length; j++) sessionIdsInRange.add(`${r.source}:${sids[j]}`);

    let sb = sourceMap.get(r.source);
    if (!sb) { sb = { source: r.source, label: SOURCE_LABELS[r.source] || r.source, sessions: new Set(), ...emptyCounters() }; sourceMap.set(r.source, sb); }
    addIntoFast(sb, r);
    for (let j = 0; j < sids.length; j++) sb.sessions.add(sids[j]);

    const mk = r.model || "unknown";
    let mb = modelMap.get(mk);
    if (!mb) { mb = { model: mk, sources: new Set(), ...emptyCounters() }; modelMap.set(mk, mb); }
    addIntoFast(mb, r);
    mb.sources.add(r.source);

    const pk = r.dir || "(unknown)";
    let pb = projectMap.get(pk);
    if (!pb) { pb = { dir: r.dir || null, name: r.dir ? baseName(r.dir) : "(unknown)", sessions: new Set(), ...emptyCounters() }; projectMap.set(pk, pb); }
    addIntoFast(pb, r);
    for (let j = 0; j < sids.length; j++) pb.sessions.add(`${r.source}:${sids[j]}`);

    let db = dayMap.get(r.day);
    if (!db) { db = { day: r.day, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {} }; dayMap.set(r.day, db); }
    db.tokens += tok;
    db.costUsd += r.costUsd || 0;
    db.turns += r.turns || 0;
    db.toolCalls += r.toolCalls || 0;
    db.bySource[r.source] = (db.bySource[r.source] || 0) + tok;
  }

  const hourBuckets = Array.from({ length: 24 }, (_, h) => ({
    hour: h, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {},
  }));
  if (range === "today" && rollup?.day === today) {
    for (const h of rollup.hourly || []) {
      if (activeSource !== "all" && h.source !== activeSource) continue;
      if (h.hour < 0 || h.hour >= 24) continue;
      const hb = hourBuckets[h.hour];
      hb.tokens += h.tokens || 0;
      hb.costUsd += h.costUsd || 0;
      hb.turns += h.turns || 0;
      hb.toolCalls += h.toolCalls || 0;
      hb.bySource[h.source] = (hb.bySource[h.source] || 0) + (h.tokens || 0);
    }
  }

  const grandTokens = totalTokensOf(totals);
  const bySource = SOURCE_ORDER
    .filter((s) => sourceMap.has(s))
    .map((s) => {
      const b = sourceMap.get(s);
      const t = totalTokensOf(b);
      return { ...b, sessionCount: b.sessions.size, totalTokens: t, share: grandTokens > 0 ? t / grandTokens : 0 };
    });
  const byModel = Array.from(modelMap.values())
    .map((b) => {
      const t = totalTokensOf(b);
      return { ...b, sources: Array.from(b.sources), totalTokens: t, share: grandTokens > 0 ? t / grandTokens : 0 };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);
  const byProject = Array.from(projectMap.values())
    .map((b) => {
      const t = totalTokensOf(b);
      return { ...b, sessionCount: b.sessions.size, totalTokens: t, share: grandTokens > 0 ? t / grandTokens : 0 };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);

  const daily = [];
  if (range === "7d" || range === "30d") {
    const span = range === "7d" ? 7 : 30;
    for (let i = span - 1; i >= 0; i--) {
      const dk = addDays(today, -i);
      daily.push(dayMap.get(dk) || { day: dk, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {} });
    }
  } else if (range === "all") {
    const keys = Array.from(dayMap.keys()).sort();
    const earliest = keys.length ? keys[0] : addDays(today, -29);
    const cappedStart = addDays(today, -29) > earliest ? addDays(today, -29) : earliest;
    let cur = cappedStart;
    let guard = 0;
    while (cur && cur <= today && guard < 31) {
      daily.push(dayMap.get(cur) || { day: cur, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {} });
      cur = addDays(cur, 1);
      guard++;
    }
  } else {
    daily.push(dayMap.get(today) || { day: today, tokens: 0, costUsd: 0, turns: 0, toolCalls: 0, bySource: {} });
  }

  const sessions = sessionsRaw
    .filter((s) => s && sessionIdsInRange.has(s.id) && (activeSource === "all" || s.source === activeSource))
    .sort((a, b) => b.lastAt - a.lastAt);

  const sessionCount = sessionIdsInRange.size || sessions.length;
  const heatmap = buildHeatmap(rows, { weeks: 12, source: activeSource, now });
  const streakSet = new Set(
    activeSource === "all"
      ? (rollup?.streakDays || [])
      : rows.filter((r) => r.source === activeSource && ((r.totalTokens || 0) > 0 || (r.turns || 0) > 0)).map((r) => r.day),
  );
  const streak = computeStreak(streakSet, now);
  const availableSources = SOURCE_ORDER.filter((s) => (sourceCounts[s] || 0) > 0 || activeSource === s);

  return {
    range,
    source: activeSource,
    totals: {
      ...totals,
      totalTokens: grandTokens,
      sessions: sessionCount,
      activeDays: activeDaysSet.size,
    },
    sourceCounts,
    availableSources,
    bySource,
    byModel,
    byProject,
    daily,
    hourly: hourBuckets,
    heatmap,
    streak,
    sessions,
    rangeSessionCounts: Object.fromEntries(
      Object.entries(rangeSourceSessions).map(([k, v]) => [k, v.size]),
    ),
  };
}

// --------------------------------------------------------- session filtering

export function filterSessions(sessions, query = "", sortBy = "recent") {
  const tokens = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = (Array.isArray(sessions) ? sessions : []).filter((s) => {
    if (!s) return false;
    if (!tokens.length) return true;
    const hay = [
      s.title ?? "",
      s.dir ?? "",
      s.model ?? "",
      s.source ?? "",
      SOURCE_LABELS[s.source] ?? "",
      s.sid ?? "",
    ].join("\n").toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
  if (sortBy === "tokens") filtered.sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0));
  else if (sortBy === "cost") filtered.sort((a, b) => (b.costUsd || 0) - (a.costUsd || 0));
  else filtered.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  return filtered;
}

// --------------------------------------------------------- terminal matching

function isLive(t) {
  return Boolean(t) && (t.state == null || t.state === "live");
}

function recordSid(key, rec) {
  const r = rec && typeof rec === "object" ? rec : {};
  const explicit = r.session ?? r.sessionId ?? r.session_id;
  if (typeof explicit === "string" && explicit) return explicit;
  if (/^ses_/.test(key) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(key)) return key;
  return null;
}

function terminalSids(t) {
  const sids = [];
  const recs = t && t.records && typeof t.records === "object" ? t.records : {};
  for (const key of Object.keys(recs)) {
    const sid = recordSid(key, recs[key]);
    if (sid && !sids.includes(sid)) sids.push(sid);
  }
  return sids;
}

function reportedTitles(t) {
  const out = [];
  const rt = t && t.report && t.report.title;
  if (typeof rt === "string" && rt) out.push(rt);
  const tt = t && t.title;
  if (typeof tt === "string" && tt) {
    out.push(tt);
    const i = tt.lastIndexOf("| ");
    if (i >= 0) out.push(tt.slice(i + 2).trim());
  }
  return out;
}

function appOf(t) {
  if (!t) return null;
  if (t.program && (t.program.shell || t.program.agent === false)) return null;
  const app = (t.report && t.report.app) || (t.program && t.program.agent ? t.program.key : null);
  if (!app) return null;
  const low = String(app).toLowerCase();
  if (low === "zsh" || low === "bash" || low === "sh" || low === "fish") return null;
  return low;
}

export function appMatchesSource(app, source) {
  if (!app || !source) return false;
  const a = String(app).toLowerCase();
  if (source === "claude") return a === "claude" || a === "claude-code" || a === "claude code";
  if (source === "antigravity") return a === "antigravity" || a === "agy" || a === "antigravity-cli";
  return a === String(source).toLowerCase();
}

export function matchTerminalForSession(session, terminalsList) {
  if (!session) return null;
  const list = Array.isArray(terminalsList) ? terminalsList : [];
  for (const t of list) {
    if (!isLive(t)) continue;
    if (terminalSids(t).includes(session.sid)) return t.address;
  }
  if (session.source === "opencode" && session.title) {
    for (const t of list) {
      if (!isLive(t)) continue;
      if (appOf(t) !== "opencode") continue;
      if (!reportedTitles(t).includes(session.title)) continue;
      if (!t.cwd || !session.dir || t.cwd === session.dir) return t.address;
    }
  }
  if (session.source !== "opencode" && session.dir) {
    const same = [];
    for (const t of list) {
      if (!isLive(t)) continue;
      if (!appMatchesSource(appOf(t), session.source)) continue;
      if (t.cwd === session.dir) same.push(t.address);
    }
    if (same.length === 1) return same[0];
  }
  return null;
}

// ---------------------------------------------------------------- formatting

export function formatTokens(n) {
  const v = num(n);
  if (v === 0) return "0";
  if (v < 1000) return String(Math.round(v));
  if (v < 10_000) return `${(v / 1000).toFixed(1)}k`;
  if (v < 1_000_000) return `${Math.round(v / 1000)}k`;
  if (v < 10_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v < 1_000_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  return `${(v / 1_000_000_000).toFixed(2)}B`;
}

export function formatInt(n) {
  const v = Math.round(num(n));
  return v.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatUsd(n) {
  const v = num(n);
  if (v === 0) return "$0.00";
  if (v < 0.01) return "<$0.01";
  if (v < 100) return `$${v.toFixed(2)}`;
  return `$${formatInt(v)}`;
}

export function formatCompactUsd(n) {
  const v = num(n);
  if (v === 0) return "$0";
  if (v < 0.01) return "<$0.01";
  if (v < 10) return `$${v.toFixed(2)}`;
  if (v < 100) return `$${v.toFixed(1)}`;
  return `$${formatInt(v)}`;
}

export function shortModelName(model) {
  const s = String(model ?? "").trim();
  if (!s || s === "unknown") return "unknown";
  // Drop provider prefix like "anthropic/" or "openai/"
  const bare = s.includes("/") ? s.split("/").slice(-1)[0] : s;
  // Drop trailing 8-digit snapshot date like "-20250514"
  return bare.replace(/-\d{8}$/, "");
}

export function formatDayShort(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ""));
  if (!m) return String(key ?? "");
  return `${Number(m[2])}/${Number(m[3])}`;
}

export function formatAgo(ts, now = Date.now()) {
  if (!ts) return "";
  const d = Math.max(0, now - ts);
  if (d < 5000) return "now";
  if (d < 60000) return `${Math.floor(d / 1000)}s`;
  if (d < 3600000) return `${Math.floor(d / 60000)}m`;
  if (d < 86400000) return `${Math.floor(d / 3600000)}h`;
  return `${Math.floor(d / 86400000)}d`;
}

export function formatDateTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatWhen(ts, now = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  const cur = new Date(now);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()) return hm;
  if (d.getFullYear() === cur.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// A layout block without explicit props defaults to the compact sidebar chip;
// only the overlay window or an explicit panel:true renders the full dashboard.
export function isSidebarChip(p) {
  const props = p ?? {};
  return Boolean(props.chip) || (!props.overlay && !props.panel);
}

// Candidates for the sqlite3 CLI, in order. On Windows the mod ships an
// official Win64 sqlite3.exe under its mod folder because SQLite is not on
// PATH by default there; a system sqlite3 still works as a fallback.
export function sqliteExecutableCandidates(platform, appHome) {
  if (platform !== "windows") return ["sqlite3"];
  const out = [];
  const app = String(appHome ?? "").replace(/[\\/]+$/, "").replace(/\//g, "\\");
  if (app) out.push(`${app}\\mods\\agent-stats\\bin\\sqlite3.exe`);
  out.push("sqlite3");
  return out;
}

export function isModVisibleInLayout(root, mod) {
  let found = null;
  const walk = (node, ancestorHidden) => {
    if (!node || typeof node !== "object" || found !== null) return;
    const hidden = Boolean(ancestorHidden || node.hidden);
    if (node.type === "stack" && Array.isArray(node.children)) {
      const child = node.children.find(
        (c) => c?.type === "block" && c.content?.mod === mod,
      );
      if (child) {
        found = !hidden && !child.hidden && (typeof node.active !== "string" || node.active === child.id);
        return;
      }
    }
    if (node.type === "block" && node.content?.mod === mod) {
      found = !hidden;
      return;
    }
    for (const child of node.children ?? []) walk(child, hidden);
  };
  walk(root, false);
  return found ?? true;
}
