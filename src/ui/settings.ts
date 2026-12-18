/**
 * 設定頁（#/settings）：快取上限、用量、清除快取、網路模式與預載狀態。
 *
 * 數字的來源：
 *   「我們的快取」← SW 的 get-cache-stats（區塊快取實際佔用）
 *   「整個網站」  ← navigator.storage.estimate()（含 Cache Storage、IndexedDB…，瀏覽器估算值）
 */
import { CONFIG } from '../config';
import { detectNetwork, networkLabel } from '../preload/policy';
import { removeAllDownloads } from '../offline/downloader';
import { offlineUsedBytes } from '../offline/store';
import { clearCache, onPreloadStatus, requestCacheStats, setCacheLimit } from '../sw/register';
import type { CacheStats } from '../shared/messages';
import { aboutHash } from '../router';
import { APP_VERSION, CHANGELOG } from '../version';
import { h } from './dom';
import { fmtBytes } from './format';

const GB = 1024 ** 3;

export interface SettingsPage {
  root: HTMLElement;
  destroy(): void;
}


export function createSettings(): SettingsPage {
  const limitInput = h('input', {
    id: 'cache-limit',
    type: 'number',
    step: '0.5',
    min: String(CONFIG.cache.minLimitBytes / GB),
    max: String(CONFIG.cache.maxLimitBytes / GB),
    inputmode: 'decimal',
  });
  const limitMsg = h('p', { class: 'message', role: 'status' });
  const usage = h('p', { class: 'cache-usage' }, '讀取中…');
  const siteUsage = h('p', { class: 'site-usage muted' });
  const persistLine = h('p', { class: 'persist-state muted' });
  const network = h('p', { class: 'network-mode' }, networkLabel(detectNetwork()));
  const preloadLine = h('p', { class: 'preload-status muted' }, '預載：尚未開始');
  const clearBtn = h('button', { class: 'clear-cache' }, '清除快取');
  const offlineUsage = h('p', { class: 'offline-usage' }, '離線檔案佔用：讀取中…');
  const offlineClearBtn = h('button', { class: 'offline-clear' }, '刪除所有離線檔案');

  let destroyed = false;
  let limitDirty = false;

  async function refresh() {
    const stats: CacheStats | null = await requestCacheStats();
    if (destroyed) return;
    if (stats) {
      usage.textContent = `快取已用 ${fmtBytes(stats.usedBytes)} / 上限 ${fmtBytes(stats.limitBytes)}（${stats.fileCount} 個檔案、${stats.chunkCount} 個區塊）`;
      if (!limitDirty) limitInput.value = String(Math.round((stats.limitBytes / GB) * 100) / 100);
    } else {
      usage.textContent = '讀不到快取資訊（串流元件尚未啟動，開發模式也沒有）';
    }
    try {
      const est = await navigator.storage?.estimate?.();
      if (est && !destroyed) {
        siteUsage.textContent = `整個網站的儲存空間：已用 ${fmtBytes(est.usage ?? 0)} / 瀏覽器配額 ${fmtBytes(est.quota ?? 0)}`;
      }
      const persisted = await navigator.storage?.persisted?.();
      if (!destroyed) {
        persistLine.textContent = persisted
          ? '永久保存：已啟用（瀏覽器空間不足時也不會自動清掉快取）'
          : '永久保存：未啟用（空間不足時，瀏覽器可能自行清掉快取）';
      }
    } catch {
      siteUsage.textContent = '瀏覽器不提供儲存空間估算';
    }
  }

  async function refreshOffline() {
    try {
      const used = await offlineUsedBytes();
      if (!destroyed) offlineUsage.textContent = `離線檔案佔用：${fmtBytes(used)}`;
    } catch {
      if (!destroyed) offlineUsage.textContent = '這個瀏覽器不支援離線儲存';
    }
  }

  async function saveLimit() {
    const gb = Number(limitInput.value);
    const min = CONFIG.cache.minLimitBytes / GB;
    const max = CONFIG.cache.maxLimitBytes / GB;
    if (!Number.isFinite(gb) || gb < min || gb > max) {
      limitMsg.className = 'message error';
      limitMsg.textContent = `請輸入 ${min} ～ ${max} GB 之間的數字`;
      return;
    }
    limitMsg.className = 'message';
    limitMsg.textContent = '儲存中…';
    const stats = await setCacheLimit(Math.round(gb * GB));
    limitDirty = false;
    limitMsg.textContent = stats ? '已儲存，超過上限的舊內容已清掉' : '儲存失敗：串流元件沒有回應';
    void refresh();
  }

  let confirmTimer: number | undefined;
  clearBtn.addEventListener('click', () => {
    // 第一次點只是「武裝」，4 秒內再點一次才真的清除（不用 window.confirm，手機上體驗較好）
    if (!clearBtn.classList.contains('armed')) {
      clearBtn.classList.add('armed');
      clearBtn.textContent = '再按一次確認清除';
      confirmTimer = window.setTimeout(disarm, 4000);
      return;
    }
    disarm();
    clearBtn.disabled = true;
    void clearCache().then(() => {
      clearBtn.disabled = false;
      void refresh();
    });
  });
  function disarm() {
    window.clearTimeout(confirmTimer);
    clearBtn.classList.remove('armed');
    clearBtn.textContent = '清除快取';
  }

  // 刪除所有離線檔案同樣用兩段式確認（刪掉要重新下載，所以不能一點就刪）
  let offlineTimer: number | undefined;
  function disarmOffline() {
    window.clearTimeout(offlineTimer);
    offlineClearBtn.classList.remove('armed');
    offlineClearBtn.textContent = '刪除所有離線檔案';
  }
  offlineClearBtn.addEventListener('click', () => {
    if (!offlineClearBtn.classList.contains('armed')) {
      offlineClearBtn.classList.add('armed');
      offlineClearBtn.textContent = '再按一次確認刪除';
      offlineTimer = window.setTimeout(disarmOffline, 4000);
      return;
    }
    disarmOffline();
    offlineClearBtn.disabled = true;
    void removeAllDownloads().then(() => {
      offlineClearBtn.disabled = false;
      void refreshOffline();
    });
  });

  const persistBtn = h('button', {
    onclick: (() => {
      void navigator.storage?.persist?.().then(() => refresh());
    }) as EventListener,
  }, '要求永久保存');

  limitInput.addEventListener('input', () => (limitDirty = true));

  const offPreload = onPreloadStatus((s) => {
    preloadLine.textContent = `預載：排隊 ${s.queued}・進行中 ${s.active}・已完成 ${s.done}`;
  });
  const timer = window.setInterval(() => {
    void refresh();
    void refreshOffline();
  }, 3000);

  const root = h(
    'section',
    { class: 'settings' },
    h('h2', {}, '設定'),
    h(
      'div',
      { class: 'panel stack' },
      h('h3', {}, '快取'),
      h('label', { for: 'cache-limit' }, '快取上限（GB）'),
      h(
        'div',
        { class: 'inline' },
        limitInput,
        h('button', { class: 'primary save-limit', onclick: (() => void saveLimit()) as EventListener }, '儲存'),
      ),
      limitMsg,
      usage,
      siteUsage,
      persistLine,
      h('div', { class: 'inline' }, persistBtn, clearBtn),
    ),
    h(
      'div',
      { class: 'panel stack' },
      h('h3', {}, '離線下載'),
      offlineUsage,
      h('p', { class: 'muted' }, '離線檔案存在這台裝置的瀏覽器私有空間，與上面的快取各自計算；刪除後要重新下載。'),
      h('div', { class: 'inline' }, offlineClearBtn),
    ),
    h(
      'div',
      { class: 'panel stack' },
      h('h3', {}, '預載'),
      h('p', { class: 'muted' }, '目前偵測到的網路：'),
      network,
      h(
        'p',
        { class: 'muted' },
        `預載數量：Wi-Fi 前 ${CONFIG.preload.wifiFiles} 個、行動網路前 ${CONFIG.preload.cellularFiles} 個。Windows 桌機版 Chrome 不提供網路類型，會套用預設值（「${CONFIG.preload.unknownNetworkAs === 'wifi' ? 'Wi-Fi' : '行動網路'}」），可在 src/config.ts 的 preload.unknownNetworkAs 修改。`,
      ),
      preloadLine,
    ),
    h(
      'div',
      { class: 'panel stack' },
      h('h3', {}, '關於與版本'),
      h('p', {}, `目前版本：v${APP_VERSION}（${CHANGELOG[0]?.date ?? ''}）`),
      CHANGELOG[0] && h('p', { class: 'muted' }, `最新更新：${CHANGELOG[0].title}`),
      h(
        'div',
        { class: 'inline' },
        h('a', { class: 'button-link', href: aboutHash() }, '查看完整版本歷程'),
      ),
    ),
  );

  void refresh();
  void refreshOffline();

  return {
    root,
    destroy() {
      destroyed = true;
      window.clearInterval(timer);
      window.clearTimeout(confirmTimer);
      window.clearTimeout(offlineTimer);
      offPreload();
      root.remove();
    },
  };
}
