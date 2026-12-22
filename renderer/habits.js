'use strict';
// 使用習慣 (usage habits) for Claude, built from the per-day buckets that
// local-usage.js returns as `claudeLocal.daily`. Loaded before renderer.js and
// calls its helpers (escapeHtml, fmtTokens, currentUsagePeriod) at render time.

// "claude-opus-5-5" → "Opus 5.5", "claude-3-5-sonnet-20241022" → "Sonnet 3.5",
// "gpt-5.4-mini" → "GPT-5.4 mini".
function formatModelName(id) {
  const s = String(id || '').trim().toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^(?:anthropic\/|us\.anthropic\.)/, '')
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '');
  if (!s) return '';
  const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);
  if (s.startsWith('gpt-')) {
    return `GPT-${s.slice(4).split('-').map((w) => (/^\d/.test(w) || w === 'mini' || w === 'nano' ? w : cap(w))).join(' ')}`;
  }
  if (s.includes('argon')) return 'Gemini 4 Argon';
  if (s.includes('3.8 flash')) return 'Gemini 3 Flash';
  if (s.startsWith('gemini-')) return s.split('-').map(cap).join(' ');
  let m = /^([a-z]+)-(\d+)(?:-(\d+))?(?:-(.+))?$/.exec(s);
  if (m) return [`${cap(m[1])} ${m[2]}${m[3] ? `.${m[3]}` : ''}`, m[4]].filter(Boolean).join(' ');
  m = /^(\d+)(?:-(\d+))?-([a-z]+)$/.exec(s);
  if (m) return `${cap(m[3])} ${m[1]}${m[2] ? `.${m[2]}` : ''}`;
  return s.split(/[-\s]+/).map(cap).join(' ');
}

const HABIT_TOOL_NAMES = {
  Bash: '執行指令',
  bash: '執行指令',
  PowerShell: '執行指令',
  run_command: '執行指令',
  shell_command: '執行指令',
  exec: '執行指令',
  run: '執行指令',
  Read: '讀取檔案',
  view_file: '讀取檔案',
  view_image: '讀取檔案',
  read_file: '讀取檔案',
  Edit: '修改檔案',
  MultiEdit: '修改檔案',
  replace_file_content: '修改檔案',
  multi_replace_file_content: '修改檔案',
  apply_patch: '修改檔案',
  edit_file: '修改檔案',
  NotebookEdit: '修改檔案',
  Write: '建立檔案',
  write_to_file: '建立檔案',
  write_file: '建立檔案',
  Grep: '搜尋內容',
  grep_search: '搜尋內容',
  Glob: '尋找與瀏覽',
  find_by_name: '尋找與瀏覽',
  list_dir: '尋找與瀏覽',
  ToolSearch: '尋找與瀏覽',
  Agent: '子代理協作',
  Task: '子代理協作',
  invoke_subagent: '子代理協作',
  spawn_agent: '子代理協作',
  wait_agent: '子代理協作',
  SubagentHandback: '子代理協作',
  manage_subagents: '子代理協作',
  ListAgents: '子代理協作',
  define_subagent: '子代理協作',
  SendMessage: '子代理協作',
  send_message: '子代理協作',
  manage_task: '背景與排程',
  TaskOutput: '背景與排程',
  TaskStop: '背景與排程',
  Monitor: '背景與排程',
  wait: '背景與排程',
  schedule: '背景與排程',
  ScheduleWakeup: '背景與排程',
  CronCreate: '背景與排程',
  CronList: '背景與排程',
  CronDelete: '背景與排程',
  TodoWrite: '計畫與待辦',
  update_plan: '計畫與待辦',
  get_goal: '計畫與待辦',
  update_goal: '計畫與待辦',
  update_steps: '計畫與待辦',
  TaskCreate: '計畫與待辦',
  TaskUpdate: '計畫與待辦',
  WebSearch: '網路與網頁',
  search_web: '網路與網頁',
  WebFetch: '網路與網頁',
  read_url_content: '網路與網頁',
  read_browser_page: '網路與網頁',
  AskUserQuestion: '詢問使用者',
  ask_question: '詢問使用者',
  request_user_input: '詢問使用者',
  Skill: '技能呼叫',
  generate_image: '產生圖片',
  list_mcp_resources: 'MCP 資源',
  list_mcp_resource_templates: 'MCP 資源',
};
const HABIT_CONTEXT_BUCKETS = ['< 50K', '50–100K', '100–200K', '200–400K', '≥ 400K'];

