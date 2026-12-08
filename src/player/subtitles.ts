/**
 * 字幕：在同一個資料夾裡找「跟影片同名」的 .srt / .vtt，下載後轉成 WebVTT 給 <track> 用。
 *
 *   movie.mp4 ← movie.srt / movie.vtt / movie.zh-TW.srt / movie.en.vtt
 *
 * 中文字幕常是 Big5 或 GBK 編碼，所以解碼順序是 UTF-8（嚴格）→ Big5 → GBK，
 * 否則會變成亂碼。字幕檔很小，直接在頁面用 driveFetch 下載即可（不經過 Service Worker）。
 */
import { driveFetch, type DriveFile } from '../drive/api';
import { extensionOf, type BrowseItem } from '../drive/mediaTypes';

export interface SubtitleCandidate {
  file: DriveFile;
  /** 顯示用名稱（語言後綴，沒有就是「字幕」） */
  label: string;
  /** 看起來像語言代碼（zh-TW、en）才填，否則空字串 */
  lang: string;
}

/** 字幕檔超過這個大小就不載（正常的字幕不到幾百 KB） */
const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
const LANG_RE = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/;

const stripExt = (name: string) => {
  const i = name.lastIndexOf('.');
  return i < 0 ? name : name.slice(0, i);
};

/** 找出屬於這部影片的字幕：主檔名相同，或「主檔名 + . + 語言後綴」 */
export function findSubtitles(videoName: string, items: BrowseItem[]): SubtitleCandidate[] {
  const base = stripExt(videoName).toLowerCase();
  const found: SubtitleCandidate[] = [];
  for (const { file, kind } of items) {
    if (kind !== 'subtitle') continue;
    const sub = stripExt(file.name);
    const lower = sub.toLowerCase();
    if (lower === base) {
      found.push({ file, label: '字幕', lang: '' });
    } else if (lower.startsWith(`${base}.`) && sub.length - base.length <= 24) {
      const suffix = sub.slice(base.length + 1);
      found.push({ file, label: suffix, lang: LANG_RE.test(suffix) ? suffix.replace('_', '-') : '' });
    }
  }
  return found;
}

/** 解碼：UTF-8 嚴格模式失敗就試 Big5，再試 GBK；最後去掉 BOM */
export function decodeSubtitle(buf: ArrayBuffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try {
      text = new TextDecoder('big5', { fatal: true }).decode(buf);
    } catch {
      text = new TextDecoder('gbk').decode(buf);
    }
  }
  return text.replace(/^﻿/, '');
}

/** SRT → WebVTT：統一換行、補檔頭，並只在時間軸那一行把「,」換成「.」 */
export function srtToVtt(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out = lines.map((line) =>
    line.includes('-->') ? line.replace(/(\d{1,2}:\d{2}:\d{2}|\d{1,2}:\d{2}),(\d{1,3})/g, '$1.$2') : line,
  );
  return `WEBVTT\n\n${out.join('\n')}`;
}

/** 下載並轉成 blob URL；呼叫端負責在銷毀時 revoke */
export async function loadSubtitleUrl(file: DriveFile): Promise<string> {
  if (Number(file.size) > MAX_SUBTITLE_BYTES) throw new Error('字幕檔太大');
  const res = await driveFetch(`/drive/v3/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`);
  const text = decodeSubtitle(await res.arrayBuffer());
  const isVtt = extensionOf(file.name) === 'vtt' || /^WEBVTT/.test(text);
  const vtt = isVtt ? text : srtToVtt(text);
  return URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
}
