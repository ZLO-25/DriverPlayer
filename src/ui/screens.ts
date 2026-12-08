/**
 * 各個畫面。每個函式只負責「畫出來」和「把使用者的動作回報出去」，
 * 流程判斷（下一步去哪）由 main.ts 負責。
 */
import { h } from './dom';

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
  return { root: card('DriverPlayer', form), ui };
}

export interface PasswordUi {
  setBusy(busy: boolean, label?: string): void;
  setMessage(text: string, isError?: boolean): void;
  clear(): void;
}

/** Google 登入畫面 */
export function googleScreen(opts: { message?: string; busy?: boolean; onLogin: () => void }) {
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
export function homeScreen(opts: { onLogout: () => void }) {
  const banner = h('div', { class: 'banner', hidden: true });
  const content = h('div', { class: 'home-content' });
  const root = h(
    'section',
    { class: 'home' },
    h(
      'header',
      { class: 'topbar' },
      h('a', { class: 'brand', href: '#/' }, 'DriverPlayer'),
      h(
        'div',
        { class: 'topbar-actions' },
        h('a', { class: 'settings-link', href: '#/settings' }, '⚙️ 設定'),
        h('button', { onclick: (() => opts.onLogout()) as EventListener }, '登出'),
      ),
    ),
    banner,
    content,
  );

  return {
    root,
    content,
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
