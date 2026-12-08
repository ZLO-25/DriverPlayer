/** 顯示用的數字格式（容量、速度）。純函式，不碰 DOM */

export function fmtBytes(n: number): string {
  const GB = 1024 ** 3;
  if (n >= GB) return `${(n / GB).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

export function fmtSpeed(bytesPerSec: number): string {
  return `${fmtBytes(bytesPerSec)}/s`;
}

/** 0~100 的整數百分比；size 未知時回 0 */
export function percent(done: number, size: number): number {
  return size > 0 ? Math.min(100, Math.floor((done / size) * 100)) : 0;
}
