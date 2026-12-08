/**
 * 預載：進入資料夾後，在背景把前幾個檔案的「開頭」與「結尾」抓進快取。
 *
 *   佇列 [檔案1 開頭][檔案1 結尾][檔案2 開頭]…   最多 maxConcurrent 個同時下載
 *        │
 *        └─ 使用者開始播放（有人讀 /stream/）──▶ 立刻中止所有預載、工作塞回佇列前面
 *           播放停止讀取超過 resumeAfterIdleMs（緩衝滿了）──▶ 預載自動繼續
 *
 * 每個工作 = 一次 Range 請求，涵蓋「連續的、還沒快取」的區塊。
 */
/// <reference lib="webworker" />
import { CONFIG } from '../config';
import type { FileMeta, SwToPage } from '../shared/messages';
import { CHUNK, chunkCount, createChunkWriter, hasChunk, ready, setFileMeta } from './chunkCache';
import { fetchDriveRange } from './drive';
import { isPlaybackBusy, onPlaybackActivity, playbackIdleInMs } from './stats';
import { broadcast, isUnlocked } from './token';

interface Job {
  fileId: string;
  size: number;
  /** 區塊編號範圍（含頭含尾） */
  first: number;
  last: number;
}

let queue: Job[] = [];
const active = new Map<Job, AbortController>();
let done = 0;
let maxConcurrent: number = CONFIG.preload.maxConcurrent;
/** 每次收到新的預載或取消就加一；舊世代的非同步工作回來時要自己放棄 */
let generation = 0;
let resumeTimer: ReturnType<typeof setTimeout> | undefined;
let statusTimer: ReturnType<typeof setTimeout> | undefined;
let lastStatus = '';

function postStatus() {
  statusTimer = undefined;
  const msg: SwToPage = { type: 'preload-status', queued: queue.length, active: active.size, done };
  const sig = `${msg.queued}/${msg.active}/${msg.done}`;
  if (sig === lastStatus) return;
  lastStatus = sig;
  void broadcast(msg);
}

/** 狀態變動很頻繁，合併成每 200ms 最多一次 */
function scheduleStatus() {
  statusTimer ??= setTimeout(postStatus, 200);
}

/** 把 [first, last] 依「是否已快取」切成連續缺少的段落 */
function splitUncached(fileId: string, size: number, first: number, last: number): Job[] {
  const jobs: Job[] = [];
  let runStart = -1;
  for (let i = first; i <= last + 1; i++) {
    const missing = i <= last && !hasChunk(fileId, i);
    if (missing && runStart < 0) runStart = i;
    else if (!missing && runStart >= 0) {
      jobs.push({ fileId, size, first: runStart, last: i - 1 });
      runStart = -1;
    }
  }
  return jobs;
}

export function cancelPreload() {
  generation++;
  for (const ctl of active.values()) ctl.abort();
  active.clear();
  queue = [];
  done = 0;
  clearTimeout(resumeTimer);
  resumeTimer = undefined;
  scheduleStatus();
}

export async function startPreload(opts: {
  files: FileMeta[];
  headBytes: number;
  tailBytes: number;
  maxConcurrent: number;
}) {
  cancelPreload();
  const gen = generation;
  await ready();
  if (gen !== generation) return;
  maxConcurrent = Math.max(1, Math.min(6, Math.floor(opts.maxConcurrent) || CONFIG.preload.maxConcurrent));

  queue = buildJobs(opts.files, opts.headBytes, opts.tailBytes);
  scheduleStatus();
  void pump();
}

/** 每個檔案切成「開頭」與「結尾」兩段（略過已快取的區塊） */
function buildJobs(files: FileMeta[], headBytes: number, tailBytes: number): Job[] {
  const jobs: Job[] = [];
  for (const f of files) {
    if (!(f.size > 0)) continue;
    setFileMeta(f);
    const total = chunkCount(f.size);
    const headLast = Math.min(total - 1, Math.ceil(Math.min(headBytes, f.size) / CHUNK) - 1);
    const tailFirst = Math.max(0, Math.floor((f.size - tailBytes) / CHUNK));
    if (headLast >= 0) jobs.push(...splitUncached(f.fileId, f.size, 0, headLast));
    if (tailBytes > 0 && tailFirst > headLast) jobs.push(...splitUncached(f.fileId, f.size, tailFirst, total - 1));
  }
  return jobs;
}

/**
 * 預載「下一個」播放項目：插到佇列最前面，但不取消資料夾預載（不動 generation）。
 * 同一個檔案若已在佇列裡就先移掉舊工作，避免重複下載；進行中的請求不受影響。
 * 這時使用者正在播放，pump() 會因為 isPlaybackBusy 而等到瀏覽器緩衝滿了、讀取暫停時才真的下載。
 */
export async function preloadNext(opts: { file: FileMeta; headBytes: number; tailBytes: number }) {
  await ready();
  const jobs = buildJobs([opts.file], opts.headBytes, opts.tailBytes);
  if (jobs.length === 0) return;
  queue = [...jobs, ...queue.filter((j) => j.fileId !== opts.file.fileId)];
  scheduleStatus();
  void pump();
}

/** 播放有動靜：中止所有進行中的預載，等播放安靜下來再繼續 */
function yieldToPlayback() {
  if (active.size > 0) {
    const running = [...active.keys()];
    for (const ctl of active.values()) ctl.abort();
    active.clear();
    // 中止的工作塞回佇列最前面；已經寫進快取的區塊重新計算時會被略過
    queue = [...running.flatMap((j) => splitUncached(j.fileId, j.size, j.first, j.last)), ...queue];
    scheduleStatus();
  }
  scheduleResume();
}

function scheduleResume() {
  if (queue.length === 0) return;
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    resumeTimer = undefined;
    void pump();
  }, Math.max(100, playbackIdleInMs()));
}

onPlaybackActivity(yieldToPlayback);

async function pump() {
  if (queue.length === 0) return;
  if (isPlaybackBusy()) return scheduleResume();
  const gen = generation;
  if (!(await isUnlocked()) || gen !== generation) return;
  while (active.size < maxConcurrent && queue.length > 0 && !isPlaybackBusy()) {
    const job = queue.shift()!;
    void run(job, gen);
  }
  scheduleStatus();
}

async function run(job: Job, gen: number) {
  const ctl = new AbortController();
  active.set(job, ctl);
  scheduleStatus();
  let aborted = false;
  try {
    const from = job.first * CHUNK;
    const to = Math.min((job.last + 1) * CHUNK, job.size) - 1;
    const result = await fetchDriveRange(job.fileId, `bytes=${from}-${to}`, ctl.signal);
    if (!result.ok) {
      aborted = result.aborted;
      return; // 其他錯誤（沒權限、斷線）就跳過這個工作，不重試
    }
    const writer = createChunkWriter(job.fileId, job.size, from);
    const reader = result.res.body!.getReader();
    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        writer.push(value);
      }
    } catch {
      aborted = ctl.signal.aborted;
    }
  } finally {
    if (active.get(job) === ctl) {
      active.delete(job);
      if (!aborted && gen === generation) done++;
    }
    if (gen === generation) {
      scheduleStatus();
      void pump();
    }
  }
}
