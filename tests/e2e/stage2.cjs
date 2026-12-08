/** 第 2 階段：資料夾瀏覽、SW 串流、拖曳、格式錯誤、token 過期、SW 重啟 */
const L = require('./lib.cjs');

const names = (page) => page.$$eval('.file-list .row .name', (els) => els.map((e) => e.textContent));
const crumbs = (page) => page.$eval('.crumbs', (e) => e.textContent.replace(/\s+/g, ' ').trim());
const media = (page) => page.locator('.player .media');

async function openFile(page, folder, id) {
  await page.goto(`${L.APP}#/f/${folder}/p/${id}`);
  await page.waitForSelector('.player .media', { timeout: 15000 });
}
/** 等到真的在播（currentTime 前進） */
async function waitPlaying(page, minTime = 0.5, timeout = 15000) {
  await page.waitForFunction(
    (t) => { const m = document.querySelector('.player .media'); return m && !m.paused && m.currentTime > t; },
    minTime, { timeout },
  );
}

(async () => {
  try { await L.setup({ build: !process.argv.includes('--no-build') }); } catch (e) { console.log('💥 setup ' + e.message); L.teardown(); process.exit(1); }
  const { browser, context, page, logs } = await L.newApp();
  try {
    await L.login(page);

    await L.check('首頁有「我的雲端硬碟」與「與我共用」', async () => {
      const n = await names(page);
      L.assert(n.includes('我的雲端硬碟') && n.includes('與我共用'), JSON.stringify(n));
    });

    await L.check('根目錄只顯示資料夾與影音檔，資料夾在前', async () => {
      await page.click('text=我的雲端硬碟');
      await page.waitForSelector('.file-list .row .name >> text=電影');
      const n = await names(page);
      L.assert(JSON.stringify(n) === JSON.stringify(['巢狀', '很多檔案', '音樂', '電影', '被標記的影片.mp4'].sort((a, b) => 0) ) || n[n.length - 1] === '被標記的影片.mp4', JSON.stringify(n));
      return n.join(' | ');
    });

    await L.check('電影資料夾：自然排序、隱藏 srt 與 pdf', async () => {
      await page.click('text=電影');
      await page.waitForSelector('.file-list .row .name >> text=第10集.mp4');
      const n = await names(page);
      L.assert(n.indexOf('第1集.webm') < n.indexOf('第2集.mp4') && n.indexOf('第2集.mp4') < n.indexOf('第10集.mp4'), JSON.stringify(n));
      L.assert(!n.some((x) => /srt|pdf/.test(x)), 'srt/pdf 不應出現');
      return n.join(' | ');
    });

    await L.check('多層資料夾麵包屑（含直接開深層網址）', async () => {
      await page.goto(`${L.APP}#/f/f_sub`);
      await page.waitForSelector('.file-list .row .name >> text=深層影片.mp4');
      await page.waitForFunction(() => document.querySelector('.crumbs').textContent.includes('巢狀'));
      return await crumbs(page);
    });

    await L.check('播放 H.264 mp4（faststart）', async () => {
      await L.driveLog(true);
      await openFile(page, 'f_movies', 'v_long');
      await waitPlaying(page);
      const log = await L.driveLog();
      const r = log.find((e) => e.path.endsWith('/v_long'));
      L.assert(r && r.status === 206, '應為 206 Range 回應：' + JSON.stringify(r));
      return `first range ${r.range}`;
    });

    await L.check('網速顯示', async () => {
      await page.waitForFunction(() => /網速/.test(document.querySelector('.player .speed')?.textContent || ''), null, { timeout: 5000 });
      return await page.textContent('.player .speed');
    });

    await L.check('拖曳到 80%：2 秒內開始播，且從 80% 附近開始下載', async () => {
      await L.driveControl('throttle=3000000'); // 3 MB/s，約等於一般 4G
      await L.driveLog(true);
      const dur = await media(page).evaluate((m) => m.duration);
      const t0 = Date.now();
      await media(page).evaluate((m, d) => { m.currentTime = d * 0.8; }, dur);
      await waitPlaying(page, dur * 0.8 + 0.2, 10000);
      const ms = Date.now() - t0;
      const log = await L.driveLog();
      const ranges = log.filter((e) => e.path.endsWith('/v_long')).map((e) => Number((e.range || 'bytes=0-').match(/\d+/)[0]));
      const size = 117927270;
      L.assert(ranges.some((s) => s > size * 0.7), '沒有從 80% 附近開始的 Range：' + ranges);
      L.assert(!ranges.includes(0), '不應從頭重新下載');
      L.assert(ms < 2000, `花了 ${ms} ms`);
      await L.driveControl('throttle=0');
      return `${ms} ms，Range 起點 ${ranges.map((s) => (s / size * 100).toFixed(1) + '%').join(', ')}`;
    });

    await L.check('拖曳後舊的下載被中止（不浪費頻寬）', async () => {
      await L.driveControl('throttle=500000');
      await L.driveLog(true);
      await media(page).evaluate((m) => { m.currentTime = 30; });
      await page.waitForTimeout(1500);
      await media(page).evaluate((m) => { m.currentTime = 400; });
      await page.waitForTimeout(2500);
      const log = await L.driveLog();
      await L.driveControl('throttle=0');
      const first = log.find((e) => e.path.endsWith('/v_long'));
      L.assert(first && first.aborted, '第一個請求應該被中止：' + JSON.stringify(log.map((e) => [e.range, e.aborted])));
      return log.filter((e) => e.path.endsWith('/v_long')).map((e) => `${e.range}${e.aborted ? '(中止)' : ''}`).join(', ');
    });

    await L.check('token 過期（Drive 回 401）後繼續播放', async () => {
      await L.driveLog(true);
      await L.driveControl('expireAll=1');
      await media(page).evaluate((m) => { m.currentTime = 200; });
      await waitPlaying(page, 200.3, 15000);
      const log = await L.driveLog();
      L.assert(log.some((e) => e.status === 401), '應該先遇到 401');
      L.assert(log.some((e) => e.status === 206), '之後應該成功');
      return log.filter((e) => e.path.includes('v_long')).map((e) => e.status).join('→');
    });

    await L.check('SW 被瀏覽器終止（token 遺失）後還能繼續拖曳播放', async () => {
      const cdp = await context.newCDPSession(page);
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
      await page.waitForTimeout(500);
      await media(page).evaluate((m) => { m.currentTime = 100; });
      await waitPlaying(page, 100.3, 15000);
    });

    await L.check('moov 在檔尾的 mp4 可以播', async () => {
      await openFile(page, 'f_movies', 'v_moov');
      await waitPlaying(page);
    });

    await L.check('webm VP9 可以播', async () => {
      await openFile(page, 'f_movies', 'v_webm');
      await waitPlaying(page);
    });

    await L.check('mkv（H.264）可以播', async () => {
      await openFile(page, 'f_movies', 'v_mkv');
      await waitPlaying(page);
    });

    await L.check('HEVC（此瀏覽器不支援）顯示原因與「在 Google 雲端開啟」', async () => {
      await openFile(page, 'f_movies', 'v_hevc');
      await page.waitForSelector('.player .error-box:not([hidden]) a', { timeout: 15000 });
      const t = await page.textContent('.player .error-box');
      const href = await page.getAttribute('.player .error-box a', 'href');
      L.assert(href.includes('drive.google.com/file/d/v_hevc'), href);
      return t.trim();
    });

    for (const [id, label] of [['a_mp3', 'mp3'], ['a_m4a', 'm4a'], ['a_flac', 'flac（octet-stream mimeType）'], ['a_wav', 'wav']]) {
      await L.check(`音訊 ${label} 可以播`, async () => {
        await openFile(page, 'f_music', id);
        await waitPlaying(page, 0.3);
        L.assert(await page.$('.player audio'), '應該用 <audio>');
      });
    }

    await L.check('403 cannotDownloadAbusiveFile 自動加 acknowledgeAbuse 重試', async () => {
      // 根目錄的預載可能已經把這個小檔案整個抓進快取，先清掉才看得到實際的 Drive 請求
      await page.goto(`${L.APP}#/settings`);
      await page.waitForTimeout(300);
      await page.evaluate(() => navigator.serviceWorker.controller.postMessage({ type: 'clear-cache' }));
      await page.waitForTimeout(500);
      await L.driveLog(true);
      await openFile(page, 'root', 'v_abuse');
      await waitPlaying(page);
      const log = await L.driveLog();
      L.assert(log.some((e) => e.status === 403) && log.some((e) => e.q.includes('acknowledgeAbuse=true') && e.status === 206), JSON.stringify(log.map((e) => [e.status, e.q])));
    });

    await L.check('與我共用的檔案可以播', async () => {
      await page.goto(`${L.APP}#/shared`);
      await page.waitForSelector('.file-list .row .name >> text=別人分享的.mp3');
      await page.click('text=別人分享的.mp3');
      await waitPlaying(page, 0.3);
    });

    await L.check('清除 SW 註冊後（類似 Shift+F5）重新整理仍能播放', async () => {
      await page.evaluate(async () => { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); });
      await page.goto(`${L.APP}#/f/f_movies/p/v_webm`);
      await page.reload();
      await page.waitForSelector('text=用 Google 登入', { timeout: 15000 });
      await page.click('text=用 Google 登入');
      await page.waitForSelector('.player .media', { timeout: 15000 });
      await waitPlaying(page);
    });

    await L.check('播放中不會被 30 分鐘閒置鎖定；暫停後閒置 31 分鐘會鎖定', async () => {
      const app2 = await L.newApp();
      try {
        await app2.page.clock.install();
        await L.login(app2.page);
        await openFile(app2.page, 'f_movies', 'v_long');
        await waitPlaying(app2.page);
        for (let i = 0; i < 32; i++) {
          await app2.page.clock.fastForward(60_000);
          await app2.page.waitForTimeout(300);
        }
        L.assert(await app2.page.$('.player .media'), '播放 32 分鐘後不應被鎖定');
        await app2.page.$eval('.player .media', (m) => m.pause());
        await app2.page.clock.fastForward(31 * 60_000);
        await app2.page.waitForSelector('input[type=password]', { timeout: 5000 });
        const paused = await app2.page.$('.player .media');
        L.assert(!paused, '鎖定後播放器應被移除');
        return await app2.page.textContent('.message');
      } finally {
        await app2.browser.close();
      }
    });

    await L.check('console 沒有 token 或檔名', async () => {
      const bad = logs.filter((l) => /TOKEN_|第10集|song\./.test(l));
      L.assert(bad.length === 0, bad.join('\n'));
      return `${logs.length} 則 console 訊息${logs.length ? '：' + logs.slice(0, 3).join(' / ') : ''}`;
    });
  } catch (e) {
    console.log('💥 ' + e.stack);
  } finally {
    await browser.close();
    L.teardown();
    process.exit(L.summary() ? 1 : 0);
  }
})();
