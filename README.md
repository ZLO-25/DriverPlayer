# DriverPlayer

部署在 GitHub Pages 的個人播放器，直接串流播放 Google 雲端硬碟裡的影片與音訊。
純靜態網站，沒有後端：瀏覽器直接用你的 Google 授權向 Drive API 拿資料。

```
[瀏覽器頁面]
  ① 密碼門 → ② Google 登入（drive.readonly）→ ③ email 白名單
        │ ④ 資料夾瀏覽 → 點檔案播放，並把 access token 交給 Service Worker
        ▼
[Service Worker] 攔截 /stream/{fileId} → 先查區塊快取 → 缺的才 Range 請求 Drive → 回傳給 <video>/<audio>
                 資料夾預載、LRU 快取也在這裡
```

目前進度：**第 5 階段（全部階段完成）**（離線下載到瀏覽器私有空間、離線模式、PWA 可安裝到主畫面與 app shell 預先快取；第 4 階段的續播、倍速、快捷鍵、播放清單與自動下一個、字幕、鎖定畫面控制；第 3 階段的預載與區塊快取、第 2 階段的資料夾瀏覽與串流、第 1 階段的登入與密碼門已完成）。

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
vite.config.ts                 頁面建置：CSP 設定
vite.sw.config.ts              Service Worker 的獨立建置（輸出單一檔案 dist/sw.js）
vite.shared.ts                 兩個建置共用的 base path（/DriverPlayer/）
scripts/make-hash.mjs          產生密碼 / email 雜湊
scripts/make-icons.cjs         用 Playwright 把 public/icons/icon.svg 轉成三張 PNG 圖示（開發用，產生後直接 commit）
scripts/shell-manifest.mjs     建置 SW 時算出 app shell 預先快取清單與版本字串
public/manifest.webmanifest    PWA 設定（名稱、圖示、standalone）
public/icons/                  PWA 圖示（icon.svg 與三張 PNG）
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
  player/player.ts             播放器：開播門檻、緩衝條、統計列、卡頓診斷、快捷鍵、倍速、播放清單
  player/resume.ts             續播位置（localStorage）
  player/subtitles.ts          字幕搜尋、Big5/GBK 解碼、SRT 轉 VTT
  player/mediaSession.ts       鎖定畫面／耳機按鈕控制
  preload/policy.ts            預載策略：偵測網路類型、決定預載幾個檔案
  shared/messages.ts           頁面與 Service Worker 的訊息型別
  shared/offlineDb.ts          離線下載清單（IndexedDB 'dp-offline'，頁面與 SW 共用）
  offline/store.ts             OPFS 檔案存取、可用空間估算
  offline/downloader.ts        下載器：Range 分段、暫停／續傳、佇列
  pwa/install.ts               「安裝到主畫面」按鈕支援
  sw/sw.ts                     Service Worker 進入點（建置成 dist/sw.js），分派訊息
  sw/stream.ts                 /stream/ 處理：快取優先、缺的向 Drive 要
  sw/chunkCache.ts             區塊快取 + LRU（Cache Storage）
  sw/db.ts                     IndexedDB 極簡封裝（快取索引、設定）
  sw/preload.ts                預載佇列（最多 3 個並行，播放時讓路）
  sw/drive.ts                  帶 token 的 Drive Range 請求（401 / 403 重試）
  sw/token.ts                  token 與「是否已解鎖」旗標（只放記憶體）
  sw/stats.ts                  網速統計與「播放是否忙碌」
  sw/register.ts               頁面端橋接：註冊 SW、同步 token、送訊息、查快取用量
  ui/                          畫面（含 browser.ts 資料夾瀏覽器、settings.ts 設定頁、offline.ts 離線頁）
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

## 預載與快取怎麼運作

### 區塊快取 + LRU

```
 檔案（例如 16 MB）依 chunkSize（1 MiB）切成固定區塊：
   ┌──────┬──────┬──────┬──────┬ … ┬──────┬───┐
   │ c0   │ c1   │ c2   │ c3   │   │ c14  │c15│   ← 最後一塊可以比較短
   └──────┴──────┴──────┴──────┴ … ┴──────┴───┘
     ▲已快取        ▲沒有         ▲已快取（結尾，放 mp4 索引）

 播放 Range: bytes=S-E：
   逐塊往後走 ─┬─ 這塊在快取 ──▶ 直接讀，切出需要的部分
               └─ 這塊沒有   ──▶ 向 Drive 要「連續缺的那一段」，
                                 邊下載邊送給播放器；湊滿一整塊才寫進快取

 位元組 → Cache Storage 'dp-chunks-v1'      索引（用量、最後存取時間、檔案總長度）→ IndexedDB 'dp-cache'

 LRU：每次讀 / 寫區塊都記下 lastAccess。寫入後若總量 > 上限，
      從 lastAccess 最舊的開始刪，直到 ≤ 上限的 90%。
```

