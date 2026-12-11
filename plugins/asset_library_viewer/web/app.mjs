/**
 * Maho Studio - asset library viewer: the page.
 *
 * Three surfaces, no framework: a header of counts and filters, a grid whose tiles render the real mesh
 * on demand, and a detail panel built from the passport and the semantic card the publisher wrote.
 *
 * WHY TILES RENDER THEMSELVES
 *   The library stores no pictures. Every tile that shows a shape does so by fetching its own `.glb`
 *   the moment it scrolls into view, and releases the GPU buffers when it leaves. That is the whole
 *   difference from the library this replaces: nothing here can go stale, because nothing here was
 *   pre-computed.
 */

import { PreviewRenderer, clampCamera, parseGlb } from '/viewer.mjs';

const PAGE_SIZE = 60;

const state = {
  q: '',
  categoryType: '',
  // The reference material is ON by default: an imported asset is far easier to recognise in the look it
  // arrived with, as long as every tile that uses it says that is what it is.
  useReferenceTextures: true,
  offset: 0,
  total: 0,
  assets: [],
  selectedAssetId: null,
};

const elements = {
  stats: document.getElementById('stats'),
  chips: document.getElementById('category-chips'),
  search: document.getElementById('search'),
  grid: document.getElementById('grid'),
  gridEmpty: document.getElementById('grid-empty'),
  more: document.getElementById('more'),
  referenceTextures: document.getElementById('reference-textures'),
  detail: document.getElementById('detail'),
};

/** Repaint callbacks of tiles currently holding a mesh, so a global toggle can reach them. */
const activeRepaints = new Set();

/** One shared observer: a tile starts rendering when it appears and stops when it leaves. */
const visibility = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      const tile = entry.target;
      if (entry.isIntersecting) {
        tile.start();
      } else {
        tile.stop();
      }
    }
  },
  { rootMargin: '200px' },
);

/**
 * The page's single renderer, created once.
 *
 * Returns null when WebGL2 is unavailable, in which case a tile says so instead of showing a frozen
 * blank - the difference between "this browser cannot draw it" and "this asset has no preview".
 */
let sharedRenderer = null;
let rendererFailed = false;
function getRenderer() {
  if (sharedRenderer !== null || rendererFailed) {
    return sharedRenderer;
  }
  try {
    sharedRenderer = new PreviewRenderer();
  } catch (error) {
    rendererFailed = true;
    sharedRenderer = null;
    console.warn(`shape preview unavailable: ${error.message}`);
  }
  return sharedRenderer;
}

async function fetchJson(url) {
  const response = await fetch(url);
  const payload = await response.json();
  if (payload.ok !== true) {
    throw new Error(payload.error?.message ?? payload.error?.code ?? 'request failed');
  }
  return payload;
}

async function loadInfo() {
  const info = await fetchJson('/api/info');
  const categories = Object.entries(info.categoryCounts).sort((left, right) => right[1] - left[1]);
  elements.stats.textContent = '';
  for (const [label, value] of [
    ['资产', info.assetCount],
    ['语义卡', info.semanticCardCount],
    ['同类共现', info.coOccurrenceAssetCount],
  ]) {
    const span = document.createElement('span');
    span.innerHTML = `${label} <b>${value}</b>`;
    elements.stats.append(span);
  }
  renderChips(categories);
}

function renderChips(categories) {
  elements.chips.textContent = '';
  const make = (label, value) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chip';
    button.textContent = label;
    button.setAttribute('aria-pressed', String(state.categoryType === value));
    button.addEventListener('click', () => {
      state.categoryType = state.categoryType === value ? '' : value;
      for (const chip of elements.chips.querySelectorAll('.chip')) {
        chip.setAttribute('aria-pressed', String(chip.dataset.value === state.categoryType));
      }
      reload();
    });
    button.dataset.value = value;
    return button;
  };
  elements.chips.append(make('全部', ''));
  for (const [categoryType, count] of categories) {
    elements.chips.append(make(`${categoryType} ${count}`, categoryType));
  }
}

