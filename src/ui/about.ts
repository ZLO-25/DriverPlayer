/**
 * 版本與更新歷程頁（#/about）：顯示目前版本、歷代版本與每個版本的更新內容。
 */
import { APP_VERSION, CHANGELOG, type ReleaseNote } from '../version';
import { h } from './dom';

export interface AboutPage {
  root: HTMLElement;
  destroy(): void;
}

function renderRelease(rel: ReleaseNote, isCurrent: boolean): HTMLElement {
  return h(
    'article',
    { class: `release-card${isCurrent ? ' current' : ''}` },
    h(
      'div',
      { class: 'release-head' },
      h(
        'div',
        { class: 'release-title-row' },
        h('span', { class: 'version-tag' }, `v${rel.version}`),
        isCurrent && h('span', { class: 'current-tag' }, '目前版本'),
        h('strong', { class: 'release-title' }, rel.title),
      ),
      h('time', { class: 'release-date muted' }, rel.date),
    ),
    h(
      'ul',
      { class: 'release-list' },
      ...rel.changes.map((item) => h('li', {}, item)),
    ),
  );
}

export function createAboutPage(): AboutPage {
  const latest = CHANGELOG[0];
  const iconSrc = `${import.meta.env.BASE_URL}icons/favicon.svg`;

  const root = h(
    'section',
    { class: 'about-page' },
    h(
      'div',
      { class: 'about-hero panel' },
      h('img', { class: 'about-icon', src: iconSrc, alt: 'DriverPlayer', width: '56', height: '56' }),
      h(
        'div',
        { class: 'about-meta' },
        h(
          'div',
          { class: 'about-title-row' },
          h('h2', {}, 'DriverPlayer'),
          h('span', { class: 'version-tag' }, `v${APP_VERSION}`),
        ),
        h('p', { class: 'muted' }, '個人 Google 雲端硬碟影音串流播放器'),
        latest && h('p', { class: 'muted about-updated' }, `目前版本發布日期：${latest.date} · 共 ${CHANGELOG.length} 個版本紀錄`),
      ),
    ),
    h('h3', { class: 'changelog-heading' }, '版本歷程'),
    h(
      'div',
      { class: 'changelog-list' },
      ...CHANGELOG.map((rel, idx) => renderRelease(rel, idx === 0)),
    ),
  );

  return {
    root,
    destroy() {
      root.remove();
    },
  };
}
