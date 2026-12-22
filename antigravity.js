'use strict';
// Antigravity (Google) quota from the agy CLI or the IDE Cockpit cache, plus the
// protobuf walker local-usage.js uses on Antigravity's summary files.

const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------- minimal protobuf walker ----------
// We have no .proto for Antigravity's messages, so decode structurally and
// address fields by their numeric path (e.g. '33.1.15.1'). Returns a flat list
// of { path, type, value } so callers can pick fields without a schema.

function protoVarint(buf, i) {
  let v = 0, shift = 1;
  for (;;) {
    if (i >= buf.length) throw new Error('truncated varint');
    const b = buf[i++];
    v += (b & 0x7f) * shift;
    if (!(b & 0x80)) return [v, i];
    shift *= 128;
    if (shift > Number.MAX_SAFE_INTEGER) throw new Error('varint too large');
  }
}

function isPrintable(buf) {
  for (const c of buf) {
    if (c < 32 && c !== 9 && c !== 10 && c !== 13) return false;
    if (c >= 127) return false;
  }
  return buf.length > 0;
}

function decodeProto(buf, prefix, depth) {
  prefix = prefix || '';
  depth = depth || 0;
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let tag;
    try { [tag, i] = protoVarint(buf, i); } catch { return out; }
    const field = tag >> 3, wire = tag & 7;
    const p = prefix ? `${prefix}.${field}` : String(field);
    try {
      if (wire === 0) {
        let v; [v, i] = protoVarint(buf, i);
        out.push({ path: p, type: 'varint', value: v });
      } else if (wire === 1) {
        out.push({ path: p, type: 'double', value: buf.readDoubleLE(i) }); i += 8;
      } else if (wire === 5) {
        out.push({ path: p, type: 'float', value: buf.readFloatLE(i) }); i += 4;
      } else if (wire === 2) {
        let len; [len, i] = protoVarint(buf, i);
        const sub = buf.subarray(i, i + len); i += len;
        // A length-delimited field is either a nested message or a string; try
        // nesting first and fall back to text when the bytes parse as ASCII.
        let nested = null;
        if (depth < 8 && sub.length > 1) {
          try {
            const t = decodeProto(sub, p, depth + 1);
            if (t.length) nested = t;
          } catch { nested = null; }
        }
        if (isPrintable(sub) && (!nested || sub.length < 60)) {
          out.push({ path: p, type: 'string', value: sub.toString('utf8') });
        } else if (nested) {
          out.push(...nested);
        } else {
          out.push({ path: p, type: 'bytes', value: sub });
        }
      } else {
        return out;   // groups (3/4) are not used by these messages
      }
    } catch {
      return out;
    }
  }
  return out;
}

// ---------- Antigravity Cockpit (IDE extension) cache ----------
// The IDE's state.vscdb only carries credit sentinels, not per-model quota, so
// the usable numbers come from the Cockpit extension's cache (written only
// while the IDE runs; the agy CLI never writes here). Both files there are
// plain JSON, no SQLite or protobuf needed:
//   quota_history/<hash>.json                 -> per-model % history + resetTime
//   quota_api_v1_plugin/authorized/<hash>.json -> per-model quotaInfo snapshot
const AG_COCKPIT_CACHE = path.join(os.homedir(), '.antigravity_cockpit', 'cache');

// Newest (by mtime) *.json in `dir`, parsed. Null when absent or unreadable.
function readNewestJson(dir) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return null; }
  let best = null;
  for (const n of names) {
    const full = path.join(dir, n);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isFile()) continue;
    if (!best || st.mtimeMs > best.mtimeMs) best = { full, mtimeMs: st.mtimeMs };
  }
  if (!best) return null;
  try { return JSON.parse(fs.readFileSync(best.full, 'utf8')); } catch { return null; }
}

const AG_MODEL_LABELS = {
  'claude-4-5': 'Claude',
  'g3-pro': 'Gemini Pro',
  'g3-flash': 'Gemini Flash',
  'g3-image': 'Gemini Image',
};

