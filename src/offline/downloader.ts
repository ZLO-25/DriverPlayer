/**
 * 離線下載器（頁面端）：一次只下載一個檔案，其餘排隊（先進先出）。
 *
 *   佇列 ──▶ Range 請求（每段 downloadChunkBytes）──▶ 邊收邊寫進 OPFS 檔案
 *              │                                         │
 *              │                                         └─ 每段完成就把 bytesDone 記進 IndexedDB
 *              └─ 「暫停」= AbortController 中止請求、關閉檔案（資料落地）、狀態 paused
 *
 * 續傳：從 bytesDone 接著要；檔案先截斷到 bytesDone，捨棄上次沒記錄到的殘餘位元組。
 * 若當機後實際檔案比紀錄還短，就以實際長度為準（寧可多下載，也不能讓檔案有破洞）。
 *
 * 只在頁面開著、且已登入 Google（有 token）時下載；鎖定或登出時會暫停，
 * 因為 token 只存在記憶體，沒了就無法繼續。不 console 輸出任何檔名或 token。
 */
import { CONFIG } from '../config';
import { DriveError, driveFetch } from '../drive/api';
import {
  clearDownloads,
  deleteDownload,
  getDownload,
  listDownloads,
  patchDownload,
  putDownload,
  type DownloadRecord,
} from '../shared/offlineDb';
import { getOfflineHandle, isOpfsSupported, removeAllOfflineFiles, removeOfflineFile } from './store';

export interface DownloadEvent {
  fileId: string;
  /** 'removed' 表示紀錄已被刪除 */
  record: DownloadRecord | null;
  /** 目前網速（位元組/秒），只有下載中才有意義 */
  bytesPerSec: number;
}

export interface EnqueueInput {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'video' | 'audio';
  folderId?: string;
}

const listeners = new Set<(e: DownloadEvent) => void>();
let enabled = false;
let active: { fileId: string; abort: AbortController } | null = null;
let pumping = false;
let storagePersistAsked = false;
/** 已確認要加 acknowledgeAbuse 的檔案 */
const abuseOk = new Set<string>();

