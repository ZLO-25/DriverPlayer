/**
 * 閒置自動鎖定：30 分鐘沒有任何操作，就回到密碼門。
 *
 *   使用者操作（滑鼠/鍵盤/觸控/捲動）──▶ touch() ──▶ 重設計時器
 *                                                 └▶ 延長分頁解鎖期限
 *   計時器到期 ──▶ onIdle()（由 main.ts 決定要做什麼：清 token、回密碼門）
 *
 * 注意：第 2 階段開始播放影片時，播放器會定期呼叫 touch()，
 * 這樣看 2 小時的電影不會被鎖住。
 */
import { CONFIG } from '../config';
import { isSessionUnlocked, markSessionActive } from './passwordGate';

const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;
/** 頻繁事件（例如滑鼠移動）最多每 5 秒處理一次，避免一直寫 sessionStorage */
const THROTTLE_MS = 5000;

let timer: number | undefined;
let lastTouch = 0;
let idleHandler: (() => void) | null = null;

function schedule() {
  window.clearTimeout(timer);
  timer = window.setTimeout(fire, CONFIG.auth.idleTimeoutMs);
}

function fire() {
  stopIdleLock();
  idleHandler?.();
}

/** 記錄一次「使用者還在」 */
export function touch() {
  const now = Date.now();
  if (now - lastTouch < THROTTLE_MS) return;
  lastTouch = now;
  markSessionActive();
  schedule();
}

function onActivity() {
  touch();
}

/** 手機切到背景時計時器可能被暫停，所以回到前景時要用時間戳再檢查一次 */
function onVisibility() {
  if (document.visibilityState === 'visible' && !isSessionUnlocked()) fire();
}

export function startIdleLock(onIdle: () => void) {
  idleHandler = onIdle;
  lastTouch = 0;
  touch();
  for (const ev of ACTIVITY_EVENTS) window.addEventListener(ev, onActivity, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
}

export function stopIdleLock() {
  window.clearTimeout(timer);
  for (const ev of ACTIVITY_EVENTS) window.removeEventListener(ev, onActivity);
  document.removeEventListener('visibilitychange', onVisibility);
}
