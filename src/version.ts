/**
 * 版本號與歷代更新紀錄（由新到舊排列）。
 * 每次發布新版本時更新 APP_VERSION 並在 CHANGELOG 最上方新增一筆紀錄。
 */
export interface ReleaseNote {
  version: string;
  date: string;
  title: string;
  changes: readonly string[];
}

export const APP_VERSION = '1.2.0';

export const CHANGELOG: readonly ReleaseNote[] = [
  {
    version: '1.2.0',
    date: '2026-12-18',
    title: '連續播放修正、新版圖示與版本歷程',
    changes: [
      '修正「自動播下一個」換首後顯示播放中卻未實際播放的問題：同類型影音直接沿用媒體元素與 Media Session，等待資料就緒再開播，並加入開播卡住自動喚醒機制。',
      '更新 Chrome 分頁圖示（Favicon）與 PWA 應用程式圖示，強化深色與淺色分頁列的辨識度。',
      '網頁頂端與設定頁新增目前版本顯示，並提供完整的「版本歷程」頁面查看各代更新內容。',
    ],
  },
  {
    version: '1.1.0',
    date: '2026-12-08',
    title: '就地展開播放器與桌機預載最佳化',
    changes: [
      '點擊列表中的影音項目時，播放器直接展開在該項目正下方，不必捲回頁面頂端。',
      '切換上一個／下一個項目時播放器跟著移到該列，重畫列表不中斷播放。',
      'Windows 桌機版 Chrome 無法偵測網路類型時，預載數量比照 Wi-Fi 設定。',
    ],
  },
  {
    version: '1.0.0',
    date: '2026-12-08',
    title: '離線下載（OPFS）與 PWA 安裝',
    changes: [
      '新增 OPFS 離線下載與離線模式：飛航模式或無網路時仍可開啟網站並播放已下載的檔案。',
      '支援 PWA 安裝到主畫面、App Shell 離線快取與新版 Service Worker 更新提示。',
      '改善起播門檻防卡死機制，當瀏覽器暫停背景下載時自動開始播放。',
    ],
  },
  {
    version: '0.4.0',
    date: '2026-12-08',
    title: '完整播放體驗：續播、倍速、字幕與鎖定畫面控制',
    changes: [
      '自動記憶播放進度並在下次開啟時續播，提供「從頭播放」按鈕。',
      '新增播放倍速選單（記憶偏好）、鍵盤快捷鍵（空白鍵、方向鍵、F 全螢幕）與子母畫面（PiP）。',
      '新增資料夾播放清單（上一個／下一個、自動播下一個）與播至 70% 自動預載下一首。',
      '自動載入同資料夾的 SRT / VTT 字幕（支援 UTF-8 與 Big5 編碼）並整合 Media Session（鎖定畫面與耳機按鈕控制）。',
    ],
  },
  {
    version: '0.3.0',
    date: '2026-12-08',
    title: '預載策略、區塊快取與卡頓診斷',
    changes: [
      '進入資料夾時依網路類型自動預載前幾個影音檔的開頭與結尾，減少點開等待時間。',
      'Service Worker 新增區塊快取（Cache Storage + IndexedDB 索引）與 LRU 容量淘汰，並提供設定頁調整快取上限。',
      '新增開播緩衝門檻、可視化緩衝進度條、即時網速統計與卡頓原因診斷（網路／解碼）。',
    ],
  },
  {
    version: '0.2.0',
    date: '2026-12-08',
    title: '資料夾瀏覽與 Service Worker 串流播放',
    changes: [
      '支援瀏覽「我的雲端硬碟」與「與我共用」資料夾，提供麵包屑導覽與自然排序。',
      '透過 Service Worker 攔截 /stream/ 請求並轉送 Range 串流，支援原生存取與拖曳進度條。',
    ],
  },
  {
    version: '0.1.0',
    date: '2026-12-08',
    title: '初始版本：安全登入與部署架構',
    changes: [
      '建立密碼門保護（PBKDF2 雜湊驗證、連續錯誤鎖定、閒置 30 分鐘自動鎖定）。',
      '整合 Google OAuth 唯讀雲端硬碟登入與白名單帳號驗證。',
      '建立 GitHub Pages 自動建置部署流程與嚴格內容安全政策（CSP）。',
    ],
  },
];
