/**
 * 所有可以調整的數值都集中在這個檔案。
 * 改完 commit 到 main，GitHub Actions 會自動重新部署。
 *
 * 第 3 階段新增：緩衝門檻（buffer）、預載（preload）、快取（cache）、卡頓診斷（stall）。
 * 這個檔案同時會被頁面與 Service Worker 載入，所以不能用任何 DOM API。
 */
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export const CONFIG = {
  /** 密碼門與鎖定 */
  auth: {
    /** 連續輸入錯誤幾次後鎖定 */
    maxFailedAttempts: 5,
    /** 鎖定多久（毫秒）：1 分鐘 */
    lockoutMs: 60 * 1000,
    /** 閒置多久自動鎖定（毫秒）：30 分鐘 */
    idleTimeoutMs: 30 * 60 * 1000,
    /**
     * 產生「新」雜湊時用的 PBKDF2 迭代次數（scripts/make-hash.mjs 會用到）。
     * 已經產生的雜湊字串裡會記錄自己的迭代次數，所以改這個值不會讓舊雜湊失效。
     */
    pbkdf2Iterations: 600_000,
  },

  /** Google 登入 */
  google: {
    /** 只要求「唯讀」雲端硬碟權限 */
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    /** token 到期前幾毫秒就先靜默更新：5 分鐘 */
    refreshBeforeExpiryMs: 5 * 60 * 1000,
  },

  /** Google Drive API（頁面與 Service Worker 共用，所以這個檔案不能用 DOM） */
  drive: {
    /** Service Worker 現在是獨立的一次建置（vite.sw.config.ts），可以直接 import 這個檔案，不必再維護兩份。測試時可用 VITE_DRIVE_API_BASE 指到本機假伺服器 */
    apiBase: import.meta.env.VITE_DRIVE_API_BASE || 'https://www.googleapis.com',
    /** 列資料夾一次抓幾筆（Drive 上限 1000） */
    pageSize: 1000,
  },

  /**
   * 開始播放前要先緩衝多少：太早開始播，網路稍微抖一下就會卡；等太久又讓人心急。
   * 四個條件任一個成立就開始播（秒數夠、或已下載的位元組夠）。
   */
  buffer: {
    /** 影片：前方已緩衝幾秒就開始播 */
    videoStartSeconds: 6,
    /** 影片：或是已經送出幾位元組就開始播（位元率很低的影片秒數會算得很慢） */
    videoStartBytes: 6 * MiB,
    /** 音訊：幾秒 */
    audioStartSeconds: 3,
    /** 音訊：幾位元組 */
    audioStartBytes: 1 * MiB,
  },

  /**
   * 預載：進入資料夾後，先把前幾個影音檔的「開頭」與「結尾」抓下來放進快取，
   * 點開時就能立刻播放（mp4 的索引常放在檔案結尾，所以結尾也要抓）。
   */
  preload: {
    /** Wi-Fi：預載列表中前幾個檔案 */
    wifiFiles: 20,
    /** Wi-Fi：每個檔案預載開頭多少位元組 */
    wifiHeadBytes: 4 * MiB,
    /** 行動網路：預載前幾個檔案（省流量，所以比較少） */
    cellularFiles: 5,
    /** 行動網路：每個檔案預載開頭多少位元組 */
    cellularHeadBytes: 2 * MiB,
    /** 每個檔案預載結尾多少位元組 */
    tailBytes: 1 * MiB,
    /** 同時最多幾個預載連線，避免搶走播放的頻寬 */
    maxConcurrent: 3,
    /** 播放停止讀取多久後才恢復預載（毫秒）：瀏覽器緩衝滿了就不再讀，這時預載可以自然接手 */
    resumeAfterIdleMs: 3000,
    /**
     * 判斷不出網路類型時當作哪一種。
     * Windows 桌機版 Chrome 不提供 navigator.connection.type，所以桌機會落到這個值；
     * 設為 'wifi'（ZL 2026-12-08 決定：桌機通常接 Wi-Fi／有線）。Android Chrome 會提供真正的網路類型，不受影響。
     * 想改回保守省流量就改成 'cellular'。
     */
    unknownNetworkAs: 'wifi' as 'cellular' | 'wifi',
  },

  /** 快取（Service Worker 的 Cache Storage + IndexedDB 索引） */
  cache: {
    /** 切成固定大小的區塊存放；區塊越小越精準但索引越多 */
    chunkSize: 1 * MiB,
    /** 預設上限 */
    defaultLimitBytes: 2 * GiB,
    /** 設定頁可調範圍：最小 */
    minLimitBytes: 256 * MiB,
    /** 設定頁可調範圍：最大 */
    maxLimitBytes: 50 * GiB,
  },

  /** 卡頓原因判斷：用「前方已緩衝幾秒」分辨是網路慢還是解碼慢 */
  stall: {
    /** 前方緩衝少於這個秒數 → 判定為網路跟不上 */
    networkSlowAheadSeconds: 1,
    /** 前方緩衝多於這個秒數卻還在卡 → 判定為解碼跟不上 */
    decodeAheadSeconds: 3,
  },

  /** 播放器操作體驗（第 4 階段）：快轉、音量、倍速、續播、播放清單 */
  playback: {
    /** 方向鍵 ←/→ 與鎖定畫面快轉鈕每次跳幾秒 */
    seekStepSeconds: 10,
    /** 方向鍵 ↑/↓ 每次調整的音量（0~1） */
    volumeStep: 0.1,
    /** 倍速選單的選項 */
    rates: [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3],
    /** 播到多少比例時，開始預載「下一個」檔案的開頭與結尾（0.7 = 70%），接著播時才不用等 */
    nextPreloadAtRatio: 0.7,
    /** 播放位置少於幾秒就不記（剛點開就關掉，沒有續播價值） */
    resumeMinSeconds: 5,
    /** 離結尾不到幾秒視為「已看完」，清掉紀錄，下次從頭播 */
    resumeEndGuardSeconds: 10,
    /** 最多記幾個檔案的位置，超過就刪最舊的，避免 localStorage 無限長大 */
    maxSavedPositions: 500,
    /** 播放中每隔多久記一次位置（毫秒）；暫停、拖曳、關閉時也會記 */
    savePositionEveryMs: 5000,
  },

  /**
   * 離線下載（第 5 階段）：把檔案存進瀏覽器的私有檔案系統（OPFS），沒網路也能播。
   * 這個檔案同時會被 Service Worker 載入（SW 要知道資料夾名稱），所以只能放純數值。
   */
  offline: {
    /** 每次向 Drive 要多大一段（Range）；越大請求越少，越小暫停時損失越少 */
    downloadChunkBytes: 8 * MiB,
    /** OPFS 裡存放下載檔的資料夾名稱 */
    dir: 'offline',
    /** 判斷「空間夠不夠」時，額外替瀏覽器與其他功能保留的空間 */
    safetyMarginBytes: 200 * MiB,
    /** 每寫入多少位元組就把檔案「關閉再重開」一次，確保資料真的落地（當機也只會損失這一段） */
    checkpointBytes: 256 * MiB,
  },

  /** 副檔名清單：Drive 常把 mkv / flac 標成 application/octet-stream，所以不能只看 mimeType */
  media: {
    video: ['mp4', 'm4v', 'mkv', 'webm', 'mov'],
    audio: ['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus'],
    subtitle: ['srt', 'vtt'],
  },
} as const;

/**
 * 建置時由 GitHub Actions Secrets 注入的值（本機開發則來自 .env.local）。
 * 這些都不是明文密碼：密碼和 email 只以雜湊形式存在。
 */
// 包成 @__PURE__ 的函式呼叫：Service Worker 不使用它，建置時才會被整段移除，不會多帶進 sw.js
export const BUILD_SECRETS = /* @__PURE__ */ (() => ({
  passwordHash: import.meta.env.VITE_PASSWORD_HASH ?? '',
  emailHashes: (import.meta.env.VITE_EMAIL_HASHES ?? '')
    .split(',')
    .map((s: string) => s.trim())
    .filter(Boolean),
  googleClientId: import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '',
}))();

/** 缺少哪些設定（用來在畫面上提示，而不是讓網站默默壞掉） */
export function missingSecrets(): string[] {
  const missing: string[] = [];
  if (!BUILD_SECRETS.passwordHash) missing.push('VITE_PASSWORD_HASH');
  if (BUILD_SECRETS.emailHashes.length === 0) missing.push('VITE_EMAIL_HASHES');
  if (!BUILD_SECRETS.googleClientId) missing.push('VITE_GOOGLE_CLIENT_ID');
  return missing;
}
