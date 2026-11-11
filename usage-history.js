'use strict';
// Remembers how far each Claude rolling window got before it reset, so the
// widget can show the previous few 5-hour windows and weeks. The usage API only
// reports the current window, so this is the only source: each value is the
// last poll seen before the reset (up to pollMinutes stale), and a window that
// ended while the widget was closed keeps whatever was last seen.
const fs = require('fs');

// How many finished windows to keep per key, newest first.
const KEEP = { five_hour: 4, seven_day: 2 };

function createUsageHistory(filePath) {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(filePath, 'utf8')) || {}; } catch {}

  function save() {
    try { fs.writeFileSync(filePath, JSON.stringify(state)); } catch {}
  }

  // Feed every successful usage API payload. A stored window whose resets_at
  // has passed is moved into `past`; the payload's window becomes `current`.
  function record(data, now = Date.now()) {
    if (!data) return;
    let changed = false;
    for (const [key, keep] of Object.entries(KEEP)) {
      const s = state[key] || (state[key] = { current: null, past: [] });
      if (s.current && Date.parse(s.current.resetsAt) <= now) {
        s.past.unshift({ pct: s.current.pct, endedAt: s.current.resetsAt });
        s.past.length = Math.min(s.past.length, keep);
        s.current = null;
        changed = true;
      }
      const w = data[key];
      if (!w || typeof w.utilization !== 'number' || !w.resets_at) continue;
      if (Date.parse(w.resets_at) <= now) continue; // stale window right at the reset edge
      if (!s.current || s.current.pct !== w.utilization || s.current.resetsAt !== w.resets_at) {
        s.current = { pct: w.utilization, resetsAt: w.resets_at };
        changed = true;
      }
    }
    if (changed) save();
  }

  // { five_hour: [{ pct, endedAt }], seven_day: [...] }, newest first.
  function get() {
    const out = {};
    for (const key of Object.keys(KEEP)) out[key] = (state[key] && state[key].past) || [];
    return out;
  }

  return { record, get };
}

module.exports = { createUsageHistory };
