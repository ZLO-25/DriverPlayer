/**
 * 區塊快取：把檔案切成固定大小（CONFIG.cache.chunkSize）的區塊，存進 Cache Storage。
 *
 *   檔案 ┌────────┬────────┬────────┬────┐
 *        │ chunk0 │ chunk1 │ chunk2 │ c3 │  ← 最後一塊可以比較短
 *        └────────┴────────┴────────┴────┘
 *   位元組：Cache Storage 'dp-chunks-v1'，鍵 = `${scope}__chunk/<fileId>/<index>`
 *   索引  ：IndexedDB（用量、最後存取時間、檔案總長度）；記憶體裡也留一份，查詢不必非同步
 *
 * LRU（最久沒用的先丟）：每次讀/寫區塊都更新 lastAccess；寫入後若總量超過上限，
 * 就從最舊的開始刪，直到降到上限的 90%（留一點空間，避免每寫一塊就清一次）。
 *
 * 為什麼索引放記憶體：播放時每秒要查很多次「這塊有沒有快取」。SW 被終止重啟後，
 * 會從 IndexedDB 重新載入（所以每個入口都要先 await ready()）。
 */
/// <reference lib="webworker" />
import { CONFIG } from '../config';
import type { CacheStats, FileMeta } from '../shared/messages';
import { clearStore, getAll, getOne, writeBatch, type ChunkRecord, type FileRecord } from './db';

declare const self: ServiceWorkerGlobalScope;

const CACHE_NAME = 'dp-chunks-v1';
const FLUSH_MS = 2000;
const EVICT_TARGET_RATIO = 0.9;

export const CHUNK = CONFIG.cache.chunkSize;

const chunks = new Map<string, ChunkRecord>();
const files = new Map<string, FileMeta>();
const dirtyChunks = new Set<string>();
const deletedChunks = new Set<string>();
const dirtyFiles = new Set<string>();
/** 正在寫入 Cache Storage、尚未登記進索引的鍵（清理孤兒時要避開） */
const pendingKeys = new Set<string>();
let totalBytes = 0;
let limitBytes: number = CONFIG.cache.defaultLimitBytes;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let readyPromise: Promise<void> | null = null;
let evicting: Promise<void> | null = null;

const clampLimit = (n: number) =>
  Math.min(CONFIG.cache.maxLimitBytes, Math.max(CONFIG.cache.minLimitBytes, Math.round(n)));

const keyOf = (fileId: string, index: number) =>
  `${self.registration.scope}__chunk/${encodeURIComponent(fileId)}/${index}`;

export const chunkCount = (size: number) => Math.ceil(size / CHUNK);

/** 第 index 塊的長度（最後一塊可能較短） */
export const chunkLength = (size: number, index: number) => Math.min(CHUNK, size - index * CHUNK);

/** 初始化：從 IndexedDB 載入索引；每次 SW 啟動只做一次 */
export function ready(): Promise<void> {
  readyPromise ??= (async () => {
    const [chunkRecs, fileRecs, limitRec] = await Promise.all([
      getAll<ChunkRecord>('chunks'),
      getAll<FileRecord>('files'),
      getOne<{ k: string; v: number }>('settings', 'limit'),
    ]);
    for (const r of chunkRecs) {
      chunks.set(r.key, r);
      totalBytes += r.bytes;
    }
    for (const f of fileRecs) files.set(f.fileId, f);
    if (limitRec && Number.isFinite(limitRec.v)) limitBytes = clampLimit(limitRec.v);
    void removeOrphans();
  })();
  return readyPromise;
}

/** 上次 SW 被強制終止時，可能有「已寫進 Cache Storage 但索引還沒存」的區塊；它們不計入用量，所以直接刪掉 */
async function removeOrphans() {
  try {
    const cache = await caches.open(CACHE_NAME);
    for (const req of await cache.keys()) {
      if (!chunks.has(req.url) && !pendingKeys.has(req.url)) await cache.delete(req);
    }
  } catch {
    /* 清不掉也無妨，下次啟動再試 */
  }
}

// ── 檔案資訊 ────────────────────────────────────────────

export function getFileMeta(fileId: string): FileMeta | undefined {
  return files.get(fileId);
}

/**
 * 記錄檔案的總長度與 mimeType。
 * 總長度和之前不同代表檔案在雲端被換過內容，舊的快取區塊拼起來會是壞的，所以整個檔案的快取作廢。
 */
export function setFileMeta(meta: FileMeta) {
  const old = files.get(meta.fileId);
  if (old && old.size === meta.size && old.mimeType === meta.mimeType) return;
  if (old && old.size !== meta.size) void dropFile(meta.fileId);
  files.set(meta.fileId, { fileId: meta.fileId, size: meta.size, mimeType: meta.mimeType || old?.mimeType || '' });
  dirtyFiles.add(meta.fileId);
  scheduleFlush();
}

async function dropFile(fileId: string) {
  const cache = await caches.open(CACHE_NAME);
  for (const rec of [...chunks.values()]) {
    if (rec.fileId === fileId) await removeChunk(cache, rec);
  }
}

// ── 區塊讀寫 ────────────────────────────────────────────

/** 只查索引（同步）：呼叫前要先 await ready() */
export function hasChunk(fileId: string, index: number): boolean {
  return chunks.has(keyOf(fileId, index));
}

function touch(rec: ChunkRecord) {
  rec.lastAccess = Date.now();
  dirtyChunks.add(rec.key);
  scheduleFlush();
}

