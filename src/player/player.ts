/**
 * 播放器：一個原生 <video>/<audio>，src 指向 SW 攔截的 /stream/<fileId>。
 * 瀏覽器自己負責緩衝、拖曳、Range 請求；我們只負責顯示狀態與「為什麼播不出來」。
 */
import { touch } from '../auth/idleLock';
import { CONFIG } from '../config';
import type { DriveFile } from '../drive/api';
import { extensionOf } from '../drive/mediaTypes';
import { h } from '../ui/dom';
import { ensureController, onSwEvent } from '../sw/register';

export interface Player {
  root: HTMLElement;
  fileId: string;
  destroy(): void;
}

const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

const driveUrl = (id: string) => `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;

function formatSpeed(bytesPerSec: number): string {
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
  return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

const HAVE_FUTURE_DATA = 3;
/** 掉格數在 1 秒內增加超過這個數，視為「解碼跟不上」的跡象 */
const DROPPED_FRAMES_FAST = 5;

/** currentTime 之後連續已緩衝的秒數 */
function bufferedAhead(media: HTMLMediaElement): number {
  const t = media.currentTime;
  for (let i = 0; i < media.buffered.length; i++) {
    if (media.buffered.start(i) <= t + 0.1 && media.buffered.end(i) >= t) return media.buffered.end(i) - t;
  }
  return 0;
}

/** 依副檔名說明「為什麼可能播不出來」 */
function unsupportedReason(ext: string): string {
  if (ext === 'mkv') return '這個 MKV 的封裝或編碼瀏覽器不支援';
  if (ext === 'mp4' || ext === 'mov') return '可能是 HEVC (H.265) 編碼，而這台裝置沒有硬體解碼支援';
  return '瀏覽器不支援這個檔案的格式或編碼';
}

export function createPlayer(opts: {
  file: DriveFile;
  kind: 'video' | 'audio';
  onClose: () => void;
}): Player {
  const { file, kind } = opts;
  const ext = extensionOf(file.name);
  const media = h(kind === 'video' ? 'video' : 'audio', {
    class: 'media',
    controls: true,
    preload: 'auto',
    playsinline: true,
  });
  const speed = h('span', { class: 'speed' }, '');
  const stats = h('div', { class: 'stats' }, '');
  const bufferBar = h('div', { class: 'buffer-bar', role: 'slider', 'aria-label': '播放進度與緩衝' });
  const buffering = h('div', { class: 'buffering', role: 'status', hidden: true });
  const stallReason = h('div', { class: 'stall-reason', role: 'status', hidden: true });
  const startPlay = h('button', { class: 'start-play', hidden: true }, '▶ 開始播放');
  const note = h('div', { class: 'player-note muted' });
  const problem = h('div', { class: 'error-box', role: 'alert', hidden: true });
  const root = h(
    'section',
    { class: 'player' },
    h(
      'div',
      { class: 'player-head' },
      h('strong', { class: 'player-title' }, file.name),
      h('button', { onclick: (() => opts.onClose()) as EventListener, 'aria-label': '關閉播放器' }, '✕ 關閉'),
    ),
    media,
    bufferBar,
    h('div', { class: 'player-status' }, speed, note),
    stats,
    buffering,
    stallReason,
    startPlay,
    problem,
  );

  let destroyed = false;

  function showProblem(text: string, opts2: { driveLink?: boolean; retry?: () => void } = {}) {
    const nodes: Node[] = [h('p', {}, text)];
    if (opts2.retry) nodes.push(h('button', { onclick: (() => opts2.retry!()) as EventListener }, '重試'));
    if (opts2.driveLink) {
      nodes.push(h('a', { href: driveUrl(file.id), target: '_blank', rel: 'noopener noreferrer' }, '在 Google 雲端開啟'));
    }
    problem.replaceChildren(...nodes);
    problem.hidden = false;
  }

  function hideProblem() {
    problem.hidden = true;
    problem.replaceChildren();
  }

  function retry() {
    hideProblem();
    const resumeAt = media.currentTime;
    media.addEventListener('loadedmetadata', () => (media.currentTime = resumeAt), { once: true });
    media.load();
    started = true; // 重試時不再套用初次門檻
    void media.play().catch(() => {});
  }

  media.addEventListener('error', () => {
    if (destroyed) return;
    const code = media.error?.code;
    if (code === MEDIA_ERR_NETWORK) {
      showProblem('網路發生問題，播放中斷了。', { retry });
    } else if (code === MEDIA_ERR_SRC_NOT_SUPPORTED || code === MEDIA_ERR_DECODE) {
      showProblem(unsupportedReason(ext), { driveLink: true });
    }
  });

  media.addEventListener('loadedmetadata', () => {
    if (kind === 'video' && (media as HTMLVideoElement).videoWidth === 0) {
      showProblem('只有聲音沒有畫面：影片編碼可能不支援（常見是 HEVC）', { driveLink: true });
    }
  });

  // 播放中定期告訴閒置鎖「使用者還在看」，否則 2 小時的電影會被 30 分鐘鎖定打斷
  media.addEventListener('timeupdate', () => {
    if (!media.paused) touch();
  });

  const offSw = onSwEvent((e) => {
    if (e.fileId !== file.id) return;
    if (e.type === 'net-stats') {
      bytesPerSec = e.bytesPerSec;
      servedBytes = Math.max(servedBytes, e.servedBytes);
      speed.textContent = `網速 ${formatSpeed(e.bytesPerSec)}`;
      drawStats();
      checkStart();
    } else if (e.status === 403) {
      showProblem('沒有權限播放這個檔案（403）', { driveLink: true });
    } else if (e.status === 404) {
      showProblem('找不到這個檔案（404）', { driveLink: true });
    } else {
      showProblem(`無法取得檔案（${e.status}）`, { retry });
    }
  });


  // ── 緩衝門檻、緩衝條、統計與卡頓診斷 ──────────────────

  const isVideo = kind === 'video';
  const startSeconds = isVideo ? CONFIG.buffer.videoStartSeconds : CONFIG.buffer.audioStartSeconds;
  const startBytes = isVideo ? CONFIG.buffer.videoStartBytes : CONFIG.buffer.audioStartBytes;
  const fileBytes = Number(file.size) || 0;

  let started = false; // 初次開播門檻是否已通過（只管第一次；之後拖曳交給瀏覽器）
  let servedBytes = 0;
  let bytesPerSec = 0;
  let stalls = 0;
  let lastDropped = 0;
  let lastDroppedAt = Date.now();
  let droppedFast = false;
  let wasSeeking = false;

  function droppedFrames(): number {
    if (!isVideo) return 0;
    return (media as HTMLVideoElement).getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
  }

  /** 位元率估算：檔案大小 × 8 ÷ 長度；兩者有一個未知就回 0 */
  function bitrateBps(): number {
    const secs = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
    return fileBytes > 0 && secs > 0 ? (fileBytes * 8) / secs : 0;
  }

  function drawBar() {
    const dur = media.duration;
    if (!Number.isFinite(dur) || dur <= 0) {
      bufferBar.replaceChildren();
      return;
    }
    const nodes: HTMLElement[] = [];
    for (let i = 0; i < media.buffered.length; i++) {
      const seg = h('span', { class: 'buffered-seg' });
      const a = (media.buffered.start(i) / dur) * 100;
      const b = (media.buffered.end(i) / dur) * 100;
      // 用 CSSOM 設定樣式；CSP 不允許 style="..." 屬性
      seg.style.left = `${a}%`;
      seg.style.width = `${Math.max(0, b - a)}%`;
      nodes.push(seg);
    }
    const marker = h('span', { class: 'buffer-marker' });
    marker.style.left = `${Math.min(100, (media.currentTime / dur) * 100)}%`;
    nodes.push(marker);
    bufferBar.replaceChildren(...nodes);
  }

  bufferBar.addEventListener('click', (ev) => {
    const dur = media.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    const rect = bufferBar.getBoundingClientRect();
    if (rect.width <= 0) return;
    media.currentTime = Math.min(dur, Math.max(0, ((ev.clientX - rect.left) / rect.width) * dur));
  });

  function drawStats() {
    const ahead = bufferedAhead(media);
    const parts = [
      `網速 ${formatSpeed(bytesPerSec)}`,
      `前方已緩衝 ${ahead.toFixed(1)} 秒`,
      `卡頓 ${stalls} 次`,
    ];
    if (isVideo) parts.push(`掉格 ${droppedFrames()}`);
    stats.textContent = parts.join(' · ');
  }

  function showStartButton() {
    buffering.hidden = true;
    startPlay.hidden = false;
  }

  function beginPlayback() {
    started = true;
    buffering.hidden = true;
    void media.play().catch(() => {
      // 被瀏覽器的自動播放政策擋下：讓使用者點一下
      if (!destroyed) showStartButton();
    });
  }

  startPlay.addEventListener('click', () => {
    startPlay.hidden = true;
    started = true;
    void media.play().catch(() => showStartButton());
  });

  /** 初次開播門檻：任一條件成立就開始播 */
  function checkStart() {
    if (started || destroyed || !media.getAttribute('src')) return;
    const ahead = bufferedAhead(media);
    const wholeFileLoaded =
      Number.isFinite(media.duration) &&
      media.duration > 0 &&
      media.buffered.length > 0 &&
      media.buffered.end(media.buffered.length - 1) >= media.duration - 0.1;
    if (
      ahead >= startSeconds ||
      servedBytes >= startBytes ||
      wholeFileLoaded
    ) {
      beginPlayback();
      return;
    }
    buffering.textContent = `緩衝中… ${ahead.toFixed(1)} / ${startSeconds} 秒`;
    buffering.hidden = false;
  }

  /** 卡頓原因：看「前方已緩衝多少」就能分辨——沒資料是網路，有資料卻卡是解碼 */
  function diagnoseStall() {
    if (!started || media.paused || media.ended || media.seeking) return;
    if (media.readyState >= HAVE_FUTURE_DATA) return;
    const ahead = bufferedAhead(media);
    const now = Date.now();
    const dropped = droppedFrames();
    if (now - lastDroppedAt >= 1000) {
      droppedFast = dropped - lastDropped >= DROPPED_FRAMES_FAST;
      lastDropped = dropped;
      lastDroppedAt = now;
    }
    if (ahead < CONFIG.stall.networkSlowAheadSeconds) {
      const bps = bitrateBps();
      const rate = bps > 0 ? `，影片位元率約 ${(bps / 1e6).toFixed(1)} Mbps` : '';
      stallReason.textContent = `卡頓原因：網路（下載速度 ${formatSpeed(bytesPerSec)} 跟不上影片位元率${rate}）`;
      stallReason.hidden = false;
    } else if (ahead >= CONFIG.stall.decodeAheadSeconds || droppedFast) {
      stallReason.textContent = '卡頓原因：解碼（資料已經下載好，但裝置解碼跟不上，常見於 HEVC 或高解析度）';
      stallReason.hidden = false;
    }
  }

  function clearStall() {
    stallReason.hidden = true;
    stallReason.textContent = '';
  }

  media.addEventListener('waiting', () => {
    // 拖曳進度條造成的等待不算卡頓
    if (started && !media.seeking && !wasSeeking && media.readyState < HAVE_FUTURE_DATA) stalls++;
    diagnoseStall();
    drawStats();
  });
  media.addEventListener('seeking', () => {
    wasSeeking = true;
    drawBar();
  });
  media.addEventListener('seeked', () => {
    wasSeeking = false;
    drawBar();
  });
  media.addEventListener('playing', () => {
    clearStall();
    buffering.hidden = true;
    startPlay.hidden = true;
    started = true;
  });
  // 使用者自己按原生播放鈕也算開始，不必再等門檻
  media.addEventListener('play', () => {
    started = true;
    buffering.hidden = true;
  });
  for (const ev of ['progress', 'timeupdate', 'durationchange', 'loadedmetadata', 'canplay', 'canplaythrough', 'loadeddata']) {
    media.addEventListener(ev, () => {
      drawBar();
      checkStart();
    });
  }

  // 每秒更新統計與卡頓診斷（讀取 readyState 與 buffered 很便宜）
  const statsTimer = window.setInterval(() => {
    drawStats();
    checkStart();
    if (!media.paused && media.readyState < HAVE_FUTURE_DATA) diagnoseStall();
    else if (media.readyState >= HAVE_FUTURE_DATA) clearStall();
  }, 1000);
  drawStats();

  // mkv 常回報 '' 或 'maybe' 但實際能播，所以只是註記，仍然嘗試播放
  const guessMime = file.mimeType.startsWith(`${kind}/`) ? file.mimeType : `${kind}/${ext === 'mkv' ? 'x-matroska' : ext}`;
  if (!media.canPlayType(guessMime)) note.textContent = '瀏覽器可能不支援此格式，仍會嘗試播放';

  void ensureController().then(
    () => {
      if (destroyed) return;
      media.src = `${import.meta.env.BASE_URL}stream/${encodeURIComponent(file.id)}`;
      // 不立刻 play()：先等緩衝達到門檻（checkStart），避免一開始就卡
      checkStart();
    },
    (err: unknown) => showProblem(err instanceof Error ? err.message : '無法啟動串流'),
  );

  return {
    root,
    fileId: file.id,
    destroy() {
      destroyed = true;
      window.clearInterval(statsTimer);
      offSw();
      media.pause();
      // 移除 src 並 load()，瀏覽器會取消進行中的請求，SW 的 signal 隨之中止 Drive 下載
      media.removeAttribute('src');
      media.load();
      root.remove();
    },
  };
}
