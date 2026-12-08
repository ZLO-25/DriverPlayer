/**
 * 密碼門：前端的「門簾」，擋住路過的人。
 * 真正保護檔案的是 Google 登入 + Drive 本身的權限（README 有說明）。
 *
 * 狀態存放位置：
 *   localStorage   → 連續錯誤次數、解鎖時間（只有數字，沒有密碼）
 *                    放這裡是為了「重新整理頁面」也不能繞過鎖定
 *   sessionStorage → 「這個分頁已解鎖到幾點」（關掉分頁就消失）
 */
import { BUILD_SECRETS, CONFIG } from '../config';
import { verifyAgainstHash } from '../crypto';

const LOCKOUT_KEY = 'dp.lockout';
const SESSION_KEY = 'dp.unlockedUntil';

interface LockoutState {
  failures: number;
  lockedUntil: number; // 毫秒時間戳，0 = 沒有鎖定
}

function readLockout(): LockoutState {
  try {
    const raw = localStorage.getItem(LOCKOUT_KEY);
    if (raw) {
      const v = JSON.parse(raw) as LockoutState;
      if (typeof v.failures === 'number' && typeof v.lockedUntil === 'number') return v;
    }
  } catch {
    /* 資料壞掉就當作沒有 */
  }
  return { failures: 0, lockedUntil: 0 };
}

function writeLockout(state: LockoutState) {
  localStorage.setItem(LOCKOUT_KEY, JSON.stringify(state));
}

/** 還要等幾毫秒才能再試（0 = 現在就能試） */
export function lockoutRemainingMs(): number {
  return Math.max(0, readLockout().lockedUntil - Date.now());
}

export type AttemptResult =
  | { ok: true }
  | { ok: false; reason: 'locked'; remainingMs: number }
  | { ok: false; reason: 'wrong'; attemptsLeft: number };

/** 嘗試用密碼解鎖 */
export async function tryUnlock(password: string): Promise<AttemptResult> {
  const remaining = lockoutRemainingMs();
  if (remaining > 0) return { ok: false, reason: 'locked', remainingMs: remaining };

  const ok = await verifyAgainstHash(password, BUILD_SECRETS.passwordHash);
  if (ok) {
    writeLockout({ failures: 0, lockedUntil: 0 });
    markSessionActive();
    return { ok: true };
  }

  const state = readLockout();
  // 上一輪鎖定已經過了，就重新計算次數
  const failures = (state.lockedUntil && state.lockedUntil <= Date.now() ? 0 : state.failures) + 1;
  if (failures >= CONFIG.auth.maxFailedAttempts) {
    const lockedUntil = Date.now() + CONFIG.auth.lockoutMs;
    writeLockout({ failures, lockedUntil });
    return { ok: false, reason: 'locked', remainingMs: CONFIG.auth.lockoutMs };
  }
  writeLockout({ failures, lockedUntil: 0 });
  return { ok: false, reason: 'wrong', attemptsLeft: CONFIG.auth.maxFailedAttempts - failures };
}

/**
 * 「同一分頁 30 分鐘內重新整理不用再輸入密碼」：
 * 每次有操作就把期限往後延，期限存在 sessionStorage。
 */
export function markSessionActive() {
  sessionStorage.setItem(SESSION_KEY, String(Date.now() + CONFIG.auth.idleTimeoutMs));
}

export function isSessionUnlocked(): boolean {
  const until = Number(sessionStorage.getItem(SESSION_KEY) ?? 0);
  return until > Date.now();
}

export function lockSession() {
  sessionStorage.removeItem(SESSION_KEY);
}
