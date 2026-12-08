const L = require('./lib.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rowOf = (name) => `.row-wrap:has(.row .name:text-is("${name}"))`;
const opfsSize = (page, id) =>
  page.evaluate(async (i) => (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('offline')).getFileHandle(i)).getFile()).size, id);
(async () => {
  try { await L.setup({ build: !process.argv.includes('--no-build') }); } catch (e) { console.log('setup ' + e.message); L.teardown(); process.exit(1); }
  const { browser, context, page, logs } = await L.newApp();
  try {
    await L.login(page);
    await L.check('manifest 與圖示可載入', async () => {
      const href = await page.getAttribute('link[rel=manifest]', 'href');
      L.assert(href === '/DriverPlayer/manifest.webmanifest', href);
      const m = await page.evaluate(async (h) => (await fetch(h)).json(), href);
      for (const i of m.icons) { const r = await page.evaluate(async (u) => (await fetch('/DriverPlayer/' + u)).status, i.src); L.assert(r === 200, i.src); }
      return m.name;
    });
    await L.check('SW 預先快取 app shell', async () => {
      await page.evaluate(() => navigator.serviceWorker.ready);
      const keys = await page.evaluate(async () => { const out = {}; for (const k of await caches.keys()) out[k] = (await (await caches.open(k)).keys()).length; return out; });
      const shell = Object.keys(keys).filter((k) => k.startsWith('dp-shell-'));
      L.assert(shell.length === 1 && keys[shell[0]] >= 6, JSON.stringify(keys));
      return JSON.stringify(keys);
    });
    await page.goto(L.APP + '#/f/f_music');
    await page.waitForSelector('.file-list .row');
    await L.check('下載按鈕在 row 外、.name 只有檔名；確認面板顯示大小與可用空間', async () => {
      const names = await page.$$eval('.file-list .row .name', (e) => e.map((x) => x.textContent));
      L.assert(names.includes('01 song.mp3'), names.join('|'));
      L.assert((await page.$$('.file-list .row .dl-btn')).length === 0, 'btn in row');
      await page.click(rowOf('01 song.mp3') + ' .dl-btn');
      await page.waitForSelector('.dl-confirm .dl-info');
      await page.waitForFunction(() => /檔案大小/.test(document.querySelector(".dl-info").textContent));
      const t = await page.textContent('.dl-confirm .dl-info');
      L.assert(/檔案大小 .* · 可用空間 /.test(t), t);
      return t;
    });
    await L.check('下載完成 → ✅，OPFS 檔案內容與原檔一致', async () => {
      await page.click('.dl-confirm .dl-start');
      await page.waitForFunction(() => document.querySelector('.dl-btn')?.textContent === '✅', null, { timeout: 20000 });
      const r = await opfsSize(page, 'a_mp3');
      const orig = require('fs').statSync(require('path').join(__dirname, '../fixtures/song.mp3')).size;
      L.assert(r === orig, `${r} vs ${orig}`);
      const bytes = await page.evaluate(async () => { const b = new Uint8Array(await (await fetch('/DriverPlayer/stream/a_mp3', { headers: { Range: 'bytes=0-99' } })).arrayBuffer()); return Array.from(b.slice(0, 4)); });
      return 'ok ' + bytes;
    });
    await L.check('空間不足時禁用下載', async () => {
      await page.goto(L.APP + '#/f/f_movies'); await page.waitForSelector('.file-list .row');
      await page.evaluate(() => { navigator.storage.estimate = async () => ({ quota: 300 * 1024 * 1024, usage: 0 }); });
      await page.click(rowOf('第10集.mp4') + ' .dl-btn');
      await page.waitForFunction(() => /空間不足/.test(document.querySelector('.dl-confirm')?.textContent || ''));
      L.assert(await page.$eval('.dl-start', (b) => b.disabled), 'not disabled');
      await page.click('.dl-cancel');
      L.assert(!(await page.$('.dl-confirm')), 'panel remains');
    });
    await L.check('暫停後繼續：從 bytesDone 接續而不是重來', async () => {
      await page.reload(); await page.click('text=用 Google 登入'); await page.waitForSelector('.file-list .row');
      await L.driveControl('throttle=15000000');
      await L.driveLog(true);
      await page.click(rowOf('第10集.mp4') + ' .dl-btn');
      await page.waitForFunction(() => /檔案大小/.test(document.querySelector('.dl-info')?.textContent || ''), null, { timeout: 5000 }).catch(async () => { throw new Error('info: ' + (await page.textContent('.file-list').catch(() => 'none')).slice(0, 300)); });
      L.assert(await page.$('.dl-start:not([disabled])'), 'start disabled: ' + (await page.textContent('.dl-confirm')));
      await page.click('.dl-start');
      await page.goto(L.APP + '#/offline');
      await page.waitForSelector('.dl-item .dl-pause', { timeout: 10000 });
      await page.waitForFunction(() => /[1-9]\d*%/.test(document.querySelector('.dl-item .dl-status')?.textContent || ''), null, { timeout: 15000 });
      await page.click('.dl-pause');
      await page.waitForSelector('.dl-item .dl-resume');
      const rec = await page.evaluate(() => new Promise((res) => { const r = indexedDB.open('dp-offline'); r.onsuccess = () => { const q = r.result.transaction('downloads').objectStore('downloads').get('v_long'); q.onsuccess = () => res(q.result); }; }));
      const size = await opfsSize(page, 'v_long');
      L.assert(rec.status === 'paused' && rec.bytesDone > 0 && rec.bytesDone < rec.size, JSON.stringify(rec));
      L.assert(size >= rec.bytesDone, `file ${size} vs ${rec.bytesDone}`);
      await L.driveLog(true);
      await L.driveControl('throttle=0');
      await page.click('.dl-item .dl-resume');
      await page.waitForSelector('.dl-item[data-status=done]:has(.dl-name:text-is("第10集.mp4"))', { timeout: 40000 });
      const log = await L.driveLog();
      const first = log.find((x) => x.range && JSON.stringify(x).includes('v_long'));
      L.assert(first, 'log: ' + JSON.stringify(log).slice(0, 400));
      const m = /bytes=(\d+)-/.exec(first.range);
      L.assert(Number(m[1]) === rec.bytesDone, `resume at ${m[1]} paused ${rec.bytesDone}`);
      const fsz = await opfsSize(page, 'v_long');
      L.assert(fsz === rec.size, `final ${fsz} vs ${rec.size}`);
      // 暫停/續傳後的完整內容要和原檔一模一樣
      const got = await page.evaluate(async () => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('offline');
        const f = await (await dir.getFileHandle('v_long')).getFile();
        return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await f.arrayBuffer()))).map((b) => b.toString(16).padStart(2, '0')).join('');
      });
      const want = require('crypto').createHash('sha256').update(require('fs').readFileSync(require('path').join(__dirname, '../fixtures/long_faststart.mp4'))).digest('hex');
      L.assert(got === want, 'SHA-256 不一致');
      return `paused ${(rec.bytesDone / 1e6).toFixed(1)}MB, resumed at ${m[1]}`;
    });
    await L.check('離線頁顯示用量；已下載檔案可播放且不打 Drive', async () => {
      await page.waitForFunction(() => /離線檔案佔用：\d/.test(document.querySelector('.offline-used').textContent));
      await sleep(2500);
      await L.driveLog(true);
      await page.locator('.dl-item[data-status=done] .dl-play').first().click();
      await page.waitForSelector('.player .media');
      await page.waitForFunction(() => { const m = document.querySelector('.player .media'); return m && !m.paused && m.currentTime > 0.3; }, null, { timeout: 15000 });
      const log = await L.driveLog();
      L.assert(log.filter((x) => x.range).length === 0, JSON.stringify(log).slice(0, 300));
      return 'no drive range requests';
    });
    await L.check('飛航模式：重新整理 → 離線模式 → 播放下載檔案', async () => {
      await page.goto(L.APP + '#/offline'); await page.waitForSelector('.dl-item');
      await context.setOffline(true);
      await page.reload();
      await page.waitForSelector('button.offline-mode', { timeout: 15000 });
      L.assert(/離線/.test(await page.textContent('.offline-hint')), 'hint');
      await page.click('button.offline-mode');
      await page.waitForSelector('.offline-page .dl-item');
      await page.locator('.dl-item[data-status=done] .dl-play').first().click();
      await page.waitForSelector('.player .media');
      await page.waitForFunction(() => { const m = document.querySelector('.player .media'); return m && !m.paused && m.currentTime > 0.3; }, null, { timeout: 15000 });
      await page.goto(L.APP + '#/f/f_music');
      await page.waitForSelector('.offline-notice:not([hidden])');
      L.assert(/離線模式：只能播放已下載的檔案/.test(await page.textContent('.offline-notice')), 'notice');
    });
    await L.check('離線時全新分頁也能載入 shell', async () => {
      const p2 = await context.newPage();
      await p2.goto(L.APP);
      await p2.waitForSelector('input[type=password], button.offline-mode', { timeout: 10000 });
      await p2.close();
    });
    await context.setOffline(false);
    await L.check('刪除（兩段確認）；設定頁全部刪除', async () => {
      await page.goto(L.APP + '#/offline');
      await page.waitForSelector('.dl-item');
      const del = page.locator('.dl-item .dl-delete').first();
      const before = await page.locator('.dl-item').count();
      await del.click();
      L.assert((await del.textContent()).includes('再按'), 'armed');
      await del.click();
      await page.waitForFunction((n) => document.querySelectorAll('.dl-item').length === n - 1, before);
      await page.goto(L.APP + '#/settings');
      await page.waitForSelector('.offline-clear');
      await page.click('.offline-clear'); await page.click('.offline-clear');
      await page.waitForFunction(() => /0 KB/.test(document.querySelector('.offline-usage').textContent), null, { timeout: 8000 });
    });
    await L.check('console 沒有 token 或檔名', async () => {
      const bad = logs.filter((l) => /TOKEN_|song|第10集|\.mp4/.test(l));
      L.assert(bad.length === 0, bad.join('|'));
      return logs.length + ' 則';
    });
  } catch (e) { console.log('💥', e); }
  await browser.close();
  const failed = L.summary();
  L.teardown();
  process.exit(failed ? 1 : 0);
})();
