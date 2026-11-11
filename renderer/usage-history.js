'use strict';
// Previous-window line under the Claude 5-hour and weekly gauges, from the
// history main.js keeps (usage-history.js at the repo root). Loaded before
// renderer.js; uses its severityOf() / fmtResetAbs() at call time.

const HISTORY_UNITS = { five_hour: '窗', seven_day: '週' };

// HTML for one gauge's history line, or '' when there is nothing to show.
function historyLineHtml(key, history) {
  const unit = HISTORY_UNITS[key];
  const past = unit && history && history[key];
  if (!Array.isArray(past) || !past.length) return '';
  const items = past.map((p) => {
    const pct = Math.min(100, Math.round(p.pct));
    const sev = severityOf(pct);
    const cls = sev === 'normal' ? '' : ` ${sev}`;
    return `<span class="history-pct${cls}" title="結束於 ${fmtResetAbs(p.endedAt)}">${pct}%</span>`;
  });
  return `<div class="gauge-history">前 ${past.length} ${unit}：${items.join(' · ')}</div>`;
}