export function onDownloadEvent(listener: (e: DownloadEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(fileId: string, record: DownloadRecord | null, bytesPerSec = 0) {
  for (const l of listeners) l({ fileId, record, bytesPerSec });
}

/** 目前正在下載的 fileId（沒有就是 null） */
export const activeDownloadId = (): string | null => active?.fileId ?? null;

/**
 * 開啟頁面／登入後呼叫一次：
 * 上次頁面被關掉時還標著「下載中」的項目其實已經中斷，改成「已暫停」讓使用者決定要不要繼續。
 */
export async function recoverDownloads(): Promise<void> {
  for (const r of await listDownloads()) {
    if (r.status === 'downloading') {
      const next = await patchDownload(r.fileId, { status: 'paused' });
      if (next) emit(r.fileId, next);
    }
  }
}

/** 登入成功後 true、鎖定／登出時 false。false 會暫停進行中的下載；排隊中的保持排隊 */
export function setDownloaderEnabled(on: boolean) {
  enabled = on;
  if (on) {
    void pump();
  } else {
    active?.abort.abort();
  }
}

/** 加入下載佇列（已存在且完成的不重複加入）。傳回 false 表示瀏覽器不支援 OPFS */
export async function enqueueDownload(input: EnqueueInput): Promise<boolean> {
  if (!isOpfsSupported()) return false;
  const existing = await getDownload(input.id);
  if (existing?.status === 'done') return true;
  // 第一次下載前要求「永久保存」，否則空間吃緊時瀏覽器可能自行刪掉已下載的檔案；被拒絕也照常下載
  if (!storagePersistAsked) {
    storagePersistAsked = true;
    try {
      await navigator.storage?.persist?.();
    } catch {
      /* 忽略 */
    }
  }
  const now = Date.now();
  const rec: DownloadRecord = {
    fileId: input.id,
    name: input.name,
    mimeType: input.mimeType,
    size: input.size,
    bytesDone: existing?.bytesDone ?? 0,
    status: 'queued',
    folderId: input.folderId,
    kind: input.kind,
    addedAt: existing?.addedAt ?? now,
    updatedAt: now,
  };
  await putDownload(rec);
  emit(rec.fileId, rec);
  void pump();
  return true;
}

/** 暫停：立刻中止請求；排隊中的項目直接標為暫停 */
export async function pauseDownload(fileId: string): Promise<void> {
  if (active?.fileId === fileId) {
    active.abort.abort(); // 收尾（關檔、寫狀態）由 runOne 完成
    return;
  }
  const rec = await getDownload(fileId);
  if (rec && (rec.status === 'queued' || rec.status === 'downloading')) {
    const next = await patchDownload(fileId, { status: 'paused' });
    if (next) emit(fileId, next);
  }
}

/** 繼續／重試：重新排進佇列尾端 */
export async function resumeDownload(fileId: string): Promise<void> {
  const rec = await getDownload(fileId);
  if (!rec || rec.status === 'done' || rec.status === 'downloading') return;
  const next = await patchDownload(fileId, { status: 'queued' });
  if (next) emit(fileId, next);
  void pump();
}

/** 刪除單一下載（含已下載的檔案） */
export async function removeDownload(fileId: string): Promise<void> {
  if (active?.fileId === fileId) {
    active.abort.abort();
    // 等 runOne 收尾（關閉檔案）後再刪，否則 Windows 上檔案仍被鎖住
    while (active?.fileId === fileId) await new Promise((r) => setTimeout(r, 20));
  }
  await deleteDownload(fileId);
  await removeOfflineFile(fileId);
  emit(fileId, null);
}

/** 刪除所有離線檔案與紀錄 */
export async function removeAllDownloads(): Promise<void> {
  const ids = (await listDownloads()).map((r) => r.fileId);
  // 先停用佇列，避免目前這個被中止後，佇列立刻接著開始下載下一個
  const wasEnabled = enabled;
  enabled = false;
  active?.abort.abort();
  while (active || pumping) await new Promise((r) => setTimeout(r, 20));
  await clearDownloads();
  await removeAllOfflineFiles();
  enabled = wasEnabled;
  for (const id of ids) emit(id, null);
}

// ── 佇列執行 ────────────────────────────────────────────

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (enabled) {
      const next = (await listDownloads()).find((r) => r.status === 'queued');
      if (!next) break;
      await runOne(next);
    }
  } finally {
    pumping = false;
  }
}

