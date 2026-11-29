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

// ---------- Antigravity CLI (agy / cockpit) usage ----------
// The IDE's state.vscdb only carries credit sentinels, not per-model quota, so
// the usable numbers come from the CLI's cockpit cache. Both files there are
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

const AG_MODEL_ORDER = ['claude-4-5', 'g3-pro', 'g3-flash', 'g3-image', 'claude', 'claude-weekly', 'gemini', 'gemini-weekly', 'gpt-oss', 'gpt-oss-weekly'];

// ---------- Antigravity CLI (agy) live quota ----------
// The official `agy` CLI keeps quota in memory only: it polls Google's
// fetchAvailableModels about once a minute and never writes the result to
// disk. Its local language server needs a CSRF token that also lives only in
// memory. So the one reliable source is the same API, called with agy's own
// OAuth token from Windows Credential Manager (target `gemini:antigravity`).
// The token is sent only to Google's cloudcode-pa endpoints.
const AG_CLI_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const AG_CLI_EXE = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'agy', 'bin', 'agy.exe'
);
const AG_CRED_TARGET = 'gemini:antigravity';
// agy itself talks to the daily host; the prod host is a fallback.
const AG_QUOTA_HOSTS = ['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com'];
const AG_FIVE_HOUR_MAX_MS = 5.5 * 60 * 60 * 1000;   // half an hour of clock slack
const AG_USER_AGENT = `antigravity/1.5.20 ${process.platform === 'win32' ? 'windows' : process.platform}/amd64`;

const CRED_READ_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class AgCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CredReadW(string t, int type, int flags, out IntPtr c);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr c);
  public static string Read(string t){ IntPtr p; if(!CredReadW(t,1,0,out p)) return ""; var c=(CREDENTIAL)Marshal.PtrToStructure(p,typeof(CREDENTIAL)); var b=new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob,b,0,b.Length); CredFree(p); return Convert.ToBase64String(b); }
}
'@
[Console]::Out.Write([AgCred]::Read('${AG_CRED_TARGET}'))
`;

// Read agy's OAuth token. Resolves { accessToken, expiresAt } or null.
// Windows only; other platforms keep it in their own keychain.
function readCliToken() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const { execFile } = require('child_process');
  const encoded = Buffer.from(CRED_READ_PS, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const j = JSON.parse(Buffer.from(String(stdout).trim(), 'base64').toString('utf8'));
          const tok = j.token || j;
          if (!tok.access_token) return resolve(null);
          const exp = Date.parse(tok.expiry);
          resolve({ accessToken: tok.access_token, expiresAt: Number.isFinite(exp) ? exp : 0 });
        } catch { resolve(null); }
      });
  });
}

let cachedToken = null;
// Reuse the token until it is about to expire. agy refreshes the stored token
// while it runs, so an expired one is re-read before giving up.
async function cliToken() {
  if (cachedToken && cachedToken.expiresAt - Date.now() > 60 * 1000) return cachedToken;
  cachedToken = await readCliToken();
  return cachedToken;
}

const AG_PROVIDER_LABELS = {
  MODEL_PROVIDER_ANTHROPIC: ['claude', 'Claude'],
  MODEL_PROVIDER_GOOGLE: ['gemini', 'Gemini'],
  MODEL_PROVIDER_OPENAI: ['gpt-oss', 'GPT-OSS'],
};

function providerOf(id, m) {
  const known = AG_PROVIDER_LABELS[m.modelProvider];
  if (known) return known;
  if (/claude/i.test(id)) return AG_PROVIDER_LABELS.MODEL_PROVIDER_ANTHROPIC;
  if (/gemini/i.test(id)) return AG_PROVIDER_LABELS.MODEL_PROVIDER_GOOGLE;
  if (/gpt/i.test(id)) return AG_PROVIDER_LABELS.MODEL_PROVIDER_OPENAI;
  return null;
}

// fetchAvailableModels lists ~20 models, but they draw from a few shared
// pools (all Claude models share one, all Gemini text models another). Group
// models with the same provider + remaining fraction + reset time into one
// gauge so the list shows pools, not every model variant. Internal models
// (tab completion, `chat_*`) have no displayName and are skipped.
function modelsFromAvailable(json) {
  const models = json && json.models;
  if (!models || typeof models !== 'object') return [];
  const pools = new Map();
  for (const [id, m] of Object.entries(models)) {
    const q = m && m.quotaInfo;
    if (!q || typeof q.remainingFraction !== 'number' || !m.displayName || m.isInternal) continue;
    const prov = providerOf(id, m);
    if (!prov) continue;
    const resetMs = q.resetTime ? Date.parse(q.resetTime) : NaN;
    const poolKey = `${prov[0]}|${q.remainingFraction}|${q.resetTime || ''}`;
    if (!pools.has(poolKey)) {
      pools.set(poolKey, { prov, fraction: q.remainingFraction, resetMs, names: [] });
    }
    pools.get(poolKey).names.push(m.displayName);
  }
  const perProvider = {};
  for (const p of pools.values()) perProvider[p.prov[0]] = (perProvider[p.prov[0]] || 0) + 1;
  const seen = {};
  const out = [];
  for (const p of pools.values()) {
    const [pid, plabel] = p.prov;
    seen[pid] = (seen[pid] || 0) + 1;
    const multi = perProvider[pid] > 1;
    // A provider split across pools gets the shortest model name as a hint.
    const hint = multi ? p.names.slice().sort((a, b) => a.length - b.length)[0] : '';
    // Antigravity pools are rolling 5-hour windows: an unused pool resets
    // exactly 5h from now, a used one 5h after its first request. A reset
    // further out is some other limit, so it is left untagged.
    const fiveHour = Number.isFinite(p.resetMs) && p.resetMs - Date.now() <= AG_FIVE_HOUR_MAX_MS;
    const base = hint ? `${plabel} · ${hint}` : plabel;
    out.push({
      id: multi && seen[pid] > 1 ? `${pid}-${seen[pid]}` : pid,
      label: fiveHour ? `${base}（5 小時）` : base,
      window: fiveHour ? 'five_hour' : null,
      ...normalizeWindow(Math.max(0, Math.min(100, (1 - p.fraction) * 100)),
        Number.isFinite(p.resetMs) ? p.resetMs : null),
    });
  }
  return out;
}

function agPost(host, method, accessToken, body) {
  return fetch(`https://${host}/v1internal:${method}`, {
    method: 'POST',
    // Without an Antigravity User-Agent the API answers 403 PERMISSION_DENIED.
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': AG_USER_AGENT,
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(15000),
  });
}

