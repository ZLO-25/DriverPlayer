/// <reference types="vite/client" />

// 建置時注入的環境變數型別
interface ImportMetaEnv {
  readonly VITE_PASSWORD_HASH?: string;
  readonly VITE_EMAIL_HASHES?: string;
  readonly VITE_GOOGLE_CLIENT_ID?: string;
  readonly VITE_DRIVE_API_BASE?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}

// vite.sw.config.ts 建置 Service Worker 時用 define 注入（頁面端不會用到）
declare const __SHELL_FILES__: readonly string[];
declare const __SHELL_VERSION__: string;