// A quota window whose resetTime has already passed has rolled over: the cache
// still holds the pre-reset percentage because nothing rewrote it, so report a
// fresh window instead of a stale bar.
function normalizeWindow(pct, resetMs) {
  if (resetMs && resetMs <= Date.now()) return { pct: 0, resetsAt: null };
  return { pct, resetsAt: resetMs ? new Date(resetMs).toISOString() : null };
}

// Latest point per model out of quota_history. `remainingPercentage` counts
// down, so used% is its complement.
function modelsFromHistory(hist) {
  const models = hist && hist.models;
  if (!models || typeof models !== 'object') return [];
  const out = [];
  for (const [id, m] of Object.entries(models)) {
    const points = (m && Array.isArray(m.points)) ? m.points : [];
    let latest = null;
    for (const p of points) {
      if (!p || typeof p.remainingPercentage !== 'number') continue;
      if (!latest || (p.timestamp || 0) > (latest.timestamp || 0)) latest = p;
    }
    if (!latest) continue;
    const w = normalizeWindow(
      Math.max(0, Math.min(100, 100 - latest.remainingPercentage)),
      latest.resetTime || null
    );
    out.push({ id, label: (m && m.label) || AG_MODEL_LABELS[id] || id, ...w });
  }
  return out;
}

// Fallback source: payload.models.<id>.quotaInfo = { remainingFraction, resetTime }.
// Only the ids we have labels for are surfaced; the payload lists dozens of
// internal models that would swamp the gauge list.
function modelsFromAuthorized(auth) {
  const models = auth && auth.payload && auth.payload.models;
  if (!models || typeof models !== 'object') return [];
  const out = [];
  for (const [id, m] of Object.entries(models)) {
    const q = m && m.quotaInfo;
    if (!q || typeof q.remainingFraction !== 'number') continue;
    const label = AG_MODEL_LABELS[id];
    if (!label) continue;
    const resetMs = q.resetTime ? Date.parse(q.resetTime) : null;
    out.push({
      id,
      label,
      ...normalizeWindow(Math.max(0, Math.min(100, (1 - q.remainingFraction) * 100)),
        Number.isFinite(resetMs) ? resetMs : null),
    });
  }
  return out;
}

const AG_MODEL_ORDER = [
  'claude-5h', 'claude-weekly', 'gemini-5h', 'gemini-weekly', 'argon-5h', 'argon-weekly',
  'claude', 'gemini-pro', 'gemini-flash', 'gemini-image',
  'claude-4-5', 'g3-pro', 'g3-flash', 'g3-image',
];

// ---------- agy CLI live quota ----------
// The cockpit cache above is written by the IDE's Cockpit extension, not by
// the agy CLI, so it goes stale for CLI-only users. agy keeps quota in
// memory and its local server needs a CSRF token only its own children get
// (hooks don't), so refresh first via `agy usage --output-format json`
// (which also includes plan-split groups such as Gemini 4 Argon and refreshes
// expired OAuth tokens), falling back to Google's quota endpoint directly with
// agy's read-only keyring token when the CLI binary is unavailable.
const AG_AGY_SNAPSHOT = path.join(os.homedir(), '.usage-widget', 'agy-quota.json');
const AGY_KEYRING_TARGET = 'gemini:antigravity';
const AGY_QUOTA_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
// The endpoint answers 403 to requests that don't identify as Antigravity.
const AGY_USER_AGENT = 'antigravity/99.0.0 windows/amd64';

const AGY_BUCKET_LABELS = {
  '3p-5h':                   { id: 'claude-5h',     label: 'Claude 5 小時' },
  '3p-weekly':               { id: 'claude-weekly', label: 'Claude 7 天' },
  'gemini-5h':               { id: 'gemini-5h',     label: 'Gemini 5 小時' },
  'gemini-weekly':           { id: 'gemini-weekly', label: 'Gemini 7 天' },
  'gemini-argon-wtu-5h':     { id: 'argon-5h',      label: 'Argon 5 小時' },
  'gemini-argon-wtu-weekly': { id: 'argon-weekly',  label: 'Argon 7 天' },
};