- 快取只在「解鎖」期間提供內容：鎖定、閒置鎖定、登出時頁面會通知 SW，之後 `/stream/` 一律回 401
  （SW 被瀏覽器終止重啟後會向頁面詢問目前是否解鎖）。
- 如果某個檔案在雲端被換成別的內容（總長度不同），該檔案的快取會自動作廢。

### 預載佇列：播放優先

```
 進入資料夾（直接含影音檔）
   │ 依網路類型挑前 N 個檔案，每個檔案兩段：開頭 headBytes、結尾 tailBytes
   ▼
 佇列 [A 開頭][A 結尾][B 開頭][B 結尾] …         同時最多 3 個 Drive 請求
   │
   │ 使用者開始播放（有人在讀 /stream/）
   ├──▶ 立刻中止所有預載請求，工作塞回佇列最前面
   │
   │ 播放連續 3 秒沒有再讀取（瀏覽器緩衝已滿，或已暫停）
   └──▶ 預載自動繼續（resumeAfterIdleMs）

 進入另一個資料夾 / 回首頁 / 設定頁 / 鎖定 / 登出 ──▶ 取消預載
```

### 開播緩衝門檻

```
 設定 src 後不立刻播放，畫面顯示「緩衝中… 3.2 / 6 秒」
   以下任一條件成立就開始播：
     ① 前方已緩衝 ≥ 6 秒（音訊 3 秒）
     ② 已送出 ≥ 6 MiB（音訊 1 MiB）
     ③ readyState = HAVE_ENOUGH_DATA
     ④ 整個檔案已經載入（檔案很短）
   被瀏覽器的自動播放政策擋下 → 顯示「▶ 開始播放」按鈕
 （只管第一次開播；之後拖曳進度條交給瀏覽器）
```

### 卡頓原因判斷

| 卡頓時「前方已緩衝」 | 顯示 | 意思 |
|---|---|---|
| < 1 秒 | 卡頓原因：網路 | 資料還沒到，下載速度跟不上影片位元率 |
| ≥ 3 秒（或掉格數快速增加） | 卡頓原因：解碼 | 資料都下載好了，裝置解碼跟不上（HEVC、4K 常見） |

### 新增的設定值（`src/config.ts`）

| 設定 | 預設 | 說明 |
|---|---|---|
| `buffer.videoStartSeconds` / `videoStartBytes` | 6 秒 / 6 MiB | 影片開播門檻 |
| `buffer.audioStartSeconds` / `audioStartBytes` | 3 秒 / 1 MiB | 音訊開播門檻 |
| `preload.wifiFiles` / `wifiHeadBytes` | 20 個 / 4 MiB | Wi-Fi 預載的檔案數與每檔開頭大小 |
| `preload.cellularFiles` / `cellularHeadBytes` | 5 個 / 2 MiB | 行動網路（或省流量模式）的對應值 |
| `preload.tailBytes` | 1 MiB | 每檔預載結尾大小（mp4 索引常在檔尾） |
| `preload.maxConcurrent` | 3 | 預載同時連線數上限 |
| `preload.resumeAfterIdleMs` | 3000 | 播放停止讀取多久後恢復預載 |
| `preload.unknownNetworkAs` | `'wifi'` | 判斷不出網路類型時當作哪一種 |
| `cache.chunkSize` | 1 MiB | 區塊大小 |
| `cache.defaultLimitBytes` | 2 GiB | 預設快取上限（設定頁可改，存在 IndexedDB） |
| `cache.minLimitBytes` / `maxLimitBytes` | 256 MiB / 50 GiB | 設定頁可調範圍 |
| `stall.networkSlowAheadSeconds` | 1 | 低於此秒數判定為網路慢 |
| `stall.decodeAheadSeconds` | 3 | 高於此秒數仍卡判定為解碼慢 |

### Windows 桌機的網路類型限制

