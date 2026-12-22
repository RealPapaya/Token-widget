'use strict';
// Heavy local file scanning (Claude transcripts, Codex rollouts, stats cache).
// Runs inside a worker_thread so the Electron main process never blocks on
// disk I/O + JSON parsing; a blocked main process freezes window painting
// (spinner "卡死" on machines with large session histories).
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { fileURLToPath } = require('url');
const { decodeProto } = require('./antigravity');
const { CLAUDE_HOME, CODEX_HOME } = require('./provider-paths');
const { turnCost } = require('./pricing');

const CLAUDE_TRANSCRIPT_DIRS = ['projects', 'transcripts'].map((d) => path.join(CLAUDE_HOME, d));
const CLAUDE_STATS_PATH = path.join(CLAUDE_HOME, 'stats-cache.json');
const CODEX_SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');
const CODEX_ROLLOUT_DIRS = [CODEX_SESSIONS_DIR, path.join(CODEX_HOME, 'archived_sessions')];
const AG_ROOTS = [
  { dir: path.join(os.homedir(), '.gemini', 'antigravity-cli'), pb: 'jetbox_summaries_proto.pb' },
  { dir: path.join(os.homedir(), '.gemini', 'antigravity'), pb: 'agyhub_summaries_proto.pb' },
];
const CODEX_SESSION_BREAKDOWN_LIMIT = 240;
const CLAUDE_SESSION_BREAKDOWN_LIMIT = 240;

// ---------- Codex (OpenAI) usage ----------
// Codex CLI (auth_mode: chatgpt) persists rate-limit snapshots inside its
// session rollout files (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) as
// `token_count` events. They provide an offline fallback when the live Codex
// usage endpoint is unavailable.
function collectRolloutFiles(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collectRolloutFiles(p, out);
    else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(p);
        out.push({ p, mtime: st.mtimeMs, size: st.size });
      } catch {}
    }
  }
}