function mapAgyBucket(m) {
  if (Object.hasOwn(AGY_BUCKET_LABELS, m.modelId)) return AGY_BUCKET_LABELS[m.modelId];
  if (/argon/i.test(m.modelId)) {
    if (/5h/i.test(m.modelId)) return { id: 'argon-5h', label: 'Argon 5 小時' };
    if (/weekly/i.test(m.modelId)) return { id: 'argon-weekly', label: 'Argon 7 天' };
  }
  return { id: m.modelId, label: m.label || m.modelId };
}

function modelsFromAgySnapshot(snap) {
  if (!snap || !Array.isArray(snap.models)) return [];
  const out = [];
  for (const m of snap.models) {
    if (!m || typeof m.remainingFraction !== 'number') continue;
    const mapped = mapAgyBucket(m);
    const resetMs = m.resetTime ? Date.parse(m.resetTime) : null;
    out.push({
      id: mapped.id,
      label: mapped.label,
      ...normalizeWindow(Math.max(0, Math.min(100, (1 - m.remainingFraction) * 100)),
        Number.isFinite(resetMs) ? resetMs : null),
    });
  }
  return out;
}

function readAgySnapshot(file = AG_AGY_SNAPSHOT) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Read agy's access token out of Windows Credential Manager. Node has no
// CredRead binding and the widget ships without native modules, so a short
// PowerShell P/Invoke does it; it prints only the access token and expiry.
const CRED_READ_PS = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class AgyCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct C { public int F; public int T; public string N; public string Cm; public long W;
    public int Sz; public IntPtr B; public int P; public int Ac; public IntPtr A; public string Al; public string U; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredRead(string t, int ty, int f, out IntPtr c);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr c);
  public static byte[] Read(string t) {
    IntPtr p; if (!CredRead(t, 1, 0, out p)) return null;
    try { var c = (C)Marshal.PtrToStructure(p, typeof(C)); var b = new byte[c.Sz];
      Marshal.Copy(c.B, b, 0, b.Length); return b; } finally { CredFree(p); }
  }
}
"@
$b = [AgyCred]::Read('${AGY_KEYRING_TARGET}')
if (-not $b) { exit 2 }
$j = [Text.Encoding]::UTF8.GetString($b) | ConvertFrom-Json
[Console]::Out.Write((@{ accessToken = $j.token.access_token; expiry = $j.token.expiry } | ConvertTo-Json -Compress))
`;

function readAgyToken() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const { execFile } = require('child_process');
  const encoded = Buffer.from(CRED_READ_PS, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 20000 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const t = JSON.parse(stdout);
          const expiresAt = Date.parse(t.expiry);
          resolve(t.accessToken ? { accessToken: t.accessToken, expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0 } : null);
        } catch { resolve(null); }
      });
  });
}

function postJson(url, token, body) {
  const https = require('https');
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = https.request(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'User-Agent': AGY_USER_AGENT,
      },
      timeout: 15000,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ status: 0, json: null }));
    req.end(data);
  });
}

// Cached in memory so PowerShell runs about once per agy token refresh
// (hourly), not on every poll.
const TOKEN_SKEW_MS = 60 * 1000;
const TOKEN_RETRY_MS = 10 * 60 * 1000;

// After a read without a usable token, or a refused one, the keyring is left
// alone for TOKEN_RETRY_MS unless the user refreshes by hand.
function createTokenSource(read) {
  let token = null;
  let retryAt = 0;
  const usable = (now) => token && token.expiresAt - TOKEN_SKEW_MS >= now;
  return {
    async get(now = Date.now()) {
      if (usable(now)) return token;
      if (now < retryAt) return null;
      token = await read();
      if (usable(now)) return token;
      retryAt = now + TOKEN_RETRY_MS;
      return null;
    },
    refused(now = Date.now()) { token = null; retryAt = now + TOKEN_RETRY_MS; },
    retryNow() { retryAt = 0; },
  };
}
const tokenSource = createTokenSource(readAgyToken);

function resolveAgyBinary() {
  if (process.platform === 'win32') {
    const local = path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'agy', 'bin', 'agy.exe'
    );
    try { if (fs.statSync(local).isFile()) return local; } catch {}
  } else {
    // Apps started from the Finder do not get the shell's PATH.
    const dirs = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
    const found = dirs.map((d) => path.join(d, 'agy')).find((p) => fs.existsSync(p));
    if (found) return found;
  }
  return 'agy';
}

function normalizeQuotaGroups(groups) {
  if (!Array.isArray(groups)) return [];
  const out = [];
  for (const g of groups) {
    for (const b of (g && Array.isArray(g.buckets) ? g.buckets : [])) {
      const id = b && (b.bucketId || b.id);
      if (!id || b.disabled === true) continue;
      const resetRaw = b.resetTime || b.reset_time;
      const resetTime = Date.parse(resetRaw) > 0 ? resetRaw : null;
      // Protobuf JSON omits remainingFraction / remaining_fraction when it equals 0 (100% used).
      const remRaw = typeof b.remainingFraction === 'number'
        ? b.remainingFraction
        : b.remaining_fraction;
      // An untouched pool has no reset time yet; without a number either, nothing is known.
      if (typeof remRaw !== 'number' && !resetTime) continue;
      const rem = typeof remRaw === 'number' ? remRaw : 0;
      out.push({
        modelId: id,
        label: b.displayName || b.name || id,
        remainingFraction: rem,
        resetTime,
      });
    }
  }
  return out;
}

// `agy usage` never signs in interactively. Before it existed, `-p /usage` was
// the free equivalent, and before 1.1.11 that text was sent to a model as a
// billed prompt, so older builds are not asked at all.
function agyUsageArgs(version) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version || '');
  if (!m) return null;
  const v = (Number(m[1]) * 1e6) + (Number(m[2]) * 1e3) + Number(m[3]);
  if (v >= 1005022) return ['usage', '--output-format', 'json'];
  if (v >= 1001011) return ['-p', '/usage', '--output-format', 'json', '--log-file', os.devNull];
  return null;
}

// Quota groups from agy's stdout, which may carry log lines around the JSON.
function parseAgyUsage(stdout) {
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let out;
    try { out = JSON.parse(line); } catch { continue; }
    if (out.num_turns > 0 || out.conversation_id) return { billed: true, groups: null };
    const command = out.command;
    if (out.status !== 'SUCCESS' || !command || command.name !== 'usage') continue;
    const groups = normalizeQuotaGroups(command.data && command.data.groups);
    return { billed: false, groups: groups.length ? groups : null };
  }
  return { billed: false, groups: null };
}

function runAgy(bin, args, timeout) {
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        windowsHide: true,
        timeout,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      },
      (err, stdout) => resolve({ err, stdout: String(stdout || '') })
    );
  });
}

const AGY_VERSION_TTL_MS = 60 * 60 * 1000;
let agyVersion = null; // { args, checkedAt }
let agyRanModelTurn = false;

async function fetchQuotaViaAgyCli() {
  if (agyRanModelTurn) return { unavailable: true, groups: null };
  const bin = resolveAgyBinary();
  if (!agyVersion || Date.now() - agyVersion.checkedAt > AGY_VERSION_TTL_MS) {
    const { err, stdout } = await runAgy(bin, ['--version'], 10000);
    if (err) return { unavailable: err.code === 'ENOENT', groups: null };
    agyVersion = { args: agyUsageArgs(stdout), checkedAt: Date.now() };
  }
  if (!agyVersion.args) return { unavailable: true, groups: null };
  const { stdout } = await runAgy(bin, agyVersion.args, 30000);
  const { billed, groups } = parseAgyUsage(stdout);
  agyRanModelTurn = billed;
  return { unavailable: billed, groups };
}

// Fetch live agy quota and rewrite the snapshot. Resolves true when a fresh
// snapshot was written; every failure leaves the previous snapshot in place.
async function refreshAgyQuota(snapshotFile = AG_AGY_SNAPSHOT) {
  const cli = await fetchQuotaViaAgyCli();
  let trimmed = cli.groups;

  if (!trimmed) {
    if (!cli.unavailable) return false;
    const agyToken = await tokenSource.get();
    if (!agyToken) return false;

    const res = await postJson(AGY_QUOTA_URL, agyToken.accessToken, {});
    if (res.status === 401) { tokenSource.refused(); return false; }
    const groups = res.json && res.json.groups;
    if (res.status !== 200 || !Array.isArray(groups)) return false;

    trimmed = normalizeQuotaGroups(groups);
  }
  if (!trimmed.length) return false;

  const snap = { updatedAt: Date.now(), email: null, models: trimmed };
  try {
    fs.mkdirSync(path.dirname(snapshotFile), { recursive: true });
    const tmp = `${snapshotFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snap, null, 2));
    fs.renameSync(tmp, snapshotFile);   // atomic swap: readers never see half a file
  } catch { return false; }
  return true;
}

