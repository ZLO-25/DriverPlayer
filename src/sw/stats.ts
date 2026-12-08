/**
 * 播放狀態與網速統計。
 *
 *  - 每個檔案累計「網路下載量」（算網速）與「已送給播放器的總量」（cache + 網路，給頁面判斷開播門檻）。
 *  - 記錄最近一次「有人在讀 /stream/」的時間：預載靠它判斷要不要讓路。
 *    瀏覽器緩衝滿了就不再讀取，所以「有串流開著」不等於「正在播放佔用頻寬」，
 *    用「最近有沒有讀取」判斷，緩衝滿了之後預載就能自然接手。
 */
import { CONFIG } from '../config';
import { broadcast } from './token';

const STATS_INTERVAL_MS = 500;

interface FileStat {
  streams: number;
  netBytes: number;
  served: number;
  lastTick: number;
}

const files = new Map<string, FileStat>();
let timer: ReturnType<typeof setInterval> | undefined;
let lastActivity = 0;
const activityListeners = new Set<() => void>();

/** 預載註冊：播放有動靜時要讓路 */
export function onPlaybackActivity(fn: () => void) {
  activityListeners.add(fn);
}

/** 播放（讀取 /stream/）是否仍算忙碌：最近 resumeAfterIdleMs 內有過讀取 */
export function isPlaybackBusy(): boolean {
  return Date.now() - lastActivity < CONFIG.preload.resumeAfterIdleMs;
}

/** 距離「播放不忙」還要等多久（毫秒） */
export function playbackIdleInMs(): number {
  return Math.max(0, lastActivity + CONFIG.preload.resumeAfterIdleMs - Date.now());
}

export function markActivity() {
  lastActivity = Date.now();
  for (const fn of activityListeners) fn();
}

/** 一個 /stream/ 回應開始；回傳結束時要呼叫的函式 */
export function beginStream(fileId: string): () => void {
  let s = files.get(fileId);
  if (!s) {
    s = { streams: 0, netBytes: 0, served: 0, lastTick: Date.now() };
    files.set(fileId, s);
  }
  s.streams++;
  markActivity();
  timer ??= setInterval(tick, STATS_INTERVAL_MS);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    markActivity();
    const cur = files.get(fileId);
    if (!cur) return;
    if (--cur.streams <= 0) files.delete(fileId);
    if (files.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** 從 Drive 實際下載了多少位元組（算網速用） */
export function addNetBytes(fileId: string, n: number) {
  const s = files.get(fileId);
  if (s) s.netBytes += n;
}

/** 送給播放器多少位元組（不論來自快取或網路） */
export function addServedBytes(fileId: string, n: number) {
  const s = files.get(fileId);
  if (s) s.served += n;
}

function tick() {
  const now = Date.now();
  for (const [fileId, s] of files) {
    const secs = Math.max(0.05, (now - s.lastTick) / 1000);
    void broadcast({ type: 'net-stats', fileId, bytesPerSec: s.netBytes / secs, servedBytes: s.served });
    s.netBytes = 0;
    s.lastTick = now;
  }
}
