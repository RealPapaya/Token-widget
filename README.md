# Claude Usage Widget

Windows 桌面小工具，用來顯示 Claude Code / Codex / Antigravity 的用量狀態、倒數時間與簡易告警。

[下載最新版 EXE](https://github.com/RealPapaya/Token-widget/releases/latest/download/usage%20widget.exe) | [查看所有 Releases](https://github.com/RealPapaya/Token-widget/releases) | [GitHub Actions 建置紀錄](https://github.com/RealPapaya/Token-widget/actions)

## 下載

1. 到 [Releases](https://github.com/RealPapaya/Token-widget/releases)。
2. 打開最新版本。
3. 在 Assets 下載 `usage widget.exe`。
4. 直接執行，不需要另外安裝 Node.js、npm 或 `node_modules`。

推到 `main` / `master` 後，GitHub Actions 會自動建立或更新 `latest` Release。若要建立正式版本 Release，推一個 `v*` tag：

```powershell
git tag v1.0.0
git push origin v1.0.0
```

GitHub Actions 會自動建置 Windows portable EXE，並把 `usage widget.exe` 放到 Release Assets。GitHub 首頁右側的 Releases 區塊會在第一個 Release 建立後自動顯示並更新。

## Windows SmartScreen

第一次開啟自行打包或未簽章的 EXE 時，Windows 可能顯示：

> Windows 已保護您的電腦

這是 Microsoft Defender SmartScreen 對「下載次數少、沒有程式碼簽章、尚未累積信譽」的常見警告，不一定代表檔案有毒。短期處理方式：

1. 確認 EXE 是從本 repo 的 GitHub Releases 下載。
2. 在 SmartScreen 視窗點「其他資訊」。
3. 點「仍要執行」。

長期要降低這個警告，需要使用程式碼簽章憑證簽署 Windows EXE，並讓該簽章累積下載與執行信譽。只改檔名、README 或重新打包通常不能消除 SmartScreen。

## 本機開發

```powershell
npm install
npm start
```

## 本機打包

```powershell
npm run dist:win
```

建置完成後，根目錄會產生：

```text
usage widget.exe
```

## 功能摘要

- 讀取本機 Claude / Codex / Antigravity 使用狀態；沒有安裝的工具會自動略過。
- 顯示 session / weekly 用量與倒數，包含單一模型的週限額（例如 Fable）。
- 依各型號 API 牌價逐次估算費用；沒有牌價的型號會註明未計入。
- 支援系統 proxy、`HTTPS_PROXY`、`CLAUDE_CONFIG_DIR` 與 `CODEX_HOME`。
- 登入憑證只讀不寫，只會送往各家官方 API。
- 可設定顯示項目、面板寬度、金額幣值與輪詢間隔。
- Windows tray 常駐，適合放在桌面邊緣監看。

## 設定檔

設定檔位於：

```text
%APPDATA%\claude-usage-widget\settings.json
```

常見設定包含 `panelWidth`、`showClaude`、`showCodex`、`pollMinutes`、`displayCurrency` 等。

## 專案結構

```text
main.js                  Electron main process、輪詢、視窗與 tray
*-usage.js, antigravity.js
                         各家額度與本機紀錄讀取
pricing.js               各型號 API 牌價
test/                    單元測試（npm test）
preload.js               IPC bridge
renderer/                Widget UI
assets/                  圖示資源
scripts/copy-release-exe.js
                         將 dist 產物複製成穩定檔名，供 Release 上傳
.github/workflows/       GitHub Actions Windows Release 建置流程
```
