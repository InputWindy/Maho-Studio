/**
 * Asset library viewer plugin - serving, filtering and refusal tests.
 *
 * A viewer is the one place a library leaves the filesystem, so the tests are about two things in equal
 * measure: that it presents what the publisher actually wrote, and that it refuses what it must. A
 * presentation layer that quietly serves `../` is not a presentation layer.
 *
 * Every fixture is produced by the real pipeline: a bundle is converted, published into a library, and
 * the viewer is started against that library on an ephemeral port.
 */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadPluginsFromDirectory } from '../src/core/plugin_contract.mjs';
import { generateMockBundle } from './fixtures/mock_ue_bundle.mjs';
import { ingestUeBundle } from '../plugins/ue_bundle/bundle_ingest.mjs';
import { startLibraryViewer } from '../plugins/asset_library_viewer/server.mjs';
import { listAssets, loadLibrary, resolveLibraryFile } from '../plugins/asset_library_viewer/view_model.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoViewerTest');
const LIBRARY_ROOT = join(TEMP_PARENT, 'library');

let viewer = null;
let registry = null;

async function buildLibrary() {
  const bundleParent = join(TEMP_PARENT, 'generated');
  mkdirSync(bundleParent, { recursive: true });
  generateMockBundle({ outDir: bundleParent });
  const bundleResult = await ingestUeBundle({ rootDirectory: join(bundleParent, 'ue_bundle') });

  registry = await loadPluginsFromDirectory({ rootDirectory: join(REPOSITORY_ROOT, 'plugins') });
  await registry.publishAssets({
    publishTargetType: 'AssetLibraryCatalog',
    rootDirectory: LIBRARY_ROOT,
    assetSourcePackage: bundleResult.assetSourcePackage,
    payloadRootDirectory: bundleResult.payloadRootDirectory,
  });
}

before(async () => {
  mkdirSync(TEMP_PARENT, { recursive: true });
  await buildLibrary();
  viewer = await startLibraryViewer({ rootDirectory: LIBRARY_ROOT, port: 0 });
});

