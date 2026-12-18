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
import { preloadNextFile } from '../preload/policy';
import { attachMediaSession } from './mediaSession';
import { clearPosition, getResumePosition, savePosition } from './resume';
import { loadSubtitleUrl, type SubtitleCandidate } from './subtitles';

export interface PlayerTrackOptions {
  file: DriveFile;
  /** 目前資料夾名稱（鎖定畫面顯示用，不知道就不填） */
  folderName?: string;
  /** 播放清單裡的上一個／下一個（沒有就是 null）；清單 = 目前列表的影音檔，依畫面順序 */
  prev?: DriveFile | null;
  next?: DriveFile | null;
  /** 切換到清單裡的另一個檔案（由瀏覽器改網址，上一頁才會正常） */
  onNavigate: (file: DriveFile) => void;
  /** 同資料夾內屬於這部影片的字幕檔 */
  subtitles?: SubtitleCandidate[];
  onClose: () => void;
}

export interface Player {
  root: HTMLElement;
  readonly fileId: string;
  readonly kind: 'video' | 'audio';
  /** 換播同一類型（video/audio）的另一個檔案，沿用同一個媒體元素與 Media Session */
  load(opts: PlayerTrackOptions): void;
  destroy(): void;
}

const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

function formatClock(sec: number): string {
  const t = Math.max(0, Math.floor(sec));
  const hh = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, '0');
  return hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

