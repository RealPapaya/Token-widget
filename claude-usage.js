'use strict';
// Claude plan usage from the OAuth login Claude Code keeps on this machine.
// The login is only ever read: Claude Code refreshes it, the widget does not.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { CLAUDE_HOME, readJsonFile } = require('./provider-paths');
const { createUsageGate } = require('./usage-gate');

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CRED_PATH = path.join(CLAUDE_HOME, '.credentials.json');
const gate = createUsageGate();

// macOS keeps the login in the Keychain instead of the credentials file.
function keychainService(configDir = process.env.CLAUDE_CONFIG_DIR) {
  if (!configDir) return 'Claude Code-credentials';
  const suffix = crypto.createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
}

function parseKeychainText(text) {
  const raw = text.trim();
  return JSON.parse(/^(?:[0-9a-f]{2})+$/i.test(raw) ? Buffer.from(raw, 'hex').toString('utf8') : raw);
}

function readKeychain() {
  return new Promise((resolve) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', keychainService(), '-w'], { timeout: 30000 }, (err, stdout) => {
      try { resolve(err ? null : parseKeychainText(stdout)); } catch { resolve(null); }
    });
  });
}

let plan = null;

async function readCredentials() {
  const cred = parseCredentials((process.platform === 'darwin' && await readKeychain()) || readJsonFile(CRED_PATH));
  plan = cred.subscriptionType ? { subscriptionType: cred.subscriptionType, rateLimitTier: cred.rateLimitTier } : null;
  return cred;
}

function hasClaudeLogin() {
  return fs.existsSync(CRED_PATH) || (process.platform === 'darwin' && fs.existsSync(CLAUDE_HOME));
}

function parseCredentials(raw) {
  const oauth = raw.claudeAiOauth || raw;
  return {
    token: oauth.accessToken || null,
    refreshable: Boolean(oauth.refreshToken) &&
      (typeof oauth.refreshTokenExpiresAt !== 'number' || oauth.refreshTokenExpiresAt > Date.now()),
    subscriptionType: oauth.subscriptionType || null,
    rateLimitTier: oauth.rateLimitTier || null,
  };
}

// Plan / seat info straight from the OAuth credentials, so the label is right
// even when the usage cache predates a plan change. Never includes the token.
async function readPlan() {
  try { await readCredentials(); } catch { plan = null; }
  return plan;
}

function moneyToMajor(money) {
  if (!money || typeof money.amount_minor !== 'number') return null;
  return money.amount_minor / 10 ** (typeof money.exponent === 'number' ? money.exponent : 2);
}

// Newer payloads report per-model weekly limits only inside `limits[]`, and
// spend caps inside `spend`. Both are copied to the older top-level shape that
// the gauges, tray summary and notifications already read.
function normalizeClaudeUsage(data) {
  const out = { ...data };
  for (const limit of Array.isArray(data.limits) ? data.limits : []) {
    if (!limit || limit.kind !== 'weekly_scoped' || typeof limit.percent !== 'number') continue;
    const model = limit.scope && limit.scope.model;
    const name = limit.scope_key || (model && model.display_name);
    const slug = String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
    if (!slug) continue;
    const key = `seven_day_${slug}`;
    if (out[key] && typeof out[key].utilization === 'number') continue;
    out[key] = { utilization: limit.percent, resets_at: limit.resets_at || null };
  }
  const spend = data.spend;
  const hasExtra = data.extra_usage && data.extra_usage.is_enabled && data.extra_usage.monthly_limit > 0;
  if (spend && spend.enabled && !hasExtra) {
    const limit = moneyToMajor(spend.limit) || moneyToMajor(spend.cap && spend.cap.money);
    const used = moneyToMajor(spend.used) || 0;
    if (limit > 0) {
      out.extra_usage = {
        is_enabled: true,
        monthly_limit: limit * 100,
        used_credits: used * 100,
        decimal_places: 2,
        utilization: (used / limit) * 100,
      };
    }
  }
  return out;
}

// null when the answer is not about the login: a proxy's block page, or a
// network the API does not serve.
function classifyRefusal(status, body, cred) {
  if (!body || !body.error) return null;
  const message = String(body.error.message || '');
  if (/revoked/i.test(message)) return 'relogin';
  if (status === 403) return message.includes('user:profile') ? 'scope' : null;
  return cred.refreshable ? 'auth' : 'relogin';
}

async function fetchClaudeUsage({ readCred = readCredentials, request = fetch, usageGate = gate } = {}) {
  let cred;
  try { cred = await readCred(); } catch { return { ok: false, error: 'no-credentials' }; }
  if (!cred.token) return { ok: false, error: cred.subscriptionType ? 'relogin' : 'no-credentials' };
  const held = usageGate.check(cred.token);
  if (held) return { ok: false, ...held };
  try {
    const res = await request(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${cred.token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 429) {
      return { ok: false, error: 'http-429', retryAt: usageGate.rateLimited(res.headers.get('retry-after')) };
    }
    if (res.status === 401 || res.status === 403) {
      const error = classifyRefusal(res.status, await res.json().catch(() => null), cred);
      if (error) usageGate.refuse(cred.token, error);
      return { ok: false, error: error || `http-${res.status}` };
    }
    if (!res.ok) return { ok: false, error: `http-${res.status}` };
    const data = normalizeClaudeUsage(await res.json());
    usageGate.ok();
    return { ok: true, data, fetchedAt: Date.now(), subscriptionType: cred.subscriptionType };
  } catch {
    return { ok: false, error: 'network' };
  }
}

module.exports = {
  hasClaudeLogin, keychainService, parseCredentials, parseKeychainText, readPlan, normalizeClaudeUsage, fetchClaudeUsage,
};
