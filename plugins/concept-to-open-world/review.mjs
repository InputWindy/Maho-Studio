// Read-only projection of an OW plan. All user text goes into escaped text
// nodes or quoted attributes. Browser actions use generated integer indices.
import { createHash } from 'node:crypto';
import { sha256Bytes } from '../../sdk/index.mjs';

const escape = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const number = value => String(Number(value.toPrecision(6)));
const distance = value => value === null ? '待确定' : number(value) + ' m';
const badge = index => String(index + 1).padStart(2, '0');
const evidence = { Visible: '画面可见', Inferred: '推断', Unknown: '未知' };

// Four candidate labels per dot. Reserve the symbols first and cull crowded
// labels instead of moving any point or obscuring another point. Binning in
// viewBox units keeps collision checks local even on large route inventories.
function labelPlacement(projected, width, height) {
  const occupied = new Set();
  function cells(x, y, w, h) {
    const result = [];
    for (let i = Math.floor((x - w) / 8); i <= Math.floor((x + w) / 8); i++) {
      for (let j = Math.floor((y - h) / 8); j <= Math.floor((y + h) / 8); j++) {
        result.push(i + ',' + j);
      }
    }
    return result;
  }
  function reserve(keys) {
    for (const key of keys) occupied.add(key);
  }
  for (const [x, y] of projected.values()) reserve(cells(x, y, 10, 10));
  reserve(cells(80, 357, 78, 22)); // scale bar
  return function position(x, y, text) {
    const half = text.length * 6 + 2;
    const side = x < width / 2 ? -1 : 1;
    const shift = side * (half + 20);
    for (const [dx, dy] of [[shift, 0], [-shift, 0], [0, -32], [0, 32]]) {
      if (x + dx - half < 0 || x + dx + half > width || y + dy < 13 || y + dy > height - 13) continue;
      const keys = cells(x + dx, y + dy, half, 11);
      if (keys.some(key => occupied.has(key))) continue;
      reserve(keys);
      return `<text x="${dx}" y="${dy}" text-anchor="middle" dominant-baseline="central">${text}</text>`;
    }
    return '';
  };
}

// Project a right-handed world from above. The positive screen y direction
// is +Z for Y-up and -Y for Z-up, with the same units per pixel on both axes.
function overhead(plan, anchors, regions) {
  const yUp = plan.intent.upAxis === 'Y';
  const points = new Map();
  for (const anchor of anchors.values()) {
    if (anchor.positionMeters === null) continue;
    const [x, y, z] = anchor.positionMeters;
    points.set(anchor.id, [x, yUp ? z : -y]);
  }
  if (!points.size) return '<p class="empty">还没有世界坐标。请先提供尺度依据与定位点。</p>';
  const width = 800;
  const height = 400;
  const border = 60;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const [x, y] of points.values()) {
    left = Math.min(x, left);
    top = Math.min(y, top);
    right = Math.max(x, right);
    bottom = Math.max(y, bottom);
  }
  const dx = right - left;
  const dy = bottom - top;
  const units = Math.max(dx / (width - border * 2), dy / (height - border * 2));
  if (!Number.isFinite(units)) throw new RangeError('The plan extent cannot be represented');
  const projected = new Map();
  for (const [id, [x, y]] of points) {
    projected.set(id, [
      width / 2 + (units ? (x - left - dx / 2) / units : 0),
      height / 2 + (units ? (y - top - dy / 2) / units : 0),
    ]);
  }

  const lines = [];
  for (const route of plan.routes) {
    for (const segment of route.segments) {
      const a = projected.get(segment.from);
      const b = projected.get(segment.to);
      if (!a || !b || segment.linkId === null || segment.lengthMeters === null) continue;
      lines.push(`<line class="segment" x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}"/>`);
    }
  }
  const marks = [];
  const place = labelPlacement(projected, width, height);
  let omitted = 0;
  for (const [id, [x, y]] of projected) {
    const anchor = anchors.get(id);
    const label = place(x, y, badge(anchor.index));
    if (!label) omitted++;
    marks.push(`<g transform="translate(${x} ${y})" class="point" data-zone="${regions.get(anchor.regionId).index}">
      <title>${badge(anchor.index)} · ${escape(anchor.label)} · ${anchor.positionMeters.map(number).join(', ')} m</title>
      <circle r="8"/>${label}</g>`);
  }
  const scale = units ? `<path d="M30 364v6h100v-6" fill="none" stroke="currentColor" stroke-width="2"/>
    <text x="80" y="356" text-anchor="middle">${distance(units * 100)}</text>` : '';
  return `<svg class="plot" role="img" aria-label="路线俯视图，右方为正 X，上方为${yUp ? '负 Z' : '正 Y'}"
    viewBox="0 0 ${width} ${height}">
    <defs><pattern id="grid" width="25" height="25" patternUnits="userSpaceOnUse">
      <path d="M25 0H0V25" fill="none" stroke="#335452" stroke-width="1"/></pattern></defs>
    <rect width="100%" height="100%" fill="url(#grid)"/>
    ${lines.join('')}${marks.join('')}${scale}
    </svg>
    <div class="legend">↑ ${yUp ? '−Z' : '+Y'}　→ +X　·　${points.size} 个定位点　·　${lines.length} 段已连接${omitted ? `　·　${omitted} 个密集点的编号见区域索引` : ''}</div>`;
}