function tailRead(file, maxBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function textFromContent(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textFromContent).filter(Boolean).join(' ');
  if (!value || typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  if (typeof value.content === 'string' || Array.isArray(value.content)) return textFromContent(value.content);
  if (typeof value.message === 'string' || Array.isArray(value.message)) return textFromContent(value.message);
  return '';
}

function compactTaskText(text, max = 96) {
  const cleaned = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^["']+|["']+$/g, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > max ? cleaned.slice(0, max - 1) + '...' : cleaned;
}

function stripPromptLeadIn(text) {
  return String(text || '')
    .replace(/^(?:please|pls|can you|could you|would you|help me|i need you to|i want you to|let'?s)\b[\s,:-]*/i, '')
    .replace(/^(?:\u8acb|\u5e6b\u6211|\u5e6b\u5fd9|\u9ebb\u7169\u4f60|\u53ef\u4ee5|\u80fd\u4e0d\u80fd|\u6211\u60f3\u8981|\u6211\u8981)[\s,:\uff0c\uff1a-]*/u, '')
    .trim();
}

function titleFromPrompt(first, latest) {
  let text = compactTaskText(first || latest, 160);
  if (!text) return '';
  text = stripPromptLeadIn(text)
    .replace(/^\/[a-z][\w-]*\s+/i, '')
    .replace(/^#+\s*/, '')
    .trim();
  const sentence = text.split(/[.!?\u3002\uff01\uff1f]/u).find((part) => part.trim().length >= 8);
  if (sentence) text = sentence.trim();
  return compactTaskText(text, 56);
}

function taskFromPrompt(first, latest) {
  return compactTaskText(latest || first);
}

function extractCodexPrompt(raw) {
  let text = String(raw || '').trim();
  const ide = /## My request for Codex:\s*([\s\S]*)$/i.exec(text);
  if (ide) text = ide[1].trim();
  return compactTaskText(slashCommandText(text), 140);
}

// Forked sessions copy earlier events into a new rollout with new timestamps
// but the same turn id and counters.
function codexEventId(turn, total, last) {
  const counts = (u) => (u
    ? [u.input_tokens, u.cached_input_tokens, u.output_tokens, u.reasoning_output_tokens, u.total_tokens].join(',')
    : '');
  return `${turn}|${counts(total)}|${counts(last)}`;
}

function parseCodexRollout(file) {
  const text = fs.readFileSync(file, 'utf8');
  let rawId = path.basename(file).replace(/^rollout-/, '').replace(/\.jsonl$/, '');
  let parentId = null;
  let isSubagent = false;
  let cwd = null;
  let startedAt = null;
  let updatedAt = null;
  let model = 'gpt-5.3-codex';
  let firstPrompt = '';
  let latestPrompt = '';
  const turns = [];
  const prompts = [];
  const compacts = [];
  const work = [];
  const pendingTools = [];
  let prevTotal = 0, prevInput = 0, prevCached = 0, prevOutput = 0, prevReasoning = 0;
  let lastContext = 0;
  let turnId = null;
  let turnStartMs = null, turnEndMs = null, turnEndTs = null;
  const flushWork = () => {
    if (turnStartMs != null && turnEndMs != null && turnEndMs > turnStartMs && turnEndTs) {
      work.push({ ts: turnEndTs, ms: turnEndMs - turnStartMs });
    }
    turnStartMs = null;
    turnEndMs = null;
    turnEndTs = null;
  };
  for (const line of text.split('\n')) {
    if (!line) continue;
    const head = line.slice(0, 240);
    if (head.includes('"function_call_output"') || head.includes('"custom_tool_call_output"')) continue;
    if (
      !head.includes('"token_count"') &&
      !head.includes('"turn_context"') &&
      !head.includes('"user_message"') &&
      !head.includes('"UserMessage"') &&
      !head.includes('"function_call"') &&
      !head.includes('"custom_tool_call"') &&
      !head.includes('"task_started"') &&
      !head.includes('"task_complete"') &&
      !head.includes('"turn_aborted"') &&
      !head.includes('"context_compacted"') &&
      !head.includes('"session_meta"')
    ) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const ts = obj.timestamp || null;
    const payload = obj.payload || {};
    if (ts) {
      if (!startedAt) startedAt = ts;
      updatedAt = ts;
    }
    if (obj.type === 'session_meta') {
      if (payload.session_id || payload.id) rawId = payload.session_id || payload.id;
      if (payload.cwd) cwd = payload.cwd;
      if (payload.timestamp && !startedAt) startedAt = payload.timestamp;
      const sub = payload.source && typeof payload.source === 'object' ? payload.source.subagent : null;
      if (sub) {
        isSubagent = true;
        parentId = (sub.thread_spawn && sub.thread_spawn.parent_thread_id) || null;
      }
      continue;
    }
    if (obj.type === 'turn_context') {
      if (payload.model) model = payload.model;
      turnId = payload.turn_id || null;
      if (!cwd && payload.cwd) cwd = payload.cwd;
      continue;
    }
    if (ts && turnStartMs != null) {
      const ms = Date.parse(ts);
      if (Number.isFinite(ms)) {
        if (ms - turnEndMs <= 15 * 60 * 1000) {
          turnEndMs = ms;
          turnEndTs = ts;
        } else {
          flushWork();
          turnStartMs = ms;
          turnEndMs = ms;
          turnEndTs = ts;
        }
      }
    }
    if (obj.type === 'response_item') {
      if ((payload.type === 'function_call' || payload.type === 'custom_tool_call') && payload.name) {
        pendingTools.push(payload.name);
      }
      continue;
    }
    if (obj.type !== 'event_msg') continue;
    if (payload.type === 'task_started') {
      if (ts && turnStartMs == null) {
        const ms = Date.parse(ts);
        if (Number.isFinite(ms)) { turnStartMs = ms; turnEndMs = ms; turnEndTs = ts; }
      }
      continue;
    }
    if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
      flushWork();
      continue;
    }
    if (payload.type === 'user_message' || (payload.type === 'item_completed' && payload.item && payload.item.type === 'UserMessage')) {
      const rawText = payload.type === 'user_message'
        ? textFromContent(payload.message)
        : textFromContent(payload.item.content);
      const prompt = extractCodexPrompt(rawText);
      if (prompt) {
        if (!firstPrompt) firstPrompt = prompt;
        latestPrompt = prompt;
      }
      if (ts) {
        prompts.push(ts);
        const ms = Date.parse(ts);
        if (Number.isFinite(ms) && turnStartMs == null) { turnStartMs = ms; turnEndMs = ms; turnEndTs = ts; }
      }
      continue;
    }
    if (payload.type === 'context_compacted') {
      compacts.push({ ts, trigger: 'auto', preTokens: lastContext });
      continue;
    }
    if (payload.type === 'token_count') {
      const info = payload.info;
      const tot = info && info.total_token_usage;
      if (!tot || typeof tot !== 'object') continue;
      const nextTotal = num(tot.total_tokens);
      if (nextTotal <= 0 || nextTotal === prevTotal) continue;
      const last = info.last_token_usage && typeof info.last_token_usage === 'object' ? info.last_token_usage : null;
      const reset = nextTotal < prevTotal;
      const rawInput = reset ? num((last || tot).input_tokens) : Math.max(0, num(tot.input_tokens) - prevInput);
      const rawCached = reset ? num((last || tot).cached_input_tokens) : Math.max(0, num(tot.cached_input_tokens) - prevCached);
      const cachedInputTokens = Math.min(rawInput, rawCached);
      const inputTokens = Math.max(0, rawInput - cachedInputTokens);
      const outputTokens = reset ? num((last || tot).output_tokens) : Math.max(0, num(tot.output_tokens) - prevOutput);
      const reasoningOutputTokens = Math.min(
        outputTokens,
        reset ? num((last || tot).reasoning_output_tokens) : Math.max(0, num(tot.reasoning_output_tokens) - prevReasoning),
      );
      const totalTokens = inputTokens + cachedInputTokens + outputTokens;
      prevTotal = nextTotal;
      prevInput = num(tot.input_tokens);
      prevCached = num(tot.cached_input_tokens);
      prevOutput = num(tot.output_tokens);
      prevReasoning = num(tot.reasoning_output_tokens);
      lastContext = last && num(last.input_tokens) > 0 ? num(last.input_tokens) : rawInput;
      if (totalTokens <= 0 && !pendingTools.length) continue;
      turns.push({
        id: codexEventId(turnId || ts, tot, last),
        ts,
        model,
        sidechain: isSubagent,
        usage: { inputTokens, cachedInputTokens, cacheCreationInputTokens: 0, outputTokens, reasoningOutputTokens, totalTokens, promptTokens: lastContext },
        tools: pendingTools.splice(0),
      });
    }
  }
  if (pendingTools.length) {
    turns.push({
      id: `${path.basename(file)}:tools`,
      ts: updatedAt || startedAt,
      model,
      sidechain: isSubagent,
      usage: { inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      tools: pendingTools,
    });
  }
  flushWork();
  return { rawId, parentId, isSubagent, cwd, startedAt, updatedAt, model, firstPrompt, latestPrompt, turns, prompts, compacts, work };
}

const codexRolloutCache = new Map();

function readCodexTranscripts() {
  const files = [];
  for (const dir of CODEX_ROLLOUT_DIRS) collectRolloutFiles(dir, files);
  const seen = new Set();
  const rawList = [];
  for (const f of files) {
    seen.add(f.p);
    let entry = codexRolloutCache.get(f.p);
    if (!entry || entry.mtime !== f.mtime || entry.size !== f.size) {
      let data = null;
      try { data = parseCodexRollout(f.p); } catch {}
      entry = { mtime: f.mtime, size: f.size, data };
      codexRolloutCache.set(f.p, entry);
    }
    if (entry.data) rawList.push({ ...entry.data, mtime: f.mtime });
  }
  for (const p of codexRolloutCache.keys()) {
    if (!seen.has(p)) codexRolloutCache.delete(p);
  }
  keepFirstOwner(rawList);
  const parentMap = new Map();
  for (const t of rawList) {
    if (t.parentId) parentMap.set(t.rawId, t.parentId);
  }
  const rootOf = (id) => {
    let cur = id;
    const visited = new Set([cur]);
    while (parentMap.has(cur)) {
      const next = parentMap.get(cur);
      if (!next || visited.has(next)) break;
      visited.add(next);
      cur = next;
    }
    return cur;
  };
  const byRawId = new Map(rawList.map((t) => [t.rawId, t]));
  return rawList.map((t) => {
    const rootId = rootOf(t.rawId);
    const isSubagent = t.isSubagent || rootId !== t.rawId;
    const root = byRawId.get(rootId);
    return {
      id: rootId,
      cwd: t.cwd || (root && root.cwd) || null,
      startedAt: t.startedAt,
      updatedAt: t.updatedAt,
      model: t.model || (root && root.model) || 'gpt-5.3-codex',
      firstPrompt: t.firstPrompt,
      latestPrompt: t.latestPrompt,
      isSubagent,
      mtime: t.mtime,
      turns: t.turns.map((turn) => ({ ...turn, sidechain: isSubagent })),
      prompts: isSubagent ? [] : t.prompts,
      compacts: t.compacts,
      work: isSubagent ? [] : t.work,
    };
  });
}

function collectClaudeTranscriptFiles(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collectClaudeTranscriptFiles(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(p);
        out.push({ p, mtime: st.mtimeMs, size: st.size });
      } catch {}
    }
  }
}

function claudeMessageUsage(message) {
  const u = message && message.usage;
  if (!u || typeof u !== 'object') return null;
  const inputTokens = num(u.input_tokens);
  const cachedInputTokens = num(u.cache_read_input_tokens);
  const cacheCreationInputTokens = num(u.cache_creation_input_tokens);
  const cacheCreation1hTokens = num(u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens);
  const outputTokens = num(u.output_tokens);
  const totalTokens = inputTokens + cachedInputTokens + cacheCreationInputTokens + outputTokens;
  if (totalTokens <= 0) return null;
  return { inputTokens, cachedInputTokens, cacheCreationInputTokens, cacheCreation1hTokens, outputTokens, totalTokens };
}

// A prompt the user actually typed: not tool results, injected meta/system
// text, subagent instructions, or bare slash commands like /clear and /model.
// Slash commands with arguments (skills such as `/note-intake <url>`) count.
function isTypedClaudePrompt(obj) {
  if (obj.type !== 'user' || obj.isMeta || obj.isSidechain || obj.isCompactSummary) return false;
  const content = obj.message && obj.message.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    if (content.some((item) => item && item.type === 'tool_result')) return false;
    text = content.filter((item) => item && item.type === 'text').map((item) => item.text || '').join('\n');
    if (!text.trim()) return content.some((item) => item && item.type === 'image');
  } else return false;
  text = text.trim();
  if (!text) return false;
  if (/^<command-(?:name|message)>/.test(text)) return /<command-args>\s*\S[\s\S]*<\/command-args>/.test(text);
  return !/^(?:<(?:local-command|task-notification|bash-)|\[Request interrupted)/.test(text);
}

// `<command-name>/x</command-name>…<command-args>y</command-args>` → "/x y".
function slashCommandText(text) {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text || '');
  if (!name) return text;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  return `${name[1].trim()} ${args ? args[1].trim() : ''}`.trim();
}

// One transcript file reduced to what the session list and the habit stats
// need. Assistant replies are written as one line per content block, every
// line repeating the same message.id and usage (the last line has the final
// output_tokens), so turns are keyed by message.id.
function parseClaudeTranscript(file) {
  const text = fs.readFileSync(file, 'utf8');
  let id = path.basename(file).replace(/\.jsonl$/, '');
  let cwd = null;
  let updatedAt = null;
  let startedAt = null;
  let model = null;
  let firstPrompt = '';
  let latestPrompt = '';
  let fallbackPrompt = '';
  const turns = new Map();
  const prompts = [];
  const compacts = [];
  const work = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"message"') && !line.includes('"subtype"')) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.sessionId) id = obj.sessionId;
    if (obj.cwd) cwd = obj.cwd;
    if (obj.timestamp) {
      if (!startedAt) startedAt = obj.timestamp;
      updatedAt = obj.timestamp;
    }
    if (obj.type === 'system') {
      if (obj.subtype === 'compact_boundary') {
        const meta = obj.compactMetadata || {};
        compacts.push({ ts: obj.timestamp, trigger: meta.trigger === 'manual' ? 'manual' : 'auto', preTokens: num(meta.preTokens) });
      } else if (obj.subtype === 'turn_duration') {
        work.push({ ts: obj.timestamp, ms: num(obj.durationMs) });
      }
      continue;
    }
    if (obj.type === 'user') {
      const prompt = compactTaskText(slashCommandText(textFromContent(obj.message && obj.message.content)), 140);
      if (isTypedClaudePrompt(obj)) {
        if (obj.timestamp) prompts.push(obj.timestamp);
        if (prompt) {
          if (!firstPrompt) firstPrompt = prompt;
          latestPrompt = prompt;
        }
      } else if (prompt && !fallbackPrompt) {
        fallbackPrompt = prompt;
      }
    }
    if (obj.type !== 'assistant' || !obj.message) continue;
    const message = obj.message;
    if (message.model && message.model !== '<synthetic>') model = message.model;
    const usage = claudeMessageUsage(message);
    if (!usage) continue;
    const key = message.id || obj.uuid;
    const tools = (Array.isArray(message.content) ? message.content : [])
      .filter((item) => item && item.type === 'tool_use' && item.name)
      .map((item) => item.name);
    const prev = turns.get(key);
    turns.set(key, {
      id: key,
      ts: prev ? prev.ts : obj.timestamp,
      model: message.model && message.model !== '<synthetic>' ? message.model : (prev && prev.model) || null,
      sidechain: obj.isSidechain === true,
      usage,
      tools: prev ? prev.tools.concat(tools) : tools,
    });
  }
  return {
    id,
    cwd,
    startedAt,
    updatedAt,
    model,
    firstPrompt: firstPrompt || fallbackPrompt,
    latestPrompt: latestPrompt || fallbackPrompt,
    isSubagent: file.split(path.sep).includes('subagents'),
    turns: [...turns.values()],
    prompts,
    compacts,
    work,
  };
}

// Parsed transcripts keyed by path; reused while mtime + size are unchanged
// (transcripts are append-only), so only the active session is re-parsed.
const claudeTranscriptCache = new Map();

function readClaudeTranscripts() {
  const files = [];
  for (const dir of CLAUDE_TRANSCRIPT_DIRS) collectClaudeTranscriptFiles(dir, files);
  const seen = new Set();
  const parsed = [];
  for (const f of files) {
    seen.add(f.p);
    let entry = claudeTranscriptCache.get(f.p);
    if (!entry || entry.mtime !== f.mtime || entry.size !== f.size) {
      let data = null;
      try { data = parseClaudeTranscript(f.p); } catch {}
      entry = { mtime: f.mtime, size: f.size, data };
      claudeTranscriptCache.set(f.p, entry);
    }
    if (entry.data) parsed.push({ ...entry.data, mtime: f.mtime });
  }
  for (const p of claudeTranscriptCache.keys()) {
    if (!seen.has(p)) claudeTranscriptCache.delete(p);
  }
  return keepFirstOwner(parsed);
}

// Resumed/forked sessions copy earlier history into a new file; the file
// that started first owns each turn id so those turns are counted once.
// (Start time, not mtime: appending to the original later must not move
// ownership to the fork.)
function keepFirstOwner(transcripts) {
  const startOf = (t) => Date.parse(t.startedAt) || t.mtime;
  transcripts.sort((a, b) => startOf(a) - startOf(b));
  const owned = new Set();
  for (const t of transcripts) {
    t.turns = t.turns.filter((turn) => {
      if (owned.has(turn.id)) return false;
      owned.add(turn.id);
      return true;
    });
  }
  return transcripts;
}

function emptyClaudeUsage() {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    cost: [0, 0, 0, 0],
    unpricedTokens: 0,
  };
}

