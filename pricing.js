'use strict';
// API list prices in USD per million tokens:
// [input, cache read, 5-minute cache write, 1-hour cache write, output].
// `long` replaces the whole request's rates once its prompt exceeds `over`.
const CLAUDE_PRICES = {
  'fable-5-2': { rates: [8, 0.2, 10, 16, 40] },
  'fable-5-1': { rates: [10, 0.25, 12.5, 20, 50] },
  'fable-5': { rates: [10, 1, 12.5, 20, 50] },
  'opus-5-6': { rates: [4, 0.2, 5, 8, 20] },
  'opus-5-5': { rates: [4, 0.2, 5, 8, 20] },
  'opus-5': { rates: [5, 0.5, 6.25, 10, 25] },
  'opus-4-8': { rates: [5, 0.5, 6.25, 10, 25] },
  'opus-4-7': { rates: [5, 0.5, 6.25, 10, 25] },
  'opus-4-6': { rates: [5, 0.5, 6.25, 10, 25] },
  'opus-4-5': { rates: [5, 0.5, 6.25, 10, 25] },
  'opus-4-1': { rates: [15, 1.5, 18.75, 30, 75] },
  'opus-4': { rates: [15, 1.5, 18.75, 30, 75] },
  'sonnet-5-6': { rates: [2, 0.1, 2.5, 4, 10] },
  'sonnet-5-5': { rates: [2, 0.1, 2.5, 4, 10] },
  'sonnet-5': { rates: [2, 0.2, 2.5, 4, 10] },
  'sonnet-4-6': { rates: [3, 0.3, 3.75, 6, 15] },
  'sonnet-4-5': { rates: [3, 0.3, 3.75, 6, 15], over: 200000, long: [6, 0.6, 7.5, 12, 22.5] },
  'sonnet-4': { rates: [3, 0.3, 3.75, 6, 15], over: 200000, long: [6, 0.6, 7.5, 12, 22.5] },
  'sonnet-3-7': { rates: [3, 0.3, 3.75, 6, 15] },
  'sonnet-3-5': { rates: [3, 0.3, 3.75, 6, 15] },
  'haiku-5-5': { rates: [0.1, 0.01, 0.125, 0.2, 0.5], over: 100000, long: [0.5, 0.05, 0.625, 1, 2.5] },
  'haiku-4-5': { rates: [1, 0.1, 1.25, 2, 5] },
  'haiku-3-5': { rates: [0.8, 0.08, 1, 1.6, 4] },
};

// [input, cached input, output]; long-context tiers start above 272K.
const CODEX_LONG_CONTEXT = 272000;
const CODEX_PRICES = {
  'gpt-5': [[1.25, 0.125, 10]],
  'gpt-5.1': [[1.25, 0.125, 10]],
  'gpt-5.1-codex-mini': [[0.25, 0.025, 2]],
  'gpt-5.2': [[1.75, 0.175, 14]],
  'gpt-5.2-pro': [[21, 21, 168]],
  'gpt-5.3': [[1.75, 0.175, 14]],
  'gpt-5.4': [[2.5, 0.25, 15], [5, 0.5, 22.5]],
  'gpt-5.4-mini': [[0.75, 0.075, 4.5]],
  'gpt-5.4-nano': [[0.2, 0.02, 1.25]],
  'gpt-5.4-pro': [[30, 30, 180], [60, 60, 270]],
  'gpt-5.5': [[5, 0.5, 30], [10, 1, 45]],
  'gpt-5.5-pro': [[30, 30, 180], [60, 60, 270]],
  'gpt-5.6': [[4, 0.4, 20], [8, 0.8, 30]],
  'gpt-5.6-sol': [[4, 0.4, 20], [8, 0.8, 30]],
  'gpt-5.6-terra': [[2, 0.2, 12], [4, 0.4, 18]],
  'gpt-5.6-luna': [[0.2, 0.02, 1.2], [0.4, 0.04, 1.8]],
  'gpt-6-astra': [[10, 1, 50], [20, 2, 75]],
  'gpt-6-sol': [[2, 0.2, 10], [4, 0.4, 15]],
  'gpt-6-luna': [[0.1, 0.01, 0.5], [0.2, 0.02, 0.75]],
  'gpt-6.1-sol': [[2, 0.1, 10], [4, 0.2, 15]],
  'gpt-6.1-terra': [[1, 0.05, 5], [2, 0.1, 7.5]],
  'gpt-6.2-astra': [[8, 0.4, 40], [16, 0.8, 60]],
  'gpt-6.2-sol': [[2, 0.1, 10], [4, 0.2, 15]],
  'gpt-6.3-astra': [[8, 0.4, 40], [16, 0.8, 60]],
};

// Gemini models without a published price are estimated at the Pro rate.
const GEMINI_PRO = { rates: [2, 0.2, 0, 0, 12] };
const GEMINI_FLASH = { rates: [0.5, 0.05, 0, 0, 3] };

function claudePrice(model) {
  const m = model.replace(/\./g, '-');
  const parts = /(fable|mythos|opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2})(?![0-9a-z]))?(?!\d)/.exec(m);
  const legacy = parts ? null : /(?:^|\D)(\d{1,2})(?:-(\d{1,2}))?-(opus|sonnet|haiku)/.exec(m);
  const [family, major, minor] = parts ? parts.slice(1) : legacy ? [legacy[3], legacy[1], legacy[2]] : [];
  if (!family) return null;
  const name = `${family === 'mythos' ? 'fable' : family}-${major}`;
  return CLAUDE_PRICES[minor && minor !== '0' ? `${name}-${minor}` : name] || null;
}

function codexPrice(model) {
  const base = model
    .replace(/\s*\([^()]*\)$/, '')
    .replace(/(?:-(?:minimal|low|medium|high|xhigh|auto|none))+$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const row = CODEX_PRICES[base] || CODEX_PRICES[base.replace(/-codex(?:-max|-spark)?(?=-|$)/, '')];
  if (!row) return null;
  const [rates, long] = row.map(([input, cached, output]) => [input, cached, 0, 0, output]);
  return { rates, over: CODEX_LONG_CONTEXT, long };
}

function priceFor(brand, model) {
  const m = String(model || '').trim().toLowerCase();
  if (brand === 'codex') return codexPrice(m);
  if (brand === 'antigravity' && !/claude|opus|sonnet|haiku|fable/.test(m)) {
    return m.includes('flash') ? GEMINI_FLASH : GEMINI_PRO;
  }
  return claudePrice(m);
}

// USD for one request as [input, cache read, cache write, output], or null when
// the model has no known price. `usage.inputTokens` excludes cached tokens;
// `usage.promptTokens` is the request's own prompt size where the counters can
// cover more than one request (Codex).
function turnCost(brand, model, usage) {
  const price = priceFor(brand, model);
  if (!price) return null;
  const write = usage.cacheCreationInputTokens || 0;
  const write1h = Math.min(usage.cacheCreation1hTokens || 0, write);
  const prompt = usage.promptTokens || (usage.inputTokens + usage.cachedInputTokens + write);
  const r = price.long && prompt > price.over ? price.long : price.rates;
  return [
    usage.inputTokens * r[0],
    usage.cachedInputTokens * r[1],
    ((write - write1h) * r[2]) + (write1h * r[3]),
    usage.outputTokens * r[4],
  ].map((v) => v / 1000000);
}

module.exports = { turnCost };
