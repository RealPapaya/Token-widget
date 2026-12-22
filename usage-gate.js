'use strict';
// Decides whether a usage endpoint may be asked again. A 429 pauses every
// request until Retry-After (or a growing floor) has passed; a refused token is
// not sent again until the CLI has replaced it or an hour has passed.
const crypto = require('crypto');

const RATE_LIMIT_FLOORS_MS = [5, 15, 30, 60].map((m) => m * 60 * 1000);
const REFUSAL_HOLD_MS = 60 * 60 * 1000;
const MAX_HOLD_MS = 24 * 60 * 60 * 1000;

function parseRetryAfterMs(value, now = Date.now()) {
  const text = String(value || '').trim();
  if (!text) return 0;
  const ms = /^[a-z]{3}/i.test(text) ? Date.parse(text) - now : Number(text) * 1000;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_HOLD_MS) : 0;
}

function createUsageGate({ maxRefusals = 1 } = {}) {
  let strikes = 0;
  let retryAt = 0;
  let refused = null; // { hash, count, error, until }
  const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

  function check(token, now = Date.now()) {
    if (retryAt > now) return { error: 'http-429', retryAt };
    if (refused && refused.until > now && refused.count >= maxRefusals && refused.hash === hashOf(token)) {
      return { error: refused.error };
    }
    return null;
  }

  function rateLimited(retryAfter, now = Date.now()) {
    const floor = RATE_LIMIT_FLOORS_MS[Math.min(strikes, RATE_LIMIT_FLOORS_MS.length - 1)];
    strikes += 1;
    retryAt = now + Math.max(parseRetryAfterMs(retryAfter, now), floor);
    return retryAt;
  }

  function refuse(token, error, now = Date.now()) {
    const hash = hashOf(token);
    const count = refused && refused.hash === hash ? refused.count + 1 : 1;
    refused = { hash, error, count, until: now + REFUSAL_HOLD_MS };
  }

  function ok() {
    strikes = 0;
    retryAt = 0;
    refused = null;
  }

  return { check, rateLimited, refuse, ok };
}

module.exports = { createUsageGate, parseRetryAfterMs };