function addClaudeUsage(target, u, cost) {
  target.inputTokens += u.inputTokens;
  target.cachedInputTokens += u.cachedInputTokens;
  target.cacheCreationInputTokens += u.cacheCreationInputTokens;
  target.outputTokens += u.outputTokens;
  target.reasoningOutputTokens += u.reasoningOutputTokens || 0;
  target.totalTokens += u.totalTokens;
  if (cost) cost.forEach((v, i) => { target.cost[i] += v; });
  else target.unpricedTokens += u.totalTokens;
}

// One row per sessionId: subagent transcripts (…/subagents/*.jsonl carry the
// parent's sessionId) fold into their parent session.
function claudeSessionBreakdown(transcripts, brand, limit = CLAUDE_SESSION_BREAKDOWN_LIMIT) {
  const groups = new Map();
  for (const t of transcripts) {
    let g = groups.get(t.id);
    if (!g) {
      g = { id: t.id, main: null, mtime: 0, usage: emptyClaudeUsage(), modelUsage: {}, assistantTurns: 0, fallback: t };
      groups.set(t.id, g);
    }
    if (!t.isSubagent && (!g.main || t.mtime > g.main.mtime)) g.main = t;
    g.mtime = Math.max(g.mtime, t.mtime);
    for (const turn of t.turns) {
      if (turn.usage.totalTokens <= 0) continue;
      g.assistantTurns += 1;
      const m = turn.model || t.model || 'unknown';
      const cost = turnCost(brand, m, turn.usage);
      addClaudeUsage(g.usage, turn.usage, cost);
      if (!g.modelUsage[m]) g.modelUsage[m] = emptyClaudeUsage();
      addClaudeUsage(g.modelUsage[m], turn.usage, cost);
    }
  }
  const sessions = [...groups.values()]
    .filter((g) => g.usage.totalTokens > 0)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit)
    .map((g) => {
      const t = g.main || g.fallback;
      const id = g.id;
      const cwdName = t.cwd ? path.basename(t.cwd) : '';
      const title = titleFromPrompt(t.firstPrompt, t.latestPrompt);
      return {
        id,
        shortId: id.slice(0, 8),
        cwd: t.cwd,
        label: title || cwdName || id.slice(0, 8),
        projectLabel: cwdName,
        title,
        task: taskFromPrompt(t.firstPrompt, t.latestPrompt),
        startedAt: t.startedAt,
        updatedAt: t.updatedAt || new Date(g.mtime).toISOString(),
        model: t.model,
        modelUsage: g.modelUsage,
        assistantTurns: g.assistantTurns,
        ...g.usage,
      };
    });
  sessions.sort((a, b) => b.totalTokens - a.totalTokens);
  const totalTokens = sessions.reduce((sum, s) => sum + s.totalTokens, 0);
  return {
    totalTokens,
    sessionCount: sessions.length,
    limit,
    sessions: sessions.map((s) => ({
      ...s,
      share: totalTokens > 0 ? (s.totalTokens / totalTokens) * 100 : 0,
    })),
  };
}

