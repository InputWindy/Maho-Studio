import { record } from './trace.mjs';

function text(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || !value.trim() || value.includes('\0')) {
    throw new TypeError('Expected nonempty gallery text');
  }
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function cameraSet({ labels, width, height, selected = 0 }) {
  if (!Array.isArray(labels) || !labels.length || !Number.isSafeInteger(selected)
      || selected < 0 || selected >= labels.length
      || ![width, height].every(x => Number.isSafeInteger(x) && x > 0)) {
    throw new TypeError('Invalid gallery views');
  }
  return { labels: Array.from(labels, text), width, height, selected };
}

function selector(group, labels, selected) {
  return labels.map((label, i) => `<label><input type="radio" name="${group}" value="${i + 1}"${i === selected ? ' checked' : ''}><span>${label}</span></label>`).join('');
}

function plates(id, title, { labels, width, height }) {
  return labels.map((label, i) => {
    const path = `Plates/${id}/${String(i + 1).padStart(2, '0')}.png`;
    return `<a class="plate p${i + 1}" href="${path}" target="_blank" rel="noopener"><img src="${path}" loading="lazy" width="${width}" height="${height}" alt="${title} · ${label}"></a>`;
  }).join('\n');
}

function sheet(item, views) {
  const { id } = item;
  const title = text(item.title ?? id);
  return `<article>
${plates(id, title, views)}
<div class="caption"><h3>${title}</h3><a href="Plants/${id}.blend" aria-label="下载${title}工程">工程 ↗</a></div>
</article>`;
}

/** Prepare an offline contact sheet for the proof batch directory convention. */
export function renderGallery({ title, items, views, family, brand = 'MAHO STUDIO', subtitle }) {
  if (!Array.isArray(items) || !items.length) throw new TypeError('Expected gallery items');
  const ids = Array.from(items, item => item?.id);
  const all = family === undefined ? ids : [...ids, family?.id];
  if (all.some(id => typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(id)
      || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id))
      || new Set(all.map(id => id.toLowerCase())).size !== all.length) {
    throw new TypeError('Invalid or duplicate gallery identifier');
  }
  const heading = text(title);
  const singles = cameraSet(views);
  const overview = family && cameraSet(family.views);
  const count = Math.max(singles.labels.length, overview?.labels.length ?? 0);
  const rules = Array.from({ length: count }, (_, i) =>
    `section:has(input[value="${i + 1}"]:checked) .p${i + 1}`).join(',\n');
  const group = family ? `<a href="Plants/${family.id}.blend">下载合集工程 ↗</a>` : '';
  const study = family ? `
<section aria-label="合影">
<div class="bar"><p>${family.caption === undefined ? '' : text(family.caption)}</p>
<div class="tabs" role="group" aria-label="合影机位">${selector('family', overview.labels, overview.selected)}</div></div>
${plates(family.id, ids.join('、'), overview)}
</section>` : '';
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#071c20;color:#f1f1db;font:16px/1.6 system-ui,"Microsoft YaHei",sans-serif}
main{width:min(1480px,94%);margin:auto;padding:36px 0}
header,.bar,.caption,footer{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
small{color:#adc8b4;letter-spacing:.2em}
h1,h2,h3,p{margin:0}
h1,h2{font-family:Georgia,"Songti SC","SimSun",serif;font-weight:500;letter-spacing:.045em}
h1{font-size:clamp(28px,4vw,56px)}
h2{font-size:24px}
p,footer,.caption a{color:#adc8be;font-size:14px}
a{color:#ecd597;text-underline-offset:5px;text-decoration-thickness:1px}
a:hover,.caption a:hover{color:#fff1bd}
header>a{padding:9px 18px;border:1px solid #789589;text-decoration:none}
.bar{padding:14px 0}
.tabs{display:flex;flex-wrap:wrap;gap:4px}
label{position:relative;cursor:pointer}
input{position:absolute;opacity:0;inset:0;width:100%;height:100%;margin:0;cursor:pointer}
label span{display:block;color:#b6cabe;border-bottom:2px solid transparent;padding:5px 12px}
input:checked+span{border-color:#dfbe7b;color:#ffebac}
input:focus-visible+span,a:focus-visible{outline:2px solid #f8dea0;outline-offset:2px}
section{margin-top:18px}
.plate{display:none;cursor:zoom-in;background:#0b2b34}
${rules}{display:block}
img{display:block;width:100%;height:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(336px,100%),1fr));gap:16px}
article{background:#103036}
.caption{padding:9px 16px}
h3{font:500 18px/1.5 Georgia,"Microsoft YaHei",sans-serif;letter-spacing:.045em}
#compare .bar{position:sticky;top:0;z-index:1;background:#071c20}
footer{border-top:1px solid #355356;margin-top:28px;padding-top:18px}
@media(max-width:740px){
 main{padding-top:18px}
 label span{padding:5px 8px}
 .grid{gap:8px;grid-template-columns:repeat(2,minmax(0,1fr))}
 .caption{padding:8px;gap:4px}
 .caption a{font-size:12px}
 h3{font-size:15px}
 h2{font-size:20px}
 .bar{gap:6px}
}
</style>
</head>
<body><main>
<header><div><small>${text(brand)}</small><h1>${heading}</h1>
${subtitle === undefined ? '' : `<p>${text(subtitle)}</p>`}</div>
${group}</header>${study}
<section id="compare">
<div class="bar"><h2>同机位对照</h2>
<div class="tabs" role="group" aria-label="单株机位">${selector('view', singles.labels, singles.selected)}</div></div>
<div class="grid">${items.map(item => sheet(item, singles)).join('\n')}</div>
</section>
<footer><span>点击图版查看原图　·　工程链接可取用单株</span><a href="#compare">返回机位选择 ↑</a></footer>
</main></body></html>
`;
  record('gallery');
  return html;
}
