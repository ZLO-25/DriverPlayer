/**
 * 模擬 Google Drive API v3 的本機伺服器（只給自動化測試用，不會部署）。
 *
 * 支援：files.list（依 parents / sharedWithMe）、files.get（metadata 與 alt=media + Range）、
 *       about、401（token 過期模擬）、403 cannotDownloadAbusiveFile、限速。
 * 控制端點：
 *   GET /__control?throttle=<bytes/s>   限速（0 = 不限）
 *   GET /__control?expireAll=1          讓目前所有 token 失效（下一次請求回 401）
 *   GET /__log  / GET /__log?clear=1    取得 / 清除請求紀錄（含 Range）
 *
 * 用法：node tests/mock-drive/server.mjs <影音檔資料夾> [port]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';

const FIX = path.resolve(process.argv[2] ?? 'tests/fixtures');
const PORT = Number(process.argv[3] ?? 4300);

const FOLDER = 'application/vnd.google-apps.folder';
// id, name, mimeType, parent, fixture 檔名
const TREE = [
  ['f_movies', '電影', FOLDER, 'root'],
  ['f_music', '音樂', FOLDER, 'root'],
  ['f_nested', '巢狀', FOLDER, 'root'],
  ['f_sub', '子資料夾', FOLDER, 'f_nested'],
  ['f_many', '很多檔案', FOLDER, 'root'],
  ['v_long', '第10集.mp4', 'video/mp4', 'f_movies', 'long_faststart.mp4'],
  ['v_moov', '第2集.mp4', 'video/mp4', 'f_movies', 'moov_at_end.mp4'],
  ['v_webm', '第1集.webm', 'video/webm', 'f_movies', 'clip.webm'],
  ['s_webm', '第1集.srt', 'application/x-subrip', 'f_movies', 'sub.srt'],
  ['v_hevc', 'HEVC 測試.mp4', 'video/mp4', 'f_movies', 'hevc.mp4'],
  ['s_mkv', 'clip.zh-TW.srt', 'application/x-subrip', 'f_movies', 'sub_big5.srt'],
  ['v_mkv', 'clip.mkv', 'application/octet-stream', 'f_movies', 'clip_h264.mkv'],
  ['x_doc', '說明.pdf', 'application/pdf', 'f_movies', 'song.wav'],
  ['a_mp3', '01 song.mp3', 'audio/mpeg', 'f_music', 'song.mp3'],
  ['a_m4a', '02 song.m4a', 'audio/mp4', 'f_music', 'song.m4a'],
  ['a_flac', '03 song.flac', 'application/octet-stream', 'f_music', 'song.flac'],
  ['a_wav', '04 song.wav', 'audio/wav', 'f_music', 'song.wav'],
  ['v_nested', '深層影片.mp4', 'video/mp4', 'f_sub', 'moov_at_end.mp4'],
  ['v_abuse', '被標記的影片.mp4', 'video/mp4', 'root', 'clip_h264.mkv'],
  ['shared1', '別人分享的.mp3', 'audio/mpeg', null, 'song.mp3'],
];
// 「很多檔案」資料夾：25 個影片，用來測預載數量上限
for (let i = 1; i <= 25; i++) TREE.push([`m_${i}`, `片段 ${i}.mp4`, 'video/mp4', 'f_many', 'moov_at_end.mp4']);

const files = new Map();
// 真實 Drive 的 parents 裡是根目錄的真正 id，不是 'root' 這個別名
const ROOT_ID = '0AROOTREALID';
for (const [id, name, mimeType, parent, fixture] of TREE) {
  const p = parent === 'root' ? ROOT_ID : parent;
  const f = { id, name, mimeType, parents: p ? [p] : undefined, fixture };
  if (fixture) f.size = String(fs.statSync(path.join(FIX, fixture)).size);
  files.set(id, f);
}

let throttle = 0;
const expired = new Set();
const seenTokens = new Set();
let log = [];

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Type');
}
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function meta(f) {
  const { fixture, ...rest } = f;
  return rest;
}

http
  .createServer((req, res) => {
    cors(res);
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/__control') {
      if (url.searchParams.has('throttle')) throttle = Number(url.searchParams.get('throttle'));
      if (url.searchParams.has('expireAll')) for (const t of seenTokens) expired.add(t);
      return json(res, 200, { throttle });
    }
    if (url.pathname === '/__log') {
      const out = log;
      if (url.searchParams.has('clear')) log = [];
      return json(res, 200, out);
    }

    const auth = req.headers.authorization ?? '';
    const token = auth.replace(/^Bearer /, '');
    const entry = { t: Date.now(), path: url.pathname, q: url.search, range: req.headers.range ?? null, status: 0 };
    log.push(entry);
    if (!token.startsWith('TOKEN_') || expired.has(token)) {
      entry.status = 401;
      return json(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });
    }
    seenTokens.add(token);

    if (url.pathname === '/drive/v3/about') {
      entry.status = 200;
      return json(res, 200, { user: { emailAddress: 'me@example.com' } });
    }
    if (url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') ?? '';
      let list;
      const m = q.match(/'([^']+)' in parents/);
      if (m) {
        const pid = m[1] === 'root' ? ROOT_ID : m[1];
        list = [...files.values()].filter((f) => f.parents?.includes(pid));
      }
      else if (q.includes('sharedWithMe')) list = [...files.values()].filter((f) => !f.parents);
      else list = [];
      entry.status = 200;
      return json(res, 200, { files: list.map(meta) });
    }
    const fm = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fm) {
      const f = files.get(fm[1]) ?? (fm[1] === 'root' || fm[1] === ROOT_ID ? { id: ROOT_ID, name: '我的雲端硬碟', mimeType: FOLDER } : null);
      if (!f) {
        entry.status = 404;
        return json(res, 404, { error: { code: 404, message: 'File not found' } });
      }
      if (url.searchParams.get('alt') !== 'media') {
        entry.status = 200;
        return json(res, 200, meta(f));
      }
      if (f.id === 'v_abuse' && url.searchParams.get('acknowledgeAbuse') !== 'true') {
        entry.status = 403;
        return json(res, 403, {
          error: { code: 403, message: 'This file has been identified as malware or spam and cannot be downloaded.', errors: [{ reason: 'cannotDownloadAbusiveFile' }] },
        });
      }
      const size = Number(f.size);
      let start = 0;
      let end = size - 1;
      let status = 200;
      const rm = (req.headers.range ?? '').match(/bytes=(\d*)-(\d*)/);
      if (rm) {
        if (rm[1] === '' && rm[2]) {
          start = Math.max(0, size - Number(rm[2]));
        } else {
          start = Number(rm[1]);
          if (rm[2]) end = Math.min(size - 1, Number(rm[2]));
        }
        if (start >= size) {
          entry.status = 416;
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          return res.end();
        }
        status = 206;
      }
      entry.status = status;
      entry.bytes = 0;
      const headers = {
        'Content-Type': f.mimeType,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
      };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(status, headers);
      const stream = fs.createReadStream(path.join(FIX, f.fixture), { start, end, highWaterMark: 64 * 1024 });
      res.on('close', () => {
        entry.aborted = !res.writableFinished;
        stream.destroy();
      });
      // 一塊一塊送；有限速時每塊之後等「這塊大小 / 速度」的時間
      (async () => {
        try {
          for await (const chunk of stream) {
            entry.bytes += chunk.length;
            if (!res.write(chunk)) await once(res, 'drain');
            if (throttle) await new Promise((r) => setTimeout(r, (chunk.length / throttle) * 1000));
          }
          res.end();
        } catch {
          /* 用戶端中止 */
        }
      })();
      return;
    }
    entry.status = 404;
    json(res, 404, { error: { code: 404, message: 'not found' } });
  })
  .listen(PORT, () => process.stdout.write(`mock drive on ${PORT}\n`));