// ---------- Claude daily habit buckets ----------
// Habit stats are bucketed per local calendar day (over every transcript, not
// just the capped session list) so the renderer can sum exactly the days in
// the selected period, even for sessions that span several days.
const CONTEXT_BUCKET_LIMITS = [50000, 100000, 200000, 400000];

function localDayKey(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function claudeDailyHabits(transcripts, brand) {
  const days = {};
  const sessionSets = new Map();
  const dayOf = (ts) => {
    const key = localDayKey(ts);
    if (!key) return null;
    if (!days[key]) {
      days[key] = {
        tokens: 0,
        models: {},
        subagentTokens: 0,
        prompts: 0,
        hours: new Array(24).fill(0),
        workMs: 0,
        contextSum: 0,
        contextTurns: 0,
        contextPeak: 0,
        contextBuckets: new Array(CONTEXT_BUCKET_LIMITS.length + 1).fill(0),
        compactAuto: 0,
        compactManual: 0,
        compactPreTokens: 0,
        tools: {},
        sessions: [],
        // usage: the day's [input, cacheRead, cacheWrite, output].
        // sessionUsage: per session per model, [input, cacheRead, cacheWrite,
        // output, reasoning, then the USD cost of the first four, and the
        // tokens that have no known price].
        usage: [0, 0, 0, 0],
        sessionUsage: {},
      };
      sessionSets.set(key, new Set());
    }
    return days[key];
  };
  for (const t of transcripts) {
    for (const turn of t.turns) {
      const day = dayOf(turn.ts);
      if (!day) continue;
      for (const name of turn.tools) day.tools[name] = (day.tools[name] || 0) + 1;
      if (!t.isSubagent && !turn.sidechain) sessionSets.get(localDayKey(turn.ts)).add(t.id);
      const u = turn.usage;
      if (u.totalTokens <= 0) continue;
      day.tokens += u.totalTokens;
      const m = turn.model || t.model || 'unknown';
      day.models[m] = (day.models[m] || 0) + u.totalTokens;
      const split = [u.inputTokens, u.cachedInputTokens, u.cacheCreationInputTokens, u.outputTokens, u.reasoningOutputTokens || 0];
      const perSession = day.sessionUsage[t.id] || (day.sessionUsage[t.id] = {});
      const perModel = perSession[m] || (perSession[m] = new Array(10).fill(0));
      split.forEach((v, i) => { if (i < 4) day.usage[i] += v; perModel[i] += v; });
      const cost = turnCost(brand, m, u);
      if (cost) cost.forEach((v, i) => { perModel[5 + i] += v; });
      else perModel[9] += u.totalTokens;
      if (t.isSubagent || turn.sidechain) {
        day.subagentTokens += u.totalTokens;
        continue;
      }
      const context = u.inputTokens + u.cachedInputTokens + u.cacheCreationInputTokens;
      day.contextSum += context;
      day.contextTurns += 1;
      day.contextPeak = Math.max(day.contextPeak, context);
      let bucket = CONTEXT_BUCKET_LIMITS.findIndex((limit) => context < limit);
      if (bucket === -1) bucket = CONTEXT_BUCKET_LIMITS.length;
      day.contextBuckets[bucket] += 1;
    }
    if (t.isSubagent) continue;
    for (const ts of t.prompts) {
      const day = dayOf(ts);
      if (!day) continue;
      day.prompts += 1;
      day.hours[new Date(ts).getHours()] += 1;
    }
    for (const c of t.compacts) {
      const day = dayOf(c.ts);
      if (!day) continue;
      if (c.trigger === 'manual') day.compactManual += 1;
      else day.compactAuto += 1;
      day.compactPreTokens += c.preTokens;
    }
    for (const w of t.work) {
      const day = dayOf(w.ts);
      if (day) day.workMs += w.ms;
    }
  }
  for (const [key, set] of sessionSets) days[key].sessions = [...set];
  return days;
}

function modelDisplayName(model) {
  return String(model || '').replace(/^claude-/, '').replace(/-/g, ' ');
}

function readClaudeStatsHabits() {
  let stats;
  try { stats = JSON.parse(fs.readFileSync(CLAUDE_STATS_PATH, 'utf8')); } catch { return []; }
  const habits = [];
  const models = stats && stats.modelUsage && typeof stats.modelUsage === 'object' ? stats.modelUsage : {};
  const modelRows = Object.entries(models).map(([model, u]) => {
    const total = num(u.inputTokens) + num(u.cacheReadInputTokens) + num(u.cacheCreationInputTokens) + num(u.outputTokens);
    return { model, total };
  }).filter((row) => row.total > 0).sort((a, b) => b.total - a.total);
  const modelTotal = modelRows.reduce((sum, row) => sum + row.total, 0);
  for (const row of modelRows.slice(0, 3)) {
    habits.push({
      label: `${modelDisplayName(row.model)} 使用比例`,
      pct: modelTotal > 0 ? (row.total / modelTotal) * 100 : null,
      kind: '模型',
      detail: fmtCompactTokens(row.total),
    });
  }
  const tokenTotals = Object.values(models).reduce((sum, u) => ({
    input: sum.input + num(u.inputTokens),
    cached: sum.cached + num(u.cacheReadInputTokens),
    created: sum.created + num(u.cacheCreationInputTokens),
    output: sum.output + num(u.outputTokens),
  }), { input: 0, cached: 0, created: 0, output: 0 });
  const allTokens = tokenTotals.input + tokenTotals.cached + tokenTotals.created + tokenTotals.output;
  if (allTokens > 0) {
    habits.push({
      label: '快取讀取 Token',
      pct: (tokenTotals.cached / allTokens) * 100,
      kind: '快取',
      detail: `${fmtCompactTokens(tokenTotals.cached)} / ${fmtCompactTokens(allTokens)} Token`,
    });
    habits.push({
      label: '輸出 Token',
      pct: (tokenTotals.output / allTokens) * 100,
      kind: '輸出',
      detail: `${fmtCompactTokens(tokenTotals.output)} / ${fmtCompactTokens(allTokens)} Token`,
    });
  }
  const hours = stats && stats.hourCounts && typeof stats.hourCounts === 'object' ? stats.hourCounts : {};
  const hourRows = Object.entries(hours)
    .map(([hour, count]) => ({ hour: Number(hour), count: num(count) }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);
  const hourTotal = hourRows.reduce((sum, row) => sum + row.count, 0);
  if (hourRows.length && hourTotal > 0) {
    const top = hourRows[0];
    habits.push({
      label: `${String(top.hour).padStart(2, '0')}:00 時段最常使用`,
      pct: (top.count / hourTotal) * 100,
      kind: '時段',
      detail: `${top.count} / ${hourTotal} 則訊息`,
    });
  }
  return habits;
}

function fmtCompactTokens(n) {
  n = Number(n) || 0;
  if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}K`;
  return String(n);
}

// ---------- Antigravity (Google) transcripts ----------
function normalizeAntigravityModel(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.toLowerCase().includes('argon')) return 'gemini-4-argon';
  const s = trimmed.replace(/\s*\([^)]*\)\s*$/, '').toLowerCase();
  if (!s || s === 'inherit' || s === 'none') return null;
  if ((s.includes('gemini') && s.includes('pro')) || s === 'pro') return 'gemini-3.1-pro';
  if (s.includes('flash_lite') || s.includes('flash-lite')) return 'gemini-3.1-flash-lite';
  if (s.includes('flash')) return 'gemini-3-flash';
  if (s.includes('opus')) return s.includes('5.5') || s.includes('5-5') ? 'claude-opus-5-5' : 'claude-opus-4-6';
  if (s.includes('sonnet')) return 'claude-sonnet-4-6';
  return s.replace(/\s+/g, '-');
}

function normalizeWorkspacePath(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    if (typeof parsed === 'string') s = parsed.trim();
  } catch {}
  s = s.replace(/^["']+|["']+$/g, '');
  if (s.startsWith('file://')) {
    try { s = fileURLToPath(s); } catch { return null; }
  }
  return s ? path.normalize(s) : null;
}

function readProtoVarint(buf, idx) {
  let v = 0, shift = 1;
  while (idx < buf.length) {
    const b = buf[idx++];
    v += (b & 0x7f) * shift;
    if (!(b & 0x80)) return [v, idx];
    shift *= 128;
  }
  return [v, idx];
}

const agSummariesCache = new Map();

function readAntigravitySummaries(pbPath) {
  let st;
  try { st = fs.statSync(pbPath); } catch { return new Map(); }
  const cached = agSummariesCache.get(pbPath);
  if (cached && cached.mtime === st.mtimeMs && cached.size === st.size) return cached.data;
  const out = new Map();
  let buf;
  try { buf = fs.readFileSync(pbPath); } catch { return out; }
  let i = 0;
  while (i < buf.length) {
    let len;
    [, i] = readProtoVarint(buf, i);
    [len, i] = readProtoVarint(buf, i);
    if (len <= 0 || i + len > buf.length) break;
    const sub = buf.subarray(i, i + len);
    i += len;
    const f = decodeProto(sub);
    const get = (p) => (f.find((x) => x.path === p) || {}).value;
    const id = get('1');
    if (typeof id !== 'string' || !id) continue;
    const cwd = normalizeWorkspacePath(get('2.9.1') || get('2.17.1.1') || get('2.17.7'));
    const parentId = typeof get('2.17.5') === 'string' ? get('2.17.5') : null;
    const rootId = typeof get('2.17.6') === 'string' ? get('2.17.6') : null;
    out.set(id, { cwd, parentId, rootId });
  }
  agSummariesCache.set(pbPath, { mtime: st.mtimeMs, size: st.size, data: out });
  return out;
}

function parseAntigravityTranscript(file, rawId) {
  const text = fs.readFileSync(file, 'utf8');
  let cwd = null;
  let startedAt = null;
  let updatedAt = null;
  let model = null;
  let firstPrompt = '';
  let latestPrompt = '';
  const turns = [];
  const prompts = [];
  const work = [];
  const spawnedSubagents = [];
  let pendingSubagentModels = null;
  let turnStartMs = null;
  let turnEndMs = null;
  let turnEndTs = null;
  const flushWork = () => {
    if (turnStartMs != null && turnEndMs != null && turnEndMs > turnStartMs && turnEndTs) {
      work.push({ ts: turnEndTs, ms: turnEndMs - turnStartMs });
    }
    turnStartMs = null;
    turnEndMs = null;
    turnEndTs = null;
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const ts = obj.created_at || null;
    if (ts) {
      if (!startedAt) startedAt = ts;
      updatedAt = ts;
    }
    if (pendingSubagentModels && obj.type === 'GENERIC' && typeof obj.content === 'string' && obj.content.includes('Created the following subagents:')) {
      const re = /"conversationId"\s*:\s*"([0-9a-f-]{36})"/g;
      let m, idx = 0;
      while ((m = re.exec(obj.content))) {
        spawnedSubagents.push({ childId: m[1], model: pendingSubagentModels[idx++] || null });
      }
      pendingSubagentModels = null;
    }
    if (obj.type === 'USER_INPUT') {
      const content = String(obj.content || '');
      const modelRe = /Model Selection` from [^\n]+? to ([^\n]+?)\.\s+No need/g;
      let mm;
      while ((mm = modelRe.exec(content))) {
        model = normalizeAntigravityModel(mm[1]) || model;
      }
      const req = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
      const prompt = req ? compactTaskText(slashCommandText(req[1]), 140) : '';
      if (prompt) {
        if (!firstPrompt) firstPrompt = prompt;
        latestPrompt = prompt;
        if (obj.source === 'USER_EXPLICIT' && ts) {
          flushWork();
          prompts.push(ts);
          const ms = Date.parse(ts);
          if (Number.isFinite(ms)) { turnStartMs = ms; turnEndMs = ms; turnEndTs = ts; }
        }
      }
      continue;
    }
    if (ts && turnStartMs != null) {
      const ms = Date.parse(ts);
      if (Number.isFinite(ms)) {
        if (ms - turnEndMs <= 15 * 60 * 1000) {
          turnEndMs = ms;
          turnEndTs = ts;
        } else {
          flushWork();
          turnStartMs = ms;
          turnEndMs = ms;
          turnEndTs = ts;
        }
      }
    }
    if (obj.type !== 'PLANNER_RESPONSE') continue;
    const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    const tools = [];
    pendingSubagentModels = null;
    for (const tc of toolCalls) {
      if (!tc || !tc.name) continue;
      tools.push(tc.name);
      const args = tc.args || {};
      if (!cwd && args.Cwd) cwd = normalizeWorkspacePath(args.Cwd);
      if (tc.name === 'invoke_subagent' && args.Subagents) {
        try {
          const list = typeof args.Subagents === 'string' ? JSON.parse(args.Subagents) : args.Subagents;
          if (Array.isArray(list)) pendingSubagentModels = list.map((item) => normalizeAntigravityModel(item && item.Model));
        } catch { pendingSubagentModels = []; }
      }
    }
    const inputTokens = num(obj.input_tokens);
    const cachedInputTokens = num(obj.cache_read_tokens);
    const outputTokens = num(obj.output_tokens);
    const totalTokens = inputTokens + cachedInputTokens + outputTokens;
    if (totalTokens <= 0 && !tools.length) continue;
    turns.push({
      id: `${rawId}:${obj.step_index}`,
      ts,
      model,
      sidechain: false,
      usage: { inputTokens, cachedInputTokens, cacheCreationInputTokens: 0, outputTokens, totalTokens },
      tools,
    });
  }
  flushWork();
  return {
    rawId,
    cwd,
    startedAt,
    updatedAt,
    model,
    firstPrompt,
    latestPrompt,
    turns,
    prompts,
    compacts: [],
    work,
    spawnedSubagents,
  };
}

