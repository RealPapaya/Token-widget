'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { turnCost } = require('../pricing');

const M = 1000000;
const use = (o) => ({ inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, cacheCreation1hTokens: 0, outputTokens: 0, ...o });
const total = (brand, model, o) => { const c = turnCost(brand, model, use(o)); return c && Number(c.reduce((a, b) => a + b, 0).toFixed(6)); };

test('Claude models use their own prices', () => {
  assert.strictEqual(total('claude', 'claude-fable-5-2', { outputTokens: M }), 40);
  assert.strictEqual(total('claude', 'claude-opus-5-5', { cachedInputTokens: M }), 0.2);
  assert.strictEqual(total('claude', 'claude-opus-4-1-20250805', { inputTokens: M }), 15);
  assert.strictEqual(total('claude', 'claude-3-5-sonnet-20241022', { inputTokens: M }), 3);
  assert.strictEqual(total('claude', 'claude-sonnet-4-20250514', { inputTokens: 1000 }), 0.003);
  assert.strictEqual(total('claude', 'claude-opus-5-5[1m]', { inputTokens: M }), 4);
});

test('one-hour cache writes cost more than five-minute ones', () => {
  assert.strictEqual(total('claude', 'claude-opus-5-6', { cacheCreationInputTokens: M, cacheCreation1hTokens: M / 2 }), 6.5);
});

test('the long-context rate covers the whole request', () => {
  assert.strictEqual(total('claude', 'claude-haiku-5-5', { inputTokens: 100000 }), 0.01);
  assert.strictEqual(total('claude', 'claude-haiku-5-5', { inputTokens: 1000, cachedInputTokens: 100000 }), 0.0055);
  assert.strictEqual(total('codex', 'gpt-5.5', { inputTokens: 300000 }), 3);
  assert.strictEqual(total('codex', 'gpt-5.5', { inputTokens: 300000, promptTokens: 150000 }), 1.5);
});

test('Codex names lose reasoning tiers, dates and codex variants', () => {
  assert.strictEqual(total('codex', 'gpt-5.6-terra-high', { inputTokens: 100000 }), 0.2);
  assert.strictEqual(total('codex', 'gpt-5.3-codex-spark', { inputTokens: 100000 }), 0.175);
  assert.strictEqual(total('codex', 'gpt-5.1-codex-mini', { inputTokens: 100000 }), 0.025);
  assert.strictEqual(total('codex', 'gpt-5.4-mini-2026-03-01', { inputTokens: 100000 }), 0.075);
});

test('unknown Claude and Codex models stay unpriced', () => {
  assert.strictEqual(turnCost('claude', 'claude-opus-9', use()), null);
  assert.strictEqual(turnCost('claude', 'unknown', use()), null);
  assert.strictEqual(turnCost('codex', 'gpt-9', use()), null);
  assert.strictEqual(total('antigravity', 'gemini-4-neon', { inputTokens: M }), 2);
  assert.strictEqual(total('antigravity', 'claude-opus-5-5', { inputTokens: M }), 4);
});
