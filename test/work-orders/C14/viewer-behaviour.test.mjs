// Executes the generated viewer script against a minimal DOM double.
//
// A syntax check only proves the script parses. This suite runs it: the same
// script text the browser receives is evaluated against stub nodes built from
// the emitted HTML, so the wipe slider, the view/revision/factor switching, the
// zoom overlay and the single-image export are observed as behaviour.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildComparisonReport } from '../../../tools/review-report/index.mjs';
import {
  pngFrame,
  revisionsOf,
  temporaryDirectory,
  writePngFile,
} from './fixtures.mjs';

const FIXED_AT = '2026-01-01T00:00:00.000Z';

class StubNode {
  constructor(tagName, owner) {
    this.tagName = tagName.toUpperCase();
    this.owner = owner;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.selected = false;
    this.open = false;
    this.text = '';
    this.plainValue = '';
    this.explicitValue = undefined;
    this.parentNode = null;
    this.classList = {
      tokens: new Set(),
      add: (token) => this.classList.tokens.add(token),
      remove: (token) => this.classList.tokens.delete(token),
      toggle: (token, force) => {
        if (force === true) this.classList.tokens.add(token);
        else if (force === false) this.classList.tokens.delete(token);
        else if (this.classList.tokens.has(token)) this.classList.tokens.delete(token);
        else this.classList.tokens.add(token);
      },
      contains: (token) => this.classList.tokens.has(token),
    };
    this.style = {
      properties: new Map(),
      setProperty: (name, value) => this.style.properties.set(name, String(value)),
    };
  }

  appendChild(child) {
    this.children.push(child);
    child.parentNode = this;
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  querySelector(selector) {
    if (selector === 'tbody') return this.children.find((child) => child.tagName === 'TBODY') ?? null;
    return null;
  }

  click() {
    this.owner.clicked.push(this);
  }

  set textContent(value) {
    this.text = String(value);
    this.children = [];
    this.explicitValue = undefined;
  }

  get textContent() {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  set value(value) {
    if (this.tagName === 'OPTION') this.setAttribute('value', value);
    else if (this.tagName === 'SELECT') this.explicitValue = String(value);
    else this.plainValue = String(value);
  }

  get value() {
    if (this.tagName === 'SELECT') {
      if (this.explicitValue !== undefined) return this.explicitValue;
      const options = this.children.filter((child) => child.tagName === 'OPTION');
      const selected = options.find((option) => option.selected);
      if (selected !== undefined) return selected.getAttribute('value');
      return options.length === 0 ? '' : options[0].getAttribute('value');
    }
    return this.plainValue;
  }
}

function buildDocument(html) {
  const document = {
    nodes: new Map(),
    frames: new Map(),
    modeButtons: [],
    clicked: [],
    listeners: new Map(),
    body: new StubNode('body', null),
    documentElement: new StubNode('html', null),
    createElement(tagName) {
      return new StubNode(tagName, document);
    },
    getElementById(id) {
      return document.nodes.get(id) ?? null;
    },
    querySelector(selector) {
      const match = /^\.frame-store img\[data-frame-id="([^"]+)"\]$/.exec(selector);
      if (match !== null) return document.frames.get(match[1]) ?? null;
      return null;
    },
    querySelectorAll(selector) {
      return selector === '[data-mode]' ? document.modeButtons : [];
    },
    addEventListener(type, handler) {
      if (!document.listeners.has(type)) document.listeners.set(type, []);
      document.listeners.get(type).push(handler);
    },
  };
  document.body.owner = document;
  document.documentElement.owner = document;

  for (const match of html.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const node = new StubNode(match[1], document);
    node.setAttribute('id', match[2]);
    document.nodes.set(match[2], node);
  }
  for (const id of ['condition-table', 'metadata-table']) {
    const table = document.nodes.get(id);
    if (table !== undefined) table.appendChild(new StubNode('tbody', document));
  }
  for (const match of html.matchAll(/<img\b([^>]*)>/g)) {
    const attributes = match[1];
    const frameId = /\bdata-frame-id="([^"]+)"/.exec(attributes);
    const source = /\bsrc="([^"]+)"/.exec(attributes);
    if (frameId === null || source === null) continue;
    const node = new StubNode('img', document);
    node.setAttribute('data-frame-id', frameId[1]);
    node.setAttribute('src', source[1]);
    document.frames.set(frameId[1], node);
  }
  for (const match of html.matchAll(/<button\b([^>]*)>/g)) {
    const mode = /\bdata-mode="([^"]+)"/.exec(match[1]);
    if (mode === null) continue;
    const node = new StubNode('button', document);
    node.setAttribute('data-mode', mode[1]);
    document.modeButtons.push(node);
  }

  const dataAt = html.indexOf('<script id="comparison-data"');
  const dataStart = html.indexOf('>', dataAt) + 1;
  const dataEnd = html.indexOf('</script>', dataStart);
  const dataNode = new StubNode('script', document);
  dataNode.setAttribute('id', 'comparison-data');
  dataNode.text = html.slice(dataStart, dataEnd);
  document.nodes.set('comparison-data', dataNode);

  return document;
}

function viewerSource(html) {
  const match = /<script>\n([\s\S]*?)\n<\/script>/.exec(html);
  assert.notEqual(match, null, 'the page must carry one inline viewer script');
  return match[1];
}

function fire(node, type, extra = {}) {
  for (const handler of node.listeners.get(type) ?? []) handler({ target: node, ...extra });
}

function fireDocument(document, type, extra = {}) {
  for (const handler of document.listeners.get(type) ?? []) handler({ target: document.body, ...extra });
}

function runViewer(html) {
  const document = buildDocument(html);
  const factory = new Function('document', 'window', viewerSource(html));
  factory(document, {});
  return document;
}

