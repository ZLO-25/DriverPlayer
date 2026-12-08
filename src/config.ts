/**
 * 所有可以調整的數值都集中在這個檔案。
 * 改完 commit 到 main，GitHub Actions 會自動重新部署。
 *
 * 之後的階段（緩衝門檻、預載數量、快取上限…）也會加在這裡。
 */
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
    /** 注意：src/sw/sw.ts 為了維持單一檔案有同樣預設值，改這裡要一起改。測試時可用 VITE_DRIVE_API_BASE 指到本機假伺服器 */
    apiBase: import.meta.env.VITE_DRIVE_API_BASE || 'https://www.googleapis.com',
    /** 列資料夾一次抓幾筆（Drive 上限 1000） */
    pageSize: 1000,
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
export const BUILD_SECRETS = {
  passwordHash: import.meta.env.VITE_PASSWORD_HASH ?? '',
  emailHashes: (import.meta.env.VITE_EMAIL_HASHES ?? '')
    .split(',')
    .map((s: string) => s.trim())
    .filter(Boolean),
  googleClientId: import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '',
};

/** 缺少哪些設定（用來在畫面上提示，而不是讓網站默默壞掉） */
export function missingSecrets(): string[] {
  const missing: string[] = [];
  if (!BUILD_SECRETS.passwordHash) missing.push('VITE_PASSWORD_HASH');
  if (BUILD_SECRETS.emailHashes.length === 0) missing.push('VITE_EMAIL_HASHES');
  if (!BUILD_SECRETS.googleClientId) missing.push('VITE_GOOGLE_CLIENT_ID');
  return missing;
}
