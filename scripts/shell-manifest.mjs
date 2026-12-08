import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 算出「app shell」要預先快取的檔案清單與版本字串。
 *
 * 為什麼要預先快取？讓網站像 App 一樣：沒網路（飛航模式）也能開啟頁面，進入離線模式播放已下載的檔案。
 * 清單來源是頁面建置產生的 dist/.vite/manifest.json（頁面建置一定先於 SW 建置）。
 * 路徑一律是「相對於 base」的形式，SW 執行時再用自己的 scope 組成完整網址。
 *
 * 版本字串 = 清單 + 各檔案內容的雜湊。index.html、manifest、圖示的檔名沒有 hash，
 * 所以要把內容也算進去，這些檔案變了版本才會跟著變，使用者才收得到更新。
 */
export function computeShell(dist = 'dist') {
  const files = new Set(['index.html']);
  const manifestPath = join(dist, '.vite', 'manifest.json');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const entry of Object.values(manifest)) {
      files.add(entry.file);
      for (const f of entry.css ?? []) files.add(f);
      for (const f of entry.assets ?? []) files.add(f);
    }
  }
  if (existsSync(join(dist, 'manifest.webmanifest'))) files.add('manifest.webmanifest');
  const iconDir = join(dist, 'icons');
  if (existsSync(iconDir)) for (const f of readdirSync(iconDir)) files.add(`icons/${f}`);

  const list = [...files].sort();
  const hash = createHash('sha256');
  for (const f of list) {
    hash.update(f);
    const p = join(dist, f);
    if (existsSync(p)) hash.update(readFileSync(p));
  }
  return { files: list, version: hash.digest('hex').slice(0, 12) };
}