function scene(t, options = {}) {
  const root = temporaryDirectory(t);
  const assets = join(root, 'assets');
  const spec = options.mismatch === true
    ? [
        { frameId: 'front-before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', tint: [200, 40, 40] },
        { frameId: 'front-after', revisionId: 'rev-after', viewId: 'front', cameraId: 'cam-front-other', tint: [40, 200, 40] },
      ]
    : [
        { frameId: 'front-before', revisionId: 'rev-before', viewId: 'front', cameraId: 'cam-front', tint: [200, 40, 40] },
        { frameId: 'front-after', revisionId: 'rev-after', viewId: 'front', cameraId: 'cam-front', tint: [40, 200, 40] },
        { frameId: 'side-before', revisionId: 'rev-before', viewId: 'side', cameraId: 'cam-side', tint: [40, 40, 200] },
        { frameId: 'side-after', revisionId: 'rev-after', viewId: 'side', cameraId: 'cam-side', tint: [40, 200, 200] },
      ];
  const frames = spec.map((entry) => {
    const image = writePngFile(assets, `frames/${entry.frameId}.png`, { tint: entry.tint });
    return pngFrame({ ...entry, assetPath: image.relativePath, image });
  });
  return {
    root,
    assets,
    request: {
      requestType: 'FrameComparisonRequest',
      title: options.mismatch === true ? 'viewer mismatch' : 'viewer happy path',
      revisions: revisionsOf('rev-before', 'rev-after'),
      views: [
        { viewId: 'front', cameraId: 'cam-front', label: '主视角' },
        { viewId: 'side', cameraId: 'cam-side', label: '侧视角' },
      ],
      frames,
    },
  };
}

async function pageHtml(t, options) {
  const { root, assets, request } = scene(t, options);
  const portablePath = join(root, 'transport', 'page.html');
  const result = await buildComparisonReport({
    input: request,
    assetRoot: assets,
    portableOut: portablePath,
    at: FIXED_AT,
  });
  assert.equal(result.statusType, 'Ok', JSON.stringify(result.diagnostics));
  return readFileSync(portablePath, 'utf8');
}

test('C14 the emitted viewer switches views, revisions, wipe and side-by-side', async (t) => {
  const html = await pageHtml(t, {});
  const document = runViewer(html);

  const beforeImage = document.getElementById('before-image');
  const afterImage = document.getElementById('after-image');
  assert.match(beforeImage.getAttribute('src'), /^data:image\/png;base64,/);
  assert.match(afterImage.getAttribute('src'), /^data:image\/png;base64,/);
  assert.equal(beforeImage.hasAttribute('hidden'), false);
  assert.equal(document.getElementById('comparability-banner').getAttribute('data-comparability-type'), 'Comparable');
  assert.equal(document.getElementById('wipe-readout').textContent, '50%');
  assert.equal(document.documentElement.style.properties.get('--wipe-position'), '50%');
  assert.equal(document.getElementById('download-button').hasAttribute('disabled'), false);

  const conditionRows = document.getElementById('condition-table').querySelector('tbody').children;
  assert.equal(conditionRows.length > 0, true, 'the condition table is populated');
  const metadataRows = document.getElementById('metadata-table').querySelector('tbody').children;
  assert.equal(metadataRows.length, 5);

  const frontAfterSource = afterImage.getAttribute('src');

  const slider = document.getElementById('wipe-range');
  slider.value = '82';
  fire(slider, 'input');
  assert.equal(document.documentElement.style.properties.get('--wipe-position'), '82%');
  assert.equal(document.getElementById('wipe-readout').textContent, '82%');

  const viewSelect = document.getElementById('view-select');
  viewSelect.value = 'side';
  fire(viewSelect, 'change');
  assert.notEqual(afterImage.getAttribute('src'), frontAfterSource, 'switching the view switches the frame');
  assert.match(afterImage.getAttribute('src'), /^data:image\/png;base64,/);

  const sideMode = document.modeButtons.find((button) => button.getAttribute('data-mode') === 'side');
  assert.notEqual(sideMode, undefined);
  fire(sideMode, 'click');
  assert.equal(document.body.getAttribute('data-compare-mode'), 'side');
  assert.equal(sideMode.classList.contains('is-active'), true);

  fire(document.getElementById('zoom-button'), 'click');
  assert.equal(document.getElementById('zoom-overlay').classList.contains('is-open'), true);
  assert.match(document.getElementById('zoom-image').getAttribute('src'), /^data:image\/png;base64,/);
  fireDocument(document, 'keydown', { key: 'Escape' });
  assert.equal(document.getElementById('zoom-overlay').classList.contains('is-open'), false);

  fire(document.getElementById('download-button'), 'click');
  assert.equal(document.clicked.length, 1, 'the export creates one download link');
  const link = document.clicked[0];
  assert.equal(link.tagName, 'A');
  assert.match(link.getAttribute('href'), /^data:image\/png;base64,/);
  assert.match(link.getAttribute('download'), /^[A-Za-z0-9._-]+\.png$/);
});

test('C14 the emitted viewer reports an incomparable pair in the banner', async (t) => {
  const html = await pageHtml(t, { mismatch: true });
  const document = runViewer(html);
  const banner = document.getElementById('comparability-banner');
  assert.equal(banner.getAttribute('data-comparability-type'), 'ViewMismatch');
  const reasons = banner.children.filter((child) => child.tagName === 'UL')[0];
  assert.notEqual(reasons, undefined);
  assert.equal(reasons.children.length >= 1, true);
  assert.match(reasons.textContent, /camera/);
  assert.equal(document.getElementById('before-image').hasAttribute('src'), true);
  assert.equal(document.getElementById('after-image').hasAttribute('src'), true);
});
