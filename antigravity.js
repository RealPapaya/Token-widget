'use strict';

// ---------- Antigravity (Google) usage ----------
// Antigravity is a VS Code fork, so its synced account state lives in the
// standard globalStorage key/value DB (%APPDATA%/Antigravity/User/
// globalStorage/state.vscdb) under `antigravityUnifiedStateSync.*` keys. The
// values are base64-encoded protobuf, so reading usage means two decoders:
// a read-only SQLite b-tree walk and a protobuf field walk.
//
// Both are hand-rolled on purpose. The widget ships as a portable exe with no
// native modules, and Electron 33's Node 20 has no built-in sqlite, so pulling
// in better-sqlite3 would mean an electron-rebuild step and a per-arch binary
// for one small read. The DB is only ever opened read-only; we never write.

const fs = require('fs');
const os = require('os');
const path = require('path');

const AG_STATE_DB = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'Antigravity', 'User', 'globalStorage', 'state.vscdb'
);

// ---------- minimal read-only SQLite reader ----------
// Supports exactly what state.vscdb needs: table b-trees, overflow chains, and
// the serial types VS Code stores (NULL / int / float / text / blob). Index
// b-trees are skipped; we only ever scan a table by its root page.

// SQLite varint: up to 9 bytes, 7 bits each, big-endian. Returns [value, size].
function readVarint(buf, off) {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    const b = buf[off + i];
    if (b === undefined) return [v, i];
    if (i === 8) break;
    v = v * 128 + (b & 0x7f);
    if (!(b & 0x80)) return [v, i + 1];
  }
  // 9th byte contributes all 8 bits. Values this large never appear in the
  // fields we read (record sizes, serial types), so precision loss is moot.
  return [v * 256 + buf[off + 8], 9];
}

// Byte length of a record column given its serial type.
function serialSize(t) {
  if (t < 5) return [0, 1, 2, 3, 4][t];
  if (t === 5) return 6;
  if (t === 6 || t === 7) return 8;
  if (t === 8 || t === 9) return 0;
  return (t - 12) >> 1;   // 12+ = blob (even) / text (odd)
}

function decodeColumn(buf, off, t) {
  if (t === 0) return null;
  if (t === 8) return 0;
  if (t === 9) return 1;
  if (t === 7) return buf.readDoubleBE(off);
  if (t <= 6) {
    const n = serialSize(t);
    let v = buf[off] & 0x80 ? -1 : 0;      // sign-extend: these ints are signed
    for (let i = 0; i < n; i++) v = v * 256 + buf[off + i];
    return v;
  }
  const n = serialSize(t);
  const raw = buf.subarray(off, off + n);
  return t & 1 ? raw.toString('utf8') : Buffer.from(raw);
}

// Reassemble a cell payload, following the overflow page chain if the record
// is larger than fits on one page.
function readPayload(db, pageSize, off, payloadSize) {
  const usable = pageSize;               // reserved-space byte is 0 in this DB
  const maxLocal = usable - 35;
  if (payloadSize <= maxLocal) return db.subarray(off, off + payloadSize);

  const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
  const k = minLocal + ((payloadSize - minLocal) % (usable - 4));
  const local = k <= maxLocal ? k : minLocal;

  const parts = [db.subarray(off, off + local)];
  let next = db.readUInt32BE(off + local);
  let left = payloadSize - local;
  while (next > 0 && left > 0) {
    const p = (next - 1) * pageSize;
    if (p + pageSize > db.length) break;
    const chunk = Math.min(left, usable - 4);
    parts.push(db.subarray(p + 4, p + 4 + chunk));
    left -= chunk;
    next = db.readUInt32BE(p);
  }
  return Buffer.concat(parts);
}

