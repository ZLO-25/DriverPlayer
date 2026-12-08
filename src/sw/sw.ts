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

// ── App shell 預先快取（第 5 階段 PWA）─────────────────────
// 建置時（vite.sw.config.ts）把頁面本身需要的檔案清單與版本字串注入進來。
// 版本字串由清單與檔案內容雜湊而成，內容一變，快取名稱就變，舊版自動被清掉。
const SHELL_PREFIX = 'dp-shell-';
const SHELL_CACHE = `${SHELL_PREFIX}${__SHELL_VERSION__}`;
const scopeUrl = () => self.registration.scope;
const shellUrls = () => __SHELL_FILES__.map((f) => new URL(f, scopeUrl()).href);
/** 判斷「這個請求是不是預先快取過的靜態檔」用的路徑集合 */
const shellPaths = () => new Set(shellUrls().map((u) => new URL(u).pathname));
const NAV_TIMEOUT_MS = 3000;

async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE);
  // cache: 'reload' 繞過瀏覽器自己的 HTTP 快取，確保存進去的是這一版的內容
  await cache.addAll([scopeUrl(), ...shellUrls()].map((u) => new Request(u, { cache: 'reload' })));
}

/** 只刪除舊版的 shell 快取；絕不碰區塊快取（串流用）與 OPFS（離線檔案） */
async function dropOldShells() {
  for (const name of await caches.keys()) {
    if (name.startsWith(SHELL_PREFIX) && name !== SHELL_CACHE) await caches.delete(name);
  }
}

self.addEventListener('install', (e) => {
  // 預先快取成功才接手；失敗（例如安裝時剛好沒網路）就讓這次安裝作廢，之後再重試
  e.waitUntil(precacheShell().then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => e.waitUntil(dropOldShells().then(() => self.clients.claim())));

/**
 * 頁面導覽：網路優先（才能拿到最新版），但 3 秒沒回應或沒網路就用預先快取的 index.html，
 * 這樣飛航模式下也能開啟網站、進入離線模式。
 */
async function navigationResponse(request: Request): Promise<Response> {
  const net = fetch(request);
  net.catch(() => {}); // 逾時後它仍可能失敗，避免未處理的 rejection
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  try {
    const res = await Promise.race([net, timeout]);
    if (res) return res;
  } catch {
    /* 網路錯誤：改用快取 */
  }
  const cache = await caches.open(SHELL_CACHE);
  const cached = (await cache.match(new URL('index.html', scopeUrl()).href)) ?? (await cache.match(scopeUrl()));
  return cached ?? net; // 連快取都沒有就只能等網路
}

/** 預先快取過的靜態檔：快取優先（檔名含 hash，內容不會變） */
async function shellAsset(request: Request): Promise<Response> {
  const cache = await caches.open(SHELL_CACHE);
  return (await cache.match(request.url)) ?? fetch(request);
}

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
  const scopePath = new URL(self.registration.scope).pathname;
  const prefix = `${scopePath}stream/`;
  if (!url.pathname.startsWith(prefix)) {
    // 非串流請求：只處理同網域的 GET；Google / Drive 等跨網域請求在最上面就已放行，絕不進 shell 快取
    if (event.request.method !== 'GET') return;
    if (event.request.mode === 'navigate' && url.pathname.startsWith(scopePath)) {
      event.respondWith(navigationResponse(event.request));
    } else if (shellPaths().has(url.pathname)) {
      event.respondWith(shellAsset(event.request));
    }
    return;
  }
  const fileId = decodeURIComponent(url.pathname.slice(prefix.length).split('/')[0]);
  if (!fileId) return;
  event.respondWith(handleStream(event.request, fileId));
});
