'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUsageHistory } = require('../usage-history');

const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-01-01T00:00:00Z');
const at = (h) => START + (h * HOUR);
const fiveHour = (pct, resetHour) => ({ five_hour: { utilization: pct, resets_at: new Date(at(resetHour)).toISOString() } });

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'usage-history.json');
}

test('a finished window keeps its last reading and survives a restart', (t) => {
  const file = tempFile(t);
  const history = createUsageHistory(file);
  history.record(fiveHour(10, 5), at(1));
  history.record(fiveHour(40, 5), at(4));
  assert.deepStrictEqual(history.get().five_hour, []);
  history.record(fiveHour(3, 10), at(6));
  const expected = [{ pct: 40, endedAt: new Date(at(5)).toISOString() }];
  assert.deepStrictEqual(history.get().five_hour, expected);
  assert.deepStrictEqual(createUsageHistory(file).get().five_hour, expected);
});

test('only the newest four 5-hour windows are kept', (t) => {
  const history = createUsageHistory(tempFile(t));
  for (let i = 0; i < 7; i++) history.record(fiveHour(i, (i + 1) * 5), at((i * 5) + 1));
  assert.deepStrictEqual(history.get().five_hour.map((w) => w.pct), [5, 4, 3, 2]);
});

test('an unreadable history file starts empty', (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, '{broken');
  assert.deepStrictEqual(createUsageHistory(file).get(), { five_hour: [], seven_day: [] });
});
