/**
 * 開發用腳本：把 public/icons/icon.svg 轉成 PWA 需要的三張 PNG。
 * 用法：node scripts/make-icons.cjs（需要已安裝 playwright 與 chromium；圖示不常改，產生後直接 commit）
 */
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.resolve(__dirname, '../public/icons');
const svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
const targets = [
  ['icon-192.png', 192],
  ['icon-512.png', 512],
  // maskable 與一般圖示用同一張圖：SVG 的主要圖案已留在中央安全區內
  ['icon-maskable-512.png', 512],
];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [file, size] of targets) {
      const page = await browser.newPage({ viewport: { width: size, height: size } });
      await page.setContent(
        `<html><body style="margin:0;background:#111418">` +
          `<div style="width:${size}px;height:${size}px">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</div>` +
          `</body></html>`,
      );
      await page.screenshot({ path: path.join(dir, file), omitBackground: false, clip: { x: 0, y: 0, width: size, height: size } });
      await page.close();
      console.log('wrote', file);
    }
  } finally {
    await browser.close();
  }
})();