function habitToolLabel(name) {
  if (name.startsWith('mcp_chrome_devtools_')) return 'MCP · chrome devtools';
  const mcp = /^mcp__(.+?)__/.exec(name);
  if (mcp) return `MCP · ${mcp[1].replace(/^claude_ai_/, '').replace(/[-_]/g, ' ')}`;
  return HABIT_TOOL_NAMES[name] || name;
}

function fmtHours(ms) {
  const h = (Number(ms) || 0) / 3600000;
  if (h >= 10) return `${Math.round(h)} 小時`;
  if (h >= 1) return `${h.toFixed(1)} 小時`;
  return `${Math.round(h * 60)} 分鐘`;
}

// Local YYYY-MM-DD keys of the calendar days in the selected period
// (1日 = today, 1週 = today + previous 6 days); null = all days.
function habitDayKeys(period) {
  if (!period.days) return null;
  const keys = new Set();
  const d = new Date();
  for (let i = 0; i < period.days; i++) {
    keys.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    d.setDate(d.getDate() - 1);
  }
  return keys;
}

function sumClaudeDays(daily, period) {
  const wanted = habitDayKeys(period);
  const out = {
    days: 0, tokens: 0, cost: 0, subagentTokens: 0, prompts: 0, workMs: 0,
    contextSum: 0, contextTurns: 0, contextPeak: 0,
    compactAuto: 0, compactManual: 0, compactPreTokens: 0,
    models: {}, tools: {}, hours: new Array(24).fill(0),
    contextBuckets: new Array(HABIT_CONTEXT_BUCKETS.length).fill(0),
    sessions: new Set(),
  };
  for (const [key, day] of Object.entries(daily || {})) {
    if (wanted && !wanted.has(key)) continue;
    if (day.prompts > 0 || day.contextTurns > 0) out.days += 1;
    out.tokens += day.tokens;
    out.subagentTokens += day.subagentTokens;
    out.prompts += day.prompts;
    out.workMs += day.workMs;
    out.contextSum += day.contextSum;
    out.contextTurns += day.contextTurns;
    out.contextPeak = Math.max(out.contextPeak, day.contextPeak);
    out.compactAuto += day.compactAuto;
    out.compactManual += day.compactManual;
    out.compactPreTokens += day.compactPreTokens;
    for (const [m, v] of Object.entries(day.models || {})) out.models[m] = (out.models[m] || 0) + v;
    for (const [t, v] of Object.entries(day.tools || {})) out.tools[t] = (out.tools[t] || 0) + v;
    for (const models of Object.values(day.sessionUsage || {})) {
      for (const split of Object.values(models)) out.cost += claudeSplitCost(split);
    }
    (day.hours || []).forEach((v, i) => { out.hours[i] += v; });
    (day.contextBuckets || []).forEach((v, i) => { out.contextBuckets[i] += v; });
    (day.sessions || []).forEach((id) => out.sessions.add(id));
  }
  return out;
}

function appendHabitTitle(box, title, note) {
  const el = document.createElement('div');
  el.className = 'habit-title';
  el.innerHTML = `<span>${escapeHtml(title)}</span>${note ? `<em>${escapeHtml(note)}</em>` : ''}`;
  box.appendChild(el);
}