// Walk a table b-tree from `pageNum`, calling cb(columns) for each row.
function walkTable(db, pageSize, pageNum, cb, seen) {
  seen = seen || new Set();
  if (seen.has(pageNum) || pageNum < 1) return;   // guard against cycles
  seen.add(pageNum);

  const base = (pageNum - 1) * pageSize;
  if (base + pageSize > db.length) return;
  const hdr = base + (pageNum === 1 ? 100 : 0);
  const type = db[hdr];
  if (type !== 0x0d && type !== 0x05) return;     // table leaf / table interior

  const cellCount = db.readUInt16BE(hdr + 3);
  const ptrArray = hdr + (type === 0x05 ? 12 : 8);

  for (let i = 0; i < cellCount; i++) {
    const cellOff = base + db.readUInt16BE(ptrArray + i * 2);
    if (type === 0x05) {
      walkTable(db, pageSize, db.readUInt32BE(cellOff), cb, seen);
      continue;
    }
    let o = cellOff;
    const [payloadSize, n1] = readVarint(db, o); o += n1;
    const [, n2] = readVarint(db, o); o += n2;          // rowid, unused
    const rec = readPayload(db, pageSize, o, payloadSize);

    const [hdrSize, n3] = readVarint(rec, 0);
    const types = [];
    let h = n3;
    while (h < hdrSize) {
      const [t, n] = readVarint(rec, h);
      types.push(t); h += n;
    }
    let body = hdrSize;
    const cols = types.map((t) => {
      const v = decodeColumn(rec, body, t);
      body += serialSize(t);
      return v;
    });
    cb(cols);
  }

  if (type === 0x05) walkTable(db, pageSize, db.readUInt32BE(hdr + 8), cb, seen);
}

// Read `tableName` out of a SQLite file. Returns an array of column arrays.
function readSqliteTable(dbPath, tableName) {
  const db = fs.readFileSync(dbPath);
  if (db.length < 100 || db.toString('latin1', 0, 15) !== 'SQLite format 3') return [];
  let pageSize = db.readUInt16BE(16);
  if (pageSize === 1) pageSize = 65536;

  let root = 0;
  // sqlite_master always lives on page 1: (type, name, tbl_name, rootpage, sql)
  walkTable(db, pageSize, 1, (c) => {
    if (c[0] === 'table' && c[1] === tableName) root = c[3];
  });
  if (!root) return [];

  const rows = [];
  walkTable(db, pageSize, root, (c) => rows.push(c));
  return rows;
}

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

// ---------- Antigravity state access ----------

// Read the named `antigravityUnifiedStateSync.*` keys out of the state DB.
// Values are stored base64-encoded; returns a { key: Buffer } map of the
// decoded protobuf bytes, skipping keys that are absent or empty.
function readStateBlobs(keys, dbPath = AG_STATE_DB) {
  const want = new Set(keys);
  const out = {};
  let rows;
  try {
    rows = readSqliteTable(dbPath, 'ItemTable');
  } catch {
    return out;
  }
  for (const [key, value] of rows) {
    if (!want.has(key) || value == null || value === '') continue;
    const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
    try {
      const buf = Buffer.from(text, 'base64');
      if (buf.length) out[key] = buf;
    } catch {}
  }
  return out;
}

// Several sync keys wrap their real payload: { 1: <sentinel name>, 2: <base64> }.
// Unwrap to the inner message when that shape is present.
function unwrapSentinel(buf) {
  const fields = decodeProto(buf);
  const inner = fields.filter((f) => f.type === 'string' && f.value.length > 200);
  if (!inner.length) return buf;
  const decoded = Buffer.from(inner[inner.length - 1].value, 'base64');
  return decoded.length ? decoded : buf;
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
let agyToken = null;
const TOKEN_SKEW_MS = 60 * 1000;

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
    if (!agyToken || agyToken.expiresAt - TOKEN_SKEW_MS < Date.now()) {
      agyToken = await readAgyToken();
    }
    if (!agyToken || agyToken.expiresAt - TOKEN_SKEW_MS < Date.now()) return false;   // agy not refreshing it

    const res = await postJson(AGY_QUOTA_URL, agyToken.accessToken, {});
    if (res.status === 401) { agyToken = null; return false; }   // re-read the keyring next poll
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

// True when Antigravity is installed with a readable profile on this machine.
function hasAntigravityState(dbPath = AG_STATE_DB) {
  try { return fs.statSync(dbPath).isFile(); } catch { return false; }
}

module.exports = {
  AG_STATE_DB,
  AG_COCKPIT_CACHE,
  AG_AGY_SNAPSHOT,
  readCliUsage,
  refreshAgyQuota,
  hasAntigravityCli,
  agyUsageArgs,
  parseAgyUsage,
  readSqliteTable,
  decodeProto,
  readStateBlobs,
  unwrapSentinel,
  hasAntigravityState,
};
