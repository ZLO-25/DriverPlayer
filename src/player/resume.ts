/**
 * 續播位置：記在 localStorage（`dp.pos.<fileId>`），下次開同一個檔案就從上次停下的地方接著播。
 * 只存 fileId、秒數與時間戳，不存檔名（隱私）。
 */
import { CONFIG } from '../config';

const PREFIX = 'dp.pos.';

interface Saved {
  /** 播放位置（秒） */
  t: number;
  /** 總長度（秒） */
  d: number;
  /** 記錄時間（毫秒），超過上限時依此刪最舊的 */
  at: number;
}

function read(fileId: string): Saved | null {
  try {
    const raw = localStorage.getItem(PREFIX + fileId);
    if (!raw) return null;
    const v = JSON.parse(raw) as Saved;
    return Number.isFinite(v.t) && Number.isFinite(v.d) ? v : null;
  } catch {
    return null;
  }
}

/** 取得可續播的秒數；沒有紀錄或太接近結尾回 null */
export function getResumePosition(fileId: string): number | null {
  const v = read(fileId);
  if (!v) return null;
  if (v.t < CONFIG.playback.resumeMinSeconds || v.t > v.d - CONFIG.playback.resumeEndGuardSeconds) return null;
  return v.t;
}

export function clearPosition(fileId: string) {
  try {
    localStorage.removeItem(PREFIX + fileId);
  } catch {
    /* localStorage 不可用（隱私模式）就略過 */
  }
}

/** 記錄位置；太短不記，快看完就視為看完並刪除 */
export function savePosition(fileId: string, t: number, d: number) {
  if (!Number.isFinite(t) || !Number.isFinite(d) || d <= 0) return;
  if (t > d - CONFIG.playback.resumeEndGuardSeconds) return clearPosition(fileId);
  if (t < CONFIG.playback.resumeMinSeconds) return;
  try {
    localStorage.setItem(PREFIX + fileId, JSON.stringify({ t: Math.floor(t), d: Math.floor(d), at: Date.now() } satisfies Saved));
    prune();
  } catch {
    /* 容量滿或不可用就略過，續播只是加分功能 */
  }
}

/** 超過上限就刪掉最舊的 */
function prune() {
  const entries: { key: string; at: number }[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(PREFIX)) continue;
    entries.push({ key, at: read(key.slice(PREFIX.length))?.at ?? 0 });
  }
  const extra = entries.length - CONFIG.playback.maxSavedPositions;
  if (extra <= 0) return;
  entries.sort((a, b) => a.at - b.at);
  for (const e of entries.slice(0, extra)) localStorage.removeItem(e.key);
}
