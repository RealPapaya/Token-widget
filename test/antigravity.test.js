'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { agyUsageArgs, parseAgyUsage } = require('../antigravity');

const envelope = (buckets, extra) => JSON.stringify({
  conversation_id: '', status: 'SUCCESS', num_turns: 0,
  command: { name: 'usage', data: { groups: [{ name: 'G', buckets }] } }, ...extra,
});

test('only agy builds that answer for free are asked', () => {
  assert.deepStrictEqual(agyUsageArgs('1.6.2'), ['usage', '--output-format', 'json']);
  assert.strictEqual(agyUsageArgs('agy 1.5.21')[0], '-p');
  assert.strictEqual(agyUsageArgs('1.1.10'), null);
  assert.strictEqual(agyUsageArgs('garbage'), null);
});

test('untouched pools are kept, disabled and unknown ones are not', () => {
  const { groups } = parseAgyUsage(`log line\n${envelope([
    { id: '3p-5h', remaining_fraction: 1 },
    { id: 'gemini-5h', remaining_fraction: 0.25, reset_time: '2099-01-01T00:00:00Z' },
    { id: 'spent', reset_time: '2099-01-01T00:00:00Z' },
    { id: 'epoch', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z' },
    { id: 'off', remaining_fraction: 1, disabled: true },
    { id: 'mystery' },
  ])}\n`);
  assert.deepStrictEqual(groups.map((g) => [g.modelId, g.remainingFraction, g.resetTime]), [
    ['3p-5h', 1, null],
    ['gemini-5h', 0.25, '2099-01-01T00:00:00Z'],
    ['spent', 0, '2099-01-01T00:00:00Z'],
    ['epoch', 0.5, null],
  ]);
});

test('a reply that ran a model turn is flagged so it is never repeated', () => {
  assert.deepStrictEqual(parseAgyUsage(envelope([], { num_turns: 1 })), { billed: true, groups: null });
  assert.deepStrictEqual(parseAgyUsage('{"status":"ERROR","error":"x"}'), { billed: false, groups: null });
  assert.deepStrictEqual(parseAgyUsage(''), { billed: false, groups: null });
});
