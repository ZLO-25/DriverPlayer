/**
 * Media Session：讓鎖定畫面、通知列、耳機按鈕、藍牙裝置能控制播放（播放/暫停/快轉/上下一首）。
 * Android 上音訊檔螢幕關閉也會繼續播；影片 Chrome 會在背景暫停（請用子母畫面 PiP）。
 * 這些 API 不是每個瀏覽器都完整支援，所以每一步都包 try/catch，缺了就略過。
 */
import { CONFIG } from '../config';

export interface MediaSessionMeta {
  title: string;
  /** 資料夾名稱（不知道就不填） */
  artist?: string;
  /** 沒有上一個／下一個時傳 undefined，對應的按鈕就會從鎖定畫面消失 */
  onPrevious?: () => void;
  onNext?: () => void;
}

export interface MediaSessionOptions extends MediaSessionMeta {
  media: HTMLMediaElement;
}

export interface MediaSessionHandle {
  update(meta: MediaSessionMeta): void;
  detach(): void;
}

const POSITION_EVERY_MS = 5000;

export function attachMediaSession(opts: MediaSessionOptions): MediaSessionHandle {
  if (!('mediaSession' in navigator)) return { update() {}, detach() {} };
  const ms = navigator.mediaSession;
  const { media } = opts;
  const step = CONFIG.playback.seekStepSeconds;

  const handler = (action: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
    try {
      ms.setActionHandler(action, fn);
    } catch {
      /* 這個動作瀏覽器不支援 */
    }
  };

  function updatePosition() {
    const d = media.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    try {
      ms.setPositionState({
        duration: d,
        playbackRate: media.playbackRate || 1,
        position: Math.min(Math.max(0, media.currentTime), d),
      });
    } catch {
      /* 數值不合法或不支援 */
    }
  }

  function update(meta: MediaSessionMeta) {
    try {
      ms.metadata = new MediaMetadata({ title: meta.title, artist: meta.artist ?? '', album: 'DriverPlayer' });
    } catch {
      /* 略過 */
    }
    handler('previoustrack', meta.onPrevious ?? null);
    handler('nexttrack', meta.onNext ?? null);
  }

  handler('play', () => void media.play().catch(() => {}));
  handler('pause', () => media.pause());
  handler('stop', () => media.pause());
  handler('seekbackward', (d) => (media.currentTime = Math.max(0, media.currentTime - (d.seekOffset ?? step))));
  handler('seekforward', (d) => {
    const end = Number.isFinite(media.duration) ? media.duration : Infinity;
    media.currentTime = Math.min(end, media.currentTime + (d.seekOffset ?? step));
  });
  handler('seekto', (d) => {
    if (d.seekTime === undefined) return;
    if (d.fastSeek && typeof media.fastSeek === 'function') media.fastSeek(d.seekTime);
    else media.currentTime = d.seekTime;
  });
  update(opts);

  const onPlay = () => {
    ms.playbackState = 'playing';
    updatePosition();
  };
  const onPause = () => {
    // 若程式剛做完「暫停再開始」喚醒，事件到達時其實已在播放，不要把鎖定畫面切回暫停
    if (!media.paused) return;
    ms.playbackState = 'paused';
    updatePosition();
  };
  const events: [string, () => void][] = [
    ['play', onPlay],
    ['playing', onPlay],
    ['pause', onPause],
    ['loadedmetadata', updatePosition],
    ['ratechange', updatePosition],
    ['seeked', updatePosition],
  ];
  for (const [ev, fn] of events) media.addEventListener(ev, fn);
  const timer = window.setInterval(() => {
    if (!media.paused) updatePosition();
  }, POSITION_EVERY_MS);

  return {
    update,
    detach() {
      window.clearInterval(timer);
      for (const [ev, fn] of events) media.removeEventListener(ev, fn);
      for (const a of ['play', 'pause', 'stop', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'] as const) {
        handler(a, null);
      }
      try {
        ms.metadata = null;
        ms.playbackState = 'none';
      } catch {
        /* 略過 */
      }
    },
  };
}
