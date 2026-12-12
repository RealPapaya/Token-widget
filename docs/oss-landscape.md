# 開源撞題調查：Token-widget（Claude Usage Widget）

> 2026-12-12 調查。星數與狀態來自各專案 GitHub 頁面或 README 的快取版本，可能落後幾週。

## 結論

**這個題目已經很擁擠，而且至少有兩個 Windows 系統匣專案做得比較完整。** Win-CodexBar（約 1.2k 星，MIT）支援 Claude、Codex、Gemini、Cursor、Copilot 等上百個供應商；Usage Monitor for Claude（MIT）是單一 portable EXE，有門檻通知與重置通知。**建議：自己用的話可以直接換用，或保留自己的版本但借鏡它們的資料來源與通知設計。**

## 撞題專案

| 專案 | 規模 | 它有、你沒有（或值得看）的 |
|---|---|---|
| [Win-CodexBar](https://github.com/nesszer/Win-CodexBar) | 約 1.2k 星、156 forks，MIT，4.5k+ commits，0.70.0 版 | macOS CodexBar 的 Windows 版（Tauri 2 + React + Rust）；100+ 供應商；Claude 用瀏覽器 cookie，OAuth / CLI 備援；成本估算從本機 Claude / Codex log 算 |
| [Usage Monitor for Claude](https://github.com/jens-duttke/usage-monitor-for-claude) | MIT | Windows portable EXE + Linux；讀 Claude Code 本機存的 OAuth token 呼叫官方 API 拿真實 session / weekly 用量；Sonnet / Opus 分項；「用量是否超前時間進度」標記；每種額度的門檻通知、重置通知、超額花費提醒、事件觸發自訂指令 |
| [Claude Code Usage Monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor) | MIT，v4.0.0 | 終端機介面；燒錢速率（每分鐘 token）、session 用完時間預測、以個人歷史 P90 推估自訂上限；JSON/CSV 輸出 |

## 你的獨特之處

- 同時看 Claude 與 Codex，介面與設定（寬度、透明度、幣別）是你自己習慣的樣子。
- 已有 GitHub Actions 自動發 Release 的 portable EXE 流程。

## 建議借鏡

1. **資料來源**：優先讀官方 rate limit（Usage Monitor for Claude 用本機 OAuth token 呼叫官方 API；Claude Code Usage Monitor 優先吃 statusline hook 給的 `rate_limits`），本機 log 只當估算備援，並在畫面上標「估算」。
2. **通知**：門檻、重置、時間感知（用量比時間進度快才警告）三種提醒。
3. **預測**：燒錢速率與「照現在速度何時用完」。

## 來源

- Win-CodexBar：<https://github.com/nesszer/Win-CodexBar>
- Usage Monitor for Claude：<https://raw.githubusercontent.com/jens-duttke/usage-monitor-for-claude/main/README.md>
- Claude Code Usage Monitor：<https://raw.githubusercontent.com/Maciek-roboblog/Claude-Code-Usage-Monitor/main/README.md>
