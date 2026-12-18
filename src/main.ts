/**
 * 程式入口：控制整個登入流程的畫面切換。
 *
 *   開啟網站
 *      │
 *      ├─ 缺少設定？──▶ 設定提示畫面
 *      │
 *      ├─ 這個分頁 30 分鐘內解鎖過？── 是 ──▶ Google 登入畫面（點一下）
 *      │                              否 ──▶ 密碼門
 *      ▼
 *   密碼門 ──正確──▶ 自動開 Google 登入視窗 ──▶ 查 email ──▶ 白名單比對
 *                                                         ├─ 通過 ──▶ 主畫面
 *                                                         └─ 不通過 ──▶ 撤銷 token、拒絕畫面
 *
 *   主畫面：資料夾瀏覽 + 播放（Service Worker 串流）
 *   主畫面期間：閒置 30 分鐘 ──▶ 清 token、回密碼門
 *              按登出       ──▶ 撤銷 token、回密碼門
 *
 *   離線模式（第 5 階段）：密碼門通過後，Google 登入畫面可選「離線模式」，
 *   不登入 Google、沒有 token，只顯示離線頁（#/offline）播放已下載的檔案。
 *   沒網路或 Google 登入元件載入失敗時，登入畫面會多一行提示。
 */
import './style.css';
import { missingSecrets } from './config';
import { isSessionUnlocked, lockSession, lockoutRemainingMs, tryUnlock } from './auth/passwordGate';
import { startIdleLock, stopIdleLock } from './auth/idleLock';
import {
  AuthError,
  clearToken,
  gisLoadFailed,
  onTokenEvent,
  preloadGis,
  requestToken,
  revokeAndClear,
  setLoginHint,
} from './auth/google';
import { fetchSignedInEmail, isEmailAllowed } from './auth/allowlist';
import { mount } from './ui/dom';
import { createBrowser, type Browser } from './ui/browser';
import { clearDriveCache } from './drive/api';
import { onRouteChange, parseHash, resetRoute } from './router';
import { cancelFolderPreload, startFolderPreload } from './preload/policy';
import { createSettings, type SettingsPage } from './ui/settings';
import { createAboutPage, type AboutPage } from './ui/about';
import { createOfflinePage, type OfflinePage } from './ui/offline';
import { initServiceWorker, onSwUpdate, setSessionUnlocked } from './sw/register';
import { recoverDownloads, setDownloaderEnabled } from './offline/downloader';
import { onInstallAvailable, promptInstall } from './pwa/install';
import { h } from './ui/dom';
import { offlineHash } from './router';
import {
  checkingScreen,
  configMissingScreen,
  deniedScreen,
  googleScreen,
  homeScreen,
  passwordScreen,
  type PasswordUi,
} from './ui/screens';

const app = document.getElementById('app')!;

function start() {
  const missing = missingSecrets();
  if (missing.length > 0) {
    mount(app, configMissingScreen(missing));
    return;
  }
  if (isSessionUnlocked()) {
    beginSession();
    showGoogle();
  } else {
    showPassword();
  }
}

// ── 密碼門 ─────────────────────────────────────────────

function formatSeconds(ms: number) {
  return `${Math.ceil(ms / 1000)} 秒`;
}

function showPassword(notice?: string) {
  let countdown: number | undefined;

  const screen = passwordScreen({
    notice,
    onSubmit: async (password, ui) => {
      ui.setBusy(true);
      const result = await tryUnlock(password);
      ui.setBusy(false);
      if (result.ok) {
        window.clearInterval(countdown);
        beginSession();
        // 沒網路就不必白等 Google：直接到登入畫面，上面有「離線模式」按鈕
        if (!navigator.onLine) {
          showGoogle();
          return;
        }
        // 剛按下「進入」還算使用者操作，瀏覽器允許此時開出 Google 視窗
        void login({ fromPasswordGate: true });
        return;
      }
      ui.clear();
      if (result.reason === 'wrong') {
        ui.setMessage(`密碼錯誤，還可以再試 ${result.attemptsLeft} 次`);
      } else {
        startCountdown(ui);
      }
    },
  });

  function startCountdown(ui: PasswordUi) {
    window.clearInterval(countdown);
    const tick = () => {
      const left = lockoutRemainingMs();
      if (left <= 0) {
        window.clearInterval(countdown);
        ui.setBusy(false);
        ui.setMessage('可以再試一次了', false);
        return;
      }
      ui.setBusy(true, '鎖定中');
      ui.setMessage(`錯誤太多次，請等 ${formatSeconds(left)}`);
    };
    tick();
    countdown = window.setInterval(tick, 1000);
  }

  mount(app, screen.root);
  preloadGis();
  // 開啟時如果還在鎖定中（例如鎖定後重新整理），直接顯示倒數
  if (lockoutRemainingMs() > 0) startCountdown(screen.ui);
}

