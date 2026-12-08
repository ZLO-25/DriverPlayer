/**
 * Service Worker：把 <video> 對 /stream/<fileId> 的 Range 請求，轉成「快取優先」的串流。
 *
 *   <video> ──Range──▶ SW ──快取有？──▶ 直接回
 *                         └─沒有──▶ Authorization + Range ──▶ Drive（同時存進快取）
 *
 * 檔案分工：
 *   stream.ts      處理 /stream/ 請求
 *   preload.ts     資料夾預載
 *   chunkCache.ts  區塊快取與 LRU（db.ts 是 IndexedDB 封裝）
 *   token.ts       token 與解鎖旗標（只放記憶體）
 *   drive.ts       帶 token 的 Drive 請求
 *
 * 這個檔案是獨立建置（vite.sw.config.ts）的進入點，所以可以直接 import ../config。
 * 不 console.log 任何內容。
 */
/// <reference lib="webworker" />
import type { CacheStats, PageToSw } from '../shared/messages';
import { clearAll, flush, ready, setFileMeta, setLimit, stats } from './chunkCache';
import { cancelPreload, preloadNext, startPreload } from './preload';
import { abortAllStreams, handleStream } from './stream';
import { setToken, setUnlocked } from './token';

declare const self: ServiceWorkerGlobalScope;

self.addEventListener('install', () => void self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

/** 頁面若附帶 MessagePort，就用最新的快取統計回覆 */
async function replyStats(e: ExtendableMessageEvent) {
  await ready();
  const port = e.ports[0];
  port?.postMessage(stats() satisfies CacheStats);
}

self.addEventListener('message', (e: ExtendableMessageEvent) => {
  const msg = e.data as PageToSw;
  switch (msg?.type) {
    case 'token':
      setToken({ accessToken: msg.accessToken, expiresAt: msg.expiresAt });
      break;
    case 'clear-token':
      setToken(null);
      break;
    case 'session':
      setUnlocked(msg.unlocked);
      if (!msg.unlocked) {
        // 鎖定：停止所有下載與播放中的串流，快取內容不再提供
        cancelPreload();
        abortAllStreams();
      }
      // 趁還活著把索引寫回，避免 SW 被終止時遺失最近的存取紀錄
      e.waitUntil(flush());
      break;
    case 'preload':
      e.waitUntil(startPreload(msg));
      break;
    case 'preload-next':
      e.waitUntil(preloadNext(msg));
      break;
    case 'cancel-preload':
      cancelPreload();
      break;
    case 'file-meta':
      e.waitUntil(ready().then(() => setFileMeta({ fileId: msg.fileId, size: msg.size, mimeType: msg.mimeType })));
      break;
    case 'set-cache-limit':
      e.waitUntil(setLimit(msg.bytes).then(() => replyStats(e)));
      break;
    case 'clear-cache':
      e.waitUntil(clearAll().then(() => replyStats(e)));
      break;
    case 'get-cache-stats':
      e.waitUntil(replyStats(e));
      break;
  }
});

self.addEventListener('fetch', (event: FetchEvent) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const prefix = `${new URL(self.registration.scope).pathname}stream/`;
  if (!url.pathname.startsWith(prefix)) return; // 其他請求直接走網路
  const fileId = decodeURIComponent(url.pathname.slice(prefix.length).split('/')[0]);
  if (!fileId) return;
  event.respondWith(handleStream(event.request, fileId));
});
