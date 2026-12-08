# DriverPlayer

部署在 GitHub Pages 的個人播放器，直接串流播放 Google 雲端硬碟裡的影片與音訊。
純靜態網站，沒有後端：瀏覽器直接用你的 Google 授權向 Drive API 拿資料。

```
[瀏覽器頁面]
  ① 密碼門 → ② Google 登入（drive.readonly）→ ③ email 白名單
        │ （第 2 階段起）把 access token 交給 Service Worker
        ▼
[Service Worker] 攔截 /stream/{fileId} → Range 請求 Drive → 回傳給 <video>/<audio>
```

目前進度：**第 1 階段**（專案骨架、自動部署、密碼門、Google 登入）。

---

## 資安說明（請先讀）

**密碼門只是「門簾」，不是真正的鎖。** 這是純前端網站，任何人都能下載網頁程式碼，
理論上可以跳過密碼門。真正保護你檔案的是兩層：

```
外人打開網站
   │
   ├─ 密碼門 ........ 擋住路過的人（前端門簾，可被繞過）
   │
   ├─ Google 登入 ... 必須登入「你的」Google 帳號才拿得到 token   ← 真正的保護
   │
   └─ Drive 權限 .... token 只能讀這個帳號本來就能看的檔案       ← 真正的保護
```

其他設計：

| 項目 | 做法 |
|---|---|
| 密碼 | 原始碼裡沒有明文。用 PBKDF2-SHA256（60 萬次）算出的雜湊在建置時注入 |
| 連錯 5 次 | 鎖 1 分鐘。次數存在 localStorage，重新整理也不能繞過 |
| email 白名單 | 也只存雜湊，網站上看不到你的 email |
| access token | 只放記憶體，不寫進 localStorage / sessionStorage；登出時向 Google 撤銷 |
| 閒置 30 分鐘 | 清掉 token、回到密碼門 |
| 同一分頁重新整理 | 30 分鐘內不用重輸密碼，但要再點一次「用 Google 登入」 |
| CSP | 只允許自己的網域、accounts.google.com、googleapis.com；沒有任何追蹤或 CDN |
| console | 不印 token、不印檔案清單 |

> CSP 是用 `<meta>` 寫在頁面裡（GitHub Pages 不能自訂伺服器標頭），只在正式建置時加入。

---

## 設定教學（第一次部署）

整個流程：

```
Google Cloud Console                    你的電腦                 GitHub
─────────────────────                   ────────                 ──────
1. 建立專案                              5. 產生密碼雜湊           6. 設定 Secrets
2. 啟用 Drive API                           產生 email 雜湊 ───────▶ 7. 開啟 Pages
3. OAuth 同意畫面（Testing）                                         8. push → 自動部署
4. 建立 Web Client ID ─────── Client ID ──────────────────────────▶
```

### 1. 建立 Google Cloud 專案
1. 打開 <https://console.cloud.google.com/>
2. 上方專案選單 →「新增專案」→ 名稱隨意（例如 `driverplayer`）→ 建立

### 2. 啟用 Google Drive API
1. 左側選單「API 和服務」→「程式庫」
2. 搜尋 **Google Drive API** → 點進去 →「啟用」

### 3. 設定 OAuth 同意畫面（Google Auth Platform）
1. 左側選單「API 和服務」→「OAuth 同意畫面」（新版介面叫 **Google Auth Platform**）
2. 「品牌塑造 / Branding」：填應用程式名稱（例如 DriverPlayer）、支援 email
3. 「目標對象 / Audience」：使用者類型選 **外部（External）**，發布狀態維持 **測試中（Testing）**
4. 同一頁的「測試使用者」→ 新增 **你自己的 Gmail**
5. 「資料存取 / Data Access」→ 新增範圍 → 勾選 `.../auth/drive.readonly`

> `drive.readonly` 屬於 Google 的「受限範圍」。在 Testing 模式下只有測試使用者能登入，
> 登入時會看到「Google 尚未驗證這個應用程式」，按「繼續」即可。自己用不需要送審。

### 4. 建立 Web Client ID
1. 「Google Auth Platform」→「用戶端 / Clients」→「建立用戶端」
2. 應用程式類型：**網頁應用程式**
3. **已授權的 JavaScript 來源**只填這三個（注意：來源不含路徑，結尾不要斜線）：
   - `https://zlo-25.github.io`
   - `http://localhost:5173`（本機開發）
   - `http://localhost:4173`（本機預覽建置結果）
4. 「已授權的重新導向 URI」**留空**（這個專案用彈出視窗登入，不需要）
5. 建立後複製 **用戶端 ID**（長得像 `123456-xxxx.apps.googleusercontent.com`）

> Client ID 不是秘密，Google 本來就設計成可以出現在網頁上；
> 它能被誰使用，是由上面的「JavaScript 來源」限制的。

### 5. 在你的電腦產生雜湊
需要 Node.js 20 以上。

