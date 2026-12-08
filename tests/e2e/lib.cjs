/**
 * 自動化測試共用工具：啟動模擬 Drive、建置測試版、啟動預覽伺服器、模擬 Google 登入。
 * 執行方式：node tests/e2e/stage2.cjs（需要先跑 tests/make-fixtures.sh）
 */
const { chromium } = require('playwright');
const { spawn, execSync } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const DRIVE = 'http://localhost:4300';
const APP = 'http://localhost:4173/DriverPlayer/';
const PASSWORD = 'test-password-123';

function hash(input, iterations) {
  const salt = crypto.randomBytes(16);
  const h = crypto.pbkdf2Sync(input, salt, iterations, 32, 'sha256');
  return `pbkdf2-sha256$${iterations}$${salt.toString('base64')}$${h.toString('base64')}`;
}

const procs = [];
function startBg(cmd, args, readyText) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: ROOT, env: process.env });
    procs.push(p);
    let out = '';
    const onData = (d) => {
      out += d;
      if (out.includes(readyText)) resolve(p);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('exit', (code) => reject(new Error(`${cmd} exited ${code}: ${out}`)));
    setTimeout(() => reject(new Error(`timeout starting ${cmd}: ${out}`)), 30000);
  });
}

async function setup({ build = true } = {}) {
  if (build) {
    execSync('npm run build', {
      cwd: ROOT,
      stdio: 'pipe',
      env: {
        ...process.env,
        VITE_PASSWORD_HASH: hash(PASSWORD, 1000),
        VITE_EMAIL_HASHES: hash('me@example.com', 1000),
        VITE_GOOGLE_CLIENT_ID: 'test.apps.googleusercontent.com',
        VITE_DRIVE_API_BASE: DRIVE,
      },
    });
  }
  await startBg('node', ['tests/mock-drive/server.mjs', 'tests/fixtures', '4300'], 'mock drive on');
  await startBg('npx', ['vite', 'preview', '--port', '4173', '--strictPort'], '4173');
}

function teardown() {
  for (const p of procs) p.kill();
}

/** 假的 GIS：立刻發一個 TOKEN_n；window.__gisExpiresIn 可調整有效秒數 */
const FAKE_GIS = `
(() => { let n = 0;
window.google = { accounts: { oauth2: {
  initTokenClient(cfg) {
    const c = { callback: cfg.callback, error_callback: null,
      requestAccessToken(o) {
        window.__gisRequests = (window.__gisRequests || []).concat([o && o.prompt]);
        setTimeout(() => c.callback({ access_token: 'TOKEN_' + Date.now() + '_' + (++n),
          expires_in: window.__gisExpiresIn || 3600, scope: cfg.scope }), 30);
      } };
    return c; },
  hasGrantedAllScopes() { return true; },
  revoke(t, done) { window.__revoked = (window.__revoked || 0) + 1; done && done(); },
}}}; })();`;

async function newApp(opts = {}) {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext(opts.context || {});
  const page = await context.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(m.text()));
  page.on('pageerror', (e) => logs.push('PAGEERROR ' + e.message));
  await context.route('https://accounts.google.com/gsi/client', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: FAKE_GIS }),
  );
  return { browser, context, page, logs };
}

async function login(page) {
  await page.goto(APP);
  await page.fill('input[type=password]', PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForSelector('.home', { timeout: 20000 });
}

async function driveLog(clear = false) {
  const r = await fetch(`${DRIVE}/__log${clear ? '?clear=1' : ''}`);
  return r.json();
}
async function driveControl(q) {
  await fetch(`${DRIVE}/__control?${q}`);
}

/** 簡單的測試紀錄器 */
const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail, ms: Date.now() - t0 });
    console.log(`✅ ${name}${detail ? ' — ' + detail : ''}`);
  } catch (e) {
    results.push({ name, ok: false, detail: e.message, ms: Date.now() - t0 });
    console.log(`❌ ${name} — ${e.message.split('\n')[0]}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function summary() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  return failed.length;
}

module.exports = { setup, teardown, newApp, login, driveLog, driveControl, check, assert, summary, APP, DRIVE, PASSWORD };
