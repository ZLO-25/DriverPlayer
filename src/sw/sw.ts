/**
 * Service Worker：把 <video> 對 /stream/<fileId> 的 Range 請求，轉成帶著 token 的 Drive 請求。
 *
 *   <video> ──Range: bytes=N-──▶ SW ──Authorization + Range──▶ Drive
 *                                 ◀──────── 206 + 資料流 ───────┘
 *
 * 關鍵：fetch 時傳入 event.request.signal。使用者拖曳進度條時瀏覽器會取消舊請求，
 * signal 會跟著中止，Drive 的舊下載也就停掉，不會白白浪費流量與頻寬。
 *
 * 安全規則：token 只放在這個模組的變數（記憶體）。瀏覽器可能隨時終止閒置的 SW，
 * 所以 SW 重啟後 token 會消失，這時要回頭向頁面要。不 console.log 任何內容。
 */
/// <reference lib="webworker" />
import type { PageToSw, SwToPage, TokenReply } from '../shared/messages';

declare const self: ServiceWorkerGlobalScope;

/**
 * 刻意不 import ../config：頁面和 SW 共用模組時 rollup 會拆出共用 chunk，
 * 而 sw.js 必須是單一獨立檔案（SW 更新時只比對它自己）。預設值要與 config.ts 的 drive.apiBase 一致。
 */
const API_BASE = import.meta.env.VITE_DRIVE_API_BASE || 'https://www.googleapis.com';

const ASK_TIMEOUT_MS = 10_000;
const STATS_INTERVAL_MS = 1000;
/** token 剩不到 30 秒就視為過期，避免請求到一半失效 */
const SAFETY_MS = 30_000;

let token: { accessToken: string; expiresAt: number } | null = null;
/** 已經確認要加 acknowledgeAbuse 的檔案（Drive 判定為可疑檔案但使用者仍要下載） */
const abuseAcknowledged = new Set<string>();

self.addEventListener('install', () => void self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('message', (e: ExtendableMessageEvent) => {
  const msg = e.data as PageToSw;
  if (msg?.type === 'token') token = { accessToken: msg.accessToken, expiresAt: msg.expiresAt };
  else if (msg?.type === 'clear-token') token = null;
});

// ── 取得 token ─────────────────────────────────────────

function tokenValid(): boolean {
  return !!token && Date.now() < token.expiresAt - SAFETY_MS;
}

async function broadcast(msg: SwToPage) {
  const clients = await self.clients.matchAll({ type: 'window' });
  for (const c of clients) c.postMessage(msg);
}

/** 同時有多個請求缺 token 時共用同一次詢問，避免頁面被問很多次 */
const pendingAsk = new Map<boolean, Promise<void>>();

/** 向所有分頁要 token，取第一個有效回覆；最多等 10 秒 */
function askPage(force: boolean): Promise<void> {
  const existing = pendingAsk.get(force);
  if (existing) return existing;
  const p = (async () => {
    const clients = await self.clients.matchAll({ type: 'window' });
    if (clients.length === 0) return;
    await new Promise<void>((resolve) => {
      let remaining = clients.length;
      const timer = setTimeout(resolve, ASK_TIMEOUT_MS);
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      for (const c of clients) {
        const ch = new MessageChannel();
        ch.port1.onmessage = (ev: MessageEvent<TokenReply>) => {
          ch.port1.close();
          if (ev.data?.accessToken) {
            token = { accessToken: ev.data.accessToken, expiresAt: ev.data.expiresAt };
            finish();
          } else if (--remaining === 0) {
            finish();
          }
        };
        c.postMessage({ type: 'need-token', force } satisfies SwToPage, [ch.port2]);
      }
    });
  })().finally(() => pendingAsk.delete(force));
  pendingAsk.set(force, p);
  return p;
}

async function getToken(force: boolean): Promise<string | null> {
  if (force) token = null;
  if (!tokenValid()) await askPage(force);
  return tokenValid() ? token!.accessToken : null;
}

// ── 網速統計 ───────────────────────────────────────────

const activeBytes = new Map<string, number>(); // fileId → 這一秒累積的位元組
const activeCount = new Map<string, number>(); // fileId → 同時進行的串流數
let statsTimer: ReturnType<typeof setInterval> | undefined;

function startStream(fileId: string): () => void {
  activeCount.set(fileId, (activeCount.get(fileId) ?? 0) + 1);
  statsTimer ??= setInterval(() => {
    for (const [id, bytes] of activeBytes) {
      void broadcast({ type: 'net-stats', fileId: id, bytesPerSec: bytes });
      activeBytes.set(id, 0);
    }
  }, STATS_INTERVAL_MS);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const n = (activeCount.get(fileId) ?? 1) - 1;
    if (n > 0) {
      activeCount.set(fileId, n);
      return;
    }
    activeCount.delete(fileId);
    activeBytes.delete(fileId);
    if (activeCount.size === 0 && statsTimer !== undefined) {
      clearInterval(statsTimer);
      statsTimer = undefined;
    }
  };
}

