'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { fetchCodexUsage, codexUsageFromSnapshot } = require('../codex-usage');
const { createUsageGate } = require('../usage-gate');

const readAuth = () => ({ auth_mode: 'chatgpt', tokens: { access_token: 't', account_id: 'a' } });
const soon = Math.floor(Date.now() / 1000) + 3600;
const run = (body, auth = readAuth) => fetchCodexUsage({
  readAuth: auth, request: async () => new Response(JSON.stringify(body)), usageGate: createUsageGate(),
});

test('windows are classified by length, not slot', async () => {
  const out = await run({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 604800, reset_at: soon } } });
  assert.strictEqual(out.live, true);
  assert.strictEqual(out.fiveHour, null);
  assert.strictEqual(out.sevenDay.pct, 3);
});

test('spend-capped seats without windows report their monthly limit', async () => {
  const out = await run({ plan_type: 'business', rate_limit: null, spend_control: { individual_limit: { remaining_percent: 30, reset_at: soon } } });
  assert.strictEqual(out.monthly.pct, 70);
});

test('API-key logins and refused tokens yield no live reading', async () => {
  assert.strictEqual(await run({}, () => ({ auth_mode: 'apikey', tokens: { access_token: 't' } })), null);
  const usageGate = createUsageGate({ maxRefusals: 3 });
  let sent = 0;
  const request = async () => { sent += 1; return new Response('', { status: 401 }); };
  for (let i = 0; i < 5; i++) assert.strictEqual(await fetchCodexUsage({ readAuth, request, usageGate }), null);
  assert.strictEqual(sent, 3);
});

test('a rollout snapshot is marked offline and rolls over after its reset', () => {
  const out = codexUsageFromSnapshot({ ts: 5, rl: { primary: { used_percent: 80, window_minutes: 300, resets_at: 1000 } } });
  assert.strictEqual(out.live, false);
  assert.strictEqual(out.updatedAt, 5);
  assert.strictEqual(out.fiveHour.pct, 0);
  assert.strictEqual(codexUsageFromSnapshot(null), null);
});