// ── 工作階段（解鎖之後） ────────────────────────────────

function teardownBrowser() {
  setDownloaderEnabled(false); // token 要消失了：暫停進行中的下載（排隊中的保留）
  currentBrowser?.destroy(); // 同時停掉播放器與串流
  currentBrowser = null;
  offRoute?.();
  offRoute = null;
  currentSettings?.destroy();
  currentSettings = null;
  currentAbout?.destroy();
  currentAbout = null;
  currentOffline?.destroy();
  currentOffline = null;
  offInstall?.();
  offInstall = null;
  cancelFolderPreload();
  clearDriveCache(); // 檔名等 metadata 不留在記憶體
  resetRoute();
}

function beginSession() {
  // 註冊 Service Worker；token 要等登入後才會透過事件交給它
  setSessionUnlocked(true); // 告訴 SW 密碼門已通過，之後才會提供串流與快取內容
  void initServiceWorker();
  void recoverDownloads().catch(() => {}); // 上次頁面被關掉而中斷的下載改標為「已暫停」
  startIdleLock(() => {
    // 閒置 30 分鐘：token 只清掉不撤銷（回來輸入密碼後可以靜默取回）
    teardownBrowser();
    clearToken(); // 會通知 SW 清除它那份 token
    lockSession();
    setSessionUnlocked(false); // SW 立刻停止提供內容（含快取）
    showPassword('閒置超過 30 分鐘，已自動鎖定。');
  });
}

async function endSession(notice?: string) {
  stopIdleLock();
  teardownBrowser();
  lockSession();
  setSessionUnlocked(false);
  await revokeAndClear();
  showPassword(notice);
}

// ── Google 登入 ────────────────────────────────────────

let googleScreenSeq = 0;

function offlineHintText(): string | undefined {
  if (!navigator.onLine) return '目前沒有網路連線，無法登入 Google。可以改用離線模式播放已下載的檔案。';
  if (gisLoadFailed()) return '無法載入 Google 登入元件。可以改用離線模式播放已下載的檔案。';
  return undefined;
}

function showGoogle(message?: string, busy = false, skipPreload = false) {
  const seq = ++googleScreenSeq;
  mount(
    app,
    googleScreen({
      message,
      busy,
      offlineHint: offlineHintText(),
      onLogin: () => void login({ fromPasswordGate: false }),
      onOfflineMode: () => enterOfflineMode(),
    }),
  );
  if (skipPreload) return;
  // 登入元件載入失敗時補上離線提示（只重畫一次，不再重新載入，避免無限循環）
  preloadGis(() => {
    if (seq === googleScreenSeq && !busy) showGoogle(message, false, true);
  });
}

/** 離線模式：不登入 Google，直接進主畫面看已下載的檔案 */
function enterOfflineMode() {
  googleScreenSeq++;
  showHome(true);
}

function describeAuthError(err: unknown): string {
  if (err instanceof AuthError) {
    if (err.code === 'popup_blocked') return '瀏覽器擋住了登入視窗，請按上面的按鈕再試一次。';
    if (err.code === 'popup_closed') return '登入視窗被關閉了，請再試一次。';
    return err.message;
  }
  return err instanceof Error ? err.message : '發生未知錯誤';
}

async function login({ fromPasswordGate }: { fromPasswordGate: boolean }) {
  showGoogle(undefined, true);
  let token: string;
  try {
    token = await requestToken(true);
  } catch (err) {
    // 從密碼門自動開視窗被擋是正常情況，不用顯示紅字
    const blockedSilently = fromPasswordGate && err instanceof AuthError && err.code === 'popup_blocked';
    showGoogle(blockedSilently ? undefined : describeAuthError(err));
    return;
  }

  mount(app, checkingScreen('正在確認帳號…'));
  try {
    const email = await fetchSignedInEmail(token);
    if (!(await isEmailAllowed(email))) {
      await revokeAndClear();
      mount(app, deniedScreen(() => void login({ fromPasswordGate: false })));
      return;
    }
    setLoginHint(email);
    showHome();
  } catch (err) {
    await revokeAndClear();
    showGoogle(describeAuthError(err));
  }
}

// ── 主畫面 ──────────────────────────────────────────────

let unsubscribeToken: (() => void) | null = null;
let currentBrowser: Browser | null = null;
let currentSettings: SettingsPage | null = null;
let currentAbout: AboutPage | null = null;
let currentOffline: OfflinePage | null = null;
let offInstall: (() => void) | null = null;
let offRoute: (() => void) | null = null;
let persistRequested = false;

