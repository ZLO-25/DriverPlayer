/**
 * IndexedDB 的極簡 Promise 封裝（不用外部套件）。
 *
 * 資料庫 'dp-cache' 只存「索引」，真正的影音位元組放在 Cache Storage：
 *   chunks   每個已快取區塊的記錄（用來算總用量、決定誰最久沒用）
 *   files    每個檔案的總長度與 mimeType（回答 Range 請求要用）
 *   settings 使用者設定的快取上限
 */
export interface ChunkRecord {
  key: string;
  fileId: string;
  index: number;
  bytes: number;
  lastAccess: number;
}

export interface FileRecord {
  fileId: string;
  size: number;
  mimeType: string;
}

export interface SettingRecord {
  k: string;
  v: number;
}

export type StoreName = 'chunks' | 'files' | 'settings';

const DB_NAME = 'dp-cache';
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const chunks = db.createObjectStore('chunks', { keyPath: 'key' });
      chunks.createIndex('lastAccess', 'lastAccess');
      db.createObjectStore('files', { keyPath: 'fileId' });
      db.createObjectStore('settings', { keyPath: 'k' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getAll<T>(store: StoreName): Promise<T[]> {
  const db = await openDb();
  return request<T[]>(db.transaction(store).objectStore(store).getAll());
}

export async function getOne<T>(store: StoreName, key: string): Promise<T | undefined> {
  const db = await openDb();
  return request<T | undefined>(db.transaction(store).objectStore(store).get(key));
}

/** 單一交易內批次寫入與刪除；全部成功或全部不寫 */
export async function writeBatch(
  store: StoreName,
  puts: readonly unknown[],
  deletes: readonly string[] = [],
): Promise<void> {
  if (puts.length === 0 && deletes.length === 0) return;
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  for (const v of puts) os.put(v);
  for (const k of deletes) os.delete(k);
  await done(tx);
}

export async function clearStore(store: StoreName): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).clear();
  await done(tx);
}
