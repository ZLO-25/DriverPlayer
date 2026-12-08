/**
 * 離線下載的「清單」資料庫（IndexedDB 'dp-offline'）。
 *
 * 為什麼要放 IndexedDB 而不是 OPFS 旁邊的 json？
 *   頁面（顯示清單、更新進度）與 Service Worker（判斷某檔案是否已下載完成）都要讀，
 *   IndexedDB 兩邊都能用、也有交易保護，不會讀到寫到一半的內容。
 *
 * 這個檔案同時被頁面與 SW 載入，所以只能用 indexedDB（不用 window / document）。
 * 只存檔名與進度等資訊；token 絕對不存在這裡。
 */

export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'done' | 'error';

export interface DownloadRecord {
  fileId: string;
  name: string;
  mimeType: string;
  size: number;
  bytesDone: number;
  status: DownloadStatus;
  error?: string;
  folderId?: string;
  kind: 'video' | 'audio';
  addedAt: number;
  updatedAt: number;
}

const DB_NAME = 'dp-offline';
const DB_VERSION = 1;
const STORE = 'downloads';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: 'fileId' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** 全部下載紀錄，依加入時間排序（先加入的在前，也就是佇列順序） */
export async function listDownloads(): Promise<DownloadRecord[]> {
  const db = await openDb();
  const all = await request<DownloadRecord[]>(db.transaction(STORE).objectStore(STORE).getAll());
  return all.sort((a, b) => a.addedAt - b.addedAt);
}

export async function getDownload(fileId: string): Promise<DownloadRecord | undefined> {
  const db = await openDb();
  return request<DownloadRecord | undefined>(db.transaction(STORE).objectStore(STORE).get(fileId));
}

export async function putDownload(rec: DownloadRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).put(rec);
  await txDone(tx);
}

/** 讀出、合併、寫回，全在同一個交易內；紀錄不存在就什麼都不做並回傳 undefined */
export async function patchDownload(
  fileId: string,
  patch: Partial<Omit<DownloadRecord, 'fileId'>>,
): Promise<DownloadRecord | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const os = tx.objectStore(STORE);
  const cur = await request<DownloadRecord | undefined>(os.get(fileId));
  let next: DownloadRecord | undefined;
  if (cur) {
    next = { ...cur, ...patch, fileId, updatedAt: Date.now() };
    // error 欄位只在 status 為 error 時有意義；其他狀態一律清掉
    if (next.status !== 'error') delete next.error;
    os.put(next);
  }
  await txDone(tx);
  return next;
}

export async function deleteDownload(fileId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).delete(fileId);
  await txDone(tx);
}

export async function clearDownloads(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).clear();
  await txDone(tx);
}
