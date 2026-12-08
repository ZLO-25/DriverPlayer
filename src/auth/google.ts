/**
 * Google 登入（GIS token model）。
 *
 *   requestToken() ──▶ Google 彈出視窗 ──▶ 拿到 access token（約 1 小時有效）
 *                                              │
 *                       只存在這個模組的變數裡（記憶體），不寫進任何 storage
 *                                              │
 *   到期前 5 分鐘 ──▶ 靜默更新（prompt: 'none'，不用再點選帳號）
 *        ├── 成功 ──▶ 換上新 token，通知訂閱者（第 2 階段：Service Worker）
 *        └── 失敗（例如瀏覽器擋彈出視窗）──▶ 通知 UI 顯示「重新連線」按鈕
 *
 * 安全規則：任何地方都不能 console.log token。
 */
import { BUILD_SECRETS, CONFIG } from '../config';

const GIS_SRC = 'https://accounts.google.com/gsi/client';

export type TokenEvent =
  | { type: 'token'; accessToken: string; expiresAt: number }
  | { type: 'cleared' }
  | { type: 'needs-reconnect' };

let gisLoading: Promise<void> | null = null;
/** 最近一次載入 GIS 是否失敗（沒網路或被擋）；登入畫面用它決定要不要提示「離線模式」 */
let gisFailed = false;
let client: google.accounts.oauth2.TokenClient | null = null;

let accessToken: string | null = null;
let expiresAt = 0;
let loginHint: string | undefined; // 已驗證的 email，只放記憶體，讓靜默更新不必再選帳號
let refreshTimer: number | undefined;
const listeners = new Set<(e: TokenEvent) => void>();

/** 載入 Google 官方的 GIS 程式（只載一次） */
function loadGis(): Promise<void> {
  if (gisLoading) return gisLoading;
  gisLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = GIS_SRC;
    s.async = true;
    s.onload = () => {
      gisFailed = false;
      resolve();
    };
    s.onerror = () => {
      gisLoading = null;
      gisFailed = true;
      reject(new Error('無法載入 Google 登入元件，請檢查網路'));
    };
    document.head.appendChild(s);
  });
  return gisLoading;
}

/** 預先載入，讓使用者按「登入」時能立刻開出彈出視窗（瀏覽器只允許在點擊後短時間內開視窗） */
export function preloadGis(onFail?: () => void) {
  loadGis().catch(() => {
    /* 真正登入時會再顯示錯誤；呼叫端可選擇在失敗時更新畫面 */
    onFail?.();
  });
}

export const gisLoadFailed = (): boolean => gisFailed;

function emit(e: TokenEvent) {
  for (const l of listeners) l(e);
}

/** 訂閱 token 變化（第 2 階段會用這個把 token 交給 Service Worker） */
export function onTokenEvent(listener: (e: TokenEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export class AuthError extends Error {
  constructor(
    public code: 'popup_blocked' | 'popup_closed' | 'denied' | 'scope_missing' | 'unknown',
    message: string,
  ) {
    super(message);
  }
}

/**
 * 向 Google 要 token。
 * interactive = true：使用者按按鈕觸發，必要時讓使用者選帳號、同意權限
 * interactive = false：靜默更新，不顯示任何選擇畫面
 */
export async function requestToken(interactive: boolean): Promise<string> {
  await loadGis();
  if (!client) {
    client = google.accounts.oauth2.initTokenClient({
      client_id: BUILD_SECRETS.googleClientId,
      scope: CONFIG.google.scope,
      callback: () => {},
    });
  }
  const c = client;

  return new Promise<string>((resolve, reject) => {
    c.callback = (resp) => {
      if (resp.error || !resp.access_token) {
        reject(new AuthError('denied', `Google 拒絕授權（${resp.error ?? '沒有 token'}）`));
        return;
      }
      // 使用者可以在同意畫面取消勾選 Drive 權限，要檢查
      if (!google.accounts.oauth2.hasGrantedAllScopes(resp, CONFIG.google.scope)) {
        reject(new AuthError('scope_missing', '沒有授予「檢視雲端硬碟檔案」權限，請重新登入並勾選'));
        return;
      }
      setToken(resp.access_token, Number(resp.expires_in ?? 3600));
      resolve(resp.access_token);
    };
    c.error_callback = (err) => {
      if (err.type === 'popup_failed_to_open') {
        reject(new AuthError('popup_blocked', '瀏覽器擋住了 Google 登入視窗'));
      } else if (err.type === 'popup_closed') {
        reject(new AuthError('popup_closed', '登入視窗被關閉了'));
      } else {
        reject(new AuthError('unknown', '登入發生未知錯誤'));
      }
    };
    c.requestAccessToken({
      prompt: interactive ? '' : 'none',
      login_hint: loginHint,
    });
  });
}

function setToken(token: string, expiresInSec: number) {
  accessToken = token;
  expiresAt = Date.now() + expiresInSec * 1000;
  scheduleRefresh();
  emit({ type: 'token', accessToken: token, expiresAt });
}

function scheduleRefresh() {
  window.clearTimeout(refreshTimer);
  const delay = Math.max(0, expiresAt - Date.now() - CONFIG.google.refreshBeforeExpiryMs);
  refreshTimer = window.setTimeout(() => void refreshSilently(), delay);
}

/** 靜默更新；失敗就請 UI 顯示「重新連線」 */
export async function refreshSilently(): Promise<boolean> {
  try {
    await requestToken(false);
    return true;
  } catch {
    emit({ type: 'needs-reconnect' });
    return false;
  }
}

/** 目前有效的 token（快過期或沒有就回傳 null） */
export function getAccessToken(): string | null {
  if (accessToken && Date.now() < expiresAt - 30_000) return accessToken;
  return null;
}

/** 目前 token 與到期時間（給 Service Worker 橋接用；沒有有效 token 回傳 null） */
export function getTokenState(): { accessToken: string; expiresAt: number } | null {
  const t = getAccessToken();
  return t ? { accessToken: t, expiresAt } : null;
}

export function setLoginHint(email: string | undefined) {
  loginHint = email;
}

/** 只清掉記憶體裡的 token（閒置鎖定時用），不撤銷 */
export function clearToken() {
  window.clearTimeout(refreshTimer);
  accessToken = null;
  expiresAt = 0;
  emit({ type: 'cleared' });
}

/** 登出：向 Google 撤銷 token，讓它立刻失效，再清掉記憶體 */
export async function revokeAndClear(): Promise<void> {
  const token = accessToken;
  clearToken();
  loginHint = undefined;
  if (!token) return;
  await loadGis();
  await new Promise<void>((resolve) => google.accounts.oauth2.revoke(token, () => resolve()));
}
