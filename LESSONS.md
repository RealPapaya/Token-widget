# Project Lessons - Claude Usage Widget

Append new lessons at the TOP, newest first, in this format:

```markdown
## <kebab-case-slug> (YYYY-MM-DD)
- Trap: <what goes wrong, 1-2 lines>
- Cost: <what it broke / time lost>
- Rule: <literal instruction that prevents it>
```

Wins use the same format with `Win:` / `Benefit:` / `Rule:` lines.

Machine-global lessons go to `C:\Users\morris_hsueh\.agents\institution\lessons.md` instead, with one pointer line here.

---

## first-cwd-is-the-project (2026-12-22)
- Trap: The Claude parser kept the last `cwd` in a transcript, but `cwd` follows every `cd` during the session.
- Cost: 19 of the last 150 sessions were counted under a subfolder or another project in 各專案用量.
- Rule: Use the first `cwd`; it matched the `~/.claude/projects` folder in 150 of 150 sessions.

## compare-screenshots-and-innertext-after-removing-css (2026-12-22)
- Win: Diffing each view's `innerText` before and after a cleanup exposed a deleted `display: flex` that `node --check` and unit tests cannot see.
- Benefit: The broken row layout was caught before it reached the packaged EXE.
- Rule: After removing CSS or renderer code, capture every view and diff its text. A scratch wrapper that runs main.js without `--screenshot` must stub `app.setLoginItemSettings`, or it overwrites the autostart entry.

## a-403-is-not-always-a-dead-login (2026-12-22)
- Trap: Every 401/403 held the token until it changed, so a company proxy block page or a region block counted as an expired login.
- Cost: Caught in review; on such a machine the gauges would have stayed on "登入已過期" long after the network was fixed.
- Rule: Hold a token only on an API error about the login itself, and let every hold expire (usage-gate.js, 1 hour).

## never-await-the-transcript-scan-before-sending-gauges (2026-12-22)
- Trap: `runPoll()` awaited the transcript scan before sending network gauges, and dropped scans over 30 s. A 2.7 GB history needs about 50 s cold.
- Cost: After every launch the gauges came late and 用量分析 stayed empty until the next poll.
- Rule: Run the scan beside the network requests, re-publish when it finishes, and keep the parsed form on disk (`transcript-cache.json.gz`, 1.3 s warm). Bump `PARSER_VERSION` in local-usage.js when a parser's output changes.

## claude-model-weekly-limits-live-in-limits-array (2026-12-22)
- Trap: The Claude usage API reports per-model weekly limits (Fable) only as `limits[]` entries with `kind: "weekly_scoped"`; the top-level `seven_day_*` keys stay null.
- Cost: A Fable limit at 90% was invisible in the widget, the tray and the notifications.
- Rule: Normalize payloads in `normalizeClaudeUsage()` (claude-usage.js). When a gauge is missing, look at the raw `usage-cache.json` before assuming the API lacks it.

## price-per-request-with-exact-model-rates (2026-12-22)
- Trap: Family-level rates priced Fable 5.2 as Sonnet and Opus 5.5 as Opus 4.8, and ignored 1-hour cache writes and long-context tiers.
- Cost: Every cost figure was wrong.
- Rule: Price each turn in the scanner through `pricing.js`; unknown models stay unpriced and the UI says so.

## agy-argon-split-pool-requires-cli-usage (2026-11-16)
- Trap: Direct calls to `v1internal:retrieveUserQuotaSummary` only return `gemini-5h`, `gemini-weekly`, `3p-5h`, and `3p-weekly`, omitting Pro-plan split pools such as `Gemini 4 Argon` (`gemini-argon-wtu-weekly`). Separately, stripping trailing `(...)` in `normalizeAntigravityModel()` before checking `argon` dropped `(Argon)` from `"Orchestrator (Argon)"`, and mapping `argon` to `gemini-3.1-pro` merged Argon token analytics under `Gemini 3.1 Pro`.
- Cost: Argon weekly quota was invisible in the Antigravity section, and 162M Argon transcript tokens showed up as Gemini 3.1 Pro (or `orchestrator`).
- Rule: Query `agy usage --output-format json` first (`-p /usage` only for agy 1.1.11-1.5.21; older builds bill it as a prompt) (preserving the prior snapshot on transient CLI failures and falling back to `retrieveUserQuotaSummary` only on `ENOENT`), check `argon` in `normalizeAntigravityModel()` before stripping parentheticals, and map `argon` to `gemini-4-argon` / `'Gemini 4 Argon'`.