function routeList(plan, anchors) {
  const routes = new Map(plan.intent.routes.map(r => [r.id, r]));
  const widths = new Map(plan.intent.links.map(l => [l.id, l.widthMeters]));
  const segmentRow = segment => {
    const from = anchors.get(segment.from);
    const to = anchors.get(segment.to);
    const detail = segment.linkId === null ? '未连接'
      : segment.lengthMeters === null ? '位置待定'
        : distance(segment.lengthMeters) + ' · 宽 ' + distance(widths.get(segment.linkId));
    return `<li><span>${badge(from.index)} ${escape(from.label)} → ${badge(to.index)} ${escape(to.label)}</span>
      <span class="${segment.lengthMeters === null ? 'warn' : ''}">${detail}</span></li>`;
  };
  return plan.routes.map(route => `<details class="route" open>
    <summary>${escape(routes.get(route.id).label)}　<small>全长 ${distance(route.lengthMeters)}</small></summary>
    <ol>${route.segments.map(segmentRow).join('')}</ol></details>`).join('') || '<p class="empty">暂未声明途经路线。</p>';
}

function regionList(plan, anchors, regions) {
  const labels = ids => ids.map(id => escape(regions.get(id).label)).join('、');
  const field = (name, content) => content ? `<p class="meta"><b>${name}</b>　${content}</p>` : '';
  const item = id => {
    const anchor = anchors.get(id);
    const pos = anchor.positionMeters;
    return `<li id="anchor-${anchor.index}" class="entry">
      <button type="button" data-pick="${anchor.index}" data-zone="${regions.get(anchor.regionId).index}" aria-pressed="false">
        <span class="no">${badge(anchor.index)}</span>${escape(anchor.label)}
        <small>${evidence[anchor.evidenceType]}</small></button>
      <p>${escape(anchor.note)}</p>
      <small>${pos ? 'XYZ　' + pos.map(number).join(' / ') + ' m' : '世界位置待定'}${anchor.uv ? '' : '　无画面位置'}</small>
    </li>`;
  };
  return plan.regions.map(region => {
    const { label, index, protected: locked } = regions.get(region.id);
    const shared = region.referencedAnchorIds.map(id => {
      const anchor = anchors.get(id);
      return `<button class="link" type="button" data-pick="${anchor.index}" data-zone="${regions.get(anchor.regionId).index}">${badge(anchor.index)} ${escape(anchor.label)}</button>`;
    });
    return `<details class="region" id="zone-${index}" data-zone="${index}">
      <summary>${escape(label)}${locked ? '　<small>保护区</small>' : ''}<i>${region.ownedAnchorIds.length} 点</i></summary>
      <div class="context">${field('相邻', labels(region.neighborIds))}
      ${field('依赖', labels(region.dependencyRegionIds))}
      ${field('观察地标', shared.join(' '))}
      ${field('缺少资产', region.missingAssetIds.map(escape).join('、'))}</div>
      <ul>${region.ownedAnchorIds.map(item).join('')}</ul>
    </details>`;
  }).join('');
}

