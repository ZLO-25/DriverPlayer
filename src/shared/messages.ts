/**
 * 頁面與 Service Worker 之間的訊息格式。
 * 兩邊都會 import 這個檔案，所以這裡只能放純型別與常數，不能用 DOM 或 WebWorker 專屬型別。
 */

/** 檔案的基本資訊：SW 回答 Range 請求（要知道總長度）與預載時需要 */
export interface FileMeta {
  fileId: string;
  size: number;
  mimeType: string;
}

/** 快取使用狀況（get-cache-stats 的回覆） */
export interface CacheStats {
  usedBytes: number;
  limitBytes: number;
  chunkCount: number;
  fileCount: number;
}

/** 頁面 → SW */
export type PageToSw =
  | { type: 'token'; accessToken: string; expiresAt: number }
  | { type: 'clear-token' }
  /** 密碼門通過後 unlocked=true；鎖定或登出時 false。鎖定中 SW 不會回應任何 /stream/ 請求 */
  | { type: 'session'; unlocked: boolean }
  /** 取代先前的預載佇列（進入另一個資料夾就會取消舊資料夾的預載） */
  | { type: 'preload'; files: FileMeta[]; headBytes: number; tailBytes: number; maxConcurrent: number }
  | { type: 'cancel-preload' }
  /** 播到一定比例時預載「下一個」：工作插在佇列最前面，不取消資料夾預載；仍會對播放讓路 */
  | { type: 'preload-next'; file: FileMeta; headBytes: number; tailBytes: number }
  /** 以下三個若附帶 MessagePort，SW 會用最新的 CacheStats 回覆 */
  | { type: 'set-cache-limit'; bytes: number }
  | { type: 'clear-cache' }
  | { type: 'get-cache-stats' }
  | ({ type: 'file-meta' } & FileMeta);

/** SW → 頁面 */
export type SwToPage =
  | { type: 'need-token'; force: boolean }
  | { type: 'net-stats'; fileId: string; bytesPerSec: number; servedBytes: number }
  | { type: 'stream-error'; fileId: string; status: number; reason: string }
  | { type: 'preload-status'; queued: number; active: number; done: number };

/**
 * 頁面回覆 need-token（走 MessageChannel）；accessToken 為 null 表示拿不到。
 * unlocked 讓 SW 重啟後（記憶體旗標消失）能重新得知頁面是否已通過密碼門。
 */
export type TokenReply =
  | { accessToken: string; expiresAt: number; unlocked: boolean }
  | { accessToken: null; unlocked: boolean };