const antigravityTranscriptCache = new Map();

function readDefaultAntigravityModel() {
  for (const { dir } of AG_ROOTS) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
      const m = normalizeAntigravityModel(cfg && cfg.model);
      if (m) return m;
    } catch {}
  }
  return 'gemini-3.1-pro';
}

function readAntigravityTranscripts() {
  const pbMeta = new Map();
  const rawList = [];
  const seen = new Set();
  for (const { dir, pb } of AG_ROOTS) {
    for (const [id, m] of readAntigravitySummaries(path.join(dir, pb))) pbMeta.set(id, m);
    const brain = path.join(dir, 'brain');
    let ids;
    try { ids = fs.readdirSync(brain); } catch { continue; }
    for (const rawId of ids) {
      const file = path.join(brain, rawId, '.system_generated', 'logs', 'transcript.jsonl');
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile()) continue;
      seen.add(file);
      let entry = antigravityTranscriptCache.get(file);
      if (!entry || entry.mtime !== st.mtimeMs || entry.size !== st.size) {
        let data = null;
        try { data = parseAntigravityTranscript(file, rawId); } catch {}
        entry = { mtime: st.mtimeMs, size: st.size, data };
        antigravityTranscriptCache.set(file, entry);
      }
      if (entry.data) rawList.push({ ...entry.data, mtime: st.mtimeMs });
    }
  }
  for (const file of antigravityTranscriptCache.keys()) {
    if (!seen.has(file)) antigravityTranscriptCache.delete(file);
  }
  const parentMap = new Map();
  const spawnModelMap = new Map();
  for (const [id, m] of pbMeta) {
    if (m.parentId) parentMap.set(id, m.parentId);
  }
  for (const t of rawList) {
    for (const sub of t.spawnedSubagents) {
      if (!parentMap.has(sub.childId)) parentMap.set(sub.childId, t.rawId);
      if (sub.model) spawnModelMap.set(sub.childId, sub.model);
    }
  }
  const rootOf = (id) => {
    const meta = pbMeta.get(id);
    if (meta && meta.rootId) return meta.rootId;
    let cur = id;
    const visited = new Set([cur]);
    while (parentMap.has(cur)) {
      const next = parentMap.get(cur);
      if (!next || visited.has(next)) break;
      visited.add(next);
      cur = next;
    }
    return cur;
  };
  const byRawId = new Map(rawList.map((t) => [t.rawId, t]));
  const defaultModel = readDefaultAntigravityModel();
  return rawList.map((t) => {
    const meta = pbMeta.get(t.rawId);
    const rootId = rootOf(t.rawId);
    const isSubagent = rootId !== t.rawId || Boolean(meta && meta.parentId);
    const root = byRawId.get(rootId);
    const rootMeta = pbMeta.get(rootId);
    const cwd = (meta && meta.cwd) || t.cwd || (rootMeta && rootMeta.cwd) || (root && root.cwd) || null;
    const model = t.model || spawnModelMap.get(t.rawId) || (root && root.model) || defaultModel;
    return {
      id: rootId,
      cwd,
      startedAt: t.startedAt,
      updatedAt: t.updatedAt,
      model,
      firstPrompt: t.firstPrompt,
      latestPrompt: t.latestPrompt,
      isSubagent,
      mtime: t.mtime,
      turns: t.turns.map((turn) => ({
        ...turn,
        model: turn.model || model,
        sidechain: isSubagent,
      })),
      prompts: isSubagent ? [] : t.prompts,
      compacts: t.compacts,
      work: isSubagent ? [] : t.work,
    };
  });
}

