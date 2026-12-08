/**
 * 對 Drive 發出帶 token 的 Range 請求（串流與預載共用）。
 *
 *   401 → 向頁面要新 token 重試一次
 *   403 cannotDownloadAbusiveFile → 加 acknowledgeAbuse=true 重試（使用者已確認要下載）
 *   同時順手把回應裡的檔案總長度記進快取索引
 */
import { CONFIG } from '../config';
import { getFileMeta, setFileMeta } from './chunkCache';
import { getToken } from './token';

export interface DriveFailure {
  status: number;
  reason: string;
  /** 是否為 cannotDownloadAbusiveFile */
  abuse: boolean;
}

export type DriveResult =
  | { ok: true; res: Response }
  | { ok: false; failure: DriveFailure; aborted: boolean };

/** 已經確認要加 acknowledgeAbuse 的檔案（Drive 判定為可疑檔案但使用者仍要下載） */
const abuseAcknowledged = new Set<string>();

async function readFailure(res: Response): Promise<DriveFailure> {
  let reason = res.statusText || String(res.status);
  let abuse = false;
  try {
    const json = (await res.json()) as {
      error?: { message?: string; errors?: { reason?: string }[] };
    };
    const reasons = (json.error?.errors ?? []).map((x) => x.reason ?? '');
    reason = reasons[0] || json.error?.message || reason;
    abuse = [...reasons, json.error?.message ?? ''].some((s) => s.includes('cannotDownloadAbusiveFile'));
  } catch {
    /* 不是 JSON 就用狀態文字 */
  }
  return { status: res.status, reason, abuse };
}

/** 從 Content-Range（bytes a-b/size）或 200 的 Content-Length 取出檔案總長度並記錄 */
function recordMeta(fileId: string, res: Response) {
  let size = NaN;
  const cr = res.headers.get('Content-Range');
  if (cr) size = Number(/\/(\d+)\s*$/.exec(cr)?.[1]);
  else if (res.status === 200) size = Number(res.headers.get('Content-Length'));
  if (Number.isFinite(size) && size > 0) {
    // 頁面從資料夾列表給的 mimeType 優先；Drive 回應的 Content-Type 只在沒有時補上
    setFileMeta({ fileId, size, mimeType: getFileMeta(fileId)?.mimeType || res.headers.get('Content-Type') || '' });
  }
}

/** range 是完整的標頭值，例如 `bytes=1048576-2097151` */
export async function fetchDriveRange(fileId: string, range: string, signal: AbortSignal): Promise<DriveResult> {
  let retriedAuth = false;
  let last: DriveFailure = { status: 502, reason: 'network', abuse: false };

  // 最多 3 次：正常一次 + 401 換 token 一次 + 可疑檔案確認一次
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal.aborted) return { ok: false, failure: { status: 499, reason: 'aborted', abuse: false }, aborted: true };
    const accessToken = await getToken(false);
    if (!accessToken) {
      last = { status: 401, reason: 'no-token', abuse: false };
      break;
    }
    const abuse = abuseAcknowledged.has(fileId) ? '&acknowledgeAbuse=true' : '';
    const url = `${CONFIG.drive.apiBase}/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true${abuse}`;

    let res: Response;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, Range: range }, signal });
    } catch {
      // 使用者取消（拖曳進度條）或預載讓路都不算錯誤
      if (signal.aborted) return { ok: false, failure: { status: 499, reason: 'aborted', abuse: false }, aborted: true };
      last = { status: 502, reason: 'network', abuse: false };
      break;
    }

    if (res.ok && res.body) {
      recordMeta(fileId, res);
      return { ok: true, res };
    }

    last = await readFailure(res);
    if (last.status === 401 && !retriedAuth) {
      retriedAuth = true;
      await getToken(true); // 強制向頁面要新 token，再迴圈重試
      continue;
    }
    if (last.status === 403 && last.abuse && !abuseAcknowledged.has(fileId)) {
      abuseAcknowledged.add(fileId);
      continue;
    }
    break;
  }
  return { ok: false, failure: last, aborted: false };
}