預載策略靠 `navigator.connection.type` 區分 Wi-Fi 與行動網路，但 **Windows 桌機版 Chrome 不提供 `type`**
（值是 `undefined`），所以桌機會落到 `preload.unknownNetworkAs`。目前設為 `'wifi'`（20 個檔案、每個開頭 4 MiB），
因為桌機通常接 Wi-Fi 或有線網路；Android Chrome 會提供真正的網路類型，不受這個設定影響。
如果想改回保守省流量，把 `src/config.ts` 的

```ts
unknownNetworkAs: 'wifi' as 'cellular' | 'wifi',
```

改成 `'cellular'`，commit 到 main 重新部署即可。瀏覽器開啟「省流量模式」（`saveData`）時一律當作行動網路。
設定頁會顯示目前判斷的結果（Wi-Fi / 行動網路 / 判斷不出來→當作…）。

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

## 第 5 階段功能說明

### 離線下載

在資料夾列表，影片與音訊檔旁邊有一顆小按鈕 ⬇️。按下去會先展開確認面板，顯示
「檔案大小 X GB · 可用空間 Y GB」；空間不夠會顯示「空間不足」並禁用「下載」。
可用空間 = 瀏覽器配額 − 已用 − 預留的安全空間（預設 200 MiB）。

```
 頁面（下載器）                          Drive
   │  Range: bytes=0-8MiB   ───────────▶ │
   │  ◀────────────────────── 206 資料 ─ │
   ▼
 寫進 OPFS 檔案 offline/<fileId>（瀏覽器私有檔案空間）
   │  每段完成 → 把 bytesDone 記進 IndexedDB 'dp-offline'
   ▼
 播放時：<video> ──Range──▶ Service Worker
                              ├─ 清單說「已下載完成」且檔案完整？ ──▶ 直接從 OPFS 回應（不需要網路與 token）
                              └─ 否 ──▶ 原本的快取優先串流（第 2、3 階段）
```

- **一次下載一個**，其餘排隊（先進先出）。到「⬇️ 離線」頁可以暫停、繼續、刪除（刪除要點兩次確認），也能直接按「播放」，播放清單就是已下載完成的項目。
- **暫停 / 繼續**：暫停會立刻中斷連線並把已寫入的資料存好；繼續時從上次的位置接著要，不是重來。
- **離線檔案是放在你這台裝置的瀏覽器裡**，不會上傳到任何地方。清單裡會存檔名與進度（為了離線時能顯示名稱），不存 token。
- 設定頁會顯示離線檔案佔用的空間，並有「刪除所有離線檔案」（也是兩段確認）。

**限制（請先知道）**

| 限制 | 說明 |
|---|---|
| 頁面必須保持開啟 | 下載是由開著的頁面執行的，**不是背景下載**。關掉分頁、關掉 App、手機螢幕休眠太久都可能中斷；回來按「繼續」就會接著下載。鎖定或登出（token 會消失）也會暫停。 |
| 儲存空間配額 | 瀏覽器給網站的空間有上限（通常是磁碟剩餘空間的一部分）。空間不足時下載會顯示錯誤。 |
| 可能被清掉 | 如果瀏覽器判定空間吃緊，沒有「永久保存」的網站資料可能被清除（Android 上特別常見）。第一次下載時會要求永久保存；被拒絕時，重要檔案請定期確認還在。 |
| 部分瀏覽器不支援 | 需要 OPFS（Chrome / Edge / Android Chrome 都支援）。不支援時按下載會顯示提示。 |

### PWA（可安裝、離線開啟）

- 網站有 `manifest.webmanifest` 與圖示，可以像 App 一樣安裝到主畫面，開啟時沒有網址列（standalone）。
- Service Worker 會把「頁面本身」（HTML、JS、CSS、圖示）預先快取，所以**飛航模式也打得開網站**。開啟頁面時是網路優先（3 秒沒回應就用快取），網站更新後下次連線就會拿到新版。
- 有新版本時，畫面下方會出現「有新版本，重新整理即可更新」，按「重新整理」即可（不會打斷正在播放的內容）。
- 瀏覽器判定可安裝時，頂端會多一顆「安裝到主畫面」。

**Android 安裝方式**：用 Chrome 開啟網站 → 右上角選單 → 「安裝應用程式」（或「加到主畫面」）→ 確認。

**離線模式流程**（飛航模式、沒網路時）：

