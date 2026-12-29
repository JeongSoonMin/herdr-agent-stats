// Pure-logic tests for agent-stats parsers, pricing, aggregation, heatmap,
// streak, filtering, terminal matching, and formatting.
// Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeTs, dayKey, addDays, shortHash, baseName, fileUriToPath, parseStatOut,
  estimateCost, totalTokensOf,
  parseOpenCodeStats, parseOpenCodeStatsAsync, parseHermesStats, parseClaudeTranscriptStats,
  parseCodexTranscriptStats, parseAgyTranscriptStats,
  computeStreak, heatmapLevel, buildHeatmap, aggregateStats, rollupEvents, aggregateRollup, filterSessions,
  matchTerminalForSession, formatTokens, formatInt, formatUsd, formatCompactUsd,
  shortModelName, formatDayShort, formatAgo, formatWhen, isModVisibleInLayout,
  isSidebarChip, sqliteExecutableCandidates,
} from "../mods/agent-stats/logic.js";

// ------------------------------------------------------------------ utilities

test("normalizeTs and date helpers work across seconds, ms, and ISO strings", () => {
  const iso = "2026-12-25T10:00:00.000Z";
  assert.equal(normalizeTs(Date.parse(iso)), Date.parse(iso));
  assert.equal(normalizeTs(Date.parse(iso) / 1000), Date.parse(iso));
  assert.equal(normalizeTs(iso), Date.parse(iso));
  assert.equal(normalizeTs(""), 0);
  assert.equal(normalizeTs(null), 0);
  assert.equal(addDays("2026-12-25", 7), "2027-01-01");
  assert.equal(addDays("2026-12-25", -1), "2026-12-24");
  assert.equal(fileUriToPath("file:///Users/me/My%20Repo"), "/Users/me/My Repo");
  assert.equal(fileUriToPath("/plain/path"), null);
  assert.deepEqual(parseStatOut("1797593377 4096\n"), { mtime: 1797593377, size: 4096 });
  assert.equal(parseStatOut("junk"), null);
  assert.equal(baseName("/Users/smjeong/jesomi/herdr-agent-stats"), "herdr-agent-stats");
  assert.equal(shortHash("a"), shortHash("a"));
});

// -------------------------------------------------------------------- pricing

test("estimateCost prefers reported cost, prices known models, and zeroes local models", () => {
  const exact = estimateCost("claude-sonnet-4-20250514", { inputTokens: 1_000_000, reportedCost: 0.42 });
  assert.equal(exact.usd, 0.42);
  assert.equal(exact.estimated, false);

  const claude = estimateCost("claude-sonnet-4-20250514", {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 0,
  });
  // 3.0 + 1.5 + 0.3 = 4.8
  assert.ok(Math.abs(claude.usd - 4.8) < 1e-6);
  assert.equal(claude.estimated, true);

  const local = estimateCost("ollama/qwen3:8b", { inputTokens: 500_000, outputTokens: 100_000 });
  assert.equal(local.usd, 0);
  assert.equal(local.estimated, false);
  assert.equal(local.matched, true);

  const unknown = estimateCost("totally-mystery-model", { inputTokens: 10_000 });
  assert.equal(unknown.usd, 0);
  assert.equal(unknown.matched, false);
});

// ------------------------------------------------------------------- OpenCode

test("parseOpenCodeStats parses v2 assistant messages, dedupes ids, and joins tools/sessions", () => {
  const T = Date.parse("2026-12-25T02:00:00.000Z");
  const sessions = [{ id: "ses_1", title: "Refactor auth", directory: "/repo/a", dir: "/repo/a", created: T - 60000, updated: T }];
  const msgs = [
    {
      id: "m1", sid: "ses_1", ts: T,
      data: JSON.stringify({
        role: "assistant", providerID: "anthropic", modelID: "claude-sonnet-4-20250514",
        tokens: { input: 2000, output: 500, reasoning: 100, cache: { read: 4000, write: 1000 } },
        cost: 0.05,
      }),
    },
    {
      id: "m_v2", sid: "ses_1", type: "assistant", ts: T + 500,
      data: JSON.stringify({
        model: { id: "muse-glimmer-1.5-30b", providerID: "splash", variant: "high" },
        tokens: { input: 100, output: 200, reasoning: 50, cache: { read: 300, write: 0 } },
        cost: 0,
      }),
    },
    { id: "m1", sid: "ses_1", ts: T, data: JSON.stringify({ role: "assistant", tokens: { input: 9999 } }) }, // dupe
    { id: "m2", sid: "ses_1", ts: T + 1000, data: JSON.stringify({ role: "user", tokens: { input: 500 } }) }, // ignored
    { id: "m3", sid: "ses_1", ts: T + 2000, data: "not json" }, // ignored
  ];
  const tools = [{ mid: "m1", cnt: 3 }];
  const res = parseOpenCodeStats(msgs, sessions, tools);
  assert.equal(res.events.length, 2);
  assert.equal(res.events[0].model, "anthropic/claude-sonnet-4-20250514");
  assert.equal(res.events[0].inputTokens, 2000);
  assert.equal(res.events[0].outputTokens, 500);
  assert.equal(res.events[0].reasoningTokens, 100);
  assert.equal(res.events[0].cacheReadTokens, 4000);
  assert.equal(res.events[0].cacheWriteTokens, 1000);
  assert.equal(res.events[0].toolCalls, 3);
  assert.equal(res.events[0].costUsd, 0.05);
  assert.equal(res.events[0].costEstimated, false);
  assert.equal(res.events[1].model, "splash/muse-glimmer-1.5-30b");
  assert.equal(res.events[1].reasoningTokens, 50);
  assert.equal(res.sessions.length, 1);
  assert.equal(res.sessions[0].title, "Refactor auth");
  assert.equal(res.sessions[0].totalTokens, 8250);
});

