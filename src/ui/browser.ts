/**
 * 資料夾瀏覽器：起始頁、資料夾列表、麵包屑，以及列表上方的播放器。
 * 路由（網址 hash）是唯一的狀態來源：點擊只改網址，畫面由 render() 依網址更新，
 * 所以上一頁／下一頁、重新整理都自然可用。
 */
import { DriveError, getFile, listFolder, listSharedWithMe, type DriveFile } from '../drive/api';
import { isVisible, prepareItems, type BrowseItem } from '../drive/mediaTypes';
import { createPlayer, type Player } from '../player/player';
import { findSubtitles } from '../player/subtitles';
import { folderHash, navigate, offlineHash, onRouteChange, parseHash, sharedHash, type Route } from '../router';
import { enqueueDownload, onDownloadEvent } from '../offline/downloader';
import { getSpaceInfo } from '../offline/store';
import { listDownloads, type DownloadRecord } from '../shared/offlineDb';
import { h } from './dom';
import { fmtBytes, percent } from './format';

const MAX_CRUMB_DEPTH = 20;
const ICONS = { folder: '📁', video: '🎬', audio: '🎵' } as const;

export interface BrowserOptions {
  /** 進入資料夾、列表載入完成後呼叫（第 3 階段用來預載；items 含被隱藏的字幕） */
  onFolderEntered?: (folderId: string, items: BrowseItem[]) => void;
  /** 離開目前列表（回起始頁、設定頁、換資料夾、關閉瀏覽器）時呼叫，用來取消預載 */
  onFolderLeft?: () => void;
}

export interface Browser {
  root: HTMLElement;
  destroy(): void;
}

