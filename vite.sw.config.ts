import { defineConfig } from 'vite';
import { BASE_PATH } from './vite.shared';

/**
 * Service Worker 的獨立建置：接在頁面建置之後執行（emptyOutDir: false 才不會把頁面檔案刪掉）。
 *
 * 為什麼要分開建置？
 *   瀏覽器註冊 SW 時只認 /DriverPlayer/sw.js 這一個固定檔名，而且 SW 更新是比對這個檔案本身。
 *   如果和頁面放在同一次建置，rollup 會把共用程式拆成另一個 chunk，sw.js 就會變成有 import 的檔案。
 *   獨立建置 + iife + inlineDynamicImports，才能輸出「完全自足的單一檔案」，
 *   同時也能直接 import src/config.ts，不必再維護兩份設定。
 *
 * 環境變數（例如測試用的 VITE_DRIVE_API_BASE）由 Vite 依 mode 自動載入，與頁面建置相同。
 */
export default defineConfig({
  base: BASE_PATH,
  publicDir: false, // 公用資源已由頁面建置複製，這裡不必再複製一次
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist',
    emptyOutDir: false,
    copyPublicDir: false,
    rollupOptions: {
      input: 'src/sw/sw.ts',
      output: {
        format: 'iife',
        entryFileNames: 'sw.js', // 固定檔名，不能有 hash
        inlineDynamicImports: true,
      },
    },
  },
});
