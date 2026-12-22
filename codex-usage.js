'use strict';
// Codex plan usage: live from ChatGPT with the login Codex keeps on this
// machine, falling back to the rate-limit snapshot in the newest rollout file.
const path = require('path');
const { CODEX_HOME, readJsonFile } = require('./provider-paths');
const { createUsageGate } = require('./usage-gate');

const CODEX_AUTH_PATH = path.join(CODEX_HOME, 'auth.json');
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const gate = createUsageGate({ maxRefusals: 3 });

function codexUsageFromRateLimits(rl, updatedAt, live) {
  const nowSec = Date.now() / 1000;
  // A snapshot is only rewritten when Codex is actually used, so after a window
  // rolls over the newest snapshot still shows the pre-reset percentage. If its
  // resets_at is already in the past, the window has reset: usage is 0 now and
  // the next reset is one window length later. Advance until it's in the future
  // so a manual refresh reflects the reset even without new Codex activity.
  const mk = (w) => {
    if (!w || typeof w.used_percent !== 'number') return null;
    let pct = w.used_percent;
    let resetsSec = w.resets_at || null;
    if (resetsSec && resetsSec <= nowSec) {
      pct = 0;
      if (w.window_minutes > 0) {
        const span = w.window_minutes * 60;
        while (resetsSec <= nowSec) resetsSec += span;
      } else {
        resetsSec = null;
      }
    }
    return { pct, resetsAt: resetsSec ? new Date(resetsSec * 1000).toISOString() : null };
  };
  // Codex reports windows in `primary`/`secondary`, but which is which is not
  // fixed: as of 2026-07 Codex temporarily dropped the 5h window, leaving only
  // the weekly window (window_minutes 10080) in `primary`. Classify by window
  // length instead of slot position so a lone weekly window is never mislabeled
  // as the 5-hour gauge. window_minutes ≈ 300 → 5h; ≈ 10080 → weekly.
  let five = null;
  let week = null;
  for (const w of [rl.primary, rl.secondary]) {
    if (!w || typeof w.used_percent !== 'number') continue;
    const g = mk(w);
    if (!g) continue;
    const wm = w.window_minutes || 0;
    if (wm > 0 && wm <= 1440) { if (!five) five = g; } // ≤ 1 day → short (5h) window
    else if (!week) week = g;                          // weekly (or unknown long window)
  }
  const month = five || week ? null : mk(rl.monthly);
  if (!five && !week && !month) return null;
  return {
    live,
    fiveHour: five,
    sevenDay: week,
    monthly: month,
    planType: rl.plan_type || null,
    updatedAt: updatedAt || null,
  };
}

function codexUsageFromSnapshot(snap) {
  return snap ? codexUsageFromRateLimits(snap.rl, snap.ts, false) : null;
}

function mapWindow(w) {
  return w && {
    used_percent: w.used_percent,
    window_minutes: w.limit_window_seconds / 60,
    resets_at: w.reset_at || (w.reset_after_seconds
      ? Math.floor(Date.now() / 1000) + w.reset_after_seconds
      : null),
  };
}

function mapMonthlyLimit(limit) {
  if (!limit || typeof limit.remaining_percent !== 'number') return null;
  return { used_percent: 100 - limit.remaining_percent, resets_at: limit.reset_at || null };
}

// Live usage, or null when it cannot be read right now.
async function fetchCodexUsage({ readAuth = () => readJsonFile(CODEX_AUTH_PATH), request = fetch, usageGate = gate } = {}) {
  let auth;
  try { auth = readAuth(); } catch { return null; }
  const token = auth && auth.tokens && auth.tokens.access_token;
  if (!token || (auth.auth_mode && auth.auth_mode !== 'chatgpt')) return null;
  if (usageGate.check(token)) return null;
  const headers = { Authorization: `Bearer ${token}` };
  if (auth.tokens.account_id) headers['ChatGPT-Account-Id'] = auth.tokens.account_id;
  try {
    const res = await request(CODEX_USAGE_URL, { headers, signal: AbortSignal.timeout(20000) });
    if (res.status === 429) usageGate.rateLimited(res.headers.get('retry-after'));
    if (res.status === 401) usageGate.refuse(token, 'auth');
    if (!res.ok) return null;
    const data = await res.json();
    usageGate.ok();
    const rateLimit = (data && data.rate_limit) || {};
    return codexUsageFromRateLimits({
      primary: mapWindow(rateLimit.primary_window),
      secondary: mapWindow(rateLimit.secondary_window),
      monthly: mapMonthlyLimit(data && data.spend_control && data.spend_control.individual_limit),
      plan_type: (data && data.plan_type) || null,
    }, Date.now(), true);
  } catch {
    return null;
  }
}

module.exports = { fetchCodexUsage, codexUsageFromSnapshot };