function markers(anchors, regions) {
  const pins = [];
  for (const anchor of anchors.values()) {
    if (!anchor.uv) continue;
    const [u, v] = anchor.uv;
    const title = escape(anchor.label + ' · ' + evidence[anchor.evidenceType]);
    pins.push(`<button type="button" aria-label="${title}" title="${title}" aria-pressed="false"
      aria-controls="anchor-${anchor.index}" data-zone="${regions.get(anchor.regionId).index}" data-pick="${anchor.index}"
      class="pin ${escape(anchor.evidenceType)}" style="left:${100 * u}%;top:${100 * v}%">${badge(anchor.index)}</button>`);
  }
  return pins.join('');
}

function issues(plan, regions) {
  return plan.issues.map(issue => {
    const buttons = issue.regionIds.map(id => {
      const r = regions.get(id);
      return `<button class="link" type="button" data-jump="${r.index}">${escape(r.label)} ↗</button>`;
    });
    return `<li><b>${escape(issue.message)}</b><div>${buttons.join(' ')}</div><small>${escape(issue.code)}</small></li>`;
  }).join('');
}

// No project-provided text is interpolated in the executable script.
function interactions() {
  const all = selector => document.querySelectorAll(selector);
  const regions = all('.region');
  function highlight(zone, pick) {
    for (const node of all('[data-zone]')) {
      node.classList.toggle('muted', zone !== undefined && node.dataset.zone !== zone);
    }
    for (const node of all('[aria-pressed]')) {
      node.setAttribute('aria-pressed', String(pick !== undefined && node.dataset.pick === pick));
    }
    for (const node of all('.entry')) node.classList.toggle('selected', node.id === 'anchor-' + pick);
  }
  for (const region of regions) {
    region.addEventListener('toggle', () => {
      if (region.open) {
        for (const other of regions) if (other !== region) other.open = false;
        const active = region.querySelector('.entry button[aria-pressed="true"]');
        highlight(region.dataset.zone, active?.dataset.pick);
      } else if (!document.querySelector('.region[open]')) highlight();
    });
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { jump, zone, pick } = button.dataset;
    if (button.id === 'reset') {
      for (const region of regions) region.open = false;
      highlight();
      return;
    }
    const target = document.getElementById('zone-' + (jump ?? zone));
    target.open = true;
    highlight(target.dataset.zone, pick);
    const focus = pick === undefined ? target.querySelector('summary')
      : document.querySelector('#anchor-' + pick + ' button');
    focus.focus({ preventScroll: true });
    focus.scrollIntoView({ block: 'nearest' });
  });
}

