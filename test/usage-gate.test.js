'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createUsageGate, parseRetryAfterMs } = require('../usage-gate');

const MIN = 60 * 1000;

test('a 429 pauses every token for Retry-After, or a floor that grows per strike', () => {
  const gate = createUsageGate();
  assert.strictEqual(gate.rateLimited('1200', 0), 20 * MIN);
  assert.deepStrictEqual(gate.check('other', 19 * MIN), { error: 'http-429', retryAt: 20 * MIN });
  assert.strictEqual(gate.check('other', 20 * MIN), null);
  assert.strictEqual(gate.rateLimited(null, 0), 15 * MIN);
  gate.ok();
  assert.strictEqual(gate.rateLimited(null, 0), 5 * MIN);
});

test('a refused token is held until it changes or an hour passes', () => {
  const gate = createUsageGate();
  gate.refuse('old', 'auth', 0);
  assert.deepStrictEqual(gate.check('old', 59 * MIN), { error: 'auth' });
  assert.strictEqual(gate.check('new', 59 * MIN), null);
  assert.strictEqual(gate.check('old', 60 * MIN), null);
});

test('maxRefusals tolerates isolated refusals', () => {
  const gate = createUsageGate({ maxRefusals: 3 });
  gate.refuse('t', 'auth');
  gate.refuse('t', 'auth');
  assert.strictEqual(gate.check('t'), null);
  gate.refuse('t', 'auth');
  assert.deepStrictEqual(gate.check('t'), { error: 'auth' });
});

test('Retry-After accepts seconds and dates, and caps absurd values', () => {
  assert.strictEqual(parseRetryAfterMs('90', 0), 90000);
  assert.strictEqual(parseRetryAfterMs(new Date(5000).toUTCString(), 0), 5000);
  assert.strictEqual(parseRetryAfterMs('99999999', 0), 24 * 60 * MIN);
  for (const bad of [null, '', 'soon', '-5']) assert.strictEqual(parseRetryAfterMs(bad, 0), 0);
});