/** 把「這次 abort 是誰造成的」區分開：使用者暫停、鎖定、刪除，收尾方式都是暫停 */
async function runOne(rec: DownloadRecord): Promise<void> {
  const abort = new AbortController();
  active = { fileId: rec.fileId, abort };
  let writable: FileSystemWritableFileStream | null = null;
  // written = 這次下載實際已寫進檔案的位元組（也是下一段要從哪裡開始要）
  let written = 0;
  let speedBytes = 0;
  let speedSince = Date.now();
  let bytesPerSec = 0;
  let lastEmit = 0;

  const publish = (cur: DownloadRecord, force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 250) return;
    lastEmit = now;
    emit(rec.fileId, cur, bytesPerSec);
  };

  try {
    const handle = await getOfflineHandle(rec.fileId, true);
    if (!handle) throw new Error('無法建立離線檔案');
    // 以實際檔案長度為準：IndexedDB 的 bytesDone 可能比檔案長（上次當機沒來得及落地）
    const actual = (await handle.getFile()).size;
    written = Math.min(rec.bytesDone, actual);

    let cur = (await patchDownload(rec.fileId, { status: 'downloading', bytesDone: written })) ?? rec;
    publish(cur, true);

    const openWritable = async () => {
      // 從頭開始時不用保留舊內容（保留會要求瀏覽器複製整個檔案，大檔案很慢）
      const w = await handle.createWritable({ keepExistingData: written > 0 });
      if (written > 0) await w.truncate(written);
      await w.seek(written);
      return w;
    };
    writable = await openWritable();
    let sinceCheckpoint = 0;

    while (written < rec.size) {
      const start = written;
      const end = Math.min(start + CONFIG.offline.downloadChunkBytes, rec.size) - 1;
      const res = await fetchRange(rec.fileId, start, end, abort.signal);

      const reader = res.body!.getReader();
      let got = 0;
      const want = end - start + 1;
      try {
        while (got < want) {
          const { done, value } = await reader.read();
          if (done) break;
          // 伺服器若忽略 Range 回傳更多，只取需要的部分
          const part = got + value.byteLength > want ? value.subarray(0, want - got) : value;
          await writable.write(part);
          got += part.byteLength;
          written += part.byteLength;
          sinceCheckpoint += part.byteLength;
          speedBytes += part.byteLength;
          const t = Date.now();
          if (t - speedSince >= 1000) {
            bytesPerSec = (speedBytes * 1000) / (t - speedSince);
            speedBytes = 0;
            speedSince = t;
          }
          publish({ ...cur, bytesDone: written });
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      if (got < want) throw new Error('Drive 提前結束傳輸，請重試');

      cur = (await patchDownload(rec.fileId, { bytesDone: written })) ?? cur;
      publish(cur, true);

      // 檢查點：關閉再重開，把到目前為止的資料真正寫進磁碟
      if (sinceCheckpoint >= CONFIG.offline.checkpointBytes && written < rec.size) {
        await writable.close();
        writable = null;
        writable = await openWritable();
        sinceCheckpoint = 0;
      }
    }

    await writable.close();
    writable = null;
    const finished = await patchDownload(rec.fileId, { status: 'done', bytesDone: rec.size });
    emit(rec.fileId, finished ?? null);
  } catch (err) {
    // 先關檔：close() 會把已寫入的資料落地，暫停後才能接著寫
    if (writable) {
      try {
        await writable.close();
      } catch {
        /* 關閉失敗時，續傳會以實際檔案長度為準 */
      }
      writable = null;
    }
    const exists = await getDownload(rec.fileId);
    if (exists) {
      if (abort.signal.aborted) {
        const next = await patchDownload(rec.fileId, { status: 'paused', bytesDone: written });
        emit(rec.fileId, next ?? null);
      } else {
        const next = await patchDownload(rec.fileId, {
          status: 'error',
          bytesDone: written,
          error: describeError(err),
        });
        emit(rec.fileId, next ?? null);
      }
    }
  } finally {
    active = null;
  }
}

/** 要一段 Range；403 可疑檔案則加 acknowledgeAbuse 重試一次 */
async function fetchRange(fileId: string, start: number, end: number, signal: AbortSignal): Promise<Response> {
  const get = () =>
    driveFetch(
      `/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true${abuseOk.has(fileId) ? '&acknowledgeAbuse=true' : ''}`,
      { headers: { Range: `bytes=${start}-${end}` }, signal },
    );
  let res: Response;
  try {
    res = await get();
  } catch (err) {
    if (err instanceof DriveError && err.status === 403 && err.reason.includes('cannotDownloadAbusiveFile') && !abuseOk.has(fileId)) {
      abuseOk.add(fileId); // 使用者已按下「下載」，視同確認
      res = await get();
    } else {
      throw err;
    }
  }
  // 200 只有在從頭開始時才能用（伺服器忽略 Range，回傳整個檔案）
  if (res.status !== 206 && !(res.status === 200 && start === 0)) {
    void res.body?.cancel().catch(() => {});
    throw new Error('Drive 不支援分段下載');
  }
  if (!res.body) throw new Error('Drive 沒有回傳內容');
  return res;
}

function describeError(err: unknown): string {
  if (err instanceof DriveError) return err.message;
  if (err instanceof DOMException && err.name === 'QuotaExceededError') return '儲存空間不足';
  if (err instanceof TypeError) return '網路中斷，請檢查連線後重試';
  return err instanceof Error ? err.message : '下載失敗';
}