// Scan the newest rollout files for the most recent rate_limits snapshot.
function latestCodexRateLimits() {
  const files = [];
  collectRolloutFiles(CODEX_SESSIONS_DIR, files);
  files.sort((a, b) => b.mtime - a.mtime);
  let best = null; // { rl, ts }
  for (const { p } of files.slice(0, 8)) {
    let text;
    try { text = tailRead(p, 256 * 1024); } catch { continue; }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"rate_limits"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const rl = (obj && obj.payload && obj.payload.rate_limits) || (obj && obj.rate_limits);
      if (!rl) continue;
      const ts = Date.parse(obj.timestamp) || 0;
      if (!best || ts > best.ts) best = { rl, ts };
      break; // newest snapshot in this file
    }
  }
  return best;
}

// ---------- parsed-transcript cache on disk ----------
// Parsing a multi-GB history takes close to a minute, so the parsed form is
// kept between launches. Entries are checked by mtime + size like the in-memory
// caches; bump PARSER_VERSION whenever a parser's output changes.
const PARSER_VERSION = 1;
const CACHE_SAVE_INTERVAL_MS = 30 * 60 * 1000;
const parsedCaches = { claude: claudeTranscriptCache, codex: codexRolloutCache, antigravity: antigravityTranscriptCache };
let cacheSavedAt = 0;

