/**
 * 資料夾瀏覽器：起始頁、資料夾列表、麵包屑，以及列表上方的播放器。
 * 路由（網址 hash）是唯一的狀態來源：點擊只改網址，畫面由 render() 依網址更新，
 * 所以上一頁／下一頁、重新整理都自然可用。
 */
import { DriveError, getFile, listFolder, listSharedWithMe, type DriveFile } from '../drive/api';
import { isVisible, prepareItems, type BrowseItem } from '../drive/mediaTypes';
import { createPlayer, type Player } from '../player/player';
import { findSubtitles } from '../player/subtitles';
import { folderHash, navigate, onRouteChange, parseHash, sharedHash, type Route } from '../router';
import { h } from './dom';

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
  const playerSlot = h('div', { class: 'player-slot' });
  const listEl = h('div', { class: 'file-list' });
  const root = h('div', { class: 'browser' }, crumbsEl, playerSlot, listEl);

  let player: Player | null = null;
  let listKey: string | null = null; // 目前列表對應的資料夾（'shared' 表示與我共用）
  let items: BrowseItem[] = [];
  let currentFolderName: string | undefined; // 目前資料夾名稱（麵包屑最後一項），給鎖定畫面顯示
  let seq = 0; // 避免較慢的舊請求蓋掉新畫面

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
    listEl.replaceChildren(
      ...rows.map(({ file, kind }) => {
        const href = hrefFor(route, file, kind);
        return h(
          'a',
          { class: `row${file.id === activeId ? ' active' : ''}`, href },
          h('span', { class: 'icon' }, ICONS[kind as keyof typeof ICONS]),
          h('span', { class: 'name' }, file.name),
          kind !== 'folder' && h('span', { class: 'size' }, formatSize(file.size)),
        );
      }),
    );
  }

  function syncPlayer(route: Extract<Route, { name: 'folder' | 'shared' }>) {
    const fileId = route.fileId;
    if (!fileId) return closePlayer();
    if (player?.fileId === fileId) return;
    closePlayer();
    const entry = items.find((it) => it.file.id === fileId);
    if (!entry || (entry.kind !== 'video' && entry.kind !== 'audio')) return;
    const closeHash = route.name === 'shared' ? sharedHash() : folderHash(route.folderId);
    // 播放清單 = 目前列表的影音檔（依畫面順序）
    const playlist = items.filter((it) => it.kind === 'video' || it.kind === 'audio');
    const idx = playlist.findIndex((it) => it.file.id === fileId);
    player = createPlayer({
      file: entry.file,
      kind: entry.kind,
      folderName: currentFolderName,
      prev: playlist[idx - 1]?.file ?? null,
      next: playlist[idx + 1]?.file ?? null,
      onNavigate: (f) => {
        const target = playlist.find((it) => it.file.id === f.id);
        if (target) navigate(hrefFor(route, f, target.kind));
      },
      subtitles: entry.kind === 'video' ? findSubtitles(entry.file.name, items) : [],
      onClose: () => navigate(closeHash),
    });
    playerSlot.replaceChildren(player.root);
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
    if (route.name === 'home' || route.name === 'settings') {
      // 設定頁由 main.ts 另外顯示；這裡只要停掉播放與預載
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
      seq++;
      closePlayer();
      options.onFolderLeft?.();
      items = [];
      root.remove();
    },
  };
}
