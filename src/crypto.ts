/**
 * 雜湊工具：用瀏覽器內建的 Web Crypto 計算 PBKDF2-SHA256。
 *
 * 雜湊字串格式（由 scripts/make-hash.mjs 產生）：
 *   pbkdf2-sha256$<迭代次數>$<salt(base64)>$<雜湊(base64)>
 *
 * 為什麼用 PBKDF2：它刻意算得很慢（幾十萬次），
 * 就算有人拿到雜湊，要一個一個猜密碼也非常耗時。
 */

interface ParsedHash {
  iterations: number;
  salt: Uint8Array;
  hash: Uint8Array;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function parseHash(encoded: string): ParsedHash | null {
  const parts = encoded.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return null;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1) return null;
  try {
    return { iterations, salt: b64ToBytes(parts[2]), hash: b64ToBytes(parts[3]) };
  } catch {
    return null;
  }
}

async function pbkdf2(input: string, salt: Uint8Array, iterations: number, lengthBytes: number) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(input),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    key,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

/** 固定時間比較：不論哪個位元組不同，花的時間都一樣，避免被量時間推測 */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** 檢查輸入值是否符合某個雜湊字串 */
export async function verifyAgainstHash(input: string, encoded: string): Promise<boolean> {
  const parsed = parseHash(encoded);
  if (!parsed) return false;
  const computed = await pbkdf2(input, parsed.salt, parsed.iterations, parsed.hash.length);
  return timingSafeEqual(computed, parsed.hash);
}

/** email 統一轉小寫、去空白後再比對（產生雜湊的腳本也做一樣的處理） */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