function loadParsedCache(file) {
  try {
    const saved = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
    if (saved.version !== PARSER_VERSION) return;
    for (const [name, cache] of Object.entries(parsedCaches)) {
      for (const [p, entry] of saved[name]) cache.set(p, entry);
    }
  } catch {}
}

function saveParsedCache(file, now = Date.now()) {
  if (now - cacheSavedAt < CACHE_SAVE_INTERVAL_MS) return;
  cacheSavedAt = now;
  const out = { version: PARSER_VERSION };
  for (const [name, cache] of Object.entries(parsedCaches)) out[name] = [...cache];
  try {
    fs.writeFileSync(`${file}.tmp`, zlib.gzipSync(JSON.stringify(out), { level: 1 }));
    fs.renameSync(`${file}.tmp`, file);
  } catch {}
}

// One full scan of all local usage sources. Called from the worker entry
// below; everything returned must be structured-cloneable.
function scanAll() {
  const transcripts = readClaudeTranscripts();
  const codexTranscripts = readCodexTranscripts();
  const agTranscripts = readAntigravityTranscripts();
  return {
    claudeLocal: {
      sessions: claudeSessionBreakdown(transcripts, 'claude'),
      daily: claudeDailyHabits(transcripts, 'claude'),
      habits: readClaudeStatsHabits(),
    },
    codexSessions: {
      ...claudeSessionBreakdown(codexTranscripts, 'codex', CODEX_SESSION_BREAKDOWN_LIMIT),
      daily: claudeDailyHabits(codexTranscripts, 'codex'),
    },
    codexSnap: latestCodexRateLimits(), // { rl, ts } | null
    antigravityLocal: {
      sessions: claudeSessionBreakdown(agTranscripts, 'antigravity'),
      daily: claudeDailyHabits(agTranscripts, 'antigravity'),
    },
  };
}

module.exports = { scanAll, loadParsedCache, saveParsedCache };

// ---------- worker entry ----------
// When loaded via `new Worker(...)`, respond to scan requests from main.js.
try {
  const { parentPort, workerData } = require('worker_threads');
  if (parentPort) {
    const cacheFile = workerData && workerData.cacheFile;
    if (cacheFile) loadParsedCache(cacheFile);
    parentPort.on('message', (msg) => {
      let result = null;
      try { result = scanAll(); } catch {}
      parentPort.postMessage({ id: msg && msg.id, result });
      if (cacheFile && result) saveParsedCache(cacheFile);
    });
  }
} catch {}