const driveUrl = (id: string) => `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;

function formatSpeed(bytesPerSec: number): string {
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
  return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

const NETWORK_IDLE = 1;
const HAVE_CURRENT_DATA = 2;
const HAVE_FUTURE_DATA = 3;
/** 掉格數在 1 秒內增加超過這個數，視為「解碼跟不上」的跡象 */
const DROPPED_FRAMES_FAST = 5;
/** 呼叫 play() 後若顯示播放中但進度完全沒動，隔多久嘗試一次「暫停再開始」喚醒 */
const STARTUP_CHECK_MS = 1200;
const MAX_STARTUP_NUDGES = 2;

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

export function createPlayer(opts: PlayerTrackOptions & { kind: 'video' | 'audio' }): Player {
  const { kind } = opts;
  const isVideo = kind === 'video';
  const startSeconds = isVideo ? CONFIG.buffer.videoStartSeconds : CONFIG.buffer.audioStartSeconds;
  const startBytes = isVideo ? CONFIG.buffer.videoStartBytes : CONFIG.buffer.audioStartBytes;

  let currentOpts: PlayerTrackOptions = opts;
  let currentFile = opts.file;
  let currentPrev = opts.prev ?? null;
  let currentNext = opts.next ?? null;
  let ext = extensionOf(currentFile.name);
  let fileBytes = Number(currentFile.size) || 0;

  const media = h(isVideo ? 'video' : 'audio', {
    class: 'media',
    controls: true,
    preload: 'auto',
    playsinline: true,
  });
  const osd = h('div', { class: 'osd', role: 'status', hidden: true });
  const stage = h('div', { class: 'media-wrap' }, media, osd);
  // 倍速：記住上次選的，之後每個檔案都套用。defaultPlaybackRate 也要設，因為 load() 會把速度重設成它
  const rates: readonly number[] = CONFIG.playback.rates;
  const savedRate = Number(localStorage.getItem('dp.rate'));
  const initialRate = rates.includes(savedRate) ? savedRate : 1;
  media.defaultPlaybackRate = initialRate;
  media.playbackRate = initialRate;
  media.preservesPitch = true; // 變速不變調
  const rateSelect = h(
    'select',
    { class: 'rate', 'aria-label': '播放速度' },
    ...rates.map((r) => h('option', { value: String(r) }, `${r}x`)),
  );
  rateSelect.value = String(initialRate);
  const titleEl = h('strong', { class: 'player-title' }, currentFile.name);
  const prevBtn = h('button', { class: 'prev', disabled: !currentPrev, title: '上一個' }, '⏮ 上一個');
  const nextBtn = h('button', { class: 'next', disabled: !currentNext, title: '下一個' }, '下一個 ⏭');
  const autoNext = h('input', { class: 'autonext', type: 'checkbox' });
  autoNext.checked = localStorage.getItem('dp.autonext') !== '0'; // 預設開
  const pipBtn = h('button', { class: 'pip', hidden: true, title: '子母畫面：切到別的 App 或關螢幕時影片可繼續播' }, '子母畫面');
  const subsBtn = h('button', { class: 'subs-toggle', hidden: true }, '字幕：開');
  const resumeNote = h('div', { class: 'resume-note', hidden: true });
  const controls = h(
    'div',
    { class: 'player-controls' },
    prevBtn,
    nextBtn,
    h('label', { class: 'rate-label' }, '速度 ', rateSelect),
    h('label', { class: 'autonext-label' }, autoNext, ' 自動播下一個'),
    pipBtn,
    subsBtn,
  );
  const help = h(
    'div',
    { class: 'shortcut-help muted' },
    '快捷鍵：空白鍵 播放/暫停 · ← → 快退/快轉 · ↑ ↓ 音量 · F 全螢幕',
  );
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
      titleEl,
      h('button', { onclick: (() => currentOpts.onClose()) as EventListener, 'aria-label': '關閉播放器' }, '✕ 關閉'),
    ),
    stage,
    controls,
    resumeNote,
    bufferBar,
    h('div', { class: 'player-status' }, speed, note),
    stats,
    buffering,
    stallReason,
    startPlay,
    problem,
    help,
  );

  let destroyed = false;
  let trackSeq = 0;
  let resumeAppliedForSeq = -1;

  function showProblem(text: string, opts2: { driveLink?: boolean; retry?: () => void } = {}) {
    const nodes: Node[] = [h('p', {}, text)];
    if (opts2.retry) nodes.push(h('button', { onclick: (() => opts2.retry!()) as EventListener }, '重試'));
    if (opts2.driveLink) {
      nodes.push(h('a', { href: driveUrl(currentFile.id), target: '_blank', rel: 'noopener noreferrer' }, '在 Google 雲端開啟'));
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
    const mySeq = trackSeq;
    media.addEventListener(
      'loadedmetadata',
      () => {
        if (mySeq === trackSeq) media.currentTime = resumeAt;
      },
      { once: true },
    );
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

  // 續播：metadata 一到就跳到上次的位置（早於開播門檻檢查，門檻量到的才是「續播點」的緩衝）
  media.addEventListener('loadedmetadata', () => {
    if (resumeAppliedForSeq !== trackSeq) {
      resumeAppliedForSeq = trackSeq;
      const t = getResumePosition(currentFile.id);
      if (t !== null && Number.isFinite(media.duration) && t < media.duration - CONFIG.playback.resumeEndGuardSeconds) {
        const fileIdForRestart = currentFile.id;
        media.currentTime = t;
        resumeNote.replaceChildren(
          h('span', {}, `從 ${formatClock(t)} 繼續播放 `),
          h('button', { class: 'restart', onclick: (() => {
            clearPosition(fileIdForRestart);
            media.currentTime = 0;
            resumeNote.hidden = true;
          }) as EventListener }, '從頭播放'),
        );
        resumeNote.hidden = false;
      }
    }
    if (isVideo && (media as HTMLVideoElement).videoWidth === 0) {
      showProblem('只有聲音沒有畫面：影片編碼可能不支援（常見是 HEVC）', { driveLink: true });
    }
  });

  // 播放中定期告訴閒置鎖「使用者還在看」，否則 2 小時的電影會被 30 分鐘鎖定打斷
  media.addEventListener('timeupdate', () => {
    if (!media.paused) touch();
    if (playbackCheckTimer !== undefined && !media.paused && Math.abs(media.currentTime - playbackCheckAt) >= 0.05) {
      clearPlaybackCheck();
    }
  });

  const offSw = onSwEvent((e) => {
    if (e.fileId !== currentFile.id) return;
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

  let started = false; // 初次開播門檻是否已通過（只管第一次；之後拖曳交給瀏覽器）
  let servedBytes = 0;
  let bytesPerSec = 0;
  let stalls = 0;
  let lastDropped = 0;
  let lastDroppedAt = Date.now();
  let droppedFast = false;
  let wasSeeking = false;
  let playbackCheckTimer: number | undefined;
  let playbackCheckAt = 0;
  let nudges = 0;
  let nudging = false;

  function clearPlaybackCheck() {
    if (playbackCheckTimer !== undefined) {
      window.clearTimeout(playbackCheckTimer);
      playbackCheckTimer = undefined;
    }
  }

  /**
   * 開播守護：若呼叫 play() 後瀏覽器顯示「播放中」（paused=false）且資料已就緒，
   * 但時間完全沒往前走，自動做一次「暫停再開始」喚醒播放管線（最多重試 MAX_STARTUP_NUDGES 次）。
   */
  function schedulePlaybackCheck(mySeq: number) {
    clearPlaybackCheck();
    playbackCheckAt = media.currentTime;
    playbackCheckTimer = window.setTimeout(() => {
      playbackCheckTimer = undefined;
      if (destroyed || mySeq !== trackSeq || !started || media.paused || media.ended || media.seeking) return;
      if (Math.abs(media.currentTime - playbackCheckAt) >= 0.05) return;
      if (media.readyState < HAVE_FUTURE_DATA) {
        schedulePlaybackCheck(mySeq);
        return;
      }
      if (nudges >= MAX_STARTUP_NUDGES) return;
      nudges++;
      nudging = true;
      media.pause();
      nudging = false;
      schedulePlaybackCheck(mySeq);
      void media.play().catch((err: unknown) => {
        if (destroyed || mySeq !== trackSeq || nudging || (err instanceof DOMException && err.name === 'AbortError')) return;
        clearPlaybackCheck();
        showStartButton();
      });
    }, STARTUP_CHECK_MS);
  }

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
    const mySeq = trackSeq;
    started = true;
    buffering.hidden = true;
    startPlay.hidden = true;
    schedulePlaybackCheck(mySeq);
    void media.play().catch((err: unknown) => {
      // 被換檔或內部的暫停喚醒中斷時不算「自動播放被擋」
      if (destroyed || mySeq !== trackSeq || nudging || (err instanceof DOMException && err.name === 'AbortError')) return;
      clearPlaybackCheck();
      // 被瀏覽器的自動播放政策擋下：讓使用者點一下
      showStartButton();
    });
  }

  startPlay.addEventListener('click', () => {
    startPlay.hidden = true;
    started = true;
    void media.play().catch(() => showStartButton());
  });

  /** 初次開播門檻：等新檔 metadata 與解碼資料就緒，且任一緩衝條件成立就開始播 */
  function checkStart() {
    if (started || destroyed || !media.getAttribute('src')) return;
    if (resumeAppliedForSeq !== trackSeq) {
      buffering.textContent = `緩衝中… 0.0 / ${startSeconds} 秒`;
      buffering.hidden = false;
      return;
    }
    const ahead = bufferedAhead(media);
    const wholeFileLoaded =
      Number.isFinite(media.duration) &&
      media.duration > 0 &&
      media.buffered.length > 0 &&
      media.buffered.end(media.buffered.length - 1) >= media.duration - 0.1;
    // 等瀏覽器至少解出可播放資料（readyState >= HAVE_FUTURE_DATA）才呼叫 play()，
    // 避免在 readyState 過低時過早 play() 導致瀏覽器卡在「顯示播放中卻沒在播」的狀態。
    const playable =
      media.readyState >= HAVE_FUTURE_DATA ||
      (wholeFileLoaded && media.readyState >= HAVE_CURRENT_DATA);
    // 保險：暫停中的媒體，瀏覽器可能在「它覺得夠了」時暫停下載（networkState = IDLE），
    // 這時前方緩衝可能還不到門檻，若一直等就會永遠不開播，所以改為直接開始。
    const browserSuspended = media.networkState === NETWORK_IDLE && media.readyState >= HAVE_FUTURE_DATA;
    if (
      playable &&
      (ahead >= startSeconds ||
        servedBytes >= startBytes ||
        wholeFileLoaded ||
        browserSuspended)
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
    clearPlaybackCheck();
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

  // ── 第 4 階段：續播、倍速、快捷鍵、播放清單、字幕、鎖定畫面控制 ──────────

  let osdTimer: number | undefined;
  function showOsd(text: string) {
    osd.textContent = text;
    osd.hidden = false;
    window.clearTimeout(osdTimer);
    osdTimer = window.setTimeout(() => (osd.hidden = true), 1000);
  }

  // 位置紀錄：播放中定期記，暫停／拖曳／離開頁面時也記，所以意外關掉分頁最多少 5 秒
  function savePos() {
    if (media.ended) return clearPosition(currentFile.id);
    savePosition(currentFile.id, media.currentTime, media.duration);
  }
  const saveTimer = window.setInterval(() => {
    if (!media.paused) savePos();
  }, CONFIG.playback.savePositionEveryMs);
  media.addEventListener('pause', () => {
    if (!media.paused) return; // 略過程式內部「暫停再開始」喚醒造成的過渡事件
    clearPlaybackCheck();
    savePos();
  });
  media.addEventListener('seeked', savePos);
  media.addEventListener('ended', () => {
    clearPlaybackCheck();
    clearPosition(currentFile.id); // 看完了，下次從頭播
    if (autoNext.checked && currentNext) currentOpts.onNavigate(currentNext);
  });
  const onPageHide = () => savePos();
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') savePos();
  };
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibility);

  rateSelect.addEventListener('change', () => {
    const r = Number(rateSelect.value);
    media.defaultPlaybackRate = r;
    media.playbackRate = r;
    try {
      localStorage.setItem('dp.rate', String(r));
    } catch {
      /* 略過 */
    }
    showOsd(`${r}x`);
  });
  // 原生控制列也能改速度；選單跟著同步（只是顯示，不改寫記憶值）
  media.addEventListener('ratechange', () => {
    if (rates.includes(media.playbackRate)) rateSelect.value = String(media.playbackRate);
  });

  prevBtn.addEventListener('click', () => currentPrev && currentOpts.onNavigate(currentPrev));
  nextBtn.addEventListener('click', () => currentNext && currentOpts.onNavigate(currentNext));
  autoNext.addEventListener('change', () => {
    try {
      localStorage.setItem('dp.autonext', autoNext.checked ? '1' : '0');
    } catch {
      /* 略過 */
    }
  });

  // 播到 70% 就先預載下一個，連續播放時換檔不用等
  let nextPreloaded = false;
  media.addEventListener('timeupdate', () => {
    if (nextPreloaded || !currentNext || !(media.duration > 0)) return;
    if (media.currentTime / media.duration >= CONFIG.playback.nextPreloadAtRatio) {
      nextPreloaded = true;
      preloadNextFile(currentNext);
    }
  });

  // 子母畫面：Android Chrome 影片在背景會被暫停，PiP 是讓影片繼續播的辦法
  if (isVideo && document.pictureInPictureEnabled) {
    pipBtn.hidden = false;
    pipBtn.addEventListener('click', () => {
      if (document.pictureInPictureElement === media) void document.exitPictureInPicture().catch(() => {});
      else void (media as HTMLVideoElement).requestPictureInPicture().catch(() => showOsd('無法開啟子母畫面'));
    });
  }

  // 字幕：背景下載，失敗就略過（字幕不是必要功能）
  const subUrls: string[] = [];
  let subsOn = true;
  function applySubs() {
    for (const t of Array.from(media.textTracks)) t.mode = 'disabled';
    const first = media.textTracks[0];
    if (first && subsOn) first.mode = 'showing';
    subsBtn.textContent = `字幕：${subsOn ? '開' : '關'}`;
  }
  subsBtn.addEventListener('click', () => {
    subsOn = !subsOn;
    applySubs();
    showOsd(`字幕：${subsOn ? '開' : '關'}`);
  });
  function clearSubtitles() {
    for (const u of subUrls) URL.revokeObjectURL(u);
    subUrls.length = 0;
    for (const t of Array.from(media.querySelectorAll('track'))) t.remove();
    subsBtn.hidden = true;
  }

  // 快捷鍵：用 capture 先於瀏覽器內建的控制列處理，並 stopImmediatePropagation，避免同一個鍵被套用兩次
  function onKeydown(ev: KeyboardEvent) {
    if (destroyed || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
    const target = ev.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
    const step = CONFIG.playback.seekStepSeconds;
    const dur = Number.isFinite(media.duration) ? media.duration : Infinity;
    let handled = true;
    switch (ev.key) {
      case ' ':
        // 焦點在按鈕／連結上時，空白鍵本來就是「按下它」，不要搶
        if (tag === 'BUTTON' || tag === 'A') return;
        if (media.paused) {
          started = true;
          buffering.hidden = true;
          startPlay.hidden = true;
          void media.play().catch(() => showStartButton());
          showOsd('播放');
        } else {
          media.pause();
          showOsd('暫停');
        }
        break;
      case 'ArrowLeft':
        media.currentTime = Math.max(0, media.currentTime - step);
        showOsd(`-${step} 秒`);
        break;
      case 'ArrowRight':
        media.currentTime = Math.min(dur, media.currentTime + step);
        showOsd(`+${step} 秒`);
        break;
      case 'ArrowUp':
      case 'ArrowDown': {
        const delta = ev.key === 'ArrowUp' ? CONFIG.playback.volumeStep : -CONFIG.playback.volumeStep;
        media.muted = false;
        media.volume = Math.min(1, Math.max(0, Math.round((media.volume + delta) * 100) / 100));
        showOsd(`音量 ${Math.round(media.volume * 100)}%`);
        break;
      }
      case 'f':
      case 'F':
        if (!isVideo) return; // 音訊沒有畫面，全螢幕沒意義
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        else void stage.requestFullscreen?.().catch(() => {});
        break;
      default:
        handled = false;
    }
    if (!handled) return;
    ev.preventDefault(); // 避免頁面跟著捲動
    ev.stopImmediatePropagation(); // 避免原生控制列再處理一次
    touch(); // 這裡攔截了事件，閒置鎖定的監聽器收不到，要自己告知「使用者還在」
  }
  document.addEventListener('keydown', onKeydown, true);

  // 鎖定畫面／耳機按鈕控制
  const session = attachMediaSession({
    media,
    title: currentFile.name,
    artist: currentOpts.folderName,
    onPrevious: currentPrev ? () => currentOpts.onNavigate(currentPrev!) : undefined,
    onNext: currentNext ? () => currentOpts.onNavigate(currentNext!) : undefined,
  });

  function loadTrack(nextOpts: PlayerTrackOptions, isInitial = false) {
    if (destroyed) return;
    if (!isInitial) {
      savePos();
      clearPlaybackCheck();
      clearSubtitles();
    }
    const mySeq = ++trackSeq;
    currentOpts = nextOpts;
    currentFile = nextOpts.file;
    currentPrev = nextOpts.prev ?? null;
    currentNext = nextOpts.next ?? null;
    ext = extensionOf(currentFile.name);
    fileBytes = Number(currentFile.size) || 0;

    started = false;
    servedBytes = 0;
    bytesPerSec = 0;
    stalls = 0;
    lastDropped = droppedFrames();
    lastDroppedAt = Date.now();
    droppedFast = false;
    wasSeeking = false;
    nextPreloaded = false;
    nudges = 0;
    subsOn = true;

    titleEl.textContent = currentFile.name;
    prevBtn.disabled = !currentPrev;
    nextBtn.disabled = !currentNext;
    resumeNote.hidden = true;
    resumeNote.replaceChildren();
    buffering.hidden = true;
    startPlay.hidden = true;
    clearStall();
    hideProblem();
    speed.textContent = '';
    bufferBar.replaceChildren();

    // mkv 常回報 '' 或 'maybe' 但實際能播，所以只是註記，仍然嘗試播放
    const guessMime = currentFile.mimeType.startsWith(`${kind}/`)
      ? currentFile.mimeType
      : `${kind}/${ext === 'mkv' ? 'x-matroska' : ext}`;
    note.textContent = !media.canPlayType(guessMime) ? '瀏覽器可能不支援此格式，仍會嘗試播放' : '';
    drawStats();

    session.update({
      title: currentFile.name,
      artist: currentOpts.folderName,
      onPrevious: currentPrev ? () => currentOpts.onNavigate(currentPrev!) : undefined,
      onNext: currentNext ? () => currentOpts.onNavigate(currentNext!) : undefined,
    });

    if (isVideo && currentOpts.subtitles?.length) {
      void Promise.all(
        currentOpts.subtitles.map((c) =>
          loadSubtitleUrl(c.file).then(
            (url) => ({ c, url }),
            () => null,
          ),
        ),
      ).then((results) => {
        if (destroyed || mySeq !== trackSeq) {
          for (const r of results) if (r) URL.revokeObjectURL(r.url);
          return;
        }
        let first = true;
        for (const r of results) {
          if (!r) continue;
          subUrls.push(r.url);
          const attrs: Record<string, string | boolean> = { class: 'sub-track', kind: 'subtitles', src: r.url, label: r.c.label };
          if (r.c.lang) attrs.srclang = r.c.lang;
          if (first) attrs.default = true;
          media.append(h('track', attrs));
          first = false;
        }
        if (subUrls.length > 0) {
          subsBtn.hidden = false;
          applySubs();
        }
      });
    }

    const rate = Number(rateSelect.value) || 1;
    media.defaultPlaybackRate = rate;
    media.playbackRate = rate;

    const startStream = () => {
      if (destroyed || mySeq !== trackSeq) return;
      media.src = `${import.meta.env.BASE_URL}stream/${encodeURIComponent(currentFile.id)}`;
      // 不立刻 play()：先等緩衝達到門檻（checkStart），避免一開始就卡
      checkStart();
    };
    if (navigator.serviceWorker?.controller) {
      startStream();
    } else {
      void ensureController().then(startStream, (err: unknown) => {
        if (!destroyed && mySeq === trackSeq) {
          showProblem(err instanceof Error ? err.message : '無法啟動串流');
        }
      });
    }
  }

  loadTrack(opts, true);

  return {
    root,
    get fileId() {
      return currentFile.id;
    },
    kind,
    load(nextOpts) {
      loadTrack(nextOpts, false);
    },
    destroy() {
      savePos(); // 先記位置，再停掉播放
      destroyed = true;
      clearPlaybackCheck();
      window.clearInterval(statsTimer);
      window.clearInterval(saveTimer);
      window.clearTimeout(osdTimer);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('keydown', onKeydown, true);
      session.detach();
      if (document.pictureInPictureElement === media) void document.exitPictureInPicture().catch(() => {});
      if (document.fullscreenElement === stage) void document.exitFullscreen().catch(() => {});
      clearSubtitles();
      offSw();
      media.pause();
      // 移除 src 並 load()，瀏覽器會取消進行中的請求，SW 的 signal 隨之中止 Drive 下載
      media.removeAttribute('src');
      media.load();
      root.remove();
    },
  };
}