```
開啟 App / 網頁（從快取載入）
   │
   ▼
輸入密碼（密碼比對是在本機做的，不需要網路）
   │
   ▼
Google 登入畫面（登不進去，會看到「沒有網路…」提示）
   │  按「離線模式（只看已下載的檔案）」
   ▼
離線清單：只能播放已下載的檔案（資料夾等網址會顯示「離線模式：只能播放已下載的檔案」）
```

離線模式沒有 Google token，所以不能瀏覽雲端硬碟、也不能下載；閒置鎖定依然有效，「鎖定」按鈕會回到密碼門。

### 第 5 階段新增的設定值（`src/config.ts` 的 `offline`）

| 設定 | 預設 | 說明 |
|---|---|---|
| `downloadChunkBytes` | 8 MiB | 每次向 Drive 要多大一段 |
| `dir` | `offline` | OPFS 內放下載檔的資料夾名稱 |
| `safetyMarginBytes` | 200 MiB | 計算可用空間時預留、不使用的空間 |
| `checkpointBytes` | 256 MiB | 每寫入這麼多就關閉再重開檔案，確保資料落地（當機時最多損失這一段） |

### 重新產生圖示

改了 `public/icons/icon.svg` 之後，在有 Playwright 的電腦上執行 `node scripts/make-icons.cjs` 會重新產生三張 PNG（再 commit）。

---

## 第 5 階段測試清單

> 一樣用 `npm run build && npm run preview` 或正式網址測。

| # | 測試 | 預期結果 |
|---|---|---|
| 1 | 在資料夾列表按某影片旁的 ⬇️ | 展開面板顯示「檔案大小 … · 可用空間 …」；按「取消」收起；空間不夠時顯示「空間不足」且「下載」不能按 |
| 2 | 按「下載」，到「⬇️ 離線」頁 | 看到進度條、百分比與網速；完成後按鈕變 ✅，列表上也是 ✅ |
| 3 | 下載到一半按「暫停」，再按「繼續」，F12 → Network 看 Range | 繼續的第一個 Range 起點是暫停的位置（不是 0）；最後檔案可以播放 |
| 4 | 一次加入兩個下載 | 一個下載中、一個排隊中，前一個完成才開始下一個 |
| 5 | 已下載完成的檔案按「播放」 | 能播放、可拖曳；Network 沒有對 googleapis 的請求 |
| 6 | 開啟飛航模式，重新整理（或從主畫面開啟 App）→ 輸入密碼 | 登入畫面顯示「沒有網路連線…」提示；按「離線模式」進入離線清單，已下載的檔案可播放 |
| 7 | 離線模式下手動改網址到 `#/f/root` | 顯示「離線模式：只能播放已下載的檔案」 |
| 8 | 刪除單一下載（要點兩次）；設定頁看「離線檔案佔用」 | 刪除後佔用減少；設定頁「刪除所有離線檔案」點兩次後歸零 |
| 9 | Android Chrome：選單 → 安裝應用程式，從主畫面開啟 | 以獨立視窗（沒有網址列）開啟，圖示正確 |
| 10 | 部署新版後，已安裝的 App 重新開啟（或重新整理一次） | 畫面下方出現「有新版本，重新整理即可更新」，按下後載入新版 |
| 11 | 下載中閒置鎖定（或按登出） | 下載暫停；重新登入後到離線頁按「繼續」可接續 |
| 12 | F12 → Console | 沒有 token、檔名或清單輸出 |

---

## 第 4 階段功能說明

### 續播
- 播放中每 5 秒、暫停、拖曳、關閉播放器、離開頁面時，把位置記在 localStorage（`dp.pos.<fileId>`）；只存檔案 id、秒數與時間，不存檔名。
- 播放不到 5 秒不記；離結尾不到 10 秒或播完就刪除紀錄（下次從頭播）；最多記 500 個檔案，超過刪最舊的。
- 再次開啟同一檔案會自動跳到上次位置，播放器下方顯示「從 12:34 繼續播放」與「從頭播放」按鈕。

### 倍速與快捷鍵
倍速選單 0.5x～3x（保持音調不變），選擇會記住並套用到之後每個檔案。播放器開著時的快捷鍵（焦點在輸入框／下拉選單或按住 Ctrl/Alt/Shift/Meta 時不作用）：

| 按鍵 | 動作 |
|---|---|
| 空白鍵 | 播放 / 暫停 |
| ← / → | 快退 / 快轉 10 秒 |
| ↑ / ↓ | 音量 ±10% |
| F | 全螢幕（影片；音訊無作用） |

