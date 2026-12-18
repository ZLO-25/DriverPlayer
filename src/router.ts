/**
 * Hash 路由。GitHub Pages 沒有 SPA 改寫，所以用 #/ 開頭的網址而不是真正的路徑。
 *
 *   #/                       起始頁
 *   #/settings               設定（快取、預載）
 *   #/about                  目前版本與版本歷程
 *   #/offline                離線下載清單
 *   #/offline/p/<fileId>     播放已下載的檔案
 *   #/shared                 與我共用
 *   #/shared/p/<fileId>      播放「與我共用」清單裡的檔案
 *   #/f/<folderId>           資料夾
 *   #/f/<folderId>/p/<id>    在該資料夾內播放檔案
 */
export type Route =
  | { name: 'home' }
  | { name: 'settings' }
  | { name: 'about' }
  | { name: 'offline'; fileId?: string }
  | { name: 'shared'; fileId?: string }
  | { name: 'folder'; folderId: string; fileId?: string };

export const homeHash = () => '#/';
export const settingsHash = () => '#/settings';
export const aboutHash = () => '#/about';
export const offlineHash = (fileId?: string) => (fileId ? `#/offline/p/${encodeURIComponent(fileId)}` : '#/offline');
export const sharedHash = (fileId?: string) => (fileId ? `#/shared/p/${encodeURIComponent(fileId)}` : '#/shared');
export const folderHash = (folderId: string, fileId?: string) =>
  `#/f/${encodeURIComponent(folderId)}` + (fileId ? `/p/${encodeURIComponent(fileId)}` : '');

export function parseHash(hash: string = location.hash): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0] === 'settings') return { name: 'settings' };
  if (parts[0] === 'about') return { name: 'about' };
  if (parts[0] === 'offline') return { name: 'offline', fileId: parts[1] === 'p' ? parts[2] : undefined };
  if (parts[0] === 'shared') return { name: 'shared', fileId: parts[1] === 'p' ? parts[2] : undefined };
  if (parts[0] === 'f' && parts[1]) {
    return { name: 'folder', folderId: parts[1], fileId: parts[2] === 'p' ? parts[3] : undefined };
  }
  return { name: 'home' };
}

export function navigate(hash: string) {
  location.hash = hash;
}

/** 鎖定或登出時把網址重設回起始頁，避免鎖定後留著資料夾 id（不觸發 hashchange） */
export function resetRoute() {
  history.replaceState(null, '', `${location.pathname}${location.search}#/`);
}

export function onRouteChange(listener: (route: Route) => void): () => void {
  const handler = () => listener(parseHash());
  window.addEventListener('hashchange', handler);
  return () => window.removeEventListener('hashchange', handler);
}