test("parseOpenCodeStatsAsync matches the sync parser and yields between batches", async () => {
  const T = Date.parse("2026-12-25T02:00:00.000Z");
  const sessions = [{ id: "ses_1", title: "Refactor auth", directory: "/repo/a", dir: "/repo/a", created: T - 60000, updated: T }];
  const msgs = [];
  for (let i = 0; i < 20; i++) {
    msgs.push({
      id: `m${i}`, sid: "ses_1", type: "assistant", ts: T + i * 1000,
      data: JSON.stringify({
        model: { id: "muse-glimmer-1.5-30b", providerID: "splash", variant: "high" },
        tokens: { input: 100 + i, output: 200, reasoning: 50, cache: { read: 300, write: 0 } },
        cost: 0,
      }),
    });
  }
  msgs.push(msgs[0]); // duplicate id, must be deduped across batch boundaries
  const tools = [{ mid: "m0", cnt: 2 }];
  let yields = 0;
  const asyncRes = await parseOpenCodeStatsAsync(msgs, sessions, tools, {
    batchSize: 5,
    yieldFn: async () => { yields++; },
  });
  const syncRes = parseOpenCodeStats(msgs, sessions, tools);
  assert.deepEqual(asyncRes, syncRes);
  assert.equal(asyncRes.events.length, 20);
  assert.equal(asyncRes.sessions.length, 1);
  assert.equal(yields, 4); // 5 batches (21 rows) -> yield after each but the last
});

// --------------------------------------------------------------------- Hermes

test("parseHermesStats merges session token columns and message aggregates", () => {
  const T = 1798160000;
  const sessions = [
    { id: "h1", started_at: T - 300, ended_at: T, cwd: "/proj/h", display_name: "Bug hunt", model: "claude-opus-4", input_tokens: 10000, output_tokens: 2000, cache_read_tokens: 5000, estimated_cost_usd: 0.35 },
    { id: "h2", started_at: T - 100, cwd: "/proj/x", model: "gpt-5-mini" },
  ];
  const msgStats = [
    { sid: "h1", turns: 8, tools: 12, first_ts: T - 300, last_ts: T },
    { sid: "h2", turns: 2, tools: 1, first_ts: T - 100, last_ts: T - 50 },
  ];
  const res = parseHermesStats(sessions, msgStats);
  assert.equal(res.events.length, 2);
  const h1 = res.sessions.find((s) => s.sid === "h1");
  assert.equal(h1.turns, 8);
  assert.equal(h1.toolCalls, 12);
  assert.equal(h1.costUsd, 0.35);
  assert.equal(h1.title, "Bug hunt");
});

// ---------------------------------------------------------------- Claude Code

