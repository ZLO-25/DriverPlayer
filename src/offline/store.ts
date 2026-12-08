/**
 * 離線檔案的實體儲存：OPFS（Origin Private File System，瀏覽器給網站的私有檔案空間）。
 *
 *   offline/<fileId>   ← 每個下載的檔案一個檔，檔名就是 Drive 的 fileId
 *
 * 為什麼不用 Cache Storage？大檔案（數 GB）要能「續傳」（從中間接著寫），
 * Cache Storage 只能整個回應一次放進去；OPFS 可以 seek 到任意位置繼續寫。
 *
 * 頁面與 Service Worker 都會載入這個檔案（SW 要從這裡讀檔案回應播放），
 * 所以只能用 navigator.storage，不能用 window / document。
 */
import { CONFIG } from '../config';

/** OPFS 不可用（例如舊瀏覽器、部分無痕模式）時丟出，UI 會顯示說明 */
export class OfflineUnsupportedError extends Error {
  constructor() {
    super('這個瀏覽器不支援離線儲存');
  }
}

export function isOpfsSupported(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory;
}

async function offlineDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  if (!isOpfsSupported()) throw new OfflineUnsupportedError();
  const root = await navigator.storage.getDirectory();
  try {
    return await root.getDirectoryHandle(CONFIG.offline.dir, { create });
  } catch {
    return null; // 資料夾還不存在（從沒下載過）
  }
}

/** 取得檔案 handle；create=false 時檔案不存在回 null */
export async function getOfflineHandle(fileId: string, create: boolean): Promise<FileSystemFileHandle | null> {
  const dir = await offlineDir(create);
  if (!dir) return null;
  try {
    return await dir.getFileHandle(fileId, { create });
  } catch {
    return null;
  }
}

/** 讀取離線檔案（SW 用來回應 Range）；不存在回 null */
export async function openOfflineFile(fileId: string): Promise<File | null> {
  try {
    const handle = await getOfflineHandle(fileId, false);
    return handle ? await handle.getFile() : null;
  } catch {
    return null;
  }
}

/** 目前檔案在磁碟上實際有多少位元組（不存在回 0） */
export async function offlineFileSize(fileId: string): Promise<number> {
  return (await openOfflineFile(fileId))?.size ?? 0;
}

export async function removeOfflineFile(fileId: string): Promise<void> {
  const dir = await offlineDir(false);
  if (!dir) return;
  try {
    await dir.removeEntry(fileId);
  } catch {
    /* 本來就不存在 */
  }
}

/** 刪除整個離線資料夾（「刪除所有離線檔案」用） */
export async function removeAllOfflineFiles(): Promise<void> {
  if (!isOpfsSupported()) return;
  const root = await navigator.storage.getDirectory();
  try {
    await root.removeEntry(CONFIG.offline.dir, { recursive: true });
  } catch {
    /* 本來就不存在 */
  }
}

/** 離線資料夾實際佔用的位元組（逐檔加總，含尚未下載完的檔案） */
export async function offlineUsedBytes(): Promise<number> {
  const dir = await offlineDir(false);
  if (!dir) return 0;
  let total = 0;
  // FileSystemDirectoryHandle 的 values() 在 TS 的 DOM lib 尚無完整型別，轉成可迭代物件使用
  const entries = (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values();
  for await (const entry of entries) {
    if (entry.kind !== 'file') continue;
    try {
      total += (await (entry as FileSystemFileHandle).getFile()).size;
    } catch {
      /* 檔案剛好被刪掉就略過 */
    }
  }
  return total;
}

export interface SpaceInfo {
  quota: number;
  usage: number;
  /** 扣掉保留空間後，真正可用來下載的位元組（最小為 0） */
  available: number;
}

/** 可用空間 = 配額 − 已用 − 保留空間；瀏覽器不提供估算時回 null（UI 不擋下載） */
export async function getSpaceInfo(): Promise<SpaceInfo | null> {
  try {
    const est = await navigator.storage?.estimate?.();
    if (!est || typeof est.quota !== 'number') return null;
    const quota = est.quota;
    const usage = est.usage ?? 0;
    return { quota, usage, available: Math.max(0, quota - usage - CONFIG.offline.safetyMarginBytes) };
  } catch {
    return null;
  }
}