function appendHabitTiles(box, s, brand = 'claude') {
  const sessions = s.sessions.size;
  const compactions = s.compactAuto + s.compactManual;
  const period = currentUsagePeriod();
  const sixthTile = compactions > 0
    ? ['壓縮次數', `${compactions}`, `自動 ${s.compactAuto} · 手動 ${s.compactManual}`]
    : (s.prompts > 0
      ? ['單次提問', s.cost > 0 ? fmtCost(s.cost / s.prompts) : fmtTokens(s.tokens / s.prompts), `平均 ${fmtTokens(s.tokens / s.prompts)} Token`]
      : ['子代理佔比', s.tokens ? `${Math.round((s.subagentTokens / s.tokens) * 100)}%` : '0%', `${fmtTokens(s.subagentTokens)} Token`]);
  const tiles = [
    ['工作階段', `${sessions}`, sessions ? `平均 ${(s.prompts / sessions).toFixed(1)} 次提問` : ''],
    ['提問次數', `${s.prompts}`, s.days ? `日均 ${Math.round(s.prompts / s.days)} 次` : ''],
    ['活躍天數', `${s.days}`, period.days ? `共 ${period.days} 天` : (s.days && sessions ? `日均 ${(sessions / s.days).toFixed(1)} 階段` : '')],
    ['執行時間', fmtHours(s.workMs), s.days ? `日均 ${fmtHours(s.workMs / s.days)}` : ''],
    ['平均上下文', s.contextTurns ? fmtTokens(s.contextSum / s.contextTurns) : '--', s.contextPeak ? `峰值 ${fmtTokens(s.contextPeak)}` : ''],
    sixthTile,
  ];
  appendStatTiles(box, tiles, brand);
}

// Grid of [label, value, sub] stat tiles; shared with usage-views.js.
function appendStatTiles(box, tiles, brand) {
  const grid = document.createElement('div');
  grid.className = `habit-tiles brand-${brand}`;
  grid.innerHTML = tiles.map(([label, value, sub]) =>
    `<div class="habit-tile"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong><em>${escapeHtml(sub)}</em></div>`).join('');
  box.appendChild(grid);
}

function appendHabitModels(box, s, brand = 'claude') {
  const rows = Object.entries(s.models)
    .filter(([, v]) => v > 0)
    .map(([model, tokens]) => ({ name: formatModelName(model) || '未知模型', tokens }))
    .sort((a, b) => b.tokens - a.tokens);
  if (!rows.length) return;
  appendHabitTitle(box, '模型分布', '依 Token');
  const total = rows.reduce((sum, r) => sum + r.tokens, 0);
  const shown = rows.slice(0, 5);
  const rest = rows.slice(5).reduce((sum, r) => sum + r.tokens, 0);
  if (rest > 0) shown.push({ name: '其他', tokens: rest });
  const bar = document.createElement('div');
  bar.className = `habit-stack brand-${brand}`;
  bar.innerHTML = shown.map((r, i) =>
    `<div class="habit-seg s${i}" style="width:${(r.tokens / total) * 100}%"></div>`).join('');
  box.appendChild(bar);
  const legend = document.createElement('div');
  legend.className = `habit-legend brand-${brand}`;
  legend.innerHTML = shown.map((r, i) =>
    `<div><i class="s${i}"></i><span>${escapeHtml(r.name)}</span>` +
    `<strong>${((r.tokens / total) * 100).toFixed(1)}%</strong><em>${fmtTokens(r.tokens)}</em></div>`).join('');
  box.appendChild(legend);
}

function appendHabitContext(box, s, brand = 'claude') {
  if (!s.contextTurns) return;
  const total = s.contextBuckets.reduce((sum, v) => sum + v, 0) || 1;
  const highTurns = (s.contextBuckets[2] || 0) + (s.contextBuckets[3] || 0) + (s.contextBuckets[4] || 0);
  const highPct = Math.round((highTurns / total) * 100);
  appendHabitTitle(box, '上下文長度', `≥100K 佔 ${highPct}% · ${s.contextTurns.toLocaleString('en-US')} 步`);
  const bar = document.createElement('div');
  bar.className = `habit-stack habit-context brand-${brand}`;
  bar.innerHTML = s.contextBuckets.map((v, i) =>
    `<div class="habit-seg c${i}" style="width:${(v / total) * 100}%"></div>`).join('');
  box.appendChild(bar);
  const legend = document.createElement('div');
  legend.className = `habit-chips brand-${brand}`;
  legend.innerHTML = s.contextBuckets.map((v, i) =>
    `<span><i class="c${i}"></i>${HABIT_CONTEXT_BUCKETS[i]} ${Math.round((v / total) * 100)}%</span>`).join('');
  box.appendChild(legend);
  const compactions = s.compactAuto + s.compactManual;
  if (!compactions || !s.compactPreTokens) return;
  const note = document.createElement('div');
  note.className = 'habit-note';
  note.textContent = `壓縮前平均上下文 ${fmtTokens(s.compactPreTokens / compactions)}`;
  box.appendChild(note);
}

