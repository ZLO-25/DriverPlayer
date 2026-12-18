/**
 * 各個畫面。每個函式只負責「畫出來」和「把使用者的動作回報出去」，
 * 流程判斷（下一步去哪）由 main.ts 負責。
 */
import { aboutHash } from '../router';
import { APP_VERSION } from '../version';
import { h } from './dom';

const ICON_SRC = `${import.meta.env.BASE_URL}icons/favicon.svg`;

function card(title: string, ...children: Node[]) {
  return h('section', { class: 'card' }, h('h1', {}, title), ...children);
}

/** 建置時缺少 Secrets */
export function configMissingScreen(missing: string[]) {
  return card(
    '網站還沒設定完成',
    h('p', {}, '建置時缺少以下 GitHub Secrets，請依 README 的步驟設定後重新部署：'),
    h('ul', {}, ...missing.map((m) => h('li', {}, h('code', {}, m)))),
  );
}

/** 密碼門 */
export function passwordScreen(opts: {
  notice?: string;
  onSubmit: (password: string, ui: PasswordUi) => void;
}) {
  const input = h('input', {
    type: 'password',
    autocomplete: 'current-password',
    placeholder: '密碼',
    'aria-label': '密碼',
    required: true,
  });
  const button = h('button', { type: 'submit', class: 'primary' }, '進入');
  const message = h('p', { class: 'message', role: 'status' }, opts.notice ?? '');

  const ui: PasswordUi = {
    setBusy(busy, label = '驗證中…') {
      button.disabled = busy;
      input.disabled = busy;
      button.textContent = busy ? label : '進入';
    },
    setMessage(text, isError = true) {
      message.textContent = text;
      message.classList.toggle('error', isError);
    },
    clear() {
      input.value = '';
      input.focus();
    },
  };

  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: ((e: Event) => {
        e.preventDefault();
        if (input.value) opts.onSubmit(input.value, ui);
      }) as EventListener,
    },
    input,
    button,
    message,
  );
  queueMicrotask(() => input.focus());
  const root = h(
    'section',
    { class: 'card' },
    h(
      'div',
      { class: 'card-brand' },
      h('img', { class: 'brand-icon', src: ICON_SRC, alt: '', width: '28', height: '28' }),
      h('h1', {}, 'DriverPlayer'),
      h('span', { class: 'version-pill muted' }, `v${APP_VERSION}`),
    ),
    form,
  );
  return { root, ui };
}

export interface PasswordUi {
  setBusy(busy: boolean, label?: string): void;
  setMessage(text: string, isError?: boolean): void;
  clear(): void;
}

/** Google 登入畫面 */
export function googleScreen(opts: {
  message?: string;
  busy?: boolean;
  /** 沒網路或 Google 登入元件載入失敗時的說明（提醒使用者可改用離線模式） */
  offlineHint?: string;
  onLogin: () => void;
  onOfflineMode: () => void;
}) {
  const button = h(
    'button',
    { class: 'primary', disabled: !!opts.busy, onclick: (() => opts.onLogin()) as EventListener },
    opts.busy ? '登入中…' : '用 Google 登入',
  );
  return card(
    '登入 Google 帳號',
    h('p', {}, '只會要求「檢視雲端硬碟檔案」的唯讀權限。'),
    button,
    h('p', { class: 'message error', role: 'status' }, opts.message ?? ''),
    ...(opts.offlineHint ? [h('p', { class: 'offline-hint muted', role: 'status' }, opts.offlineHint)] : []),
    // 離線模式不需要 Google：只能看已下載的檔案。登入失敗或沒網路時這是唯一的出路，所以一律顯示
    h(
      'button',
      { class: 'offline-mode', disabled: !!opts.busy, onclick: (() => opts.onOfflineMode()) as EventListener },
      '離線模式（只看已下載的檔案）',
    ),
  );
}

export function checkingScreen(text: string) {
  return card('請稍候', h('p', {}, text));
}

/** 帳號不在白名單 */
export function deniedScreen(onRetry: () => void) {
  return card(
    '這個帳號沒有權限',
    h('p', {}, '登入的 Google 帳號不在允許清單內，已自動登出並撤銷授權。'),
    h('button', { onclick: (() => onRetry()) as EventListener }, '換一個帳號'),
  );
}

/** 主畫面：頂端列、重新連線提示，其餘空間（content）交給資料夾瀏覽器 */
export function homeScreen(opts: { onLogout: () => void; offlineMode?: boolean }) {
  const banner = h('div', { class: 'banner', hidden: true });
  const installBtn = h('button', { class: 'install-btn', hidden: true }, '安裝到主畫面');
  const content = h('div', { class: 'home-content' });
  const root = h(
    'section',
    { class: 'home' },
    h(
      'header',
      { class: 'topbar' },
      h(
        'div',
        { class: 'brand-group' },
        h(
          'a',
          { class: 'brand', href: '#/' },
          h('img', { class: 'brand-icon', src: ICON_SRC, alt: '', width: '24', height: '24' }),
          h('span', {}, 'DriverPlayer'),
        ),
        h(
          'a',
          { class: 'version-badge', href: aboutHash(), title: '查看目前版本與歷代更新內容' },
          `v${APP_VERSION}`,
        ),
      ),
      h(
        'div',
        { class: 'topbar-actions' },
        installBtn,
        h('a', { class: 'offline-link', href: '#/offline' }, '⬇️ 離線'),
        h('a', { class: 'settings-link', href: '#/settings' }, '⚙️ 設定'),
        h('button', { onclick: (() => opts.onLogout()) as EventListener }, opts.offlineMode ? '鎖定' : '登出'),
      ),
    ),
    banner,
    content,
  );

  return {
    root,
    content,
    installBtn,
    /** 顯示「需要重新連線」提示（靜默更新 token 失敗時） */
    showReconnect(onReconnect: () => void, text = 'Google 連線已過期，請點一下重新連線。') {
      banner.replaceChildren(
        h('span', {}, text),
        h('button', { class: 'primary', onclick: (() => onReconnect()) as EventListener }, '重新連線'),
      );
      banner.hidden = false;
    },
    hideReconnect() {
      banner.hidden = true;
      banner.replaceChildren();
    },
  };
}