const styles = `
*{box-sizing:border-box}
:root{--ink:#123b39;--paper:#f4f5ef;--soft:#546962;--accent:#076854;--line:#d6dfd6;--rust:#a34b23}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;overflow-wrap:anywhere}
main,header{max-width:1550px;margin:auto;padding:0 clamp(16px,4vw,72px)}
header,.bar,.legend,summary i,.status{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.bar{justify-content:space-between}
header{padding-block:18px;border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;font-size:16px;font-weight:700;letter-spacing:.05em}
small,.meta,.legend,.mutedText{color:var(--soft);font-size:13px}
.title{padding:28px 0 22px}
h1,h2,p,figure,ol,ul{margin:0}
h1{font-size:clamp(26px,2.5vw,42px);line-height:1.25;letter-spacing:-.02em;margin:4px 0 10px}
h2{font-size:18px;line-height:1.4}
.kicker,.no,code{font-family:ui-monospace,Consolas,monospace}
.kicker{font-size:12px;letter-spacing:.14em;color:var(--accent);font-weight:bold}
.status{font-size:14px;font-weight:600;gap:7px}
.status:before,.key:before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:currentColor}
.warn{color:var(--rust)}
.layout{display:grid;grid-template-columns:minmax(0,2.4fr) minmax(300px,1fr);gap:clamp(18px,2.2vw,38px);align-items:start}
section,aside,figure{min-width:0}
.sectionHead{border-top:2px solid var(--ink);padding:14px 0}
.art{position:relative;isolation:isolate}
.art img{display:block;width:100%;height:auto;border-radius:6px}
button,summary,label,input{cursor:pointer}
button{border:0;background:none;padding:0;font:inherit;color:inherit}
button:focus-visible,summary:focus-visible,input:focus-visible{outline:3px solid #d98230;outline-offset:3px}
input{accent-color:var(--accent);vertical-align:-2px}
label,.link,#reset{font-size:13px;color:var(--accent);font-weight:600}
.pin{position:absolute;transform:translate(-50%,-50%);min-width:30px;height:30px;background:#123b39;border:2px solid #fff;border-radius:50%;color:white;font:700 12px/1 monospace;box-shadow:0 2px 7px #0e252c66}
.Inferred{background:#ad4f1d;border-style:dashed}
.Unknown{background:#5b657d}
.pin.muted,.point.muted{opacity:.45}
.pin:hover,.pin:focus-visible,.pin[aria-pressed=true]{z-index:2;opacity:1;box-shadow:0 0 0 5px #fff8,0 1px 10px #0009;background:#ffe981;color:#152a27;border-color:#1b3834}
figure:has(input:not(:checked)) .pin{display:none}
.legend{padding:12px 0;gap:16px}
.key:before{margin-right:6px}
.key{color:var(--ink)}
.key.infer{color:var(--rust)}
.key.unknown{color:#5b657d}
.rail{max-height:68vh;overflow:auto;padding:3px 8px 5px 4px;scrollbar-width:thin}
summary{font-weight:600;list-style-position:inside;padding:13px 0}
summary i{float:right;font-size:12px;font-style:normal;font-weight:400;color:var(--soft);margin:2px 0 0 8px}
details{border-bottom:1px solid var(--line)}
details[open]>summary{color:var(--accent)}
ul,ol{list-style:none;padding:0}
.context p,.entry p,.issues li div{margin:5px 0}
.entry{margin:7px 0 12px;padding:12px 14px;background:#fff;border-radius:5px;border-left:3px solid transparent}
.entry.selected{border-left-color:var(--accent);background:#e2eee6}
.entry button{display:flex;align-items:center;text-align:left;gap:8px;font-weight:600;width:100%;flex-wrap:wrap}
.entry button small{margin-left:auto;font-weight:400}
.no{font-size:13px;color:var(--accent)}
.entry p,.issues li,.route li,.note{font-size:14px}
.link,#reset{border-bottom:1px dotted currentColor}
.issues{margin-top:22px}
.issues li{border-left:3px solid #c78146;padding:9px 14px;margin:10px 0;background:#fff8ef}
.issues small,code{font-size:12px}
.lower{margin:32px 0 20px}
.plot{display:block;background:#123734;color:#e5f8e8;width:100%;border-radius:6px}
.plot text{font:600 18px monospace;fill:currentColor;paint-order:stroke;stroke:#123734;stroke-width:4px}
.segment{stroke:#89dbb6;stroke-width:4;stroke-linecap:round}
.point circle{fill:#f5c26b;stroke:#143331;stroke-width:3}
.route li{display:flex;flex-wrap:wrap;gap:5px 12px;justify-content:space-between;padding:7px 0}
.route ol{padding-bottom:10px}
.empty,.note{color:var(--soft);padding:10px 0}
.source{margin-top:14px;font-size:14px}
footer{margin-top:22px;border-top:1px solid var(--line);padding:16px 0 26px;color:var(--soft);font-size:13px}
@media(max-width:900px){.layout{grid-template-columns:1fr}.rail{max-height:none}.title{padding-top:20px}.lower{margin-top:18px}.pin{min-width:24px;height:24px;font-size:11px}}
@media print{.rail{max-height:none;overflow:visible}.layout{display:block}.pin{print-color-adjust:exact}.plot{print-color-adjust:exact}figure,.entry{break-inside:avoid}}
`;