// retrieveUserQuotaSummary groups models that share limits, e.g.
// "Claude and GPT models" with a `5h` and a `weekly` bucket. It is the only
// source of the weekly limit. Group ids come from the providers each group
// names, so "Claude and GPT models" -> 'claude' and covers claude + gpt-oss.
const AG_WINDOWS = {
  '5h': { window: 'five_hour', suffix: '', label: '（5 小時）' },
  weekly: { window: 'seven_day', suffix: '-weekly', label: '（本週）' },
};

function summaryGroupInfo(g) {
  const text = `${g.displayName || ''} ${g.description || ''}`;
  const covers = [];
  if (/claude/i.test(text)) covers.push('claude');
  if (/gemini/i.test(text)) covers.push('gemini');
  if (/gpt/i.test(text)) covers.push('gpt-oss');
  if (!covers.length) return null;
  const id = covers[0];
  const label = covers.includes('claude') && covers.includes('gpt-oss') ? 'Claude / GPT'
    : id === 'claude' ? 'Claude' : id === 'gemini' ? 'Gemini' : 'GPT-OSS';
  return { id, label, covers };
}

// pools: modelsFromAvailable() output, used for a 5h reset time when the
// summary bucket has none (the daily host omits resetTime).
function modelsFromSummary(json, pools) {
  const out = [];
  const covered = new Set();
  for (const g of (json && json.groups) || []) {
    const info = summaryGroupInfo(g);
    if (!info) continue;
    for (const b of g.buckets || []) {
      const w = AG_WINDOWS[b.window];
      if (!w || typeof b.remainingFraction !== 'number') continue;
      let resetMs = b.resetTime ? Date.parse(b.resetTime) : NaN;
      if (!Number.isFinite(resetMs) && w.window === 'five_hour') {
        const pool = pools.find((p) => p.id === info.id && p.resetsAt);
        if (pool) resetMs = Date.parse(pool.resetsAt);
      }
      out.push({
        id: `${info.id}${w.suffix}`,
        label: `${info.label}${w.label}`,
        window: w.window,
        ...normalizeWindow(Math.max(0, Math.min(100, (1 - b.remainingFraction) * 100)),
          Number.isFinite(resetMs) ? resetMs : null),
      });
    }
    info.covers.forEach((c) => covered.add(c));
  }
  return { models: out, covered };
}

