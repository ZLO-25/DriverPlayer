/**
 * 離線頁（#/offline）：列出所有下載，控制暫停／繼續／刪除，並能直接播放已下載完成的檔案。
 *
 * 播放走的是一般播放器，網址一樣是 /stream/<fileId>；Service Worker 看到該檔案已下載完成，
 * 就直接從 OPFS 回應，所以離線模式（沒有 Google token）也能播。播放清單 = 已下載完成的項目。
 */
import { createPlayer, type Player } from '../player/player';
import { naturalCompare } from '../drive/mediaTypes';
import { navigate, offlineHash, onRouteChange, parseHash } from '../router';
import { onDownloadEvent, pauseDownload, removeDownload, resumeDownload } from '../offline/downloader';
import { isOpfsSupported, offlineUsedBytes } from '../offline/store';
import { listDownloads, type DownloadRecord } from '../shared/offlineDb';
import { h } from './dom';
import { fmtBytes, fmtSpeed, percent } from './format';

export interface OfflinePage {
  root: HTMLElement;
  destroy(): void;
}

/** 目前網址指定要播放的檔案（不在離線頁就是 undefined） */
function routeFileId(): string | undefined {
  const route = parseHash();
  return route.name === 'offline' ? route.fileId : undefined;
}

const STATUS_TEXT: Record<DownloadRecord['status'], string> = {
  queued: '排隊中',
  downloading: '下載中',
  paused: '已暫停',
  done: '已完成',
  error: '失敗',
};

