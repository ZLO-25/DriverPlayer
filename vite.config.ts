import { defineConfig, loadEnv, type Plugin } from 'vite';

import { BASE_PATH } from './vite.shared';

/**
 * 內容安全政策（CSP）：告訴瀏覽器「這個頁面只准從哪些地方載入程式與連線」。
 * GitHub Pages 不能自訂 HTTP 標頭，所以只能用 <meta> 寫在 HTML 裡。
 * 只在 build（正式部署）時加入；本機開發時 Vite 需要注入行內樣式，加了會壞掉。
 */
function buildCsp(extraConnect: string): string {
  return [
    "default-src 'self'",
    // Google 登入（GIS）的官方程式只能從 accounts.google.com 載入
    "script-src 'self' https://accounts.google.com/gsi/client",
    "style-src 'self' https://accounts.google.com/gsi/style",
    "frame-src https://accounts.google.com/gsi/",
    // API 連線：Drive API、撤銷 token（oauth2.googleapis.com）、GIS 本身
    `connect-src 'self' https://www.googleapis.com https://oauth2.googleapis.com https://accounts.google.com/gsi/${extraConnect}`,
    // 第 2 階段起 <video>/<audio> 會播放 Service Worker 回應的同網域資料
    "media-src 'self' blob:",
    "img-src 'self' data:",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

function cspPlugin(csp: string): Plugin {
  return {
    name: 'inject-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<!-- CSP -->',
        `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
      );
    },
  };
}

export default defineConfig(({ mode }) => {
  // 測試用：VITE_DRIVE_API_BASE 指到本機假伺服器時，CSP 也要放行它的來源
  const apiBase = loadEnv(mode, '.', 'VITE_').VITE_DRIVE_API_BASE;
  const extraConnect = apiBase ? ` ${new URL(apiBase).origin}` : '';

  return {
    base: BASE_PATH,
    plugins: [cspPlugin(buildCsp(extraConnect))],
    build: {
      target: 'es2022',
      // 不產生 source map，避免把原始碼結構公開在網站上
      sourcemap: false,
      // 產生 dist/.vite/manifest.json：Service Worker 建置時靠它得知所有頁面檔案，用來預先快取
      manifest: true,
      // Service Worker 另外用 vite.sw.config.ts 建置（接在這次建置之後），
      // 這樣它可以自由 import 共用程式，又不會被 rollup 拆成多個檔案
    },
  };
});