## agy-cli-keeps-quota-in-memory-only (2026-11-29)
- Trap: 官方 `agy` CLI（1.5.x）不會寫 `~/.antigravity_cockpit/cache`，那是第三方 Cockpit 擴充套件的路徑。agy 的資料在 `~/.gemini/antigravity-cli/`，額度每分鐘從 `daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels` 抓，只存在記憶體。本機 language server（port 在 `cli.log`）要 CSRF token，也只在記憶體。OAuth token 在 Windows 認證管理員 `gemini:antigravity`。
- Cost: 只裝 CLI 的使用者（含本機）完全看不到 Antigravity gauge。
- Rule: 不能只靠 Cockpit 快取偵測 Antigravity。要讀 CLI 額度就得用使用者 token 呼叫 fetchAvailableModels；讀認證管理員前必須先取得使用者同意。

## brand-themed-model-and-context-palettes (2026-10-19)
- Win: Scoping `--model-0` to the brand's primary color (`--codex` blue / `--antigravity` purple) and adjusting one non-clashing secondary slot on `.brand-codex` / `.brand-antigravity` themes both `模型分布` (`.habit-stack` / `.habit-legend`) and `模型成本` (`.insight-row`) without duplicate code. Passing `brand` to `appendHabitContext` with a 5-step monotonic monochrome gradient (`.c0`–`.c4`, 14-17% lightness jump per step) gives each brand its own identity while keeping segments crisp.
- Benefit: Codex and Antigravity rank-1 models and context bars no longer render in Claude orange, while models remain distinct across all three brands.
- Rule: For multi-brand analysis views, theme rank-1 items with the brand color while keeping secondary items distinct across brands; use monotonic lightness steps for single-hue segment bars.

## codex-rollout-daily-habits-and-prompt-events (2026-10-19)
- Trap: Older Codex rollouts log user prompts as `event_msg` (`payload.type === 'user_message'`), whereas newer rollouts (2026-10+) log them as `event_msg` (`payload.type === 'item_completed'` with `item.type === 'UserMessage'`); `response_item` (`role: "user"`) also includes injected `<environment_context>`, `<recommended_plugins>`, and `AGENTS.md` blocks. In addition, `token_count` `total_token_usage` is cumulative (`cached_input_tokens` ⊂ `input_tokens`) but can repeat identical totals or reset mid-file after compaction/resume.
- Cost: Reading only `user_message` missed 2026-10+ prompts, reading `response_item` (`role: "user"`) counted system injections as prompts, and converting `inputTokens` to disjoint `freshInput` without unifying `estimateSessionCost` / `tokenParts` would double-subtract `cachedInputTokens`.
- Rule: For Codex rollouts, extract prompts from `event_msg` (`user_message` + `item_completed:UserMessage`), pre-filter out `function_call_output` / `custom_tool_call_output` before `JSON.parse`, skip `token_count` when `total_tokens === prevTotal` and fall back to `last_token_usage` when `total_tokens < prevTotal`, and route all three brands through the same disjoint `[freshInput, cachedRead, cacheWrite, output, reasoning]` `modelUsage` pipeline.