每次操作畫面上會短暫顯示提示（例如「+10 秒」「音量 70%」）。

### 播放清單
播放清單 = 目前列表裡的影音檔（依畫面順序）。播放器有「上一個／下一個」按鈕與「自動播下一個」勾選（預設開、會記住）；播完自動跳到下一個（網址會跟著變，上一頁可用）。
播到 70% 時，會請 Service Worker 預載下一個檔案的開頭與結尾（大小依目前網路模式），插在預載佇列最前面，但仍會對播放讓路：瀏覽器緩衝滿了、讀取暫停時才下載（可在 DevTools → Network 看到）。

### 字幕
- 命名規則：與影片**同主檔名**的 `.srt` / `.vtt`，或主檔名加語言後綴，例如 `movie.mp4` ↔ `movie.srt`、`movie.zh-TW.srt`、`movie.en.vtt`，放在同一個資料夾。
- 自動偵測編碼：先試 UTF-8，失敗改 Big5，再改 GBK（中文字幕常見）；Big5 與 GBK 有時無法完全區分，若出現亂碼請轉成 UTF-8。
- SRT 會自動轉成 WebVTT。有字幕時出現「字幕：開/關」按鈕，第一個字幕預設顯示。

### 鎖定畫面控制與背景播放（Media Session）
播放時會設定標題（檔名）、演出者（資料夾名稱）與專輯（DriverPlayer），鎖定畫面／通知列／藍牙耳機可以播放、暫停、快轉快退、拖曳進度、上一個、下一個。
- **音訊**：Android 關螢幕後會繼續播放。
- **影片**：Android Chrome 在背景（切到別的 App、關螢幕）會暫停影片，這是瀏覽器限制，網頁無法繞過。想邊做別的事邊看，請按播放器的「子母畫面」（PiP）按鈕（瀏覽器支援時才會出現）。

### 第 4 階段新增的設定值（`src/config.ts` 的 `playback`）

| 設定 | 預設 | 說明 |
|---|---|---|
| `seekStepSeconds` | 10 | ←/→ 與鎖定畫面快轉的秒數 |
| `volumeStep` | 0.1 | ↑/↓ 每次音量變化 |
| `rates` | 0.5～3 | 倍速選項 |
| `nextPreloadAtRatio` | 0.7 | 播到幾成開始預載下一個 |
| `resumeMinSeconds` | 5 | 少於這個秒數不記位置 |
| `resumeEndGuardSeconds` | 10 | 離結尾少於這個秒數視為看完 |
| `maxSavedPositions` | 500 | 最多記幾個檔案的位置 |
| `savePositionEveryMs` | 5000 | 播放中記錄位置的間隔 |

---

## 第 4 階段測試清單

| # | 測試 | 預期結果 |
|---|---|---|
| 1 | 播放影片到一半，關掉播放器（或重新整理）再開同一檔 | 自動跳到上次位置，顯示「從 mm:ss 繼續播放」；按「從頭播放」回到 0 |
| 2 | 看完一個檔案再重開 | 從頭播放（紀錄已刪） |
| 3 | 選 1.5x，再開另一個檔案、重新整理 | 速度維持 1.5x，音調不變 |
| 4 | 逐一測空白鍵、←、→、↑、↓、F | 各自生效且只作用一次（點過原生控制列後也一樣）、頁面不捲動、畫面出現短暫提示；在下拉選單上按鍵不會觸發 |
| 5 | 勾選「自動播下一個」播到結尾 | 自動跳到下一個檔案，網址改變，按上一頁回到前一個；取消勾選後重新整理仍是取消 |
| 6 | 播到 70%，F12 → Network | 看到下一個檔案的開頭與結尾 Range 請求（緩衝滿、暫停讀取後才出現） |
| 7 | 資料夾放 UTF-8 的 `影片.srt` 與 Big5 編碼的 `影片.zh-TW.srt` | 字幕正確顯示中文、無亂碼；「字幕：開/關」可切換 |
| 8 | Android Chrome 播放後鎖定畫面 | 鎖定畫面有標題與播放/暫停/快轉/上下一個控制；音訊關螢幕後繼續播 |
| 9 | Android 播放影片時按「子母畫面」再切到別的 App | 影片以小視窗繼續播放 |
| 10 | F12 → Console | 沒有 token、檔名或清單輸出 |

---

## 第 3 階段測試清單

