import { renderGallery as album } from '../botany/gallery.mjs';

export function renderGallery(plan) {
  const items = [{ id: 'A4', title: '母本 A4' }, ...plan.recipes.map(({ id }) => ({ id }))];
  if (items.some(({ id }) => typeof id !== 'string' || !/^[A-Za-z][A-Za-z0-9-]*$/.test(id))) {
    throw new TypeError('Invalid gallery identifier');
  }
  return album({
    title: '天穹常春藤 · 同族图册',
    brand: 'MAHO STUDIO　/　SKYVEIN',
    subtitle: `母本 A4 与 ${plan.recipes.length} 株候选　·　每株 100 叶`,
    items,
    views: { labels: ['单叶正面', '整株', '叶背', '斜侧面'], width: 1440, height: 960, selected: 1 },
    family: {
      id: 'Family',
      caption: '从左至右，逐行排列。母本 A4 在首位。',
      views: { labels: ['叶片合影', '整株合影'], width: 2400, height: 768 },
    },
  });
}