test("parseClaudeTranscriptStats deduplicates streamed chunks by message.id and unions tool_use ids", () => {
  const t0 = "2026-12-25T08:00:00.000Z";
  const t1 = "2026-12-25T08:00:02.000Z";
  const lines = [
    { type: "custom-title", customTitle: "Ship stats" },
    {
      type: "assistant", sessionId: "cc-1", cwd: "/repo/stats", timestamp: t0,
      message: {
        id: "msg_stream_1", role: "assistant", model: "claude-sonnet-4-20250514",
        usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 },
        content: [{ type: "tool_use", id: "tool_1", name: "Read" }],
      },
    },
    {
      type: "assistant", sessionId: "cc-1", cwd: "/repo/stats", timestamp: t1,
      message: {
        id: "msg_stream_1", role: "assistant", model: "claude-sonnet-4-20250514",
        usage: { input_tokens: 1000, output_tokens: 400, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 },
        content: [
          { type: "tool_use", id: "tool_1", name: "Read" },
          { type: "tool_use", id: "tool_2", name: "Bash" },
        ],
      },
    },
    { type: "user", timestamp: t1, message: { role: "user", content: [] } },
    "malformed {",
  ].map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");

  const res = parseClaudeTranscriptStats(lines);
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].outputTokens, 400);
  assert.equal(res.events[0].toolCalls, 2);
  assert.equal(res.events[0].title, "Ship stats");
  assert.equal(res.events[0].costEstimated, true);
  assert.ok(res.events[0].costUsd > 0);
  assert.equal(res.sessions.length, 1);
  assert.equal(res.sessions[0].dir, "/repo/stats");
});

// ---------------------------------------------------------------------- Codex

test("parseCodexTranscriptStats diffs cumulative token_count and subtracts cached input", () => {
  const lines = [
    { type: "session_meta", timestamp: "2026-12-25T05:00:00Z", payload: { id: "cx-1", cwd: "/repo/codex" } },
    { type: "turn_context", timestamp: "2026-12-25T05:00:01Z", payload: { model: "gpt-5-codex" } },
    { type: "response_item", timestamp: "2026-12-25T05:00:02Z", payload: { type: "function_call", name: "shell_command" } },
    { type: "event_msg", timestamp: "2026-12-25T05:00:03Z", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 50 },
      last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 50 },
    } } },
    { type: "response_item", timestamp: "2026-12-25T05:00:10Z", payload: { type: "function_call", name: "apply_patch" } },
    { type: "response_item", timestamp: "2026-12-25T05:00:11Z", payload: { type: "function_call", name: "shell_command" } },
    { type: "event_msg", timestamp: "2026-12-25T05:00:12Z", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 2500, cached_input_tokens: 1600, output_tokens: 500, reasoning_output_tokens: 150 },
    } } },
  ].map((o) => JSON.stringify(o)).join("\n");

  const res = parseCodexTranscriptStats(lines);
  assert.equal(res.events.length, 2);
  // First event: raw in 1000, cached 600 -> input 400, cacheRead 600; raw out 200, reason 50 -> output 150, reason 50
  assert.equal(res.events[0].inputTokens, 400);
  assert.equal(res.events[0].cacheReadTokens, 600);
  assert.equal(res.events[0].outputTokens, 150);
  assert.equal(res.events[0].reasoningTokens, 50);
  assert.equal(res.events[0].toolCalls, 1);
  // Second event delta: raw in 1500, cached 1000 -> input 500, cacheRead 1000; raw out 300, reason 100 -> output 200, reason 100
  assert.equal(res.events[1].inputTokens, 500);
  assert.equal(res.events[1].cacheReadTokens, 1000);
  assert.equal(res.events[1].outputTokens, 200);
  assert.equal(res.events[1].reasoningTokens, 100);
  assert.equal(res.events[1].toolCalls, 2);
  assert.equal(res.sessions[0].totalTokens, 3000);
  assert.equal(res.sessions[0].model, "gpt-5-codex");
});

// ---------------------------------------------------------------- Antigravity

test("parseAgyTranscriptStats reads PLANNER_RESPONSE tokens and tool call counts", () => {
  const lines = [
    { type: "USER_INPUT", created_at: "2026-12-25T10:00:00Z", content: "hi" },
    { type: "PLANNER_RESPONSE", created_at: "2026-12-25T10:00:02Z", model: "gemini-helium-high", input_tokens: 1200, cache_read_tokens: 8000, output_tokens: 300, tool_calls: [{ name: "run_command" }, { name: "read_file" }] },
    { type: "GENERIC", created_at: "2026-12-25T10:00:03Z", content: "ok" },
  ].map((o) => JSON.stringify(o)).join("\n");

  const res = parseAgyTranscriptStats(lines, { sid: "agy-1", dir: "/Users/me/app", title: "Build mod" });
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].model, "gemini-helium-high");
  assert.equal(res.events[0].inputTokens, 1200);
  assert.equal(res.events[0].cacheReadTokens, 8000);
  assert.equal(res.events[0].outputTokens, 300);
  assert.equal(res.events[0].toolCalls, 2);
  assert.equal(res.sessions[0].title, "Build mod");
  assert.equal(res.sessions[0].dir, "/Users/me/app");
  assert.ok(res.events[0].costUsd > 0);
});

