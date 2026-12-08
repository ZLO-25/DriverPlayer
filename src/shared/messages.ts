/**
 * 頁面與 Service Worker 之間的訊息格式。
 * 兩邊都會 import 這個檔案，所以這裡只能放純型別與常數，不能用 DOM 或 WebWorker 專屬型別。
 */

/** 頁面 → SW */
export type PageToSw =
  | { type: 'token'; accessToken: string; expiresAt: number }
  | { type: 'clear-token' };

/** SW → 頁面 */
export type SwToPage =
  | { type: 'need-token'; force: boolean }
  | { type: 'net-stats'; fileId: string; bytesPerSec: number }
  | { type: 'stream-error'; fileId: string; status: number; reason: string };

/** 頁面回覆 need-token（走 MessageChannel）；accessToken 為 null 表示拿不到 */
export type TokenReply =
  | { accessToken: string; expiresAt: number }
  | { accessToken: null };