## agy-transcript-summaries-and-turn-work-time (2026-10-19)
- Trap: Antigravity (`~/.gemini/antigravity-cli` and `~/.gemini/antigravity`) stores `cwd`, `parentId` (`2.17.5`), and `rootId` (`2.17.6`) in `jetbox_summaries_proto.pb` / `agyhub_summaries_proto.pb`, logs `Model Selection` changes inside `USER_INPUT` text (now splits `Gemini 4 Argon` to `gemini-4-argon`; `Gemini 3.8 Flash` = `Gemini 3 Flash`), omits `input_tokens` on pre-2026-10-15 turns, and does not write `turn_duration` events. Updating `turnEndMs` before flushing on the next `USER_EXPLICIT` prompt counts multi-day idle gaps between prompts as active execution time.
- Cost: Subagents would appear as separate sessions without `.pb` parent folding, pre-2026-10-15 tool calls were skipped by the `totalTokens <= 0` guard, and `執行時間` showed 74 hours instead of 4.0 hours.
- Rule: Fold subagent transcripts via `.pb` (`2.17.6` / `2.17.5`) + `invoke_subagent` output, record `day.tools` before the `u.totalTokens <= 0` guard in `claudeDailyHabits`, and flush turn work duration before updating `turnStartMs`/`turnEndMs` on `USER_EXPLICIT` prompts while capping intra-turn step gaps at 15 minutes.

## agy-live-quota-via-keyring-and-quota-summary (2026-10-19)
- Trap: `~/.antigravity_cockpit/cache` is written by the IDE extension `jlcodes.antigravity-cockpit`, not by the `agy` CLI. `agy` keeps quota in memory only, does not pass `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` to `hooks.json` subprocesses, and `fetchAvailableModels` merges Gemini Pro into the 5-hour Flash pool while omitting `remainingFraction` when 0 (100% used).
- Cost: CLI-only users saw a 155-day-old IDE cache, and naive `fetchAvailableModels` calls hid exhausted Claude quotas and the Gemini weekly limit.
- Rule: Read agy's OAuth token read-only from Windows Credential Manager (`gemini:antigravity`) and call `v1internal:retrieveUserQuotaSummary` with `User-Agent: antigravity/<ver> windows/amd64` to get the 4 true buckets (`3p-5h`, `3p-weekly`, `gemini-5h`, `gemini-weekly`), treating omitted `remainingFraction` as `0`.

## fixed-tooltip-shrinks-near-the-right-edge (2026-10-15)
- Trap: A `position: fixed` tooltip shrinks to fit the space between its `left` and the viewport's right edge. `transform: translate(-50%/-100%)` moves it afterward but does not give back the width. The clamp in `positionTooltip()` then measures the already-squeezed box.
- Cost: Tooltips on the right-side header buttons (縮小) wrapped one character per line and showed as a tall, narrow box.
- Rule: Keep `width: max-content` on `.theme-tooltip` (`max-width` still caps it). Never size a fixed or absolute popup from its anchor point alone.