```bash
git clone https://github.com/ZLO-25/DriverPlayer.git
cd DriverPlayer
npm install

npm run hash -- password   # 輸入兩次密碼 → 印出 VITE_PASSWORD_HASH
npm run hash -- email      # 輸入你的 Gmail → 印出一筆 email 雜湊
```

- 輸入時畫面不會顯示，也不會留在指令歷史裡。這支程式不連網路。
- 要允許多個帳號：每個 email 各跑一次，把結果用英文逗號 `,` 串成一行。
- 每次執行的結果都不同（因為加了隨機 salt），這是正常的。

### 6. 設定 GitHub Secrets
Repo →「Settings」→「Secrets and variables」→「Actions」→「New repository secret」，新增三個：

| Secret 名稱 | 內容 |
|---|---|
| `VITE_PASSWORD_HASH` | 第 5 步的密碼雜湊（整行，以 `pbkdf2-sha256$` 開頭） |
| `VITE_EMAIL_HASHES` | 第 5 步的 email 雜湊（多筆用逗號串起來） |
| `VITE_GOOGLE_CLIENT_ID` | 第 4 步的用戶端 ID |

### 7. 開啟 GitHub Pages
Repo →「Settings」→「Pages」→「Build and deployment」→ Source 選 **GitHub Actions**。

### 8. 部署
push 到 `main`（或到「Actions」分頁手動執行 **Deploy to GitHub Pages**）。
完成後網址是：<https://zlo-25.github.io/DriverPlayer/>

如果漏設 Secret，Actions 會直接失敗並寫出缺哪一個，不會部署出壞掉的網站。

### 更換密碼
重跑 `npm run hash -- password`，更新 `VITE_PASSWORD_HASH` Secret，再到 Actions 手動執行部署。

---

## 本機開發

```bash
cp .env.example .env.local   # 填入三個值（.env.local 不會被 commit）
npm run dev                  # http://localhost:5173/DriverPlayer/
npm run build && npm run preview   # 用正式建置（含 CSP）預覽：http://localhost:4173/DriverPlayer/
```

## 調整數值

所有可調整的數值都在 [`src/config.ts`](src/config.ts)，例如鎖定時間、閒置時間。
改完 push 到 main 就會自動重新部署。

## 檔案結構

```
.github/workflows/deploy.yml   自動建置與部署
index.html                     頁面骨架（建置時注入 CSP）
vite.config.ts                 base path（/DriverPlayer/）與 CSP 設定
scripts/make-hash.mjs          產生密碼 / email 雜湊
src/
  config.ts                    所有可調整數值 + 建置時注入的 Secrets
  main.ts                      登入流程的畫面切換
  crypto.ts                    PBKDF2 雜湊比對
  auth/passwordGate.ts         密碼門、連錯鎖定
  auth/idleLock.ts             閒置自動鎖定
  auth/google.ts               Google 登入、token 管理、撤銷
  auth/allowlist.ts            email 白名單
  ui/                          畫面
```

## 格式相容表

第 2 階段（串流播放）完成後補上「Windows Chrome / Android Chrome 能播哪些格式」的表格。

---

## 第 1 階段測試清單

| # | 測試 | 預期結果 |
|---|---|---|
| 1 | push 到 main | Actions 綠燈，網址打得開，看到密碼門 |
| 2 | 故意刪掉一個 Secret 再部署 | Actions 失敗並寫出缺少哪個 Secret |
| 3 | 在 GitHub 上搜尋你的密碼、在網站按 F12 → Sources 搜尋密碼 | 都找不到 |
| 4 | 連錯 5 次 | 顯示「請等 60 秒」並倒數；重新整理仍在鎖定 |
| 5 | 鎖定 1 分鐘後輸入正確密碼 | 自動跳出 Google 登入視窗（若被擋，點按鈕即可） |
| 6 | 用白名單內的帳號登入 | 進入主畫面 |
| 7 | 用不在白名單的帳號登入 | 顯示「沒有權限」，到 <https://myaccount.google.com/connections> 看不到授權 |
| 8 | 登入後 30 分鐘內重新整理 | 不用輸入密碼，點一次「用 Google 登入」即可 |
| 9 | 登入後放著 31 分鐘不動 | 回到密碼門，顯示「已自動鎖定」 |
| 10 | 按「登出」 | 回到密碼門；myaccount 的授權清單裡不再有 DriverPlayer |
| 11 | 登入後放 55 分鐘以上並偶爾動一下滑鼠 | token 自動更新；若被瀏覽器擋，出現黃色「重新連線」提示，點一下就好 |
| 12 | F12 → Console | 沒有 token、沒有 CSP 錯誤 |
| 13 | F12 → Application → Local / Session Storage | 只有 `dp.lockout`、`dp.unlockedUntil`，沒有 token |
| 14 | Android Chrome 重做 4～10 | 結果相同 |
