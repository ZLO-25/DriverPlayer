/**
 * token 與「頁面是否已解鎖」的記憶體狀態。
 *
 * 安全規則：token 只放在這個模組的變數（記憶體）。瀏覽器可能隨時終止閒置的 SW，
 * 所以 SW 重啟後 token 與解鎖旗標都會消失，這時要回頭向頁面要。不 console.log 任何內容。
 */
/// <reference lib="webworker" />
import type { SwToPage, TokenReply } from '../shared/messages';

declare const self: ServiceWorkerGlobalScope;

const ASK_TIMEOUT_MS = 10_000;
/** token 剩不到 30 秒就視為過期，避免請求到一半失效 */
const SAFETY_MS = 30_000;

let token: { accessToken: string; expiresAt: number } | null = null;
/** null = 不知道（SW 剛重啟）；要先問頁面才能決定能不能提供檔案 */
let unlocked: boolean | null = null;

export function setToken(t: { accessToken: string; expiresAt: number } | null) {
  token = t;
}

export function setUnlocked(v: boolean) {
  unlocked = v;
}

function tokenValid(): boolean {
  return !!token && Date.now() < token.expiresAt - SAFETY_MS;
}

export async function broadcast(msg: SwToPage) {
  const clients = await self.clients.matchAll({ type: 'window' });
  for (const c of clients) c.postMessage(msg);
}

/** 同時有多個請求缺 token 時共用同一次詢問，避免頁面被問很多次 */
const pendingAsk = new Map<boolean, Promise<void>>();

/** 向所有分頁要 token（順便得知是否已解鎖），取第一個有效回覆；最多等 10 秒 */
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
          // 任何一個分頁說已解鎖就算解鎖；全部都說鎖著才記成鎖定
          if (ev.data?.unlocked === true) unlocked = true;
          else if (ev.data?.unlocked === false && unlocked === null) unlocked = false;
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

export async function getToken(force: boolean): Promise<string | null> {
  if (force) token = null;
  if (!tokenValid()) await askPage(force);
  return tokenValid() ? token!.accessToken : null;
}

/** 目前是否允許提供檔案；不知道時（SW 重啟後）先問頁面，問不到就當作鎖定 */
export async function isUnlocked(): Promise<boolean> {
  if (unlocked === null) await askPage(false);
  return unlocked === true;
}
