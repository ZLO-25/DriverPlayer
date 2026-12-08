/**
 * /stream/<fileId> 的處理：快取優先，缺的區塊才向 Drive 要。
 *
 *   <video> ──Range: bytes=S-E──▶ handleStream
 *                                   │ 知道檔案總長度？
 *                                   ├─ 否 ──▶ 直接轉送 Drive（同第 2 階段），順便把資料存進快取
 *                                   └─ 是 ──▶ 立刻回 206；內容是一個 ReadableStream，依序走過每個區塊：
 *                                        已快取 ──▶ 讀快取，切出需要的部分
 *                                        沒快取 ──▶ 向 Drive 要「連續缺的那一段」，邊下載邊送出，
 *                                                   湊滿一整塊就寫進快取
 *
 * 關鍵：request.signal 一路傳下去。使用者拖曳進度條時瀏覽器會取消舊請求，
 * 舊的 Drive 下載也跟著停掉，不會白白浪費流量。
 */
/// <reference lib="webworker" />
import {
  CHUNK,
  createChunkWriter,
  getFileMeta,
  hasChunk,
  ready,
  readChunk,
} from './chunkCache';
import { fetchDriveRange, type DriveFailure } from './drive';
import { addNetBytes, addServedBytes, beginStream, markActivity } from './stats';
import { broadcast, isUnlocked } from './token';
import { openOfflineFile } from '../offline/store';
import { getDownload } from '../shared/offlineDb';

/** 目前進行中的串流；鎖定時要全部中止 */
const liveControllers = new Set<AbortController>();

export function abortAllStreams() {
  for (const c of [...liveControllers]) c.abort();
}

function errorResponse(status: number, statusText: string): Response {
  return new Response(null, { status, statusText });
}

/** 解析 `bytes=S-` / `bytes=S-E`；其他形式（例如 `bytes=-500`）回 null，交給網路直接處理 */
function parseRange(header: string | null): { start: number; end: number | null } | null {
  if (!header) return { start: 0, end: null };
  const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  return { start: Number(m[1]), end: m[2] === '' ? null : Number(m[2]) };
}

export async function handleStream(request: Request, fileId: string): Promise<Response> {
  // 鎖定中不提供任何內容（包含快取）
  if (!(await isUnlocked())) return errorResponse(401, 'locked');

  // 已離線下載完成的檔案：直接從 OPFS 回應，完全不需要網路與 token（甚至優先於快取）
  const offline = await serveOffline(request, fileId);
  if (offline) return offline;

  await ready().catch(() => {});

  const range = parseRange(request.headers.get('Range'));
  const meta = getFileMeta(fileId);
  if (!range || !meta || meta.size <= 0) {
    return passThrough(request, fileId, request.headers.get('Range') ?? 'bytes=0-');
  }
  if (range.start >= meta.size) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${meta.size}` } });
  }
  const end = Math.min(range.end ?? meta.size - 1, meta.size - 1);
  if (end < range.start) return errorResponse(416, 'bad range');

  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Content-Range': `bytes ${range.start}-${end}/${meta.size}`,
    'Content-Length': String(end - range.start + 1),
  });
  if (meta.mimeType) headers.set('Content-Type', meta.mimeType);
  return new Response(createBody(request.signal, fileId, meta.size, range.start, end), { status: 206, headers });
}

// ── 離線檔案：從 OPFS 讀 ───────────────────────────────────

/** 檔案已離線下載完成且實體檔案完整時回應 Range；否則回 null，交給原本的串流流程 */
async function serveOffline(request: Request, fileId: string): Promise<Response | null> {
  let rec;
  try {
    rec = await getDownload(fileId);
  } catch {
    return null;
  }
  if (!rec || rec.status !== 'done') return null;
  const range = parseRange(request.headers.get('Range'));
  if (!range) return null;
  const file = await openOfflineFile(fileId);
  // 檔案長度和紀錄不一致（被瀏覽器清掉一部分或寫到一半）就不能當作完整檔案
  if (!file || file.size !== rec.size || file.size <= 0) return null;
  if (range.start >= file.size) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${file.size}` } });
  }
  const end = Math.min(range.end ?? file.size - 1, file.size - 1);
  if (end < range.start) return errorResponse(416, 'bad range');
  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Content-Range': `bytes ${range.start}-${end}/${file.size}`,
    'Content-Length': String(end - range.start + 1),
    'Content-Type': rec.mimeType || 'application/octet-stream',
  });
  return new Response(file.slice(range.start, end + 1), { status: 206, headers });
}

