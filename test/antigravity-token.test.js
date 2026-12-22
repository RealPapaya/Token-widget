'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createTokenSource } = require('../antigravity');

const MIN = 60 * 1000;

function source(tokens) {
  const calls = { count: 0 };
  return { calls, tokens: createTokenSource(async () => { calls.count += 1; return tokens(); }) };
}

test('a missing or expired keyring token is not read again on every poll', async () => {
  for (const token of [null, { accessToken: 'old', expiresAt: 0 }]) {
    const s = source(() => token);
    assert.strictEqual(await s.tokens.get(5 * MIN), null);
    assert.strictEqual(await s.tokens.get(8 * MIN), null);
    assert.strictEqual(s.calls.count, 1);
    await s.tokens.get(16 * MIN);
    assert.strictEqual(s.calls.count, 2);
  }
});

test('a manual refresh reads the keyring at once', async () => {
  let token = null;
  const s = source(() => token);
  await s.tokens.get(0);
  token = { accessToken: 'new', expiresAt: 60 * MIN };
  assert.strictEqual(await s.tokens.get(MIN), null);
  s.tokens.retryNow();
  assert.strictEqual(await s.tokens.get(MIN), token);
});

test('a valid token is reused, and a refused one is held back', async () => {
  const s = source(() => ({ accessToken: 'a', expiresAt: 60 * MIN }));
  await s.tokens.get(0);
  await s.tokens.get(3 * MIN);
  assert.strictEqual(s.calls.count, 1);
  s.tokens.refused(4 * MIN);
  assert.strictEqual(await s.tokens.get(5 * MIN), null);
  assert.ok(await s.tokens.get(15 * MIN));
  assert.strictEqual(s.calls.count, 2);
});
