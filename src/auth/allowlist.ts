/**
 * email 白名單：確認登入的 Google 帳號是你本人。
 *
 * 怎麼拿到 email：呼叫 Drive API 的 about 端點，它會回傳「這個 token 屬於誰」。
 * 這樣不用額外要求 email 權限，權限維持只有 drive.readonly。
 *
 * 白名單只存雜湊（建置時注入），所以原始碼和網站上都看不到你的 email。
 */
import { BUILD_SECRETS, CONFIG } from '../config';
import { normalizeEmail, verifyAgainstHash } from '../crypto';

const ABOUT_URL = `${CONFIG.drive.apiBase}/drive/v3/about?fields=user(emailAddress)`;

export async function fetchSignedInEmail(accessToken: string): Promise<string> {
  const res = await fetch(ABOUT_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`無法取得帳號資訊（HTTP ${res.status}）`);
  const data = (await res.json()) as { user?: { emailAddress?: string } };
  const email = data.user?.emailAddress;
  if (!email) throw new Error('Drive 沒有回傳帳號 email');
  return email;
}

export async function isEmailAllowed(email: string): Promise<boolean> {
  const normalized = normalizeEmail(email);
  for (const hash of BUILD_SECRETS.emailHashes) {
    if (await verifyAgainstHash(normalized, hash)) return true;
  }
  return false;
}