/** 讀一塊；索引有但 Cache Storage 找不到（被瀏覽器清掉）就修正索引並回 null */
export async function readChunk(fileId: string, index: number): Promise<Uint8Array | null> {
  const key = keyOf(fileId, index);
  const rec = chunks.get(key);
  if (!rec) return null;
  try {
    const res = await (await caches.open(CACHE_NAME)).match(key);
    if (res) {
      const data = new Uint8Array(await res.arrayBuffer());
      touch(rec);
      return data;
    }
  } catch {
    /* 當作沒有 */
  }
  if (chunks.get(key) === rec) {
    chunks.delete(key);
    totalBytes -= rec.bytes;
    dirtyChunks.delete(key);
    deletedChunks.add(key);
    scheduleFlush();
  }
  return null;
}

export async function writeChunk(fileId: string, index: number, data: Uint8Array<ArrayBuffer>) {
  const key = keyOf(fileId, index);
  if (chunks.has(key)) return;
  pendingKeys.add(key);
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(key, new Response(data, { headers: { 'Content-Length': String(data.byteLength) } }));
    if (chunks.has(key)) return;
    chunks.set(key, { key, fileId, index, bytes: data.byteLength, lastAccess: Date.now() });
    totalBytes += data.byteLength;
    dirtyChunks.add(key);
    deletedChunks.delete(key);
    scheduleFlush();
    void evictIfNeeded();
  } catch {
    /* 寫入失敗（例如磁碟滿了）不影響播放，只是這一塊沒有快取 */
  } finally {
    pendingKeys.delete(key);
  }
}

async function removeChunk(cache: Cache, rec: ChunkRecord) {
  if (chunks.get(rec.key) === rec) {
    chunks.delete(rec.key);
    totalBytes -= rec.bytes;
    dirtyChunks.delete(rec.key);
    deletedChunks.add(rec.key);
  }
  await cache.delete(rec.key).catch(() => false);
  scheduleFlush();
}

// ── LRU 淘汰 ────────────────────────────────────────────

export function evictIfNeeded(): Promise<void> {
  if (totalBytes <= limitBytes) return Promise.resolve();
  evicting ??= (async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      const target = limitBytes * EVICT_TARGET_RATIO;
      const oldestFirst = [...chunks.values()].sort((a, b) => a.lastAccess - b.lastAccess);
      for (const rec of oldestFirst) {
        if (totalBytes <= target) break;
        await removeChunk(cache, rec);
      }
    } finally {
      evicting = null;
    }
    if (totalBytes > limitBytes) await evictIfNeeded(); // 淘汰期間又寫入了很多
  })();
  return evicting;
}

export async function setLimit(bytes: number) {
  await ready();
  limitBytes = clampLimit(bytes);
  await writeBatch('settings', [{ k: 'limit', v: limitBytes }]);
  await evictIfNeeded();
}

export async function clearAll() {
  await ready();
  chunks.clear();
  files.clear();
  dirtyChunks.clear();
  deletedChunks.clear();
  dirtyFiles.clear();
  totalBytes = 0;
  await caches.delete(CACHE_NAME).catch(() => false);
  await Promise.all([clearStore('chunks'), clearStore('files')]);
}

export function stats(): CacheStats {
  const fileIds = new Set<string>();
  for (const r of chunks.values()) fileIds.add(r.fileId);
  return { usedBytes: totalBytes, limitBytes, chunkCount: chunks.size, fileCount: fileIds.size };
}

// ── 索引寫回 IndexedDB（批次，避免每次存取都寫一次） ─────────

function scheduleFlush() {
  flushTimer ??= setTimeout(() => void flush(), FLUSH_MS);
}

export async function flush() {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  const putChunks = [...dirtyChunks].flatMap((k) => chunks.get(k) ?? []);
  const delChunks = [...deletedChunks];
  const putFiles = [...dirtyFiles].flatMap((id) => files.get(id) ?? []);
  dirtyChunks.clear();
  deletedChunks.clear();
  dirtyFiles.clear();
  try {
    await Promise.all([writeBatch('chunks', putChunks, delChunks), writeBatch('files', putFiles)]);
  } catch {
    /* 寫不進去就放棄這一批；最壞情況是重啟後某些區塊被當作孤兒清掉 */
  }
}

// ── 組裝區塊：把連續的下載資料切成完整區塊寫入快取 ────────────

/**
 * 從絕對位置 startOffset 開始接收連續資料，湊滿一整塊（或檔案的最後一塊）才寫入快取。
 * 起點不在區塊邊界時，第一個不完整的區塊直接略過（沒有前半段，不能存）。
 */
export function createChunkWriter(fileId: string, size: number, startOffset: number) {
  let pos = startOffset;
  let buf: Uint8Array<ArrayBuffer> | null = null;
  let fill = 0;

  return {
    push(data: Uint8Array) {
      let off = 0;
      while (off < data.byteLength && pos < size) {
        const index = Math.floor(pos / CHUNK);
        const chunkStart = index * CHUNK;
        const len = chunkLength(size, index);
        const take = Math.min(data.byteLength - off, chunkStart + len - pos);
        if (pos === chunkStart || buf) {
          buf ??= new Uint8Array(len);
          buf.set(data.subarray(off, off + take), pos - chunkStart);
          fill += take;
          if (fill === len) {
            if (!hasChunk(fileId, index)) void writeChunk(fileId, index, buf);
            buf = null;
            fill = 0;
          }
        }
        pos += take;
        off += take;
      }
    },
  };
}
