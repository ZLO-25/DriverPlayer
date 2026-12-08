/** 第 3 階段：預載、快取、LRU、起播門檻、緩衝資訊、卡頓原因 */
const L = require('./lib.cjs');
const path = require('node:path');
const MiB = 1048576;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function app(connType) {
  const a = await L.newApp();
  await a.context.addInitScript((t) => {
    if (t) Object.defineProperty(navigator, 'connection', { value: { type: t, saveData: false }, configurable: true });
    window.__preloadMsgs = [];
    navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.type === 'preload-status') window.__preloadMsgs.push(e.data); });
  }, connType);
  return a;
}
const rangeStart = (r) => Number(/bytes=(\d+)-/.exec(r || '')?.[1]);

(async () => {
  try { await L.setup({ build: !process.argv.includes('--no-build') }); } catch (e) { console.log('setup ' + e.message); L.teardown(); process.exit(1); }
  try {
    // ---- Wi-Fi 預載 ----
    {
      const { browser, page, logs } = await app('wifi');
      await L.login(page);
      await L.driveLog(true);
      await L.driveControl('throttle=3000000');
      await page.goto(L.APP + '#/f/f_many');
      await page.waitForSelector('.file-list .row .name >> text=片段 1.mp4');
      await page.waitForFunction(() => { const m = window.__preloadMsgs; const l = m[m.length - 1]; return l && l.queued === 0 && l.active === 0 && l.done > 0; }, null, { timeout: 40000 });
      await L.check('Wi-Fi 預載 20 個檔案，頭 4MiB + 尾', async () => {
        const log = (await L.driveLog()).filter((e) => /\/m_\d+$/.test(e.path));
        const ids = new Set(log.map((e) => e.path.split('/').pop()));
        const heads = log.filter((e) => rangeStart(e.range) === 0);
        L.assert(ids.size === 20, 'files ' + ids.size);
        L.assert(heads.every((e) => e.range === 'bytes=0-4194303'), heads.map((h) => h.range).join());
        L.assert(log.length === 40, 'requests ' + log.length);
        return `${ids.size} files, ${log.length} requests`;
      });
      await L.check('最多 3 個同時預載', async () => {
        const mx = await page.evaluate(() => Math.max(...window.__preloadMsgs.map((m) => m.active)));
        L.assert(mx >= 1 && mx <= 3, 'max active ' + mx);
        return 'max active ' + mx;
      });
      await L.check('設定頁顯示用量/網路', async () => {
        await page.goto(L.APP + '#/settings');
        await page.waitForSelector('.cache-usage');
        await page.waitForFunction(() => /已用/.test(document.querySelector('.cache-usage').textContent), null, { timeout: 8000 });
        const t = await page.textContent('.cache-usage');
        const net = await page.textContent('.network-mode');
        L.assert(/20 個檔案/.test(t), t);
        L.assert(/Wi-Fi/.test(net), net);
        return t + ' | ' + net;
      });
      await L.driveControl('throttle=0');
      await L.check('已預載的檔案：開啟時只補缺的區塊，並很快開始播', async () => {
        await L.driveLog(true);
        const t0 = Date.now();
        await page.goto(L.APP + '#/f/f_many/p/m_1');
        await page.waitForSelector('.player .media');
        await page.waitForFunction(() => { const m = document.querySelector('.player .media'); return m && !m.paused && m.currentTime > 0.3; }, null, { timeout: 15000 });
        const ms = Date.now() - t0;
        const log = (await L.driveLog()).filter((e) => e.path.endsWith('/m_1'));
        L.assert(log.every((e) => rangeStart(e.range) >= 4 * MiB), JSON.stringify(log.slice(0, 3)));
        return `${ms} ms, drive reqs ${log.length} ${log[0] ? log[0].range : ''}`;
      });
      await L.check('緩衝條、統計列存在', async () => {
        await sleep(1500);
        const s = await page.textContent('.player .stats');
        L.assert(/網速.*前方已緩衝.*卡頓 \d+ 次.*掉格/.test(s), s);
        const segs = await page.locator('.buffer-bar .buffered-seg').count();
        L.assert(segs >= 1, 'segs ' + segs);
        return s;
      });
      await L.check('完全快取後再開同一檔：不再請求 Drive', async () => {
        // 整個讀完（page fetch）
        await page.goto(L.APP + '#/f/f_many');
        await page.waitForSelector('.file-list .row');
        await page.evaluate(async () => { const r = await fetch('/DriverPlayer/stream/m_2'); await r.arrayBuffer(); });
        await sleep(500);
        await L.driveLog(true);
        const n = await page.evaluate(async () => { const r = await fetch('/DriverPlayer/stream/m_2', { headers: { Range: 'bytes=5000000-6000000' } }); return [r.status, (await r.arrayBuffer()).byteLength, r.headers.get('Content-Range')]; });
        const log = (await L.driveLog()).filter((e) => e.path.endsWith('/m_2'));
        L.assert(log.length === 0, 'drive reqs ' + log.length);
        L.assert(n[0] === 206 && n[1] === 1000001, JSON.stringify(n));
        return JSON.stringify(n);
      });
      await L.check('位元組內容與原檔一致（跨快取/網路邊界）', async () => {
        const fs = require('fs');
        const buf = fs.readFileSync(path.join(__dirname, '../fixtures/moov_at_end.mp4'));
        const crypto = require('crypto');
        // m_3 只有頭尾快取；讀 3MB~9MB 跨邊界
        const got = await page.evaluate(async () => { const r = await fetch('/DriverPlayer/stream/m_3', { headers: { Range: 'bytes=3000000-9000000' } }); const b = new Uint8Array(await r.arrayBuffer()); let s = 0; for (const x of b) s = (s * 31 + x) >>> 0; return [b.length, s]; });
        let s = 0; for (const x of buf.subarray(3000000, 9000001)) s = (s * 31 + x) >>> 0;
        L.assert(got[0] === 6000001 && got[1] === s, JSON.stringify(got) + ' vs ' + s);
        return 'ok';
      });
      await L.check('鎖定後 /stream/ 回 401（即使已快取）', async () => {
        await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; r.active.postMessage({ type: 'session', unlocked: false }); });
        await sleep(300);
        const st = await page.evaluate(async () => (await fetch('/DriverPlayer/stream/m_2', { headers: { Range: 'bytes=0-10' } })).status);
        L.assert(st === 401, 'status ' + st);
        await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; r.active.postMessage({ type: 'session', unlocked: true }); });
        await sleep(300);
        const st2 = await page.evaluate(async () => (await fetch('/DriverPlayer/stream/m_2', { headers: { Range: 'bytes=0-10' } })).status);
        L.assert(st2 === 206, 'status2 ' + st2);
      });
      await L.check('設定快取上限 0.25GB + LRU 淘汰', async () => {
        await page.goto(L.APP + '#/settings');
        await page.waitForSelector('#cache-limit');
        await page.fill('#cache-limit', '0.25');
        await page.click('.save-limit');
        await page.waitForFunction(() => /已儲存/.test(document.querySelector('.message').textContent), null, { timeout: 8000 });
        await page.goto(L.APP + '#/f/f_many');
        await page.waitForSelector('.file-list .row');
        for (let i = 4; i <= 24; i++) await page.evaluate(async (i) => { const r = await fetch('/DriverPlayer/stream/m_' + i); await r.arrayBuffer(); }, i);
        await sleep(1500);
        await page.goto(L.APP + '#/settings');
        await page.waitForFunction(() => /已用/.test(document.querySelector('.cache-usage').textContent), null, { timeout: 8000 });
        const t = await page.textContent('.cache-usage');
        const m = /已用 ([\d.]+) (GB|MB)/.exec(t);
        const mb = m[2] === 'GB' ? Number(m[1]) * 1024 : Number(m[1]);
        L.assert(mb <= 256, t);
        L.assert(mb > 150, t);
        // 最早讀的 m_4 應被淘汰，最新的 m_24 還在
        await L.driveLog(true);
        await page.goto(L.APP + '#/f/f_many');
        await page.waitForSelector('.file-list .row');
        await page.evaluate(async () => { const r = await fetch('/DriverPlayer/stream/m_24', { headers: { Range: 'bytes=8000000-9000000' } }); await r.arrayBuffer(); });
        const hit24 = (await L.driveLog()).filter((e) => e.path.endsWith('/m_24')).length;
        await page.evaluate(async () => { const r = await fetch('/DriverPlayer/stream/m_4', { headers: { Range: 'bytes=8000000-9000000' } }); await r.arrayBuffer(); });
        const miss4 = (await L.driveLog()).filter((e) => e.path.endsWith('/m_4')).length;
        L.assert(hit24 === 0 && miss4 > 0, `m24 drive reqs ${hit24}, m4 drive reqs ${miss4}`);
        return t;
      });
      await L.check('清除快取需點兩次', async () => {
        await page.goto(L.APP + '#/settings');
        await page.waitForSelector('.clear-cache');
        await page.click('.clear-cache');
        L.assert(/再按一次/.test(await page.textContent('.clear-cache')), 'no arm');
        await page.click('.clear-cache');
        await page.waitForFunction(() => /已用 0 KB/.test(document.querySelector('.cache-usage').textContent), null, { timeout: 8000 });
        return await page.textContent('.cache-usage');
      });
      await L.check('console 乾淨', async () => { const bad = logs.filter((l) => !/401 \(locked\)/.test(l)); // 上一項故意觸發的鎖定 401 不算
        L.assert(bad.length === 0, bad.join(' | ')); });
      await browser.close();
    }
    // ---- 行動網路 ----
    {
      const { browser, page } = await app('cellular');
      await L.login(page);
      await L.driveLog(true);
      await page.goto(L.APP + '#/f/f_many');
      await page.waitForSelector('.file-list .row .name >> text=片段 1.mp4');
      await page.waitForFunction(() => { const m = window.__preloadMsgs; const l = m[m.length - 1]; return l && l.queued === 0 && l.active === 0 && l.done > 0; }, null, { timeout: 30000 });
      await L.check('行動網路預載 5 個檔案，頭 2MiB', async () => {
        const log = (await L.driveLog()).filter((e) => /\/m_\d+$/.test(e.path));
        const ids = new Set(log.map((e) => e.path.split('/').pop()));
        const heads = log.filter((e) => rangeStart(e.range) === 0);
        L.assert(ids.size === 5 && heads.every((e) => e.range === 'bytes=0-2097151'), ids.size + ' ' + heads.map((h) => h.range).join());
      });
      // 播放時預載讓路
      await L.driveControl('throttle=1500000');
      await L.check('一點播放，進行中的預載就中止讓路', async () => {
        await L.driveLog(true);
        await page.goto(L.APP + '#/f/f_movies');
        await page.waitForSelector('.file-list .row .name >> text=第10集.mp4');
        await page.waitForFunction(() => { const l = window.__preloadMsgs.at(-1); return l && l.active > 0; }, null, { timeout: 10000 });
        await page.click('text=HEVC 測試.mp4').catch(() => {});
        await page.goto(L.APP + '#/f/f_movies/p/v_long');
        await page.waitForSelector('.player .media');
        await sleep(2500);
        const log = await L.driveLog();
        const playReq = log.find((e) => e.path.endsWith('/v_long') && rangeStart(e.range) === 0 && e.range !== 'bytes=0-2097151');
        const preloads = log.filter((e) => e.range === 'bytes=0-2097151' && e.t < (playReq ? playReq.t : Infinity));
        L.assert(playReq, '沒有播放請求');
        L.assert(preloads.some((e) => e.aborted), '預載沒有被中止：' + JSON.stringify(preloads.map((e) => [e.path, e.aborted, e.bytes])));
        return `預載中止 ${preloads.filter((e) => e.aborted).length} 個`;
      });
      await L.driveControl('throttle=0');

      await L.check('起播門檻：影片前方緩衝 ≥ 6 秒才開始播', async () => {
        await L.driveControl('throttle=300000'); // 300 KB/s，影片位元率約 130 KB/s
        await page.goto(L.APP + '#/f/f_many');
        await page.waitForSelector('.file-list .row');
        await page.goto(L.APP + '#/f/f_many/p/m_25');
        await page.waitForSelector('.player .media');
        const ahead = await page.$eval('.player .media', (m) => new Promise((res) => {
          m.addEventListener('playing', () => {
            let a = 0; for (let i = 0; i < m.buffered.length; i++) if (m.buffered.start(i) <= m.currentTime + 0.1) a = Math.max(a, m.buffered.end(i) - m.currentTime);
            res(a);
          }, { once: true });
        }));
        L.assert(ahead >= 5.5, `開始播放時前方只有 ${ahead.toFixed(1)} 秒`);
        return `開始播放時前方已緩衝 ${ahead.toFixed(1)} 秒`;
      });

      await L.check('網路太慢時顯示「卡頓原因：網路」', async () => {
        await L.driveControl('throttle=60000'); // 60 KB/s，低於影片位元率
        await page.$eval('.player .media', (m) => { m.currentTime = 90; });
        await page.waitForFunction(() => /網路/.test(document.querySelector('.stall-reason')?.textContent || ''), null, { timeout: 20000 });
        const t = await page.textContent('.stall-reason');
        await L.driveControl('throttle=0');
        return t;
      });
      await browser.close();
    }
    // ---- 判斷不出網路類型 ----
    {
      const { browser, page } = await app(null);
      await page.addInitScript(() => { try { Object.defineProperty(navigator, 'connection', { value: undefined, configurable: true }); } catch {} });
      await L.login(page);
      await L.driveLog(true);
      await page.goto(L.APP + '#/f/f_many');
      await page.waitForFunction(() => { const l = window.__preloadMsgs.at(-1); return l && l.queued === 0 && l.active === 0 && l.done > 0; }, null, { timeout: 30000 });
      await L.check('判斷不出網路類型時依設定當成 Wi-Fi（20 個檔案）', async () => {
        const ids = new Set((await L.driveLog()).filter((e) => /\/m_\d+$/.test(e.path)).map((e) => e.path));
        L.assert(ids.size === 20, 'files ' + ids.size);
      });
      await browser.close();
    }
  } catch (e) { console.log('ERR', e); }
  const f = L.summary();
  L.teardown();
  process.exit(f ? 1 : 0);
})();
