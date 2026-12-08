/**
 * 播放器：一個原生 <video>/<audio>，src 指向 SW 攔截的 /stream/<fileId>。
 * 瀏覽器自己負責緩衝、拖曳、Range 請求；我們只負責顯示狀態與「為什麼播不出來」。
 */
import { touch } from '../auth/idleLock';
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
    h('div', { class: 'player-status' }, speed, note),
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
      speed.textContent = `網速 ${formatSpeed(e.bytesPerSec)}`;
    } else if (e.status === 403) {
      showProblem('沒有權限播放這個檔案（403）', { driveLink: true });
    } else if (e.status === 404) {
      showProblem('找不到這個檔案（404）', { driveLink: true });
    } else {
      showProblem(`無法取得檔案（${e.status}）`, { retry });
    }
  });

  // mkv 常回報 '' 或 'maybe' 但實際能播，所以只是註記，仍然嘗試播放
  const guessMime = file.mimeType.startsWith(`${kind}/`) ? file.mimeType : `${kind}/${ext === 'mkv' ? 'x-matroska' : ext}`;
  if (!media.canPlayType(guessMime)) note.textContent = '瀏覽器可能不支援此格式，仍會嘗試播放';

  void ensureController().then(
    () => {
      if (destroyed) return;
      media.src = `${import.meta.env.BASE_URL}stream/${encodeURIComponent(file.id)}`;
      void media.play().catch(() => {
        /* 被瀏覽器擋下自動播放時，使用者按原生播放鈕即可 */
      });
    },
    (err: unknown) => showProblem(err instanceof Error ? err.message : '無法啟動串流'),
  );

  return {
    root,
    fileId: file.id,
    destroy() {
      destroyed = true;
      offSw();
      media.pause();
      // 移除 src 並 load()，瀏覽器會取消進行中的請求，SW 的 signal 隨之中止 Drive 下載
      media.removeAttribute('src');
      media.load();
      root.remove();
    },
  };
}