// ---------------------------------------------------- aggregation & heatmap

test("computeStreak counts consecutive days including yesterday grace period", () => {
  const now = new Date(2026, 11, 25, 12, 0, 0).getTime(); // 2026-12-25 local
  assert.deepEqual(
    computeStreak(new Set(["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"]), now),
    { current: 5, longest: 5 },
  );
  assert.deepEqual(
    computeStreak(new Set(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-24", "2026-12-25"]), now),
    { current: 2, longest: 4 },
  );
  assert.deepEqual(
    computeStreak(new Set(["2026-12-20"]), now),
    { current: 0, longest: 1 },
  );
});

test("buildHeatmap produces 12x7 grid with future flags and levels 0..4", () => {
  const now = new Date(2026, 11, 25, 12, 0, 0).getTime(); // Friday
  const today = dayKey(now);
  const events = [
    { source: "claude", day: today, tokens: 100, inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, turns: 1, toolCalls: 1, costUsd: 0.01 },
    { source: "codex", day: addDays(today, -1), tokens: 1000, inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, turns: 2, toolCalls: 2, costUsd: 0.1 },
  ];
  const hm = buildHeatmap(events, { weeks: 12, source: "all", now });
  assert.equal(hm.columns.length, 12);
  assert.equal(hm.columns[0].length, 7);
  const lastCol = hm.columns[11];
  // Friday is index 4 (Mon=0..Sun=6), so Sat (5) and Sun (6) are future
  assert.equal(lastCol[4].day, today);
  assert.equal(lastCol[4].future, false);
  assert.equal(lastCol[4].level, 1);
  assert.equal(lastCol[3].level, 4);
  assert.equal(lastCol[5].future, true);
  assert.equal(heatmapLevel(0, 100), 0);
});

test("aggregateStats handles ranges, source fallback, hourly/daily series, and rankings", () => {
  const now = new Date(2026, 11, 25, 15, 30, 0).getTime();
  const cText = JSON.stringify({
    type: "assistant", sessionId: "c1", cwd: "/repo/alpha", timestamp: new Date(2026, 11, 25, 14, 0, 0).toISOString(),
    message: { id: "cm1", role: "assistant", model: "claude-sonnet-4-20250514", usage: { input_tokens: 1000, output_tokens: 500 }, content: [{ type: "tool_use", id: "t1" }] },
  });
  const aText = JSON.stringify({
    type: "PLANNER_RESPONSE", created_at: new Date(2026, 11, 23, 10, 0, 0).toISOString(),
    model: "gemini-helium-high", input_tokens: 2000, output_tokens: 1000, cache_read_tokens: 3000, tool_calls: [{}],
  });
  const c = parseClaudeTranscriptStats(cText);
  const a = parseAgyTranscriptStats(aText, { sid: "a1", dir: "/repo/beta", title: "Docs" });
  const events = [...c.events, ...a.events];
  const sessions = [...c.sessions, ...a.sessions];

  const todayAgg = aggregateStats(events, sessions, { range: "today", source: "all", now });
  assert.equal(todayAgg.totals.sessions, 1);
  assert.equal(todayAgg.totals.totalTokens, 1500);
  assert.equal(todayAgg.hourly[14].tokens, 1500);

  // Selected source absent in "today" falls back to "all"
  const fallbackAgg = aggregateStats(events, sessions, { range: "today", source: "antigravity", now });
  assert.equal(fallbackAgg.source, "all");

  const weekAgg = aggregateStats(events, sessions, { range: "7d", source: "all", now });
  assert.equal(weekAgg.daily.length, 7);
  assert.equal(weekAgg.totals.sessions, 2);
  assert.equal(weekAgg.byProject[0].name, "beta"); // 6000 tokens > 1500 tokens
  assert.equal(weekAgg.bySource.length, 2);
  assert.ok(Math.abs(weekAgg.bySource[0].share + weekAgg.bySource[1].share - 1) < 1e-6);

  const filtered = filterSessions(weekAgg.sessions, "beta", "tokens");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].sid, "a1");

  // rollupEvents + aggregateRollup matches aggregateStats exactly
  const rollup = rollupEvents(events, now);
  const rolledToday = aggregateRollup(rollup, sessions, { range: "today", source: "all", now });
  assert.equal(rolledToday.totals.totalTokens, todayAgg.totals.totalTokens);
  assert.equal(rolledToday.totals.sessions, todayAgg.totals.sessions);
  assert.equal(rolledToday.hourly[14].tokens, 1500);
  const rolledWeek = aggregateRollup(rollup, sessions, { range: "7d", source: "all", now });
  assert.equal(rolledWeek.totals.totalTokens, weekAgg.totals.totalTokens);
  assert.equal(rolledWeek.totals.sessions, weekAgg.totals.sessions);
  assert.equal(rolledWeek.totals.toolCalls, weekAgg.totals.toolCalls);
  assert.deepEqual(rolledWeek.streak, weekAgg.streak);
  assert.equal(rolledWeek.byProject[0].name, "beta");
});