// Read cached quota from whichever source is newer: the agy live snapshot or
// the IDE Cockpit cache. Returns { models, updatedAt, email, source } or null.
// `models` is [{ id, label, pct, resetsAt }] ordered for display.
function readCliUsage(cacheDir = AG_COCKPIT_CACHE, snapshotFile = AG_AGY_SNAPSHOT) {
  const candidates = [];

  const snap = readAgySnapshot(snapshotFile);
  const agyModels = modelsFromAgySnapshot(snap);
  if (agyModels.length) {
    candidates.push({ models: agyModels, updatedAt: snap.updatedAt || null, email: snap.email || null, source: 'agy' });
  }

  const hist = readNewestJson(path.join(cacheDir, 'quota_history'));
  const auth = readNewestJson(path.join(cacheDir, 'quota_api_v1_plugin', 'authorized'));
  let models = modelsFromHistory(hist);
  if (!models.length) models = modelsFromAuthorized(auth);
  if (models.length) {
    candidates.push({
      models,
      updatedAt: Math.max((hist && hist.updatedAt) || 0, (auth && auth.updatedAt) || 0) || null,
      email: (hist && hist.email) || (auth && auth.email) || null,
      source: 'cockpit',
    });
  }

  if (!candidates.length) return null;
  const best = candidates.reduce((a, b) => ((b.updatedAt || 0) > (a.updatedAt || 0) ? b : a));
  best.models.sort((a, b) => {
    const ia = AG_MODEL_ORDER.indexOf(a.id), ib = AG_MODEL_ORDER.indexOf(b.id);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return best;
}

// True when the agy hook or the IDE Cockpit has written a quota cache here.
function hasAntigravityCli(cacheDir = AG_COCKPIT_CACHE, snapshotFile = AG_AGY_SNAPSHOT) {
  try { if (fs.statSync(snapshotFile).isFile()) return true; } catch {}
  for (const sub of [['quota_history'], ['quota_api_v1_plugin', 'authorized']]) {
    try {
      if (fs.readdirSync(path.join(cacheDir, ...sub)).some((n) => n.endsWith('.json'))) return true;
    } catch {}
  }
  return false;
}

module.exports = {
  readCliUsage,
  refreshAgyQuota,
  hasAntigravityCli,
  agyUsageArgs,
  parseAgyUsage,
  createTokenSource,
  retryAgyToken: tokenSource.retryNow,
  decodeProto,
};
