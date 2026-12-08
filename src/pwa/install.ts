/**
 * 「安裝到主畫面」按鈕的支援：瀏覽器判定網站可安裝時會發出 beforeinstallprompt，
 * 這個事件只發一次，所以要在程式一啟動就攔下來存著，等使用者按按鈕才呼叫 prompt()。
 * 不支援的瀏覽器（例如 iOS Safari）永遠不會觸發，按鈕就一直隱藏；
 * 這時可從瀏覽器選單手動加入主畫面（README 有說明）。
 */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<(available: boolean) => void>();

function notify() {
  for (const l of listeners) l(deferred !== null);
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); // 不讓瀏覽器自己跳出提示，改由我們的按鈕觸發
  deferred = e as BeforeInstallPromptEvent;
  notify();
});

window.addEventListener('appinstalled', () => {
  deferred = null;
  notify();
});

/** 訂閱「現在能不能安裝」；會立刻回報目前狀態 */
export function onInstallAvailable(listener: (available: boolean) => void): () => void {
  listeners.add(listener);
  listener(deferred !== null);
  return () => listeners.delete(listener);
}

export async function promptInstall(): Promise<void> {
  const ev = deferred;
  if (!ev) return;
  deferred = null; // 提示只能用一次
  notify();
  await ev.prompt();
  await ev.userChoice.catch(() => {});
}
