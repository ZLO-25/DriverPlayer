# DriverPlayer

部署在 GitHub Pages 的個人播放器，直接串流播放 Google 雲端硬碟裡的影片與音訊。
純靜態網站，沒有後端：瀏覽器直接用你的 Google 授權向 Drive API 拿資料。

```
[瀏覽器頁面]
  ① 密碼門 → ② Google 登入（drive.readonly）→ ③ email 白名單
        │ ④ 資料夾瀏覽 → 點檔案播放，並把 access token 交給 Service Worker
        ▼
[Service Worker] 攔截 /stream/{fileId} → Range 請求 Drive → 回傳給 <video>/<audio>
```

目前進度：**第 2 階段**（資料夾瀏覽、Service Worker 串流播放；第 1 階段的登入與密碼門已完成）。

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

> 串流播放依賴 Service Worker（`/DriverPlayer/sw.js`），`npm run dev` 不會產生它。
> **測試播放請用 `npm run build && npm run preview`。**dev 模式只能看資料夾瀏覽。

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
  router.ts                    #/ hash 路由（GitHub Pages 沒有 SPA 改寫，所以不用真路徑）
  drive/api.ts                 Drive API 客戶端（401 自動換 token 重試、metadata 快取）
  drive/mediaTypes.ts          判斷影片/音訊/字幕、自然排序
  player/player.ts             <video>/<audio> 播放器、錯誤說明、網速顯示
  shared/messages.ts           頁面與 Service Worker 的訊息型別
  sw/sw.ts                     Service Worker（建置成 dist/sw.js）
  sw/register.ts               頁面端橋接：註冊 SW、同步 token
  ui/                          畫面（含 browser.ts 資料夾瀏覽器）
```

## 串流播放怎麼運作

```
 <video src="/DriverPlayer/stream/<fileId>">
        │  GET  Range: bytes=800000000-        ← 瀏覽器自己決定要哪一段
        ▼
 Service Worker（攔截 /stream/）
        │  GET https://www.googleapis.com/drive/v3/files/<id>?alt=media
        │      Authorization: Bearer <token>   Range: bytes=800000000-
        ▼
 Google Drive ──▶ 206 Partial Content + Content-Range ──▶ SW ──▶ <video>
```

- **為什麼拖曳進度條不會從頭下載**：<video> 拖到 80% 時，會取消舊請求並發出新的
  `Range: bytes=<80% 位置>-`。SW 把這個 Range 原封不動轉給 Drive，Drive 只回傳那一段（206）。
  同時 SW 把「舊請求被取消」的訊號（`AbortSignal`）傳給 Drive 的 fetch，所以舊位置的下載會立刻停掉，
  不會繼續佔頻寬。
- **為什麼要有 Service Worker**：`<video>` 不能自己加 `Authorization` 標頭，Drive 又需要 token；
  SW 能攔截請求、補上標頭，而且 token 只存在頁面與 SW 的記憶體裡，不落地到任何儲存空間。
- **為什麼 SW 重啟後會重新要 token**：瀏覽器會在 SW 閒置時把它終止，記憶體跟著消失（token 也沒了）。
  下次請求來時 SW 發現沒有 token，就向開著的頁面發 `need-token`，頁面靜默更新後回覆；
  Drive 回 401 時也一樣（強制要新的）。頁面關著就拿不到 token，所以要保持分頁開啟。

## 格式相容表

瀏覽器能不能播取決於「封裝（容器）」與「編碼（codec）」兩層，副檔名不能代表一切。

| 容器 / 編碼 | Windows Chrome | Android Chrome | 備註 |
|---|---|---|---|
| mp4 H.264 + AAC | ✅ | ✅ | 最通用 |
| mp4 HEVC (H.265) | ⚠️ 需硬體解碼 | ✅ 多數有硬體解碼的機型 | Windows 需 Chrome 107+，且有 Intel 6 代以上 / NVIDIA / AMD 的 HEVC 解碼；沒有就是「只有聲音沒畫面」 |
| mp4 AV1 | ✅（Chrome 70+） | ✅ 視機型效能 | 舊手機可能卡頓 |
| webm VP8 / VP9 / AV1 | ✅ | ✅ | |
| mkv | ⚠️ | ⚠️ | Chrome 只在編碼支援時能播 Matroska：H.264 / VP9 / AV1 影像 + AAC / Opus / Vorbis / MP3 / FLAC 音訊。AC3 / DTS / TrueHD 音訊會失敗；PGS / ASS 字幕不影響播放 |
| mov（H.264） | ⚠️ 通常可以 | ⚠️ 通常可以 | 取決於內部編碼 |
| mp3 / m4a (AAC) / flac / wav / ogg / opus | ✅ | ✅ | |

**怎麼確認自己的裝置支援什麼**：
- 在 Chrome 開 `chrome://gpu`，看「Video Decode」是否為硬體加速（Hardware accelerated）。
- 播放時開 `chrome://media-internals`，點該影片，可以看到實際使用的解碼器與錯誤原因。

**播不出來怎麼辦**：
1. 點錯誤訊息裡的「在 Google 雲端開啟」，用 Google 自己的播放器看（它會轉檔）。
2. 在自己電腦用 ffmpeg 轉封裝（不重新編碼，很快、不損畫質）：
   ```bash
   ffmpeg -i in.mkv -c copy out.mp4
   # 想讓拖曳更快開始，把索引搬到檔案開頭：
   ffmpeg -i in.mkv -c copy -movflags +faststart out.mp4
   ```
   音訊是 AC3 / DTS 的話要轉音訊：`ffmpeg -i in.mkv -c:v copy -c:a aac out.mp4`。

---

## 第 2 階段測試清單

> 先用 `npm run build && npm run preview` 或正式網址測，dev 模式沒有 Service Worker。

| # | 測試 | 預期結果 |
|---|---|---|
| 1 | 登入後看起始頁 | 兩個入口：「我的雲端硬碟」、「與我共用」 |
| 2 | 進入多層資料夾 | 麵包屑顯示 我的雲端硬碟 › A › B，可點回上層；資料夾在前、檔名自然排序（第2集在第10集前） |
| 3 | 進入「與我共用」的資料夾 | 麵包屑以「與我共用」開頭 |
| 4 | 點一個 mp4 | 播放器出現在列表上方並自動播放，下方顯示「網速 x MB/s」，列表仍可點下一個 |
| 5 | 拖到大檔（數 GB）的 80% | 2 秒內開始播放；F12 → Network 看到新的 Range 請求從約 80% 位置開始，沒有從 0 重新下載，舊請求被取消 |
| 6 | 播放 HEVC 或不支援的 mkv | 顯示中文原因與「在 Google 雲端開啟」連結 |
| 7 | 播放超過 1 小時（token 到期） | 播放不中斷（SW 向頁面要新 token）；若出現黃色「重新連線」點一下即可 |
| 8 | 播放中按 Shift+F5 強制重新整理，再點播放 | 頁面會自動多重整一次，之後可正常播放 |
| 9 | Android Chrome 重做 2、4、5、6 | 結果相同，列表在手機寬度下好點 |
| 10 | 連續播放 35 分鐘以上不碰畫面 | 不會觸發閒置鎖定；暫停超過 30 分鐘才會鎖 |
| 11 | 鎖定或登出 | 播放停止，網址回到 `#/`，Network 不再有 Drive 下載 |
| 12 | F12 → Application | Local / Session Storage、IndexedDB、Cache 裡都沒有 token |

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