// ── 不知道總長度：照舊轉送，順便存快取 ─────────────────────

async function passThrough(request: Request, fileId: string, rangeHeader: string): Promise<Response> {
  const signal = request.signal;
  const result = await fetchDriveRange(fileId, rangeHeader, signal);
  if (!result.ok) {
    // 使用者取消（拖曳進度條）不算錯誤，也不必通知頁面
    if (result.aborted) return errorResponse(499, 'aborted');
    void broadcast({ type: 'stream-error', fileId, status: result.failure.status, reason: result.failure.reason });
    return errorResponse(result.failure.status, result.failure.reason);
  }
  const { res } = result;
  const headers = new Headers({ 'Accept-Ranges': 'bytes' });
  for (const name of ['Content-Type', 'Content-Length', 'Content-Range']) {
    const v = res.headers.get(name);
    if (v) headers.set(name, v);
  }

  // fetchDriveRange 已經記下總長度；有了總長度才能判斷最後一塊，才能寫快取
  const meta = getFileMeta(fileId);
  const startOffset = res.status === 206 ? Number(/bytes (\d+)-/.exec(res.headers.get('Content-Range') ?? '')?.[1]) : 0;
  const writer = meta && Number.isFinite(startOffset) ? createChunkWriter(fileId, meta.size, startOffset) : null;

  const end = beginStream(fileId);
  const reader = res.body!.getReader();
  const stopWhenAborted = () => {
    end();
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', stopWhenAborted, { once: true });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          end();
          controller.close();
          return;
        }
        markActivity();
        addNetBytes(fileId, value.byteLength);
        addServedBytes(fileId, value.byteLength);
        writer?.push(value);
        controller.enqueue(value);
      } catch (err) {
        end();
        controller.error(err);
      }
    },
    cancel(reason) {
      end();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

// ── 知道總長度：走過每個區塊 ───────────────────────────────

interface NetRun {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  /** 下一個要從網路讀到的位元組的絕對位置 */
  pos: number;
  /** 這一段下載的結束位置（不含） */
  limit: number;
  writer: ReturnType<typeof createChunkWriter>;
}

function createBody(
  signal: AbortSignal,
  fileId: string,
  size: number,
  start: number,
  end: number,
): ReadableStream<Uint8Array> {
  const ctl = new AbortController(); // 中止目前所有 Drive 下載
  liveControllers.add(ctl);
  const endStats = beginStream(fileId);
  let outPos = start; // 下一個要送出的位元組
  let net: NetRun | null = null;
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    endStats();
  };
  const abortNow = () => {
    ctl.abort();
    liveControllers.delete(ctl);
    finish();
  };
  signal.addEventListener('abort', abortNow, { once: true });

  /** 把網路上剩下的部分讀完存進快取（例如最後一塊只需要前幾個位元組，但整塊都要存） */
  function drainInBackground(run: NetRun) {
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await run.reader.read();
          if (done) break;
          run.writer.push(value);
          run.pos += value.byteLength;
          if (run.pos >= run.limit) break;
        }
      } catch {
        /* 背景補存失敗沒關係 */
      } finally {
        void run.reader.cancel().catch(() => {});
        liveControllers.delete(ctl);
      }
    })();
  }

  /** 找出從 index 開始連續「沒有快取」的區塊範圍，向 Drive 要這一段 */
  async function openNetRun(index: number): Promise<NetRun | DriveFailure> {
    const lastIndex = Math.floor(end / CHUNK);
    let j = index + 1;
    while (j <= lastIndex && !hasChunk(fileId, j)) j++;
    const from = index * CHUNK;
    const to = Math.min(j * CHUNK, size) - 1; // j 超過 lastIndex 時就是補滿到最後一個需要的區塊結尾
    const result = await fetchDriveRange(fileId, `bytes=${from}-${to}`, ctl.signal);
    if (!result.ok) return result.aborted ? { status: 499, reason: 'aborted', abuse: false } : result.failure;
    const { res } = result;
    // Drive 若忽略 Range 回 200（整個檔案），只有從頭開始才能用
    if (res.status !== 206 && !(res.status === 200 && from === 0)) {
      void res.body?.cancel().catch(() => {});
      return { status: 502, reason: 'range-not-supported', abuse: false };
    }
    return { reader: res.body!.getReader(), pos: from, limit: to + 1, writer: createChunkWriter(fileId, size, from) };
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          await step(controller);
        } catch (err) {
          abortNow(); // 出錯就收尾，不留下還在跑的下載；錯誤會讓播放器看到網路失敗
          throw err;
        }
      },
      cancel() {
        const run = net;
        net = null;
        // 還在下載中的區塊補完再停也沒意義：使用者通常是拖曳到別處，直接中止
        if (run) void run.reader.cancel().catch(() => {});
        abortNow();
      },
    },
    new CountQueuingStrategy({ highWaterMark: 2 }),
  );

  /** 一次 pull 的實際工作 */
  async function step(controller: ReadableStreamDefaultController<Uint8Array>) {
        // 一次 pull 至少要送出一些資料或結束；只丟掉前綴（對齊區塊的部分）時要繼續讀
        for (;;) {
          if (finished) return;
          if (outPos > end) {
            if (net) drainInBackground(net);
            else liveControllers.delete(ctl);
            net = null;
            controller.close();
            finish();
            return;
          }
          markActivity();

          if (net) {
            const run = net;
            const { done, value } = await run.reader.read();
            if (finished) return;
            if (done) {
              net = null;
              if (run.pos < run.limit && outPos <= end) {
                throw new Error('Drive 提前結束傳輸');
              }
              continue;
            }
            addNetBytes(fileId, value.byteLength);
            run.writer.push(value);
            const a = Math.max(run.pos, outPos);
            const b = Math.min(run.pos + value.byteLength, end + 1);
            const slice = b > a ? value.subarray(a - run.pos, b - run.pos) : null;
            run.pos += value.byteLength;
            if (run.pos >= run.limit) {
              void run.reader.cancel().catch(() => {});
              net = null;
            }
            if (slice) {
              outPos = b;
              addServedBytes(fileId, slice.byteLength);
              controller.enqueue(slice);
              return;
            }
            continue;
          }

          const index = Math.floor(outPos / CHUNK);
          if (hasChunk(fileId, index)) {
            const data = await readChunk(fileId, index);
            if (finished) return;
            if (data) {
              const base = index * CHUNK;
              const a = outPos - base;
              const b = Math.min(end + 1 - base, data.byteLength);
              outPos = base + b;
              addServedBytes(fileId, b - a);
              controller.enqueue(data.subarray(a, b));
              return;
            }
            // 快取檔案不見了（被瀏覽器清掉）：索引已修正，下一圈會改走網路
            continue;
          }

          const opened = await openNetRun(index);
          if (finished) {
            if ('reader' in opened) void opened.reader.cancel().catch(() => {});
            return;
          }
          if ('reader' in opened) {
            net = opened;
          } else {
            if (opened.status !== 499) {
              void broadcast({ type: 'stream-error', fileId, status: opened.status, reason: opened.reason });
            }
            throw new Error(`stream ${opened.status}`);
          }
        }
  }
}