// Live quota for the signed-in agy account. Resolves
// { models, updatedAt, source: 'cli' } or { error } when it cannot be read.
// The daily host comes first because that is the one agy uses, and its usage
// numbers differ from the prod host's.
let cachedProject = null;
async function fetchCliUsage() {
  const tok = await cliToken();
  if (!tok) return { error: 'no-token' };
  if (tok.expiresAt && tok.expiresAt <= Date.now()) return { error: 'token-expired' };
  let lastErr = 'network';
  for (const host of AG_QUOTA_HOSTS) {
    try {
      const res = await agPost(host, 'fetchAvailableModels', tok.accessToken, {});
      if (res.status === 401) {
        cachedToken = null;   // force a re-read next poll; agy may have rotated it
        return { error: 'token-expired' };
      }
      if (res.status === 403) cachedToken = null;
      if (!res.ok) { lastErr = `http-${res.status}`; continue; }
      const pools = modelsFromAvailable(await res.json());
      if (!pools.length) { lastErr = 'empty'; continue; }

      // Weekly + 5h limits per group. Best effort: without it the per-model
      // pools still give the 5h picture.
      let summary = { models: [], covered: new Set() };
      try {
        if (!cachedProject) {
          const lca = await agPost(host, 'loadCodeAssist', tok.accessToken,
            { metadata: { ideType: 'ANTIGRAVITY' } });
          if (lca.ok) cachedProject = (await lca.json()).cloudaicompanionProject || null;
        }
        const sr = await agPost(host, 'retrieveUserQuotaSummary', tok.accessToken,
          cachedProject ? { project: cachedProject } : {});
        if (sr.ok) summary = modelsFromSummary(await sr.json(), pools);
      } catch {}

      const models = summary.models.concat(pools.filter((p) => !summary.covered.has(p.id.replace(/-\d+$/, ''))));
      models.sort((a, b) => {
        const ia = AG_MODEL_ORDER.indexOf(a.id), ib = AG_MODEL_ORDER.indexOf(b.id);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });
      return { models, updatedAt: Date.now(), source: 'cli' };
    } catch {
      lastErr = 'network';
    }
  }
  return { error: lastErr };
}

// True when the official agy CLI is installed or has run on this machine.
function hasAgyCli() {
  for (const p of [AG_CLI_DIR, AG_CLI_EXE]) {
    try { fs.statSync(p); return true; } catch {}
  }
  return false;
}

// Read the CLI's cached quota. Returns { models, updatedAt, email } or null.
// `models` is [{ id, label, pct, resetsAt }] ordered for display.
function readCliUsage(cacheDir = AG_COCKPIT_CACHE) {
  const hist = readNewestJson(path.join(cacheDir, 'quota_history'));
  const auth = readNewestJson(path.join(cacheDir, 'quota_api_v1_plugin', 'authorized'));
  let models = modelsFromHistory(hist);
  if (!models.length) models = modelsFromAuthorized(auth);
  // Newer model ids (claude-opus-5-5-*, gemini-3.x-*) have no AG_MODEL_LABELS
  // entry; the payload has the same shape as fetchAvailableModels, so pool them.
  if (!models.length && auth) models = modelsFromAvailable(auth.payload);
  if (!models.length) return null;
  models.sort((a, b) => {
    const ia = AG_MODEL_ORDER.indexOf(a.id), ib = AG_MODEL_ORDER.indexOf(b.id);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  const updatedAt = Math.max(
    (hist && hist.updatedAt) || 0,
    (auth && auth.updatedAt) || 0
  ) || null;
  return {
    models,
    updatedAt,
    email: (hist && hist.email) || (auth && auth.email) || null,
  };
}

// True when the agy CLI is present or a Cockpit quota cache exists.
function hasAntigravityCli(cacheDir = AG_COCKPIT_CACHE) {
  if (hasAgyCli()) return true;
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
  readCliUsage,
  fetchCliUsage,
  modelsFromAvailable,
  hasAntigravityCli,
  readSqliteTable,
  decodeProto,
  readStateBlobs,
  unwrapSentinel,
  hasAntigravityState,
};
