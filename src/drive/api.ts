/**
 * Google Drive API 客戶端（頁面端）。
 * 401 時自動靜默更新 token 並重試一次；其他錯誤丟出 DriveError 讓 UI 顯示。
 */
import { CONFIG } from '../config';
import { getAccessToken, refreshSilently } from '../auth/google';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  videoMediaMetadata?: { durationMillis?: string; width?: number; height?: number };
  parents?: string[];
}

export class DriveError extends Error {
  constructor(
    public status: number,
    message: string,
    /** 403 時 Drive 回的原因代碼（例如 cannotDownloadAbusiveFile），其他情況為空字串 */
    public reason = '',
  ) {
    super(message);
  }
}

const LIST_FIELDS =
  'nextPageToken,files(id,name,mimeType,size,modifiedTime,videoMediaMetadata(durationMillis,width,height),parents)';

/** 檔案 metadata 快取（麵包屑會一直往上查父資料夾，快取可省下重複請求） */
const cache = new Map<string, DriveFile>();

export function clearDriveCache() {
  cache.clear();
}

async function authHeader(): Promise<string> {
  let token = getAccessToken();
  if (!token) {
    await refreshSilently();
    token = getAccessToken();
  }
  if (!token) throw new DriveError(401, 'Google 連線已過期，請重新連線');
  return `Bearer ${token}`;
}

export async function driveFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const send = async () =>
    fetch(`${CONFIG.drive.apiBase}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: await authHeader() },
    });

  let res = await send();
  if (res.status === 401) {
    await refreshSilently();
    res = await send();
  }
  if (!res.ok) {
    // 403 要讀出原因：下載器需要分辨「被標記為可疑檔案」（可確認後重試）與一般沒權限
    let reason = '';
    if (res.status === 403) {
      try {
        const json = (await res.json()) as { error?: { message?: string; errors?: { reason?: string }[] } };
        reason = [...(json.error?.errors ?? []).map((x) => x.reason ?? ''), json.error?.message ?? ''].join(' ');
      } catch {
        /* 不是 JSON 就沒有原因 */
      }
    }
    const msg =
      res.status === 401 ? 'Google 連線已過期，請重新連線'
      : res.status === 403 ? '沒有權限讀取這個項目（403）'
      : res.status === 404 ? '找不到這個項目（404）'
      : `Google 雲端硬碟回應錯誤（${res.status}）`;
    throw new DriveError(res.status, msg, reason);
  }
  return res;
}

async function listFiles(q: string): Promise<DriveFile[]> {
  const files: DriveFile[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q,
      fields: LIST_FIELDS,
      pageSize: String(CONFIG.drive.pageSize),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await driveFetch(`/drive/v3/files?${params}`);
    const data = (await res.json()) as { nextPageToken?: string; files?: DriveFile[] };
    files.push(...(data.files ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  for (const f of files) cache.set(f.id, f);
  return files;
}

export function listFolder(folderId: string): Promise<DriveFile[]> {
  return listFiles(`'${folderId.replace(/['\\]/g, '')}' in parents and trashed=false`);
}

export function listSharedWithMe(): Promise<DriveFile[]> {
  return listFiles('sharedWithMe=true and trashed=false');
}

export async function getFile(id: string): Promise<DriveFile> {
  const hit = cache.get(id);
  if (hit) return hit;
  const params = new URLSearchParams({ fields: 'id,name,mimeType,size,parents', supportsAllDrives: 'true' });
  const res = await driveFetch(`/drive/v3/files/${encodeURIComponent(id)}?${params}`);
  const file = (await res.json()) as DriveFile;
  // 'root' 是別名，真正的 id 不同；兩個都存才查得到
  cache.set(id, file);
  cache.set(file.id, file);
  return file;
}
