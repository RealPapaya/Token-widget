'use strict';
// Hover tooltip on the Claude 5-hour and weekly gauges listing the previous
// windows, from the history main.js keeps (usage-history.js at the repo root).
// Loaded before renderer.js; uses its fmtResetAbs() at call time.

const HISTORY_UNITS = { five_hour: '窗', seven_day: '週' };

// Multi-line tooltip text for one gauge, or '' when there is nothing to show.
function historyTooltip(key, history) {
  const unit = HISTORY_UNITS[key];
  const past = unit && history && history[key];
  if (!Array.isArray(past) || !past.length) return '';
  const lines = past.map((p) => `${Math.min(100, Math.round(p.pct))}% · ${fmtResetAbs(p.endedAt)} 結束`);
  return [`前 ${past.length} ${unit}`, ...lines].join('\n');
}