after(async () => {
  if (viewer) {
    await viewer.close();
  }
  rmSync(TEMP_PARENT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- */
/* 1. The plugin seam                                                        */
/* ------------------------------------------------------------------------- */

describe('viewer seam', () => {
  test('the plugin claims exactly one view target and no ingest or publish work', () => {
    const capabilities = registry.describeCapabilities();
    const viewerPlugin = capabilities.plugins.find((plugin) => plugin.pluginId === 'asset-library-viewer');
    assert.ok(viewerPlugin, 'the viewer plugin must be discovered');
    assert.equal(viewerPlugin.pluginFamilyType, 'LibraryViewer');
    assert.deepEqual(viewerPlugin.viewTargetTypes, ['AssetLibraryCatalog']);
    assert.deepEqual(viewerPlugin.ingestSourceTypes, []);
    assert.deepEqual(viewerPlugin.publishTargetTypes, []);
    assert.deepEqual(viewerPlugin.hooks, ['serveLibraryView']);
    assert.equal(capabilities.viewTargetTypes.includes('AssetLibraryCatalog'), true);
  });

  test('an unclaimed view target is refused instead of silently served', async () => {
    await assert.rejects(
      () => registry.serveLibraryView({ viewTargetType: 'SomeOtherCatalog', rootDirectory: LIBRARY_ROOT }),
      (error) => error.code === 'UNCLAIMED_VIEW_TARGET',
    );
  });

  test('a library with no catalog is refused at start', async () => {
    const empty = join(TEMP_PARENT, 'empty_library');
    mkdirSync(empty, { recursive: true });
    await assert.rejects(
      () => startLibraryViewer({ rootDirectory: empty, port: 0 }),
      (error) => error.code === 'LIBRARY_ROOT_MISSING' || error.code === 'CATALOG_MISSING',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 2. Serving                                                               */
/* ------------------------------------------------------------------------- */

describe('serving', () => {
  const base = () => viewer.url.replace(/\/$/, '');

  test('the page and its three modules are served as themselves', async () => {
    for (const [route, needle] of [
      ['/', 'id="grid"'],
      ['/app.mjs', 'IntersectionObserver'],
      ['/viewer.mjs', 'parseGlb'],
      ['/styles.css', '.card'],
    ]) {
      const response = await fetch(`${base()}${route}`);
      assert.equal(response.status, 200, `${route} must be served`);
      const body = await response.text();
      assert.equal(body.includes(needle), true, `${route} must contain ${needle}`);
    }
  });

  test('info reports the counts the publisher wrote', async () => {
    const info = await (await fetch(`${base()}/api/info`)).json();
    assert.equal(info.ok, true);
    assert.equal(info.assetCount > 0, true);
    assert.equal(info.semanticCardCount, info.assetCount, 'every published asset must have a card');
    assert.equal(Object.keys(info.categoryCounts).length > 0, true);
  });

  test('the list is filtered, paged and never claims a category it lacks', async () => {
    const all = await (await fetch(`${base()}/api/assets?limit=200`)).json();
    assert.equal(all.ok, true);
    assert.equal(all.total, all.assets.length);

    const paged = await (await fetch(`${base()}/api/assets?limit=2&offset=1`)).json();
    assert.equal(paged.assets.length, 2);
    assert.deepEqual(
      paged.assets.map((asset) => asset.assetId),
      all.assets.slice(1, 3).map((asset) => asset.assetId),
    );

    const categoryType = all.assets[0].categoryType;
    const filtered = await (
      await fetch(`${base()}/api/assets?limit=200&categoryType=${encodeURIComponent(categoryType)}`)
    ).json();
    assert.equal(filtered.assets.every((asset) => asset.categoryType === categoryType), true);

    const missing = await (await fetch(`${base()}/api/assets?q=zzz-no-such-asset`)).json();
    assert.equal(missing.total, 0);
    assert.deepEqual(missing.assets, []);
  });

  test('a detail request returns the passport, the card and the neighbours', async () => {
    const list = await (await fetch(`${base()}/api/assets?limit=1`)).json();
    const assetId = list.assets[0].assetId;
    const detail = await (await fetch(`${base()}/api/assets/${encodeURIComponent(assetId)}`)).json();
    assert.equal(detail.ok, true);
    assert.equal(detail.entry.assetId, assetId);
    assert.equal(typeof detail.passport.geometry.triangleCount, 'number');
    assert.equal(detail.semanticCard.assetId, assetId);
    assert.equal(Array.isArray(detail.neighbours), true);
    assert.match(detail.meshUrl, /^\/files\/Library\/.+\.glb$/);
  });

  test('the mesh is served as a real GLB container', async () => {
    const list = await (await fetch(`${base()}/api/assets?limit=1`)).json();
    const asset = list.assets[0];
    const response = await fetch(`${base()}/files/${asset.relativePath}/mesh.glb`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'model/gltf-binary');
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 4)], [0x67, 0x6c, 0x54, 0x46], 'the payload must start with "glTF"');
  });

  test('an unknown asset is a 404, not an empty object', async () => {
    const response = await fetch(`${base()}/api/assets/no-such-asset`);
    assert.equal(response.status, 404);
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, 'ASSET_NOT_FOUND');
  });
});

/* ------------------------------------------------------------------------- */
/* 2b. The context budget                                                    */
/* ------------------------------------------------------------------------- */

describe('preview contexts', () => {
  test('the page creates exactly one WebGL context, not one per tile', async () => {
    // This is the bug that made some cards blank: a browser keeps only a handful of live WebGL
    // contexts and silently drops the rest, so a grid that asked for one per card rendered the first
    // screenful and left the remainder empty. Context count must be independent of tile count.
    const viewerSource = readFileSync(join(REPOSITORY_ROOT, 'plugins/asset_library_viewer/web/viewer.mjs'), 'utf8');
    const appSource = readFileSync(join(REPOSITORY_ROOT, 'plugins/asset_library_viewer/web/app.mjs'), 'utf8');

    // Exactly one GL context in the renderer; the only other context anywhere is the 2D one a tile
    // uses to receive the copied pixels.
    const webglContexts = viewerSource.match(/getContext\('webgl2'/g) ?? [];
    assert.equal(webglContexts.length, 1, 'viewer.mjs must create exactly one WebGL context');
    const allContexts = viewerSource.match(/getContext\('([a-z0-9]+)'/g) ?? [];
    assert.deepEqual(allContexts, ["getContext('webgl2'", "getContext('2d'"]);

    // The page never touches a rendering context at all: it borrows the renderer and hands it a canvas
    // whose pixels are copied in. That is what keeps tile count out of the context budget.
    assert.equal(appSource.includes('getContext('), false, 'the page must not create any context');
    assert.equal(appSource.includes('webgl2'), false, 'the page must not name a GL context type');
  });

  test('each tile is offered the reference albedo its slots recorded', async () => {
    // The imported look is what makes a tile recognisable, so the list payload carries it - but only
    // as a REFERENCE, and only where the passport actually recorded one.
    const list = await (await fetch(`${viewer.url.replace(/\/$/, '')}/api/assets?limit=200`)).json();
    const withTexture = list.assets.filter((asset) =>
      asset.slots.some((slot) => typeof slot.albedoUrl === 'string'),
    );
    assert.equal(withTexture.length > 0, true, 'the fixture must publish at least one textured asset');

    for (const asset of list.assets) {
      assert.equal(Array.isArray(asset.slots), true);
      assert.equal(asset.slotCount, asset.slots.length);
      for (const slot of asset.slots) {
        for (const url of [slot.albedoUrl, slot.normalUrl, slot.ormUrl]) {
          if (url !== null) {
            assert.match(url, /^\/files\/Library\/Shared\/Textures\/[0-9a-f]{12}\.png$/);
          }
        }
        // The scalar factors travel with the maps; a slot with no ORM must still preview at its
        // declared roughness rather than at an invented default.
        assert.equal(typeof slot.roughnessFactor, 'number');
        assert.equal(typeof slot.metallicFactor, 'number');
        assert.equal(slot.roughnessFactor >= 0 && slot.roughnessFactor <= 1, true);
      }
    }
  });

  test('a recorded reference texture is actually served at the url the tile is given', async () => {
    const base = viewer.url.replace(/\/$/, '');
    const list = await (await fetch(`${base}/api/assets?limit=200`)).json();
    const asset = list.assets.find((candidate) =>
      candidate.slots.some((slot) => typeof slot.albedoUrl === 'string'),
    );
    const url = asset.slots.map((slot) => slot.albedoUrl).find((candidate) => typeof candidate === 'string');
    const response = await fetch(`${base}${url}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'the payload must be a PNG');
  });

  test('the tile hands GPU buffers back when it leaves the viewport', () => {
    const appSource = readFileSync(join(REPOSITORY_ROOT, 'plugins/asset_library_viewer/web/app.mjs'), 'utf8');
    assert.equal(appSource.includes('renderer.release(handle)'), true);
    assert.equal(appSource.includes('renderer.upload('), true);
  });
});

/* ------------------------------------------------------------------------- */
/* 3. Refusals                                                              */
/* ------------------------------------------------------------------------- */

describe('refusals', () => {
  test('a path that leaves the library is refused', () => {
    assert.equal(resolveLibraryFile(LIBRARY_ROOT, '../outside.txt'), null);
    assert.equal(resolveLibraryFile(LIBRARY_ROOT, 'Library/../../outside.txt'), null);
    assert.equal(resolveLibraryFile(LIBRARY_ROOT, '..%2f..%2foutside.txt'), null);
    assert.equal(resolveLibraryFile(LIBRARY_ROOT, 'no-such-file.glb'), null);
  });

  test('a traversal request is answered with one 404, indistinguishable from a missing file', async () => {
    const base = viewer.url.replace(/\/$/, '');
    // Only the percent-encoded forms survive the client's own normalisation and reach the server; the
    // dotted forms are collapsed by `fetch` before they are sent, and must be refused just the same.
    const traversals = [
      '/files/%2e%2e/package.json',
      '/files/Library/%2e%2e/%2e%2e/package.json',
      '/files/..%2f..%2fpackage.json',
    ];
    for (const route of traversals) {
      const response = await fetch(`${base}${route}`, { redirect: 'manual' });
      assert.equal(response.status, 404, `${route} must not be served`);
      const payload = await response.json();
      assert.equal(payload.ok, false);
    }
  });

  test('only GET and HEAD are accepted', async () => {
    const base = viewer.url.replace(/\/$/, '');
    const response = await fetch(`${base}/api/info`, { method: 'POST' });
    assert.equal(response.status, 405);
  });

  test('an unknown route is a JSON 404 rather than an empty page', async () => {
    const base = viewer.url.replace(/\/$/, '');
    const response = await fetch(`${base}/nope`);
    assert.equal(response.status, 404);
    const payload = await response.json();
    assert.equal(payload.ok, false);
  });
});

/* ------------------------------------------------------------------------- */
/* 4. The view model on its own                                              */
/* ------------------------------------------------------------------------- */

describe('view model', () => {
  test('a search matches keywords as well as the name', () => {
    const library = loadLibrary(LIBRARY_ROOT);
    const byName = listAssets(library, { q: 'rock' });
    assert.equal(byName.total > 0, true);
    for (const asset of byName.assets) {
      const haystack = `${asset.assetName} ${asset.assetId} ${asset.keywords.join(' ')}`.toLowerCase();
      assert.equal(haystack.includes('rock'), true);
    }
  });

  test('the list carries the semantic profile so a tile can be grouped without a second request', () => {
    const library = loadLibrary(LIBRARY_ROOT);
    const listed = listAssets(library, { limit: 200 });
    for (const asset of listed.assets) {
      assert.equal(typeof asset.semanticProfileType, 'string');
      assert.equal(asset.usageSummary.length > 0, true);
    }
  });
});