/**
 * 預載策略（頁面端）：決定「要不要預載、預載幾個、每個抓多少」，再交給 SW 執行。
 *
 *   進入資料夾 ─▶ 資料夾「直接」包含影音檔？ ─否─▶ 取消舊預載
 *                         │是
 *                         ├─ 把每個影音檔的大小告訴 SW（回答 Range 請求要用）
 *                         └─ 依網路類型挑前 N 個檔案送出預載
 *
 *   Wi-Fi / 有線 ─▶ wifiFiles 個，開頭 wifiHeadBytes + 結尾 tailBytes
 *   行動網路 / 省流量模式 ─▶ cellularFiles 個，開頭 cellularHeadBytes + 結尾 tailBytes
 */
import { CONFIG } from '../config';
import type { BrowseItem } from '../drive/mediaTypes';
import { sendToSw } from '../sw/register';

export type NetworkMode = 'wifi' | 'cellular';

export interface NetworkInfo {
  /** 實際採用的模式 */
  mode: NetworkMode;
  /** 判斷依據：偵測到的類型、省流量模式，或「判斷不出來」而套用設定值 */
  source: 'detected' | 'saveData' | 'unknown';
}

/** navigator.connection 不在 TypeScript 內建型別裡，只宣告用到的欄位 */
interface NetworkInformationLike {
  type?: string;
  saveData?: boolean;
}

/**
 * 偵測網路類型。注意：Windows 桌機版 Chrome 不提供 connection.type（是 undefined），
 * 這種情況會套用 CONFIG.preload.unknownNetworkAs（目前設為 'wifi'，因為只有桌機會判斷不出來）。
 */
export function detectNetwork(): NetworkInfo {
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (conn?.saveData) return { mode: 'cellular', source: 'saveData' };
  if (conn?.type === 'wifi' || conn?.type === 'ethernet') return { mode: 'wifi', source: 'detected' };
  if (conn?.type === 'cellular') return { mode: 'cellular', source: 'detected' };
  return { mode: CONFIG.preload.unknownNetworkAs, source: 'unknown' };
}

export function networkLabel(info: NetworkInfo = detectNetwork()): string {
  if (info.source === 'saveData') return '行動網路（偵測到省流量模式）';
  if (info.source === 'detected') return info.mode === 'wifi' ? 'Wi-Fi / 有線網路' : '行動網路';
  const assumed = info.mode === 'wifi' ? 'Wi-Fi' : '行動網路';
  return `判斷不出來（瀏覽器沒有提供網路類型）→ 當作 ${assumed}`;
}

/** 進入資料夾、列表載入完成後呼叫 */
export function startFolderPreload(items: BrowseItem[]) {
  // 順序維持畫面上的顯示順序，所以「前 N 個」就是使用者最可能先點的那幾個
  const media = items.filter(
    (it) => (it.kind === 'video' || it.kind === 'audio') && Number(it.file.size) > 0,
  );
  if (media.length === 0) {
    cancelFolderPreload();
    return;
  }
  const metas = media.map(({ file }) => ({ fileId: file.id, size: Number(file.size), mimeType: file.mimeType }));
  for (const m of metas) void sendToSw({ type: 'file-meta', ...m });

  const wifi = detectNetwork().mode === 'wifi';
  const count = wifi ? CONFIG.preload.wifiFiles : CONFIG.preload.cellularFiles;
  void sendToSw({
    type: 'preload',
    files: metas.slice(0, count),
    headBytes: wifi ? CONFIG.preload.wifiHeadBytes : CONFIG.preload.cellularHeadBytes,
    tailBytes: CONFIG.preload.tailBytes,
    maxConcurrent: CONFIG.preload.maxConcurrent,
  });
}

/** 離開資料夾、鎖定、登出時呼叫 */
export function cancelFolderPreload() {
  void sendToSw({ type: 'cancel-preload' });
}

/**
 * 播到一定比例時預載「下一個」播放項目：開頭大小跟著目前的網路模式走（行動網路省流量）。
 * SW 會把這份工作插在佇列最前面，並等播放的緩衝滿了才真的下載。
 */
export function preloadNextFile(file: { id: string; size?: string; mimeType: string }) {
  const size = Number(file.size);
  if (!(size > 0)) return;
  const wifi = detectNetwork().mode === 'wifi';
  void sendToSw({
    type: 'preload-next',
    file: { fileId: file.id, size, mimeType: file.mimeType },
    headBytes: wifi ? CONFIG.preload.wifiHeadBytes : CONFIG.preload.cellularHeadBytes,
    tailBytes: CONFIG.preload.tailBytes,
  });
}