## portable-launcher-kill-leaves-the-app-running (2026-10-15)
- Trap: `scripts/copy-release-exe.js` stops only `usage widget.exe`, which is the portable launcher. The real app (`Claude Usage Widget.exe`, unpacked under `%TEMP%\<random>\`) keeps running the old build.
- Cost: After the copy, the old widget would still be on screen, and its single-instance lock would block the new EXE from showing.
- Rule: After `npm run dist:win`, also stop any `Claude Usage Widget` processes whose path is under `%TEMP%`, then start `usage widget.exe` and confirm a process with window title `usage widget` exists.

## screenshot-inner-views-with-a-scratch-wrapper (2026-10-15)
- Win: A scratch `shot.js` that hooks `app.on('browser-window-created')`, then `require`s the repo's `main.js`, can set renderer state (`usageAnalysisSheet`, `usageInsightMode`, …) via `executeJavaScript`, call `applyUsageView(true)`, scroll `.panel-body`, and `capturePage()` each page. Run it with `npx electron <scratch>/shot.js --user-data-dir=<scratch>/ud`. Leave out `--screenshot`, because its 5s auto-quit fires before the cold scan finishes. Instead, poll until `lastClaudeLocal.daily` exists.
- Benefit: You get before/after screenshots of the 用量分布 / 使用分析 sub-views without adding test hooks to the app.
- Rule: For UI changes inside the usage view, capture every sub-view this way before and after the change.

## codex-token-counts-are-subsets (2026-10-15)
- Trap: In Codex rollouts, `total_tokens = input_tokens + output_tokens`. `cached_input_tokens` is part of input and `reasoning_output_tokens` is part of output. Claude's fields are separate and additive.
- Cost: Token 組成 summed all four for Codex (double count), and the Codex cost charged cached tokens at both the input rate and the cache rate.
- Rule: For Codex, new input = input − cached, and reasoning is a share of output. Never add Codex fields the way Claude fields are added.

## claude-transcript-usage-repeats-per-content-block (2026-10-15)
- Trap: Claude Code writes one transcript line per assistant content block, each repeating the same `message.id` and `usage` (the last line has the final `output_tokens`). Resumed or forked sessions also copy earlier lines into a new file. Subagent files (`…/subagents/*.jsonl`) carry the parent's `sessionId`.
- Cost: Summing every line counted tokens twice (54.5% of summed tokens were duplicates), so session totals and cost estimates were about 2.2x too high. Subagent files also showed up as separate sessions.
- Rule: Key assistant usage by `message.id` (later line wins) and let the oldest file own each id. Fold subagent files into their parent `sessionId`. Count typed prompts only: skip `isMeta`, `isSidechain`, tool_result, and bare slash-command or local-command wrappers.

## stats-cache-json-goes-stale (2026-10-15)
- Trap: `~/.claude/stats-cache.json` was last computed 2026-07-12, three months old, so habits built on it hid the current models (Opus 5.5).
- Cost: The 使用習慣 view showed outdated model shares.
- Rule: Compute habits from transcripts (`claudeLocal.daily` per-day buckets in local-usage.js), not from stats-cache.json.

## new-main-process-module-must-join-build-files (2026-10-15)
- Trap: `antigravity.js` was added (2722a8e) without adding it to `package.json` `build.files`. Source mode worked; the packaged EXE crashed at launch with `Cannot find module './antigravity'`.
- Cost: The first rebuild after that commit gave the user a widget that would not open.
- Rule: When adding any root-level `.js` that main.js requires, add it to `build.files` in the same change. After `npm run dist:win`, smoke-test `dist/win-unpacked/Claude Usage Widget.exe --user-data-dir=<scratch> --screenshot <png>` before relaunching the user's widget. A fresh data dir may still show 正在讀取 at 5s; that is the cold scan, not a failure.

## box-shadow-in-a-tight-transparent-window-draws-a-box (2026-10-15)
- Trap: `.panel` / `.capsule` had `box-shadow`, but the transparent window is sized to the element (+4px height). The shadow filled the transparent area outside the rounded corners and got clipped by the window rectangle.
- Cost: The user saw a faint dark square frame behind the rounded widget.
- Rule: Don't put outer `box-shadow` on a surface that fills the window. If a shadow is ever wanted, the window must include transparent padding wide enough for the full blur.

## smoke-test-with-user-data-dir-instead-of-killing-the-widget (2026-10-15)
- Win: `electron . --user-data-dir=<scratch dir> --screenshot <png> [--collapsed]` gets its own single-instance lock and settings file, so the user's running widget (packaged `Claude Usage Widget.exe`) keeps running. Write `<scratch dir>/settings.json` first to test specific settings.
- Benefit: No need to stop and restart the user's widget for screenshots, and per-setting screenshots are easy.
- Rule: Use an isolated `--user-data-dir` for smoke tests. Stop the real widget only when the test needs real settings.

## sync-session-scans-freeze-the-widget-animations (2026-09-03)
- Trap: `pollNow()` re-parsed every Claude transcript and Codex rollout synchronously on every poll and every 立即更新. Measured 921ms of blocking main-process I/O here (226 rollouts / 376 MB + 32 transcripts / 22 MB). Because this widget runs with GPU compositing off (see `disable-gpu-for-transparent-widget`), nothing can fall back to a compositor thread, so a blocked process freezes the refresh spinner outright.
- Cost: The 立即更新 spin animation visibly stuttered for about a second on every refresh, and the cost grew with the user's session history.
- Rule: Session transcripts are append-only — cache each parse by `mtime`+`size` (one Map per source, since the prune step evicts anything absent from the scan that just ran) and `await` a yield every few files so window messages keep flowing. Never call a session breakdown from a rate-limit mapper or from `cachedUsagePayload()`; attach it in `pollNow()` instead.

## gpu-off-means-animation-cost-lands-on-the-main-thread (2026-09-03)
- Trap: With `disable-gpu-compositing`, CSS animations cannot be promoted to a compositor thread, so any renderer main-thread stall shows up as dropped animation frames. A forced reflow per gauge bar plus one `requestAnimationFrame` loop per percentage counter is enough to be visible.
- Cost: Bar and counter animations competed with the concurrently spinning refresh icon on every render.
- Rule: In this renderer, batch DOM write/read cycles — stage all "from" values, then do a single forced reflow and one shared rAF loop per render. Add `will-change` to elements with infinite animations so they get their own layer instead of repainting their parent.

## powershell-inline-cjk-literals-can-mojibake (2026-08-14)
- Trap: Even a .NET UTF-8 read/write fallback can corrupt newly inserted CJK when the PowerShell command itself carries raw non-ASCII literals through an incompatible command encoding.
- Cost: A narrowly edited documentation line becomes mojibake while surrounding UTF-8 content remains intact.
- Rule: In PowerShell fallback edits, construct new CJK text from Unicode code points or use apply_patch; verify inserted non-ASCII text with a UTF-8 read-back before continuing.

## unknown-claude-gauges-default-to-special (2026-08-14)
- Win: Recognizing ordinary Claude quotas by standard time-window naming while honoring the existing `ONE_TIME` set keeps known one-time credits visible and makes new campaign or unknown categories special automatically.
- Benefit: Turning off `顯示特殊分類` hides campaign or unknown categories such as Nimbus Quill while keeping one-time credits visible across the widget, notifications, and tray summary.
- Rule: Treat keys in `ONE_TIME` and standard time-window keys as ordinary; classify all remaining Claude gauge keys as special by default.

## codex-live-usage-endpoint-beats-rollout-rounding (2026-07-22)
- Win: The authenticated Codex `/wham/usage` endpoint reported the current 1-2% weekly usage while the newest rollout `rate_limits` snapshot still reported `used_percent: 0.0`.
- Benefit: The widget can show current Codex quota consumption instead of a misleading 0%, while retaining offline behavior.
- Rule: For ChatGPT-authenticated Codex usage, read the live `/wham/usage` response first and keep rollout snapshots only as the network/auth fallback.

## powershell-converttojson-escapes-package-scripts (2026-07-08)
- Trap: PowerShell 5 ConvertTo-Json escapes npm script && operators as \u0026\u0026 and can heavily reformat package.json.
- Cost: Platform packaging changes become noisy to review and the script text can be misread while debugging build commands.
- Rule: For package.json edits in this repo, prefer Node JSON.parse/stringify or exact anchor edits; avoid PowerShell ConvertTo-Json for npm scripts.

## powershell-js-regex-backslash-escaping (2026-07-07)
- Trap: PowerShell scripted edits that emit JavaScript regex literals can accidentally write `/[-\\s]+/g` when the intended regex is `/[-\s]+/g`.
- Cost: The code can pass syntax checks while changing runtime matching behavior for keys containing spaces.
- Rule: After scripted edits that touch JS regex literals, inspect the diff for single-vs-double backslashes and run a targeted `rg` read-back before verification.

## apply-patch-may-hit-windows-sandbox-logon-error (2026-07-07)
- Trap: The harness apply_patch tool can fail in this workspace with `CreateProcessWithLogonW failed: 1385` before reading editable project files.
- Cost: A normal patch path can stall even when the intended edit is small and inside the writable repo.
- Rule: If apply_patch hits the Windows sandbox logon error, use small verified .NET UTF-8 read/write anchors, require every anchor to match before writing, then inspect `git diff` and run the narrow syntax checks.
## release-workflow-asset-name-matches-builder-output (2026-07-07)
- Win: GitHub Actions release assets now use the same `usage widget.exe` name produced by electron-builder and copied to the repo root.
- Benefit: Main/master pushes can update the fixed `latest` Release without failing on a missing legacy `Claude Usage Widget.exe` path.
- Rule: When changing `build.win.artifactName` or `scripts/copy-release-exe.js` output names, update `.github/workflows/release-windows.yml` asset paths and README download text in the same change.
## powershell-scripted-edits-need-small-verified-anchors (2026-07-07)
- Trap: Large PowerShell replacement scripts are easy to break with quoting, regex escaping, or same-line comments even when the intended edit is small.
- Cost: Failed scripted edits waste time and can risk partial changes if writes are not delayed until all anchors pass.
- Rule: For this repo, use small checked anchors, write only after every anchor matches, and immediately inspect `git diff` plus `node --check` for touched JS.

## verify-scripted-replace-insertions (2026-07-07)
- Trap: Scripted exact-string replacements can partially apply, replacing a call site while missing the helper insertion when line endings or anchors differ.
- Cost: The file can pass `node --check` but still fail at runtime with an undefined helper.
- Rule: After any scripted replacement, read back the diff for both the call site and inserted definition; add a small runtime smoke test when the change introduces a helper.

## root-release-exe-locks-copy-step (2026-07-07)
- Trap: If `usage widget.exe` is still running from the project root, a plain copy over that EXE fails with `EBUSY`.
- Cost: `npm run dist:win` used to appear to fail after packaging succeeded, leaving the updated portable EXE only in `dist`.
- Rule: Keep `scripts/copy-release-exe.js` responsible for handling this: on `EBUSY`/`EPERM`, stop only the running root `usage widget.exe` process, then retry the copy.

## powershell-selectobject-sandbox-read-failure (2026-07-06)
- Trap: Get-Content | Select-Object -Skip style reads can hit sandbox CreateProcessWithLogonW failed: 1385 in this workspace even when narrower `rg -n -C` reads succeed.
- Cost: It blocks review-context gathering and wastes time on a tooling path that looks valid but is unreliable here.
- Rule: For line-range reads in this repo, prefer `rg -n -C` or other single-process reads before falling back to heavier PowerShell pipelines.


## mixed-line-endings-break-exact-powershell-anchors (2026-07-06)
- Trap: `renderer/style.css` can contain mixed LF/CRLF, so exact PowerShell string anchors may miss valid CSS blocks.
- Cost: A scoped UI edit stalled on anchor mismatches even though the target rules existed.
- Rule: For fallback patch scripts in this repo, use regex anchors with `\r?\n` for CSS; never pipe through `Get-Content | Set-Content`.

## transparent-widget-hide-taskbar-button (2026-07-06)
- Win: Creating the BrowserWindow with `show: false`, setting `skipTaskbar`, then calling `setSkipTaskbar(true)` again before `show()` leaves the packaged widget without a Windows taskbar main window.
- Benefit: The app can live as a tray widget instead of appearing as a normal `.exe` button on the bottom taskbar.
- Rule: For this frameless tray widget, keep taskbar hiding both in BrowserWindow options and in the show/re-show paths.

## windows-run-autostart-paths-need-quotes (2026-07-06)
- Trap: Windows `Run` registry values are command-line strings; an exe path with spaces must be quote-wrapped even when the path itself is correct.
- Cost: The Run key can point at `D:\Google AI\Token widget\usage widget.exe`, but login parses it incorrectly and the widget never appears after reboot.
- Rule: For portable packaged autostart, verify the actual `HKCU\...\Run` value is `"<stable exe path>"`, not just that the value exists.

## portable-autostart-needs-stable-exe-path (2026-07-06)
- Trap: `app.setLoginItemSettings({ openAtLogin })` in an electron-builder portable app can register the extracted/runtime executable instead of the stable user-facing EXE.
- Cost: The setting appears enabled, but Windows reboot/login does not relaunch the widget.
- Rule: For packaged portable builds, pass an explicit login item `name`, stable `path` from `PORTABLE_EXECUTABLE_FILE`/portable directory, empty `args`, and clear legacy Electron/TEMP Run keys.

## app-icon-from-user-source (2026-07-06)
- Win: `assets/app.ico` is generated from `assets/app-source.png` with background-key transparency, while `assets/tray.png` remains generated separately.
- Benefit: User-provided EXE icon art survives future `npm run gen-icon` runs instead of being overwritten by the tray icon generator.
- Rule: Keep app icon source art in repo and verify ICO transparency by extracting the PNG entry, not by relying only on `Icon.ToBitmap()`.

## package-icon-and-artifact-name (2026-07-06)
- Win: The release artifact is now named `usage widget.exe` and uses `assets/app.ico` generated from the same starburst asset as the tray icon.
- Benefit: VBS/BAT launchers, root release copy, and dist output all point at the same user-facing EXE name and icon.
- Rule: When renaming packaged artifacts, update electron-builder `artifactName`, release-copy script, and launcher targets together; verify the associated icon from the built EXE.

## launcher-prefers-packaged-exe (2026-07-06)
- Win: `start-widget.vbs` and `start-widget.bat` now prefer `Claude Usage Widget.exe` when it exists, falling back to source Electron only for development.
- Benefit: The shortcut path uses the same packaged runtime as the manually verified EXE, avoiding unstable source-mode rendering on this machine.
- Rule: User-facing launchers should start the packaged EXE first; keep source Electron as a fallback, not the default.

## disable-gpu-for-transparent-widget (2026-07-06)
- Trap: Windows transparent frameless Electron windows can render visually corrupted on some GPU/driver combinations even when DOM text and capture smoke tests are otherwise healthy.
- Cost: The widget opens but appears broken to the user.
- Rule: For this lightweight transparent widget, call `app.disableHardwareAcceleration()` and append `disable-gpu-compositing` before creating windows.

## portable-exe-screenshot-args-unreliable (2026-07-06)
- Trap: The electron-builder portable EXE may launch and exit without writing the app's `--screenshot` output where expected.
- Cost: A smoke test can be misread as successful if only the exit code is checked.
- Rule: After any screenshot smoke test, explicitly verify the PNG exists and has nonzero size.

## guard-destroyed-browserwindow (2026-07-06)
- Trap: A stale BrowserWindow reference can remain after the window is destroyed; second-instance, tray, or menu handlers that only check `win` can throw `TypeError: Object has been destroyed`.
- Cost: Launching the portable EXE can show a main-process JavaScript error and leave the widget unusable until old processes are cleared.
- Rule: Before calling BrowserWindow methods from lifecycle, tray, or single-instance handlers, require `win && !win.isDestroyed()`; recreate the window when needed.

## pin-electron-for-builder (2026-07-06)
- Trap: electron-builder rejects a ranged Electron devDependency such as `^33.0.0` when computing the packaged Electron version.
- Cost: `npm run dist:win` fails before producing the portable EXE.
- Rule: Keep `package.json` and `package-lock.json` pinned to the installed Electron version used for packaging.

## release-copy-leaves-extracted-child-running (2026-11-09)
- Trap: `scripts/copy-release-exe.js` stops only the portable wrapper `usage widget.exe`; the extracted runtime `%TEMP%\<random>\Claude Usage Widget.exe` from the old build keeps running and holds the single-instance lock.
- Cost: Relaunching via `start-widget.vbs` after `npm run dist:win` silently keeps the OLD build on screen.
- Rule: After a rebuild, check `Get-CimInstance Win32_Process -Filter "Name='Claude Usage Widget.exe'"` for processes under an old Temp dir; stop them before relaunching.

## smoke-test-fresh-userdata-needs-cache (2026-11-11)
- Trap: `npx electron . --user-data-dir=<scratch> --screenshot` with an empty user-data dir captures only the 「正在讀取用量限制」 loading state — the 5s capture fires before the first API poll returns.
- Cost: One wasted smoke-test run; the screenshot looked like a broken render.
- Rule: Copy `%APPDATA%\claude-usage-widget\usage-cache.json` (and `settings.json`) into the scratch user-data dir first so the cached first paint shows real gauges.