function countBytes(body: ReadableStream<Uint8Array>, fileId: string, signal: AbortSignal) {
  const end = startStream(fileId);
  signal.addEventListener('abort', end, { once: true });
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      activeBytes.set(fileId, (activeBytes.get(fileId) ?? 0) + chunk.byteLength);
      controller.enqueue(chunk);
    },
    flush: end,
  });
  return body.pipeThrough(counter);
}

// ── 串流 ───────────────────────────────────────────────

interface DriveFailure {
  status: number;
  reason: string;
  /** 是否為 cannotDownloadAbusiveFile */
  abuse: boolean;
}

async function readFailure(res: Response): Promise<DriveFailure> {
  let reason = res.statusText || String(res.status);
  let abuse = false;
  try {
    const json = (await res.json()) as {
      error?: { message?: string; errors?: { reason?: string }[] };
    };
    const reasons = (json.error?.errors ?? []).map((x) => x.reason ?? '');
    reason = reasons[0] || json.error?.message || reason;
    abuse = [...reasons, json.error?.message ?? ''].some((s) => s.includes('cannotDownloadAbusiveFile'));
  } catch {
    /* 不是 JSON 就用狀態文字 */
  }
  return { status: res.status, reason, abuse };
}

function errorResponse(status: number, statusText: string): Response {
  return new Response(null, { status, statusText });
}

async function handleStream(request: Request, fileId: string): Promise<Response> {
  const range = request.headers.get('Range') ?? 'bytes=0-';
  const signal = request.signal;
  let retriedAuth = false;
  let last: DriveFailure = { status: 502, reason: 'network', abuse: false };

  // 最多 3 次：正常一次 + 401 換 token 一次 + 可疑檔案確認一次
  for (let attempt = 0; attempt < 3; attempt++) {
    const accessToken = await getToken(false);
    if (!accessToken) {
      last = { status: 401, reason: 'no-token', abuse: false };
      break;
    }
    const abuse = abuseAcknowledged.has(fileId) ? '&acknowledgeAbuse=true' : '';
    const url = `${API_BASE}/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true${abuse}`;

    let res: Response;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, Range: range }, signal });
    } catch {
      // 使用者取消（拖曳進度條）不算錯誤，也不必通知頁面
      if (signal.aborted) return errorResponse(499, 'aborted');
      last = { status: 502, reason: 'network', abuse: false };
      break;
    }

    if (res.ok && res.body) {
      const headers = new Headers({ 'Accept-Ranges': 'bytes' });
      for (const name of ['Content-Type', 'Content-Length', 'Content-Range']) {
        const v = res.headers.get(name);
        if (v) headers.set(name, v);
      }
      return new Response(countBytes(res.body, fileId, signal), {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }

    last = await readFailure(res);
    if (last.status === 401 && !retriedAuth) {
      retriedAuth = true;
      await getToken(true); // 強制向頁面要新 token，再迴圈重試
      continue;
    }
    if (last.status === 403 && last.abuse && !abuseAcknowledged.has(fileId)) {
      abuseAcknowledged.add(fileId);
      continue;
    }
    break;
  }

  void broadcast({ type: 'stream-error', fileId, status: last.status, reason: last.reason });
  return errorResponse(last.status, last.reason);
}

self.addEventListener('fetch', (event: FetchEvent) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const prefix = `${new URL(self.registration.scope).pathname}stream/`;
  if (!url.pathname.startsWith(prefix)) return; // 其他請求直接走網路
  const fileId = decodeURIComponent(url.pathname.slice(prefix.length).split('/')[0]);
  if (!fileId) return;
  event.respondWith(handleStream(event.request, fileId));
});