function appendHabitHours(box, s, brand = 'claude') {
  const total = s.hours.reduce((sum, v) => sum + v, 0);
  if (!total) return;
  const peak = s.hours.indexOf(Math.max(...s.hours));
  appendHabitTitle(box, '使用時段', `尖峰 ${peak}:00–${peak + 1}:00 · ${Math.round((s.hours[peak] / total) * 100)}%`);
  const max = s.hours[peak];
  const chart = document.createElement('div');
  chart.className = `habit-hours brand-${brand}`;
  chart.innerHTML = s.hours.map((v, h) =>
    `<div class="${h === peak ? 'peak' : ''}" data-tooltip="${h}:00 · ${v} 次提問"><i style="height:${v ? Math.max(8, (v / max) * 100) : 0}%"></i></div>`).join('');
  box.appendChild(chart);
  const axis = document.createElement('div');
  axis.className = 'habit-axis';
  axis.innerHTML = '<span>0</span><span>6</span><span>12</span><span>18</span><span>24</span>';
  box.appendChild(axis);
}

function appendHabitTools(box, s, brand = 'claude') {
  const grouped = {};
  for (const [name, n] of Object.entries(s.tools)) {
    const label = habitToolLabel(name);
    grouped[label] = (grouped[label] || 0) + n;
  }
  const rows = Object.entries(grouped).sort((a, b) => b[1] - a[1]);
  if (!rows.length) return;
  const total = rows.reduce((sum, r) => sum + r[1], 0);
  appendHabitTitle(box, '工具呼叫', `共 ${total.toLocaleString('en-US')} 次`);
  const list = document.createElement('div');
  list.className = 'insight-list habit-tools';
  for (const [label, n] of rows.slice(0, 5)) {
    const pct = (n / total) * 100;
    const row = document.createElement('div');
    row.className = `insight-row brand-${brand}`;
    row.innerHTML =
      `<div class="insight-top"><span class="insight-name">${escapeHtml(label)}</span>` +
      `<span class="insight-pct">${n.toLocaleString('en-US')} 次</span></div>` +
      `<div class="insight-bar"><div style="width:${pct}%"></div></div>`;
    list.appendChild(row);
  }
  box.appendChild(list);
  const agents = (s.tools.Agent || 0) + (s.tools.Task || 0) + (s.tools.invoke_subagent || 0) + (s.tools.spawn_agent || 0);
  if (agents || s.subagentTokens) {
    const pct = s.tokens ? Math.round((s.subagentTokens / s.tokens) * 100) : 0;
    const note = document.createElement('div');
    note.className = 'habit-note';
    note.textContent = `派發子代理 ${agents} 次 · 消耗 ${fmtTokens(s.subagentTokens)} Token（佔 ${pct}%）`;
    box.appendChild(note);
  }
}

// Returns false when there is nothing to show for the period, so the caller
// can print its empty-state text.
function renderClaudeHabits(box, daily, brand = 'claude') {
  const s = sumClaudeDays(daily, currentUsagePeriod());
  if (!s.tokens && !s.prompts) return false;
  appendHabitTiles(box, s, brand);
  appendHabitModels(box, s, brand);
  appendHabitContext(box, s, brand);
  appendHabitHours(box, s, brand);
  appendHabitTools(box, s, brand);
  return true;
}