async function loadPage({ append }) {
  const params = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String(append ? state.assets.length : 0),
    q: state.q,
    categoryType: state.categoryType,
  });
  const page = await fetchJson(`/api/assets?${params.toString()}`);
  state.total = page.total;
  state.assets = append ? [...state.assets, ...page.assets] : page.assets;
  renderGrid();
}

function reload() {
  state.offset = 0;
  state.assets = [];
  state.selectedAssetId = null;
  loadPage({ append: false });
}

function renderGrid() {
  elements.grid.textContent = '';
  elements.gridEmpty.hidden = state.assets.length > 0;
  elements.more.style.display = state.assets.length < state.total ? 'block' : 'none';
  for (const asset of state.assets) {
    elements.grid.append(buildTile(asset));
  }
}

/**
 * Build one tile.
 *
 * The canvas only starts holding a mesh once it is visible; before that the tile is a coloured box with
 * a label, so scrolling a 500-asset library does not download 500 meshes.
 */
function buildTile(asset) {
  const card = document.createElement('div');
  card.className = 'card';
  card.setAttribute('aria-selected', String(asset.assetId === state.selectedAssetId));

  const canvas = document.createElement('canvas');
  const meta = document.createElement('div');
  meta.className = 'meta';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = asset.assetName;
  const sub = document.createElement('div');
  sub.className = 'sub';
  sub.textContent = `${asset.categoryType} · ${asset.triangleCount} tris`;
  meta.append(name, sub);
  card.append(canvas, meta);

  // The page owns ONE renderer; a tile borrows it while visible. Per-tile contexts are what made some
  // cards blank: a browser keeps only a handful of live contexts and silently drops the rest.
  const renderer = getRenderer();
  const camera = { yaw: Math.PI * 0.75, pitch: 0.35, distanceScale: 1.0 };
  let handle = null;
  let loading = false;

  const repaint = () => {
    if (handle === null || renderer === null) {
      return;
    }
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    renderer.draw(
      handle,
      camera,
      Math.max(1, canvas.clientWidth * ratio),
      Math.max(1, canvas.clientHeight * ratio),
      { useReferenceTextures: state.useReferenceTextures },
    );
    renderer.present(canvas);
    canvas.dataset.rendered = 'true';
  };
  activeRepaints.add(repaint);

  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  canvas.addEventListener('pointerdown', (event) => {
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!dragging || handle === null) {
      return;
    }
    camera.yaw -= (event.clientX - lastX) * 0.01;
    camera.pitch += (event.clientY - lastY) * 0.01;
    lastX = event.clientX;
    lastY = event.clientY;
    Object.assign(camera, clampCamera(camera));
    repaint();
  });
  const stopDrag = (event) => {
    dragging = false;
    if (event.pointerId !== undefined && canvas.hasPointerCapture?.(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
  };
  canvas.addEventListener('pointerup', stopDrag);
  canvas.addEventListener('pointercancel', stopDrag);
  canvas.addEventListener(
    'wheel',
    (event) => {
      if (handle === null) {
        return;
      }
      event.preventDefault();
      camera.distanceScale *= event.deltaY > 0 ? 1.1 : 0.9;
      Object.assign(camera, clampCamera(camera));
      repaint();
    },
    { passive: false },
  );

  // The observer drives plain properties on the canvas rather than a wrapper object: an
  // IntersectionObserver observes DOM nodes, and a Proxy around one is not a node.
  canvas.start = () => {
    if (handle !== null || loading) {
      return;
    }
      loading = true;
      fetch(`/files/${asset.relativePath}/mesh.glb`)
        .then((response) => {
          if (!response.ok) {
            throw new Error(`mesh ${response.status}`);
          }
          return response.arrayBuffer();
        })
        .then(async (buffer) => {
          if (renderer === null) {
            throw new Error('WebGL2 不可用');
          }
          handle = renderer.upload(parseGlb(buffer));
          repaint();
          await attachReferenceTextures(renderer, handle, asset);
          repaint();
        })
        .catch((error) => {
          sub.textContent = `无法预览（${error.message}）`;
          sub.classList.add('missing');
        })
        .finally(() => {
          loading = false;
        });
  };
  canvas.stop = () => {
    // Hand the GPU buffers back when a tile leaves the viewport; scrolling back re-uploads them.
    if (handle !== null && renderer !== null) {
      renderer.release(handle);
      handle = null;
    }
    activeRepaints.delete(repaint);
  };
  visibility.observe(canvas);

  card.addEventListener('click', () => {
    state.selectedAssetId = asset.assetId;
    for (const other of elements.grid.children) {
      other.setAttribute('aria-selected', 'false');
    }
    card.setAttribute('aria-selected', 'true');
    showDetail(asset.assetId);
  });

  return card;
}

/**
 * Give each primitive the reference albedo its slot recorded.
 *
 * The mapping is not guessed. A mesh whose primitive count equals its slot count carries one material
 * per slot in slot order - verified across the entire imported library before this was written - and a
 * single-slot mesh has exactly one texture for all of its primitives. Anything else stays neutral
 * rather than borrowing the wrong picture: a tile wearing another slot's texture is worse than a tile
 * in grey, because it looks authoritative and is wrong.
 *
 * @param {object} renderer the page's shared renderer
 * @param {object} handle a value from `renderer.upload`
 * @param {object} asset a catalog entry with `slots`
 * @returns {Promise<number>} how many primitives received a texture
 */
async function attachReferenceTextures(renderer, handle, asset) {
  const slots = asset.slots ?? [];
  if (slots.length === 0 || renderer === null) {
    return 0;
  }
  const primitiveCount = handle.primitives.length;
  let mapping = null;
  if (slots.length === primitiveCount) {
    mapping = slots.map((slot, index) => [index, slot]);
  } else if (slots.length === 1) {
    mapping = handle.primitives.map((_primitive, index) => [index, slots[0]]);
  }
  if (mapping === null) {
    return 0;
  }

  let attached = 0;
  for (const [primitiveIndex, slot] of mapping) {
    const maps = {};
    for (const role of ['albedo', 'normal', 'orm']) {
      const url = slot[`${role}Url`];
      if (typeof url !== 'string') {
        continue;
      }
      try {
        const response = await fetch(url);
        if (!response.ok) {
          continue;
        }
        maps[role] = await createImageBitmap(await response.blob());
      } catch {
        // A map that cannot be fetched is not a failure of the preview: the shader falls back to the
        // scalar factors, and the tile stays readable.
      }
    }
    try {
      attached += renderer.attachTextures(handle, primitiveIndex, {
        maps,
        metallicFactor: slot.metallicFactor,
        roughnessFactor: slot.roughnessFactor,
        emissiveIntensity: slot.emissiveIntensity,
      });
    } finally {
      for (const bitmap of Object.values(maps)) {
        bitmap.close?.();
      }
    }
  }
  return attached;
}

/**
 * Render the detail panel from the passport and the semantic card.
 *
 * Every field shown here comes from the published documents; nothing is inferred in the browser. When a
 * card is missing the panel says so instead of showing a blank section, because a silent blank would
 * read as "this asset has no advice" rather than "the semantic pass has not run".
 */
async function showDetail(assetId) {
  elements.detail.textContent = '';
  const detail = await fetchJson(`/api/assets/${encodeURIComponent(assetId)}`);
  const { entry, passport, semanticCard, neighbours, slotTextures } = detail;

  const title = document.createElement('h2');
  title.textContent = entry.assetName;
  const id = document.createElement('div');
  id.className = 'id';
  id.textContent = entry.assetId;
  elements.detail.append(title, id);

  elements.detail.append(
    section('几何', kv([
      ['分类', `${entry.categoryType} / ${entry.subCategory}`],
      ['尺寸 (m)', entry.sizeMeters.map((value) => value.toFixed(2)).join(' × ')],
      ['三角面', String(entry.triangleCount)],
      ['顶点', String(passport.geometry.vertexCount)],
      ['摆放面', entry.placementSurfaceType],
      ['正面轴', entry.frontAxisType],
      ['缩放级', entry.scaleClassType],
      ['枢轴', passport.pivotType],
    ])),
  );

  const slotList = document.createElement('div');
  for (const slot of slotTextures) {
    const block = document.createElement('div');
    block.className = 'section';
    const heading = document.createElement('h3');
    heading.textContent = `槽位 ${slot.slotIndex} · ${slot.slotName}`;
    block.append(
      heading,
      kv([
        ['表面语义', slot.semanticSurfaceType],
        ['UV 布局', slot.uvLayoutType],
        ['贴图', Object.keys(slot.textures).join(', ') || '无'],
      ]),
    );
    const strip = document.createElement('div');
    strip.style.cssText = 'display:flex;gap:6px;margin-top:6px;flex-wrap:wrap';
    for (const [role, url] of Object.entries(slot.textures)) {
      const image = document.createElement('img');
      image.src = url;
      image.alt = role;
      image.title = `${role}（约束用的参考贴图，不是本资产的最终外观）`;
      image.style.cssText = 'width:56px;height:56px;object-fit:cover;border:1px solid #2c313a;border-radius:4px;background:#0d0f12';
      strip.append(image);
    }
    block.append(strip);
    slotList.append(block);
  }
  elements.detail.append(section('材质槽声明', slotList));

  if (semanticCard === null) {
    const warning = document.createElement('div');
    warning.className = 'missing';
    warning.textContent = '这件资产还没有语义卡：语义处理没有跑，或发布时被跳过。';
    elements.detail.append(section('语义', warning));
  } else {
    const semantic = document.createElement('div');
    const profile = document.createElement('p');
    profile.className = 'card-text';
    profile.textContent = `${semanticCard.semanticProfileType} · ${semanticCard.annotationSourceType}`;
    semantic.append(profile);

    if (semanticCard.usageSummary) {
      const usage = document.createElement('p');
      usage.className = 'card-text';
      usage.textContent = semanticCard.usageSummary;
      semantic.append(usage);
    }
    if (semanticCard.placementAdvice) {
      const placement = document.createElement('p');
      placement.className = 'card-text';
      placement.textContent = semanticCard.placementAdvice;
      semantic.append(placement);
    }
    if (Array.isArray(semanticCard.avoidMistakes) && semanticCard.avoidMistakes.length > 0) {
      const list = document.createElement('ul');
      list.className = 'rules';
      for (const rule of semanticCard.avoidMistakes) {
        const item = document.createElement('li');
        item.textContent = rule;
        list.append(item);
      }
      semantic.append(list);
    }
    elements.detail.append(section('语义', semantic));
  }

  const neighboursBlock = document.createElement('div');
  if (neighbours.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '在源场景里没有可测的邻居';
    neighboursBlock.append(empty);
  } else {
    const list = document.createElement('div');
    list.className = 'neighbours';
    for (const neighbour of neighbours) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'neighbour';
      const label = document.createElement('span');
      label.textContent = neighbour.assetName;
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = `${neighbour.coCount}× · ${neighbour.medianDistanceMeters.toFixed(1)} m`;
      button.append(label, count);
      button.addEventListener('click', () => {
        state.selectedAssetId = neighbour.assetId;
        showDetail(neighbour.assetId);
      });
      list.append(button);
    }
    neighboursBlock.append(list);
  }
  elements.detail.append(section('源场景邻居', neighboursBlock));

  elements.detail.scrollTop = 0;
}

function section(title, body) {
  const wrapper = document.createElement('div');
  wrapper.className = 'section';
  const heading = document.createElement('h3');
  heading.textContent = title;
  wrapper.append(heading, body);
  return wrapper;
}

function kv(rows) {
  const list = document.createElement('dl');
  list.className = 'kv';
  for (const [key, value] of rows) {
    const term = document.createElement('dt');
    term.textContent = key;
    const definition = document.createElement('dd');
    definition.textContent = value;
    list.append(term, definition);
  }
  return list;
}

let searchTimer = null;
elements.search.addEventListener('input', () => {
  state.q = elements.search.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(reload, 180);
});

elements.referenceTextures.addEventListener('change', () => {
  state.useReferenceTextures = elements.referenceTextures.checked;
  // Repaint only the tiles that already hold a mesh; nothing is re-fetched, because the geometry and
  // the textures are still on the GPU - only the decision to show the texture changes.
  for (const repaint of activeRepaints) {
    repaint();
  }
});

elements.more.addEventListener('click', () => loadPage({ append: true }));

await loadInfo();
await loadPage({ append: false });