export function renderReview(plan, pngBytes) {
  const { intent, image } = plan;
  const bytes = Buffer.from(pngBytes);
  if (sha256Bytes(bytes) !== image.sha256 || image.sha256 !== intent.imageSha256) {
    throw new Error('Review image digest does not match the plan');
  }
  const indexed = items => new Map(items.map((item, index) => [item.id, { ...item, index }]));
  const anchors = indexed(intent.anchors);
  const regions = indexed(intent.regions);
  const needsInput = plan.statusType === 'NeedsInput';
  const script = '(' + interactions.toString() + ')();';
  const hash = createHash('sha256').update(script).digest('base64');
  const title = escape(intent.title);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'">
<title>${title} · 空间规划审阅</title>
<style>${styles}</style>
</head>
<body>
<header><div class="brand"><svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true">
<path d="M1 24V6L9 2L21 7L29 3V21L21 26L9 21Z" fill="#126954"/><path d="M9 2V21M21 7V26" stroke="#e3f3dc" stroke-width="1.5"/>
</svg>Maho Studio <small>开放世界规划</small></div>
<span class="status ${needsInput ? 'warn' : ''}">${needsInput ? '待补输入' : '候选计划'} · ${intent.usageType === 'LocalReview' ? '仅供本地审阅' : '制作规划'}</span></header>
<main>
<div class="title"><div class="kicker">WORLD ATLAS　/　空间审阅</div>
<h1>${title}</h1><p class="mutedText">${regions.size} 个区域　·　${anchors.size} 个锚点　·　${plan.routes.length} 条路线　·　${plan.issues.length} 项待核对</p></div>
<div class="layout">
<figure><div class="sectionHead bar"><h2>原画与构图</h2>
<label><input type="checkbox" checked> 显示锚点</label></div>
<div class="art"><img width="${Number(image.width)}" height="${Number(image.height)}" alt="${title} 原画" src="data:image/png;base64,${bytes.toString('base64')}">
${markers(anchors, regions)}</div>
<figcaption class="legend"><span class="key">画面可见</span><span class="key infer">推断</span><span class="key unknown">未知</span>
<span>选择编号查看区域与空间依据</span></figcaption>
<div class="source"><b>尺度与定位依据</b><p>${escape(intent.basis)}</p></div></figure>
<aside><div class="sectionHead bar"><h2>区域索引</h2><button id="reset" type="button">显示全部</button></div>
<div class="rail">${regionList(plan, anchors, regions)}</div>
</aside></div>
<div class="layout lower">
<section><div class="sectionHead bar"><h2>路线俯视图</h2><small>项目坐标 · ${escape(intent.upAxis)} 轴向上 · 米</small></div>
${overhead(plan, anchors, regions)}
<p class="note">仅绘制已定位且有连接的路线段。长度按三维折线计算，通行性仍需实测。</p>
${routeList(plan, anchors)}</section>
<section><div class="sectionHead bar"><h2>待核对事项</h2><span>${plan.issues.length}</span></div>
${plan.issues.length ? '<ul class="issues">' + issues(plan, regions) + '</ul>' : '<p class="empty">未发现计划输入缺口，仍需独立复核。</p>'}</section>
</div>
<details><summary>修订与原画摘要</summary>
<p>原画　${Number(image.width)} × ${Number(image.height)} px　<code>${escape(image.sha256)}</code></p>
<p>计划　<code>${escape(plan.revisionDigest)}</code></p>
${plan.regions.map(r => `<p>${escape(regions.get(r.id).label)}　<code>${escape(r.revisionDigest)}</code></p>`).join('')}
</details>
<footer>本页仅记录规划依据。未验证场景成品、作品授权或实际可见性。</footer>
</main><script>${script}</script>
</body></html>\n`;
}