function formatSize(bytes: string | undefined): string {
  const n = Number(bytes);
  if (!bytes || !Number.isFinite(n)) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

interface Crumb {
  label: string;
  hash: string;
}

/**
 * 沿著 parents 往上走建麵包屑。
 * 'root' 只是別名，真正的根資料夾 id 不一樣，所以先查出真 id 才知道何時走到頂。
 * 走到沒有 parents 但不是我的雲端硬碟根目錄，就是別人分享給我的資料夾。
 */
async function buildCrumbs(folderId: string): Promise<Crumb[]> {
  const myDrive: Crumb = { label: '我的雲端硬碟', hash: folderHash('root') };
  if (folderId === 'root') return [myDrive];
  const chain: Crumb[] = [];
  let rooted = false;
  try {
    const realRootId = (await getFile('root')).id;
    let id: string | undefined = folderId;
    for (let depth = 0; id && depth < MAX_CRUMB_DEPTH; depth++) {
      if (id === realRootId) {
        rooted = true;
        break;
      }
      const f: DriveFile = await getFile(id);
      chain.unshift({ label: f.name, hash: folderHash(f.id) });
      id = f.parents?.[0];
    }
  } catch {
    /* 查不到上層（例如沒權限）就用目前查到的部分 */
  }
  return [rooted ? myDrive : { label: '與我共用', hash: sharedHash() }, ...chain];
}

export function createBrowser(options: BrowserOptions = {}): Browser {
  const crumbsEl = h('nav', { class: 'crumbs', 'aria-label': '麵包屑' });
  /**
   * 播放器的容器。不固定在頁面最上方，而是插在「被點的那一列」正下方，
   * 這樣點哪個檔案就在哪裡播，不用捲回頂端。
   */
  const playerSlot = h('div', { class: 'player-slot' });
  const listEl = h('div', { class: 'file-list' });
  const root = h('div', { class: 'browser' }, crumbsEl, listEl);

  let player: Player | null = null;
  let listKey: string | null = null; // 目前列表對應的資料夾（'shared' 表示與我共用）
  let items: BrowseItem[] = [];
  let currentFolderName: string | undefined; // 目前資料夾名稱（麵包屑最後一項），給鎖定畫面顯示
  let seq = 0; // 避免較慢的舊請求蓋掉新畫面

  // ── 離線下載按鈕 ──
  // 狀態來源是 IndexedDB 的下載紀錄；下載器每次更新都會送事件，這裡只負責把目前列表上的按鈕畫對
  const dlStates = new Map<string, DownloadRecord>();
  const dlButtons = new Map<string, HTMLButtonElement>();

  function paintDlButton(btn: HTMLButtonElement, rec: DownloadRecord | undefined) {
    if (!rec || rec.status === 'error') {
      btn.textContent = '⬇️';
      btn.title = rec ? `下載失敗：${rec.error ?? ''}（點擊重試）` : '下載到這台裝置（離線可看）';
    } else if (rec.status === 'done') {
      btn.textContent = '✅';
      btn.title = '已下載，可離線播放';
    } else {
      btn.textContent = `${percent(rec.bytesDone, rec.size)}%`;
      btn.title = rec.status === 'paused' ? '已暫停（到離線頁繼續）' : rec.status === 'queued' ? '排隊中' : '下載中';
    }
    btn.dataset.status = rec?.status ?? 'none';
  }

  /** 點下載按鈕：還沒下載 → 展開確認面板；已在佇列／完成 → 到離線頁看進度 */
  async function openDlConfirm(wrap: HTMLElement, file: DriveFile, kind: 'video' | 'audio', folderId: string | undefined) {
    wrap.querySelector('.dl-confirm')?.remove();
    const size = Number(file.size) || 0;
    const info = h('p', { class: 'dl-info' }, '計算可用空間…');
    const startBtn = h('button', { class: 'primary dl-start', disabled: true }, '下載');
    const note = h('p', { class: 'message error dl-note', role: 'status' });
    const panel = h(
      'div',
      { class: 'dl-confirm' },
      info,
      note,
      h(
        'div',
        { class: 'inline' },
        startBtn,
        h('button', { class: 'dl-cancel', onclick: (() => panel.remove()) as EventListener }, '取消'),
      ),
      h('p', { class: 'muted dl-hint' }, '下載只在這個頁面開著、且已登入時進行；關掉頁面會中斷，之後可從「離線」頁繼續。'),
    );
    wrap.append(panel);

    const space = await getSpaceInfo();
    if (!panel.isConnected) return;
    const sizeText = size > 0 ? fmtBytes(size) : '未知';
    info.textContent = `檔案大小 ${sizeText} · 可用空間 ${space ? fmtBytes(space.available) : '未知'}`;
    const tooBig = !!space && size > space.available;
    if (tooBig) note.textContent = '空間不足';
    startBtn.disabled = tooBig;
    startBtn.addEventListener('click', () => {
      startBtn.disabled = true;
      void enqueueDownload({ id: file.id, name: file.name, mimeType: file.mimeType, size, kind, folderId }).then((ok) => {
        if (ok) panel.remove();
        else {
          note.textContent = '這個瀏覽器不支援離線儲存';
        }
      });
    });
  }

  const offDl = onDownloadEvent((e) => {
    if (e.record) dlStates.set(e.fileId, e.record);
    else dlStates.delete(e.fileId);
    const btn = dlButtons.get(e.fileId);
    if (btn) paintDlButton(btn, e.record ?? undefined);
  });
  void listDownloads()
    .then((recs) => {
      for (const r of recs) dlStates.set(r.fileId, r);
      for (const [id, btn] of dlButtons) paintDlButton(btn, dlStates.get(id));
    })
    .catch(() => {});

  function closePlayer() {
    player?.destroy();
    player = null;
  }

  function renderCrumbs(crumbs: Crumb[]) {
    const parts: Node[] = [];
    crumbs.forEach((c, i) => {
      if (i > 0) parts.push(h('span', { class: 'sep' }, '›'));
      parts.push(
        i === crumbs.length - 1
          ? h('span', { class: 'current' }, c.label)
          : h('a', { href: c.hash }, c.label),
      );
    });
    crumbsEl.replaceChildren(...parts);
  }

  function renderStart() {
    crumbsEl.replaceChildren();
    listEl.replaceChildren(
      h('a', { class: 'row', href: folderHash('root') }, h('span', { class: 'icon' }, '💾'), h('span', { class: 'name' }, '我的雲端硬碟')),
      h('a', { class: 'row', href: sharedHash() }, h('span', { class: 'icon' }, '👥'), h('span', { class: 'name' }, '與我共用')),
    );
  }

  /** 列表中某個項目的網址（列表連結與播放清單換檔共用） */
  function hrefFor(route: Extract<Route, { name: 'folder' | 'shared' }>, file: DriveFile, kind: string): string {
    if (kind === 'folder') return folderHash(file.id);
    return route.name === 'shared' ? sharedHash(file.id) : folderHash(route.folderId, file.id);
  }

  function renderList(route: Extract<Route, { name: 'folder' | 'shared' }>) {
    const activeId = route.fileId;
    const rows = items.filter((it) => isVisible(it.kind));
    if (rows.length === 0) {
      listEl.replaceChildren(h('p', { class: 'muted pad' }, '這裡沒有資料夾或影音檔案'));
      return;
    }
    dlButtons.clear();
    const nodes: HTMLElement[] = [];
    rows.forEach(({ file, kind }) => {
      const href = hrefFor(route, file, kind);
      const row = h(
        'a',
        { class: `row${file.id === activeId ? ' active' : ''}`, href },
        h('span', { class: 'icon' }, ICONS[kind as keyof typeof ICONS]),
        h('span', { class: 'name' }, file.name),
        kind !== 'folder' && h('span', { class: 'size' }, formatSize(file.size)),
      );
      if (kind !== 'video' && kind !== 'audio') {
        nodes.push(row);
        return;
      }
      // 下載按鈕不能放進 <a>（連結裡不該有按鈕），所以用外層容器把兩者並排
      const btn = h('button', { class: 'dl-btn', 'aria-label': `下載 ${file.name}` });
      const wrap = h('div', { class: 'row-wrap' }, row, btn);
      paintDlButton(btn, dlStates.get(file.id));
      dlButtons.set(file.id, btn);
      const folderId = route.name === 'folder' ? route.folderId : undefined;
      btn.addEventListener('click', () => {
        const rec = dlStates.get(file.id);
        if (rec && rec.status !== 'error') {
          navigate(offlineHash());
        } else {
          void openDlConfirm(wrap, file, kind, folderId);
        }
      });
      nodes.push(wrap);
      // 正在播放的這一列下方放播放器。
      // replaceChildren 是同步地「拿走再放回」，瀏覽器只會在元素離開頁面「之後仍不在頁面上」才暫停，
      // 所以重畫列表時正在播的影片不會中斷。
      if (file.id === activeId) nodes.push(playerSlot);
    });
    listEl.replaceChildren(...nodes);
  }

  function syncPlayer(route: Extract<Route, { name: 'folder' | 'shared' }>) {
    const fileId = route.fileId;
    if (!fileId) return closePlayer();
    if (player?.fileId === fileId) return;
    const entry = items.find((it) => it.file.id === fileId);
    if (!entry || (entry.kind !== 'video' && entry.kind !== 'audio')) return closePlayer();
    const closeHash = route.name === 'shared' ? sharedHash() : folderHash(route.folderId);
    // 播放清單 = 目前列表的影音檔（依畫面順序）
    const playlist = items.filter((it) => it.kind === 'video' || it.kind === 'audio');
    const idx = playlist.findIndex((it) => it.file.id === fileId);
    const trackOpts = {
      file: entry.file,
      folderName: currentFolderName,
      prev: playlist[idx - 1]?.file ?? null,
      next: playlist[idx + 1]?.file ?? null,
      onNavigate: (f: DriveFile) => {
        const target = playlist.find((it) => it.file.id === f.id);
        if (target) navigate(hrefFor(route, f, target.kind));
      },
      subtitles: entry.kind === 'video' ? findSubtitles(entry.file.name, items) : [],
      onClose: () => navigate(closeHash),
    };
    if (player && player.kind === entry.kind) {
      // 同類型直接沿用同一個 <video>/<audio> 與 Media Session，避免換下一首時被瀏覽器中斷或卡在假播放狀態
      player.load(trackOpts);
    } else {
      closePlayer();
      player = createPlayer({ ...trackOpts, kind: entry.kind });
      playerSlot.replaceChildren(player.root);
    }
    // 播放器出現在被點的那一列下方；只在看不到時才捲動（nearest），不會讓畫面亂跳
    if (!document.fullscreenElement) {
      requestAnimationFrame(() => playerSlot.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    }
  }

  async function loadList(route: Extract<Route, { name: 'folder' | 'shared' }>, key: string, mySeq: number) {
    listEl.replaceChildren(h('p', { class: 'muted pad' }, '載入中…'));
    renderCrumbs([{ label: '載入中…', hash: '' }]);
    try {
      const [files, crumbs] = await Promise.all([
        route.name === 'shared' ? listSharedWithMe() : listFolder(route.folderId),
        route.name === 'shared'
          ? Promise.resolve<Crumb[]>([{ label: '與我共用', hash: sharedHash() }])
          : buildCrumbs(route.folderId),
      ]);
      if (mySeq !== seq) return;
      items = prepareItems(files);
      listKey = key;
      currentFolderName = crumbs[crumbs.length - 1]?.label;
      renderCrumbs(crumbs);
      render();
      options.onFolderEntered?.(key, items);
    } catch (err) {
      if (mySeq !== seq) return;
      const msg = err instanceof DriveError ? err.message : '載入失敗，請檢查網路後重試';
      listEl.replaceChildren(
        h('div', { class: 'error-box', role: 'alert' }, h('p', {}, msg), h('button', { onclick: (() => { listKey = null; render(); }) as EventListener }, '重試')),
      );
    }
  }

  function render() {
    const route = parseHash();
    const mySeq = ++seq;
    if (route.name === 'home' || route.name === 'settings' || route.name === 'about' || route.name === 'offline') {
      // 設定頁、版本頁與離線頁由 main.ts 另外顯示；這裡只要停掉播放與預載
      closePlayer();
      if (listKey !== null) options.onFolderLeft?.();
      listKey = null;
      if (route.name === 'home') renderStart();
      return;
    }
    const key = route.name === 'shared' ? 'shared' : route.folderId;
    if (key !== listKey) {
      closePlayer();
      options.onFolderLeft?.();
      void loadList(route, key, mySeq);
      return;
    }
    renderList(route);
    syncPlayer(route);
  }

  const off = onRouteChange(() => render());
  render();

  return {
    root,
    destroy() {
      off();
      offDl();
      seq++;
      closePlayer();
      options.onFolderLeft?.();
      items = [];
      root.remove();
    },
  };
}