> 一樣用 `npm run build && npm run preview` 或正式網址測。建置現在是兩段（頁面 + `sw.js`），`npm run build` 會一次做完。

| # | 測試 | 預期結果 |
|---|---|---|
| 1 | Wi-Fi 或 Windows 電腦，進入含 30 個以上影片的資料夾，F12 → Network 篩選 `googleapis` | 約 20 個檔案各有一個 `Range: bytes=0-4194303` 與一個檔尾的請求；設定頁的預載狀態從排隊變成完成 |
| 2 | 行動網路（Android 用行動數據，或開省流量模式）重做 1 | 只預載 5 個檔案，開頭請求是 `bytes=0-2097151` |
| 3 | 預載進行中看 Network | 同時進行中的 Drive 請求不超過 3 個 |
| 4 | 預載進行中點開一個影片播放 | 預載請求立刻被取消（Network 顯示 cancelled），播放速度不受影響；影片緩衝滿、暫停約 3 秒後預載自動繼續 |
| 5 | 第二次開啟已預載的檔案（開頭已在快取） | 幾乎立刻開始播放；Network 只看到開頭之後的 Range，開頭 4 MiB 沒有再下載 |
| 6 | 開啟影片 | 先顯示「緩衝中… x / 6 秒」，達標後才自動開始播放；音訊門檻是 3 秒 |
| 7 | 播放時看畫面 | 緩衝條（淺色 = 已緩衝、細線 = 目前位置，點擊可跳轉）與「網速 · 前方已緩衝 · 卡頓 · 掉格」統計列 |
| 8 | 設定頁把快取上限調成 0.5 GB、播放多個大檔超過 0.5 GB | 快取用量不會超過上限；最久沒看的檔案先被清掉（再開它會重新下載） |
| 9 | 設定頁 | 顯示「快取已用 / 上限」、整個網站用量與配額、是否永久保存（可按鈕要求）、目前網路模式與預載狀態；數字與 F12 → Application → Storage 大致吻合 |
| 10 | 按「清除快取」 | 第一次按變成「再按一次確認清除」，再按才清；用量歸零 |
| 11 | 用 Chrome DevTools 把網路限速成 Slow 3G 後播放 | 卡頓時顯示「卡頓原因：網路…」 |
| 12 | 播放 4K 或 HEVC 高位元率檔案（本機網路夠快）而畫面卡 | 顯示「卡頓原因：解碼…」，掉格數增加 |
| 13 | 5 GB 大檔拖到 80% | 2 秒內開始播放，Network 的新 Range 起點在 80% 附近（有快取機制後仍然如此），舊請求被取消 |
| 14 | 播放超過 1 小時（token 到期） | 照樣不中斷（SW 向頁面要新 token）；預載中途 token 到期也會自動換新 |
| 15 | 閒置鎖定或登出後，在另一個分頁網址列直接開 `/DriverPlayer/stream/<已快取的 id>` | 回 401，不會吐出快取內容 |
| 16 | F12 → Console | 沒有 token、檔名或清單輸出 |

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

---

## 自動化測試（給開發者）

不需要真的 Google 帳號：測試會啟動一個「模擬 Drive」伺服器（`tests/mock-drive/server.mjs`），
並把 Google 登入換成假的，用 Playwright 驅動 Chromium 實際播放。

```
Playwright(Chromium) ──▶ 測試版網站 (vite preview :4173)
                              │ Service Worker
                              ▼
                        模擬 Drive (:4300)  ← 可限速、模擬 401 / 403、記錄每個 Range 請求
```

```bash
bash tests/make-fixtures.sh   # 產生測試影音檔（需要 ffmpeg，約 140 MB，不會 commit）
npm run test:e2e              # 依序跑第 2～5 階段（共 66 項）
```

| 檔案 | 測什麼 |
|---|---|
| `tests/e2e/stage2.cjs` | 資料夾瀏覽、串流、拖曳 80%、token 過期、SW 重啟、格式錯誤、閒置鎖定 |
| `tests/e2e/stage3.cjs` | Wi-Fi／行動網路預載量、同時 3 個、播放讓路、LRU、起播門檻、卡頓原因 |
| `tests/e2e/stage4.cjs` | 續播、倍速、快捷鍵、播放清單、70% 預載下一個、UTF-8／Big5 字幕、Media Session |
| `tests/e2e/stage5.cjs` | 離線下載、暫停續傳（內容比對 SHA-256）、飛航模式播放、PWA 資源 |
