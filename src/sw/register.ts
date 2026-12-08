/**
 * 頁面端的 Service Worker 橋接：註冊 SW、把 token 交給它、回答它的「需要 token」詢問。
 *
 *   google.ts token 事件 ──▶ postMessage ──▶ SW（記憶體）
 *   SW 被瀏覽器終止後重啟（token 消失）──▶ need-token ──▶ 這裡 refreshSilently ──▶ 回覆
 *
 * 開發模式（vite dev）沒有 /sw.js，串流功能需用 `npm run build && npm run preview` 測試。
 */
import { getAccessToken, getTokenState, onTokenEvent, refreshSilently } from '../auth/google';
import type { PageToSw, SwToPage, TokenReply } from '../shared/messages';

type SwEvent = Extract<SwToPage, { type: 'net-stats' | 'stream-error' }>;

const RELOAD_FLAG = 'dp.swReloaded';
const listeners = new Set<(e: SwEvent) => void>();
let started: Promise<void> | null = null;
let failure: Error | null = null;

/** 訂閱網速與串流錯誤訊息（給播放器顯示） */
export function onSwEvent(listener: (e: SwEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function postToSw(msg: PageToSw) {
  navigator.serviceWorker.controller?.postMessage(msg);
}

function sendCurrentToken() {
  const t = getTokenState();
  if (t) postToSw({ type: 'token', ...t });
}

async function answerNeedToken(force: boolean, port: MessagePort) {
  if (force || !getAccessToken()) await refreshSilently();
  const t = getTokenState();
  port.postMessage((t ?? { accessToken: null }) satisfies TokenReply);
}

function onMessage(e: MessageEvent<SwToPage>) {
  const msg = e.data;
  if (msg.type === 'need-token') {
    const port = e.ports[0];
    if (port) void answerNeedToken(msg.force, port);
  } else if (msg.type === 'net-stats' || msg.type === 'stream-error') {
    for (const l of listeners) l(msg);
  }
}

/** 登入（解鎖）後呼叫一次：註冊 SW 並開始同步 token。重複呼叫沒有副作用 */
export function initServiceWorker(): Promise<void> {
  started ??= (async () => {
    if (!('serviceWorker' in navigator) || import.meta.env.DEV) {
      failure = new Error('開發模式不支援串流；請用 npm run build && npm run preview 測試');
      return;
    }
    navigator.serviceWorker.addEventListener('message', onMessage);
    navigator.serviceWorker.addEventListener('controllerchange', sendCurrentToken);
    onTokenEvent((e) => {
      if (e.type === 'token') postToSw({ type: 'token', accessToken: e.accessToken, expiresAt: e.expiresAt });
      else if (e.type === 'cleared') postToSw({ type: 'clear-token' });
    });
    try {
      await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, {
        scope: import.meta.env.BASE_URL,
      });
      await navigator.serviceWorker.ready;
    } catch {
      failure = new Error('Service Worker 註冊失敗，無法串流播放');
      return;
    }
    if (navigator.serviceWorker.controller) {
      sessionStorage.removeItem(RELOAD_FLAG);
      sendCurrentToken();
    }
  })();
  return started;
}

/** 等 controllerchange 最多 ms 毫秒；回傳是否已被控制 */
function waitForController(ms: number): Promise<boolean> {
  if (navigator.serviceWorker.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(!!navigator.serviceWorker.controller), ms);
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      { once: true },
    );
  });
}

/**
 * 等到頁面被 SW 控制（之後 /stream/ 請求才會被攔截）。
 * 第一次安裝時 SW 會在 activate 用 clients.claim() 接管頁面，通常一瞬間就好；
 * 但強制重新整理（Shift+F5）後的頁面永遠不會被接管，只能再載入一次（旗標避免無限重整）。
 */
export async function ensureController(): Promise<void> {
  await initServiceWorker();
  if (failure) throw failure;
  if (await waitForController(3000)) {
    sessionStorage.removeItem(RELOAD_FLAG);
    return;
  }
  if (!sessionStorage.getItem(RELOAD_FLAG)) {
    sessionStorage.setItem(RELOAD_FLAG, '1');
    location.reload();
    await new Promise(() => {}); // 等待重新載入，不再往下執行
  }
  throw new Error('串流元件沒有啟動，請重新整理頁面（一般重新整理，不要按 Shift）');
}
