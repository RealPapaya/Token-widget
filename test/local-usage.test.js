'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-widget-'));
Object.assign(process.env, {
  HOME: root, USERPROFILE: root,
  CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex'),
});
const { scanAll, loadParsedCache, saveParsedCache } = require('../local-usage');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function write(rel, rows) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}
const only = (o) => Object.values(o)[0];

const reply = (sessionId, id, output, minute) => ({
  type: 'assistant', sessionId, timestamp: `2026-12-01T10:${minute}:00Z`,
  message: { id, model: 'claude-opus-5-6', content: [], usage: {
    input_tokens: 100, output_tokens: output, cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 200, cache_creation: { ephemeral_1h_input_tokens: 200 },
  } },
});
write('claude/projects/p/a.jsonl', [reply('a', 'm1', 1, '00'), reply('a', 'm1', 50, '01')]);
write('claude/projects/p/b.jsonl', [{ ...reply('b', 'm1', 50, '01'), timestamp: '2026-12-01T10:01:00Z' }, reply('b', 'm2', 10, '05')]);

const count = (input, cached, output) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output,
});
const rollout = (id, at) => [
  { type: 'session_meta', timestamp: at, payload: { id, cwd: 'C:/x' } },
  { type: 'turn_context', timestamp: at, payload: { turn_id: 'turn-1', model: 'gpt-5.5' } },
  { type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { total_token_usage: count(1000, 400, 50), last_token_usage: count(1000, 400, 50) } } },
];
write('codex/sessions/2026/12/01/rollout-1.jsonl', rollout('one', '2026-12-01T08:00:00Z'));
write('codex/sessions/2026/12/01/rollout-2.jsonl', rollout('fork', '2026-12-01T09:00:00Z'));
write('codex/archived_sessions/rollout-3.jsonl', [
  ...rollout('three', '2026-12-01T10:00:00Z').slice(0, 1),
  { type: 'turn_context', timestamp: '2026-12-01T10:00:00Z', payload: { turn_id: 'turn-9', model: 'gpt-99' } },
  { ...rollout('three', '2026-12-01T10:00:00Z')[2] },
]);

test('Claude replies are counted once and priced per request', () => {
  const day = only(scanAll().claudeLocal.daily);
  assert.deepStrictEqual(day.usage, [200, 2000, 400, 60]);
  const cost = Object.values(day.sessionUsage).flatMap((m) => m['claude-opus-5-6'].slice(5, 9)).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(cost - ((200 * 4) + (2000 * 0.2) + (400 * 8) + (60 * 20)) / 1e6) < 1e-12);
});

test('Codex forks count once; archived sessions count; unknown models stay unpriced', () => {
  const { sessions, daily } = scanAll().codexSessions;
  assert.strictEqual(only(daily).tokens, 2100);
  const three = sessions.find((s) => s.id === 'three');
  assert.strictEqual(three.modelUsage['gpt-99'].unpricedTokens, 1050);
  const one = sessions.find((s) => s.id === 'one').modelUsage['gpt-5.5'];
  assert.ok(Math.abs(one.cost.reduce((a, b) => a + b, 0) - ((600 * 5) + (400 * 0.5) + (50 * 30)) / 1e6) < 1e-12);
});

test('the disk cache round-trips and unreadable caches are ignored', () => {
  const file = path.join(root, 'cache.gz');
  const before = scanAll();
  saveParsedCache(file);
  loadParsedCache(file);
  assert.deepStrictEqual(scanAll(), before);
  fs.writeFileSync(file, 'broken');
  loadParsedCache(file);
  loadParsedCache(path.join(root, 'missing.gz'));
  assert.deepStrictEqual(scanAll(), before);
});

test('a session stays in the project it started in', () => {
  write('claude/projects/c/c.jsonl', [{ ...reply('c', 'm3', 10, '06'), cwd: 'C:/proj' }, { ...reply('c', 'm4', 10, '07'), cwd: 'C:/proj/sub' }]);
  const session = scanAll().claudeLocal.sessions.sessions.find((s) => s.id === 'c');
  assert.strictEqual(session.cwd, 'C:/proj');
});
