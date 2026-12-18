/** 第 4 階段：續播、倍速、快捷鍵、播放清單、70% 預載下一個、字幕、Media Session */
const L = require('./lib.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const M = '.player .media';

async function openFile(page, folder, id) {
  await page.goto(`${L.APP}#/f/${folder}/p/${id}`);
  await page.waitForSelector(M, { timeout: 15000 });
}
async function waitPlaying(page, minTime = 0.3, timeout = 15000) {
  try {
    await page.waitForFunction((t) => { const m = document.querySelector('.player .media'); return m && !m.paused && m.currentTime > t; }, minTime, { timeout });
  } catch (e) {
    // 失敗時印出播放器狀態，方便找原因
    const st = await page.$eval('.player .media', (m) => ({ src: m.getAttribute('src'), rs: m.readyState, ns: m.networkState, paused: m.paused, t: m.currentTime, err: m.error && m.error.code, buf: [...Array(m.buffered.length)].map((_, i) => [m.buffered.start(i).toFixed(1), m.buffered.end(i).toFixed(1)]) })).catch(() => null);
    const ui = await page.textContent('.player').catch(() => '');
    const log = (await L.driveLog()).slice(-5).map((x) => [x.path.split('/').pop(), x.range, x.status, x.aborted]);
    throw new Error(`${e.message.split('\n')[0]} | ${JSON.stringify(st)} | ${ui.slice(0, 200)} | ${JSON.stringify(log)}`);
  }
}
const cur = (page) => page.$eval(M, (m) => m.currentTime);

(async () => {
  try { await L.setup({ build: !process.argv.includes('--no-build') }); } catch (e) { console.log('💥 setup ' + e.message); L.teardown(); process.exit(1); }
  const { browser, page, logs } = await L.newApp();
  try {
    await L.login(page);

    await L.check('續播：關掉再開，從上次位置繼續', async () => {
      await openFile(page, 'f_movies', 'v_long');
      await waitPlaying(page);
      await page.$eval(M, (m) => { m.currentTime = 123; });
      await waitPlaying(page, 123.5);
      await page.$eval(M, (m) => m.pause());
      await sleep(300);
      await page.goto(`${L.APP}#/f/f_movies`);
      await page.waitForSelector('.file-list .row');
      await openFile(page, 'f_movies', 'v_long');
      await waitPlaying(page, 100);
      const t = await cur(page);
      L.assert(t > 120 && t < 130, 't=' + t);
      const note = await page.textContent('.resume-note');
      L.assert(/2:0[34]/.test(note), note);
      return `${t.toFixed(1)} 秒；提示：${note.trim()}`;
    });

    await L.check('「從頭播放」回到 0 並清除紀錄', async () => {
      await page.click('.restart');
      await sleep(500);
      L.assert((await cur(page)) < 3, 't=' + (await cur(page)));
      const saved = await page.evaluate(() => localStorage.getItem('dp.pos.v_long'));
      L.assert(!saved || JSON.parse(saved).t < 6, saved);
    });

    await L.check('倍速 1.5x 套用並記住', async () => {
      await page.selectOption('.rate', '1.5');
      L.assert((await page.$eval(M, (m) => m.playbackRate)) === 1.5, 'rate');
      await openFile(page, 'f_movies', 'v_moov');
      await waitPlaying(page);
      const r = await page.$eval(M, (m) => m.playbackRate);
      L.assert(r === 1.5, 'new file rate ' + r);
      await page.selectOption('.rate', '1');
      return `新檔案 ${r}x`;
    });

    await L.check('快捷鍵：→ +10 秒、← -10 秒、空白暫停/播放、↑↓ 音量', async () => {
      await page.$eval(M, (m) => { m.currentTime = 30; m.volume = 0.5; });
      await sleep(500);
      await page.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
      const t0 = await cur(page);
      await page.keyboard.press('ArrowRight'); await sleep(300);
      const t1 = await cur(page);
      L.assert(t1 - t0 > 9 && t1 - t0 < 11.5, `→ ${t0}→${t1}`);
      await page.keyboard.press('ArrowLeft'); await sleep(300);
      const t2 = await cur(page);
      L.assert(t1 - t2 > 8.5 && t1 - t2 < 11, `← ${t1}→${t2}`);
      await page.keyboard.press('ArrowUp');
      const v = await page.$eval(M, (m) => m.volume);
      L.assert(Math.abs(v - 0.6) < 0.01, 'vol ' + v);
      await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
      const v2 = await page.$eval(M, (m) => m.volume);
      L.assert(Math.abs(v2 - 0.4) < 0.01, 'vol2 ' + v2);
      await page.keyboard.press('Space'); await sleep(200);
      L.assert(await page.$eval(M, (m) => m.paused), '空白應暫停');
      await page.keyboard.press('Space'); await sleep(300);
      L.assert(!(await page.$eval(M, (m) => m.paused)), '空白應播放');
      const scroll = await page.evaluate(() => window.scrollY);
      return `OSD：${await page.textContent('.osd')}，捲動 ${scroll}`;
    });

    await L.check('F 切換全螢幕', async () => {
      await page.keyboard.press('f'); await sleep(500);
      const fs = await page.evaluate(() => !!document.fullscreenElement);
      await page.keyboard.press('f'); await sleep(500);
      const fs2 = await page.evaluate(() => !!document.fullscreenElement);
      L.assert(fs && !fs2, `${fs} ${fs2}`);
    });

    await L.check('在輸入框打字時快捷鍵不作用', async () => {
      await page.evaluate(() => { const i = document.createElement('input'); i.id = 'tmp-in'; document.body.append(i); i.focus(); });
      const t0 = await cur(page);
      await page.keyboard.press('ArrowRight'); await sleep(200);
      L.assert(Math.abs((await cur(page)) - t0) < 2, 'should not seek');
      await page.evaluate(() => document.getElementById('tmp-in').remove());
    });

    await L.check('播放 70% 時預載下一個檔案', async () => {
      // 「很多檔案」最多只預載前 20 個，所以 片段 22 不會被資料夾預載抓到
      await openFile(page, 'f_many', 'm_21');
      await waitPlaying(page);
      await sleep(1000);
      await L.driveLog(true);
      await page.$eval(M, (m) => { m.currentTime = m.duration * 0.75; });
      await sleep(6000);
      const log = await L.driveLog();
      const next = log.filter((e) => e.path.endsWith('/m_22'));
      L.assert(next.length > 0, '沒有預載下一個：' + JSON.stringify(log.map((e) => e.path + ' ' + e.range)));
      return '片段 22：' + next.map((e) => e.range).join(', ');
    });

    await L.check('播完連續自動播下一個（沿用同一個媒體元素）', async () => {
      await page.$eval(M, (m) => { m.__sameEl = true; m.currentTime = m.duration - 0.5; });
      await page.waitForFunction(() => location.hash.endsWith('/p/m_22'), null, { timeout: 10000 });
      await waitPlaying(page);
      L.assert(await page.$eval(M, (m) => m.__sameEl === true), '同類型換檔應沿用同一個媒體元素');
      L.assert(await page.$('.file-list .row.active'), '列表應標示正在播放');
      // 連續再播完一首，確認可以一路接連播下去
      await page.$eval(M, (m) => { m.currentTime = m.duration - 0.5; });
      await page.waitForFunction(() => location.hash.endsWith('/p/m_23'), null, { timeout: 10000 });
      await waitPlaying(page);
      L.assert(await page.$eval(M, (m) => m.__sameEl === true), '連續自動播下一個應維持同一個媒體元素');
      return page.url().split('#')[1];
    });

    await L.check('上一個 / 下一個按鈕', async () => {
      await page.click('.prev');
      await page.waitForFunction(() => location.hash.endsWith('/p/m_22'));
      await page.click('.next');
      await page.waitForFunction(() => location.hash.endsWith('/p/m_23'));
    });

    await L.check('關閉「自動播下一個」後播完不跳', async () => {
      await openFile(page, 'f_movies', 'v_webm');
      await waitPlaying(page);
      await page.uncheck('.autonext');
      await page.$eval(M, (m) => { m.currentTime = m.duration - 0.5; });
      await sleep(2500);
      L.assert(page.url().endsWith('/p/v_webm'), page.url());
      await page.check('.autonext');
    });

    await L.check('UTF-8 SRT 字幕自動載入（同檔名）', async () => {
      await page.goto(`${L.APP}#/f/f_movies`);
      await page.waitForSelector('.file-list .row');
      await openFile(page, 'f_movies', 'v_webm');
      await waitPlaying(page);
      await page.waitForFunction(() => { const t = document.querySelector('.player video').textTracks[0]; return t && t.cues && t.cues.length === 2; }, null, { timeout: 10000 });
      const text = await page.$eval('.player video', (v) => v.textTracks[0].cues[0].text);
      L.assert(text === '第一行字幕', text);
      return text;
    });

    await L.check('Big5 SRT 字幕（含語言後綴 .zh-TW）正確解碼', async () => {
      await openFile(page, 'f_movies', 'v_mkv');
      await waitPlaying(page);
      await page.waitForFunction(() => { const t = document.querySelector('.player video').textTracks[0]; return t && t.cues && t.cues.length === 2; }, null, { timeout: 10000 });
      const text = await page.$eval('.player video', (v) => v.textTracks[0].cues[0].text);
      L.assert(text === '繁體中文字幕測試', text);
      return text;
    });

    await L.check('字幕開關', async () => {
      await page.click('.subs-toggle');
      const m1 = await page.$eval('.player video', (v) => v.textTracks[0].mode);
      await page.click('.subs-toggle');
      const m2 = await page.$eval('.player video', (v) => v.textTracks[0].mode);
      L.assert(m1 !== m2 && m2 === 'showing', `${m1} → ${m2}`);
    });

    await L.check('Media Session：標題、播放狀態、位置', async () => {
      await openFile(page, 'f_music', 'a_mp3');
      await waitPlaying(page);
      await sleep(500);
      const ms = await page.evaluate(() => ({ title: navigator.mediaSession.metadata?.title, album: navigator.mediaSession.metadata?.album, state: navigator.mediaSession.playbackState }));
      L.assert(ms.title === '01 song.mp3' && ms.state === 'playing', JSON.stringify(ms));
      await page.$eval(M, (m) => m.pause());
      await sleep(200);
      const st = await page.evaluate(() => navigator.mediaSession.playbackState);
      L.assert(st === 'paused', st);
      return JSON.stringify(ms);
    });

    await L.check('影片有子母畫面按鈕', async () => {
      await openFile(page, 'f_movies', 'v_webm');
      L.assert(await page.$('.pip'), 'no pip');
    });

    await L.check('點列表中間的項目，播放器直接出現在該項目下方（不用捲回頂端）', async () => {
      await page.setViewportSize({ width: 400, height: 700 }); // 手機大小
      await page.goto(`${L.APP}#/f/f_many`);
      await page.waitForSelector('.file-list .row .name >> text=片段 18.mp4');
      const row = page.locator('.row-wrap', { has: page.locator('.name', { hasText: /^片段 18\.mp4$/ }) });
      await row.scrollIntoViewIfNeeded();
      await row.locator('a.row').click();
      await page.waitForSelector('.player .media');
      await waitPlaying(page);
      const pos = await page.evaluate(() => {
        const slot = document.querySelector('.player-slot');
        const prev = slot.previousElementSibling;
        const r = slot.getBoundingClientRect();
        return { prevName: prev && prev.querySelector('.name')?.textContent, top: r.top, vh: innerHeight, scrollY };
      });
      L.assert(pos.prevName === '片段 18.mp4', '播放器上一個元素應是被點的那列：' + pos.prevName);
      L.assert(pos.top >= 0 && pos.top < pos.vh, '播放器應在畫面內：' + JSON.stringify(pos));
      // 捲動列表不會中斷播放；換下一個時播放器跟著移到下一列
      await page.mouse.wheel(0, 600); await page.waitForTimeout(800);
      L.assert(!(await page.$eval('.player .media', (m) => m.paused)), '捲動後不應暫停');
      await page.click('.next');
      await page.waitForFunction(() => document.querySelector('.player-slot')?.previousElementSibling?.querySelector('.name')?.textContent === '片段 19.mp4', null, { timeout: 10000 });
      await waitPlaying(page);
      await page.setViewportSize({ width: 1280, height: 720 });
      return `播放器頂端在畫面 ${Math.round(pos.top)}px 處（捲動位置 ${Math.round(pos.scrollY)}）`;
    });

    await L.check('console 沒有 token 或檔名', async () => {
      const bad = logs.filter((l) => /TOKEN_|第10集|song\.|字幕/.test(l));
      L.assert(bad.length === 0, bad.join('\n'));
      return `${logs.length} 則`;
    });
  } catch (e) {
    console.log('💥 ' + e.stack);
  } finally {
    await browser.close();
    L.teardown();
    process.exit(L.summary() ? 1 : 0);
  }
})();
