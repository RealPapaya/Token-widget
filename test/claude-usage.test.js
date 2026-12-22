'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { keychainService, parseCredentials, parseKeychainText, normalizeClaudeUsage, fetchClaudeUsage } = require('../claude-usage');
const { createUsageGate } = require('../usage-gate');

const cred = (extra) => () => ({ token: 'tok', refreshable: true, subscriptionType: 'team', ...extra });
const reply = (status, body, headers) => async () => new Response(JSON.stringify(body), { status, headers });

test('per-model weekly limits become seven_day_* windows', () => {
  const out = normalizeClaudeUsage({
    seven_day: { utilization: 77, resets_at: 'R' },
    seven_day_opus: { utilization: 5, resets_at: 'O' },
    limits: [
      { kind: 'weekly_all', percent: 77, resets_at: 'R', scope: null },
      { kind: 'weekly_scoped', percent: 90, resets_at: 'R', scope_key: 'fable', scope: { model: { display_name: 'Fable' } } },
      { kind: 'weekly_scoped', percent: 40, resets_at: 'R', scope: { model: { display_name: 'Opus' } } },
      { kind: 'weekly_scoped', percent: 1, resets_at: 'R', scope: null },
    ],
  });
  assert.deepStrictEqual(out.seven_day_fable, { utilization: 90, resets_at: 'R' });
  assert.strictEqual(out.seven_day_opus.utilization, 5);
  assert.deepStrictEqual(Object.keys(out).filter((k) => k.startsWith('seven_day')).sort(),
    ['seven_day', 'seven_day_fable', 'seven_day_opus']);
});

test('an enabled spend cap becomes extra_usage in minor units', () => {
  const out = normalizeClaudeUsage({
    extra_usage: { is_enabled: false },
    spend: { enabled: true, used: { amount_minor: 5000, exponent: 2 }, limit: { amount_minor: 200000, exponent: 2 } },
  });
  assert.strictEqual(out.extra_usage.monthly_limit, 200000);
  assert.strictEqual(out.extra_usage.used_credits, 5000);
  assert.strictEqual(out.extra_usage.utilization, 2.5);
  const off = { extra_usage: { is_enabled: false }, spend: { enabled: false, limit: null } };
  assert.deepStrictEqual(normalizeClaudeUsage(off), off);
});

test('a 429 is reported with its retry time and is not sent again', async () => {
  const usageGate = createUsageGate();
  let sent = 0;
  const request = async () => { sent += 1; return new Response('{}', { status: 429, headers: { 'retry-after': '1800' } }); };
  const first = await fetchClaudeUsage({ readCred: cred(), request, usageGate });
  assert.strictEqual(first.error, 'http-429');
  assert.ok(first.retryAt > Date.now() + 29 * 60 * 1000);
  const second = await fetchClaudeUsage({ readCred: cred(), request, usageGate });
  assert.deepStrictEqual(second, first);
  assert.strictEqual(sent, 1);
});

test('refusals say what the user has to do', async () => {
  const run = (status, message, extra) => fetchClaudeUsage({
    readCred: cred(extra), request: reply(status, { error: { message } }), usageGate: createUsageGate(),
  });
  assert.strictEqual((await run(401, 'expired')).error, 'auth');
  assert.strictEqual((await run(401, 'expired', { refreshable: false })).error, 'relogin');
  assert.strictEqual((await run(401, 'OAuth token has been revoked')).error, 'relogin');
  assert.strictEqual((await run(403, 'missing scope user:profile')).error, 'scope');
  assert.strictEqual((await run(503, 'x')).error, 'http-503');
});

test('a firewall or region block is not mistaken for a dead login', async () => {
  const usageGate = createUsageGate();
  const pages = [new Response('<html>Blocked</html>', { status: 403 }), Response.json({ error: { message: 'Request not allowed' } }, { status: 403 })];
  for (const page of pages) {
    assert.strictEqual((await fetchClaudeUsage({ readCred: cred(), request: async () => page, usageGate })).error, 'http-403');
  }
  assert.strictEqual((await fetchClaudeUsage({ readCred: cred(), request: reply(200, {}), usageGate })).ok, true);
});

test('missing credentials and network failures do not throw', async () => {
  const usageGate = createUsageGate();
  assert.strictEqual((await fetchClaudeUsage({ readCred: () => { throw new Error('ENOENT'); }, usageGate })).error, 'no-credentials');
  assert.strictEqual((await fetchClaudeUsage({ readCred: cred(), request: async () => { throw new Error('x'); }, usageGate })).error, 'network');
});

test('macOS Keychain entries are named and decoded like Claude Code writes them', () => {
  assert.strictEqual(keychainService(''), 'Claude Code-credentials');
  assert.match(keychainService('/Users/x/.claude-work'), /^Claude Code-credentials-[0-9a-f]{8}$/);
  const json = '{"claudeAiOauth":{"accessToken":"t","refreshToken":"r","refreshTokenExpiresAt":1}}';
  assert.deepStrictEqual(parseKeychainText(Buffer.from(json).toString('hex')), JSON.parse(json));
  const cred = parseCredentials(parseKeychainText(`${json}\n`));
  assert.strictEqual(cred.token, 't');
  assert.strictEqual(cred.refreshable, false);
});