// --------------------------------------------------- matching & formatting

test("matchTerminalForSession matches by sid, OpenCode title+cwd, or unique non-OC folder", () => {
  const terminals = [
    { address: "t1", state: "live", cwd: "/repo/a", records: { ses_oc: {} }, report: { app: "opencode" } },
    { address: "t2", state: "live", cwd: "/repo/b", title: "OC | Fix UI", report: { app: "opencode" } },
    { address: "t3", state: "live", cwd: "/repo/c", report: { app: "claude-code" } },
  ];
  assert.equal(matchTerminalForSession({ source: "opencode", sid: "ses_oc" }, terminals), "t1");
  assert.equal(matchTerminalForSession({ source: "opencode", sid: "other", title: "Fix UI", dir: "/repo/b" }, terminals), "t2");
  assert.equal(matchTerminalForSession({ source: "claude", sid: "cc-99", dir: "/repo/c" }, terminals), "t3");
  assert.equal(matchTerminalForSession({ source: "codex", sid: "cx-1", dir: "/repo/c" }, terminals), null);
});

test("formatting helpers and layout visibility check behave cleanly", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(842), "842");
  assert.equal(formatTokens(4320), "4.3k");
  assert.equal(formatTokens(45300), "45k");
  assert.equal(formatTokens(1_250_000), "1.25M");
  assert.equal(formatTokens(25_400_000), "25.4M");
  assert.equal(formatInt(1234567), "1,234,567");
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.002), "<$0.01");
  assert.equal(formatUsd(3.456), "$3.46");
  assert.equal(formatUsd(128.9), "$129");
  assert.equal(formatCompactUsd(0), "$0");
  assert.equal(formatCompactUsd(12.34), "$12.3");
  assert.equal(shortModelName("anthropic/claude-sonnet-4-20250514"), "claude-sonnet-4");
  assert.equal(formatDayShort("2026-12-05"), "12/5");
  assert.equal(formatAgo(1000, 3000), "now");
  assert.equal(formatAgo(0, 65000), "");
  assert.equal(totalTokensOf({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 }), 6);
  const now = new Date(2026, 11, 25, 12, 0, 0).getTime();
  assert.match(formatWhen(new Date(2026, 11, 25, 9, 5, 0).getTime(), now), /^09:05$/);

  const tree = {
    type: "row",
    children: [
      {
        type: "stack",
        active: "files",
        children: [
          { id: "files", type: "block", content: { mod: "files-editor" } },
          { id: "stats", type: "block", content: { mod: "agent-stats" } },
        ],
      },
    ],
  };
  assert.equal(isModVisibleInLayout(tree, "agent-stats"), false);
  tree.children[0].active = "stats";
  assert.equal(isModVisibleInLayout(tree, "agent-stats"), true);
  assert.equal(isModVisibleInLayout(tree, "other-mod"), true);
});

test("isSidebarChip defaults layout blocks to chip and keeps panel/overlay full", () => {
  assert.equal(isSidebarChip({}), true);
  assert.equal(isSidebarChip({ chip: true }), true);
  assert.equal(isSidebarChip({ panel: true }), false);
  assert.equal(isSidebarChip({ overlay: "agent-stats-window" }), false);
});

test("sqliteExecutableCandidates prefers bundled Windows sqlite3 with PATH fallback", () => {
  assert.deepEqual(sqliteExecutableCandidates("macos", "/Users/me"), ["sqlite3"]);
  assert.deepEqual(sqliteExecutableCandidates("windows", "C:\\Users\\me\\.config\\herdr-app"), [
    "C:\\Users\\me\\.config\\herdr-app\\mods\\agent-stats\\bin\\sqlite3.exe",
    "sqlite3",
  ]);
  assert.deepEqual(sqliteExecutableCandidates("windows", "C:/Users/me/herdr-app/"), [
    "C:\\Users\\me\\herdr-app\\mods\\agent-stats\\bin\\sqlite3.exe",
    "sqlite3",
  ]);
  assert.deepEqual(sqliteExecutableCandidates("windows", ""), ["sqlite3"]);
});
