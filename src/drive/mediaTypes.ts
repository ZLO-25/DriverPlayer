/**
 * 判斷檔案類型與排序。
 * Drive 常把 mkv / flac 標成 application/octet-stream，所以 mimeType 與副檔名要一起看。
 */
import { CONFIG } from '../config';
import type { DriveFile } from './api';

export type MediaKind = 'folder' | 'video' | 'audio' | 'subtitle' | 'other';

export interface BrowseItem {
  file: DriveFile;
  kind: MediaKind;
}

export const FOLDER_MIME = 'application/vnd.google-apps.folder';

export function extensionOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
}

export function classify(file: Pick<DriveFile, 'name' | 'mimeType'>): MediaKind {
  const mime = file.mimeType ?? '';
  if (mime === FOLDER_MIME) return 'folder';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  const ext = extensionOf(file.name);
  if ((CONFIG.media.video as readonly string[]).includes(ext)) return 'video';
  if ((CONFIG.media.audio as readonly string[]).includes(ext)) return 'audio';
  if ((CONFIG.media.subtitle as readonly string[]).includes(ext)) return 'subtitle';
  return 'other';
}

/** 自然排序：「第2集」排在「第10集」前面 */
const collator = new Intl.Collator('zh-Hant', { numeric: true, sensitivity: 'base' });
export const naturalCompare = (a: string, b: string): number => collator.compare(a, b);

/** 分類並排序：資料夾在前，其餘各自按名稱自然排序 */
export function prepareItems(files: DriveFile[]): BrowseItem[] {
  return files
    .map((file) => ({ file, kind: classify(file) }))
    .sort((a, b) => {
      const fa = a.kind === 'folder' ? 0 : 1;
      const fb = b.kind === 'folder' ? 0 : 1;
      return fa - fb || naturalCompare(a.file.name, b.file.name);
    });
}

/** 列表只顯示資料夾、影片、音訊；字幕留在資料裡給之後的階段用 */
export const isVisible = (kind: MediaKind): boolean =>
  kind === 'folder' || kind === 'video' || kind === 'audio';