export function createOfflinePage(opts: { offlineMode: boolean }): OfflinePage {
  const playerSlot = h('div', { class: 'player-slot' });
  const listEl = h('div', { class: 'dl-list' });
  const usedLine = h('p', { class: 'offline-used muted' }, '離線檔案佔用：計算中…');
  const root = h(
    'section',
    { class: 'offline-page' },
    h('h2', {}, '⬇️ 離線'),
    h(
      'p',
      { class: 'muted' },
      opts.offlineMode
        ? '離線模式：只能播放已下載完成的檔案。'
        : '下載只在這個頁面開著、且已登入時進行；關掉頁面或鎖定會暫停，回來按「繼續」就會接著下載。',
    ),
    usedLine,
    playerSlot,
    listEl,
  );

  const records = new Map<string, DownloadRecord>();
  const speeds = new Map<string, number>();
  const rowRefs = new Map<string, { status: HTMLElement; bar: HTMLElement; size: HTMLElement }>();
  let player: Player | null = null;
  let destroyed = false;
  let usedTimer: number | undefined;

  const sorted = () => [...records.values()].sort((a, b) => a.addedAt - b.addedAt);
  const doneList = () => sorted().filter((r) => r.status === 'done').sort((a, b) => naturalCompare(a.name, b.name));

  async function refreshUsed() {
    try {
      const used = await offlineUsedBytes();
      if (!destroyed) usedLine.textContent = `離線檔案佔用：${fmtBytes(used)}`;
    } catch {
      if (!destroyed) usedLine.textContent = isOpfsSupported() ? '讀不到離線檔案用量' : '這個瀏覽器不支援離線儲存';
    }
  }
  /** 事件很頻繁，用量只需要大概數字，合併成每 2 秒最多算一次 */
  function scheduleUsed() {
    if (usedTimer !== undefined) return;
    usedTimer = window.setTimeout(() => {
      usedTimer = undefined;
      void refreshUsed();
    }, 2000);
  }

  function statusText(r: DownloadRecord): string {
    let t = STATUS_TEXT[r.status];
    if (r.status === 'downloading') {
      const sp = speeds.get(r.fileId) ?? 0;
      if (sp > 0) t += `・${fmtSpeed(sp)}`;
    }
    if (r.status === 'error' && r.error) t += `：${r.error}`;
    return t;
  }

  function paintProgress(r: DownloadRecord) {
    const ref = rowRefs.get(r.fileId);
    if (!ref) return;
    const pct = r.status === 'done' ? 100 : percent(r.bytesDone, r.size);
    ref.bar.style.width = `${pct}%`;
    ref.status.textContent = `${statusText(r)}・${pct}%`;
    ref.size.textContent = `${fmtBytes(r.status === 'done' ? r.size : r.bytesDone)} / ${fmtBytes(r.size)}`;
  }

  function deleteButton(r: DownloadRecord): HTMLButtonElement {
    // 兩段式確認：第一次點只是「武裝」，4 秒內再點才真的刪（不用 window.confirm）
    let timer: number | undefined;
    const btn = h('button', { class: 'dl-delete' }, '刪除');
    btn.addEventListener('click', () => {
      if (!btn.classList.contains('armed')) {
        btn.classList.add('armed');
        btn.textContent = '再按一次確認刪除';
        timer = window.setTimeout(() => {
          btn.classList.remove('armed');
          btn.textContent = '刪除';
        }, 4000);
        return;
      }
      window.clearTimeout(timer);
      btn.disabled = true;
      void removeDownload(r.fileId);
    });
    return btn;
  }

  function renderRow(r: DownloadRecord): HTMLElement {
    const status = h('span', { class: 'dl-status muted' });
    const size = h('span', { class: 'dl-size muted' });
    const bar = h('div', { class: 'dl-bar' });
    rowRefs.set(r.fileId, { status, bar, size });

    const buttons: Node[] = [];
    if (r.status === 'downloading' || r.status === 'queued') {
      buttons.push(h('button', { class: 'dl-pause', onclick: (() => void pauseDownload(r.fileId)) as EventListener }, '暫停'));
    }
    if (r.status === 'paused' || r.status === 'error') {
      buttons.push(
        h(
          'button',
          {
            class: 'dl-resume',
            disabled: opts.offlineMode,
            title: opts.offlineMode ? '離線模式無法下載' : '',
            onclick: (() => void resumeDownload(r.fileId)) as EventListener,
          },
          r.status === 'error' ? '重試' : '繼續',
        ),
      );
    }
    if (r.status === 'done') {
      buttons.push(h('button', { class: 'primary dl-play', onclick: (() => navigate(offlineHash(r.fileId))) as EventListener }, '播放'));
    }
    buttons.push(deleteButton(r));

    const row = h(
      'div',
      { class: `dl-item${r.fileId === routeFileId() ? ' active' : ''}`, 'data-status': r.status },
      h('div', { class: 'dl-title' }, h('span', { class: 'icon' }, r.kind === 'video' ? '🎬' : '🎵'), h('span', { class: 'dl-name' }, r.name)),
      h('div', { class: 'dl-progress', role: 'progressbar', 'aria-label': '下載進度' }, bar),
      h('div', { class: 'dl-meta' }, status, size),
      h('div', { class: 'inline dl-actions' }, ...buttons),
    );
    paintProgress(r);
    return row;
  }

  function renderList() {
    rowRefs.clear();
    const list = sorted();
    if (list.length === 0) {
      listEl.replaceChildren(
        h('p', { class: 'muted pad' }, opts.offlineMode ? '還沒有下載任何檔案。' : '還沒有下載任何檔案。在資料夾列表按檔案旁的 ⬇️ 就能下載。'),
      );
      return;
    }
    listEl.replaceChildren(...list.map(renderRow));
  }

  function syncPlayer() {
    const fileId = routeFileId();
    if (!fileId) {
      player?.destroy();
      player = null;
      return;
    }
    if (player?.fileId === fileId) return;
    const playlist = doneList();
    const idx = playlist.findIndex((r) => r.fileId === fileId);
    if (idx < 0) {
      player?.destroy();
      player = null;
      return; // 還沒下載完成的不能播
    }
    const toFile = (r: DownloadRecord) => ({ id: r.fileId, name: r.name, mimeType: r.mimeType, size: String(r.size) });
    const cur = playlist[idx];
    const trackOpts = {
      file: toFile(cur),
      folderName: '離線下載',
      prev: playlist[idx - 1] ? toFile(playlist[idx - 1]) : null,
      next: playlist[idx + 1] ? toFile(playlist[idx + 1]) : null,
      onNavigate: (f: { id: string }) => navigate(offlineHash(f.id)),
      onClose: () => navigate(offlineHash()),
    };
    if (player && player.kind === cur.kind) {
      player.load(trackOpts);
    } else {
      player?.destroy();
      player = createPlayer({ ...trackOpts, kind: cur.kind });
      playerSlot.replaceChildren(player.root);
    }
  }

  const offEvent = onDownloadEvent((e) => {
    const prev = records.get(e.fileId);
    if (e.record) records.set(e.fileId, e.record);
    else records.delete(e.fileId);
    if (e.record?.status === 'downloading') speeds.set(e.fileId, e.bytesPerSec);
    else speeds.delete(e.fileId);
    scheduleUsed();
    // 狀態改變（按鈕要換）或項目新增／刪除才重畫整列；只有進度變動時就地更新，避免按鈕在點擊中途被換掉
    if (!e.record || !prev || prev.status !== e.record.status) {
      renderList();
      syncPlayer();
    } else {
      paintProgress(e.record);
    }
  });
  const offRoute = onRouteChange(() => {
    renderList();
    syncPlayer();
  });

  void listDownloads()
    .then((recs) => {
      if (destroyed) return;
      for (const r of recs) records.set(r.fileId, r);
      renderList();
      syncPlayer();
    })
    .catch(() => {
      if (!destroyed) listEl.replaceChildren(h('p', { class: 'muted pad' }, '讀不到下載清單'));
    });
  void refreshUsed();

  return {
    root,
    destroy() {
      destroyed = true;
      window.clearTimeout(usedTimer);
      offEvent();
      offRoute();
      player?.destroy();
      player = null;
      root.remove();
    },
  };
}