function showHome(offlineMode = false) {
  const home = homeScreen({
    offlineMode,
    onLogout: () => void endSession(offlineMode ? '已鎖定。' : '已登出，Google 授權已撤銷。'),
  });
  mount(app, home.root);
  currentBrowser?.destroy();
  currentBrowser = null;
  // 離線模式沒有 token，不建立資料夾瀏覽器（它每個動作都需要呼叫 Drive）
  if (!offlineMode) {
    currentBrowser = createBrowser({
      onFolderEntered: (_id, items) => startFolderPreload(items),
      onFolderLeft: cancelFolderPreload,
    });
    home.content.append(currentBrowser.root);
  }
  setDownloaderEnabled(!offlineMode); // 有登入才會下載；離線模式不會

  // 「安裝到主畫面」按鈕：瀏覽器判定可安裝時才顯示
  offInstall?.();
  offInstall = onInstallAvailable((ok) => (home.installBtn.hidden = !ok));
  home.installBtn.addEventListener('click', () => void promptInstall());

  // 離線模式的提示：停在資料夾等需要 Google 的網址時顯示
  const notice = h(
    'div',
    { class: 'offline-notice banner' },
    h('span', {}, '離線模式：只能播放已下載的檔案'),
    h('a', { href: offlineHash() }, '前往離線清單'),
  );
  notice.hidden = true;
  if (offlineMode) {
    home.content.append(notice);
    const r = parseHash().name;
    // 預設落在離線清單，不要停在需要 Google 的起始頁
    if (r !== 'offline' && r !== 'settings' && r !== 'about') {
      history.replaceState(null, '', `${location.pathname}${location.search}${offlineHash()}`);
    }
  }

  // #/settings、#/about、#/offline 顯示對應頁面、隱藏資料夾瀏覽器（瀏覽器本身仍會依網址停掉播放與預載）
  offRoute?.();
  currentSettings?.destroy();
  currentSettings = null;
  currentAbout?.destroy();
  currentAbout = null;
  currentOffline?.destroy();
  currentOffline = null;
  const showRoute = () => {
    const name = parseHash().name;
    const onSettings = name === 'settings';
    const onAbout = name === 'about';
    const onOffline = name === 'offline';
    if (currentBrowser) currentBrowser.root.hidden = onSettings || onAbout || onOffline;
    notice.hidden = !offlineMode || onSettings || onAbout || onOffline;
    if (onSettings && !currentSettings) {
      currentSettings = createSettings();
      home.content.append(currentSettings.root);
    } else if (!onSettings && currentSettings) {
      currentSettings.destroy();
      currentSettings = null;
    }
    if (onAbout && !currentAbout) {
      currentAbout = createAboutPage();
      home.content.append(currentAbout.root);
    } else if (!onAbout && currentAbout) {
      currentAbout.destroy();
      currentAbout = null;
    }
    if (onOffline && !currentOffline) {
      currentOffline = createOfflinePage({ offlineMode });
      home.content.append(currentOffline.root);
    } else if (!onOffline && currentOffline) {
      currentOffline.destroy();
      currentOffline = null;
    }
  };
  offRoute = onRouteChange(showRoute);
  showRoute();
  if (offlineMode) return; // 以下都是需要 Google token 的部分

  // 第一次成功登入後靜默要求「永久保存」，瀏覽器空間不足時才不會自動清掉快取；被拒絕也不影響使用
  if (!persistRequested) {
    persistRequested = true;
    void navigator.storage?.persist?.().catch(() => {});
  }

  unsubscribeToken?.();
  unsubscribeToken = onTokenEvent((e) => {
    if (e.type === 'needs-reconnect') {
      const reconnect = async () => {
        try {
          await requestToken(true);
          home.hideReconnect();
        } catch (err) {
          home.showReconnect(() => void reconnect(), describeAuthError(err));
        }
      };
      home.showReconnect(() => void reconnect());
    } else if (e.type === 'token') {
      home.hideReconnect();
    } else if (e.type === 'cleared') {
      unsubscribeToken?.();
      unsubscribeToken = null;
    }
  });
}

// 新版 Service Worker 接手後，頁面還在跑舊程式：小提示讓使用者自己決定何時重新整理（避免打斷播放）
function showUpdateBanner() {
  if (document.querySelector('.update-banner')) return;
  document.body.append(
    h(
      'div',
      { class: 'update-banner', role: 'status' },
      h('span', {}, '有新版本，重新整理即可更新'),
      h('button', { class: 'primary', onclick: (() => location.reload()) as EventListener }, '重新整理'),
    ),
  );
}
onSwUpdate(showUpdateBanner);

start();
