// Shared scenes for the C17 rebuild suite.
//
// Every scene is built from the fixture writer, so the assets under test are
// real GLB containers with real PNG payloads, and every path is produced by
// `node:os` at run time.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createLocalTexturePort } from '../../../plugins/asset-compiler/bindings/index.mjs';
import {
  buildGlb,
  digestOf,
  gridMesh,
  gridMeshWithSecondUv,
  makeTexture,
  temporaryDirectory,
  writeFileUnder,
} from './fixtures.mjs';

/** A sampler whose collapse onto Blender's model loses nothing. */
export const LINEAR_CLAMP = Object.freeze({ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 });
export const NEAREST_REPEAT = Object.freeze({ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 });
export const LINEAR_MIRROR = Object.freeze({ magFilter: 9729, minFilter: 9729, wrapS: 33648, wrapT: 33648 });

export const WOOD_ALPHA_CUTOFF = 0.35;
export const WOOD_BASE_COLOR_FACTOR = Object.freeze([0.8, 0.75, 0.7, 0.6]);

/**
 * The textured scene: one material slot, three texture channels, alpha mask.
 *
 * The three textures have distinct bytes and distinct samplers, so a rebuild
 * that confused two of them — or reused one sampler for all three — would be
 * visible in the assertions rather than hidden by symmetry.
 */
export function buildTexturedScene(t, options = {}) {
  const { indexWidth = 2, label = 'textured', uvSetCount = 1, channels = ['BaseColor', 'Normal', 'MetallicRoughness'] } = options;
  const root = temporaryDirectory(t, label);
  const bank = join(root, 'bank');
  const textures = {
    BaseColor: { relativePath: 'props/wood/albedo.png', bytes: makeTexture(1), sampler: LINEAR_CLAMP, colorSpaceType: 'sRGB' },
    Normal: { relativePath: 'props/wood/normal.png', bytes: makeTexture(2), sampler: NEAREST_REPEAT, colorSpaceType: 'NonColor' },
    MetallicRoughness: { relativePath: 'props/wood/roughness.png', bytes: makeTexture(3), sampler: LINEAR_MIRROR, colorSpaceType: 'NonColor' },
    Occlusion: { relativePath: 'props/wood/ao.png', bytes: makeTexture(4), sampler: LINEAR_CLAMP, colorSpaceType: 'NonColor' },
    Emissive: { relativePath: 'props/wood/glow.png', bytes: makeTexture(5), sampler: LINEAR_CLAMP, colorSpaceType: 'sRGB' },
  };
  for (const entry of Object.values(textures)) {
    writeFileUnder(bank, entry.relativePath, entry.bytes);
    entry.contentDigest = digestOf(entry.bytes);
    entry.assetId = `asset:wood-${entry.relativePath.split('/').pop()}`;
  }

  const sourcePath = join(root, 'wood.glb');
  const baseMesh = gridMesh(2, 2);
  const uvSets = uvSetCount === 0 ? [] : uvSetCount === 1 ? baseMesh.uvSets : gridMeshWithSecondUv(2, 2).uvSets;
  writeFileSync(
    sourcePath,
    buildGlb({ ...baseMesh, uvSets, indexWidth, materialNames: ['MatWood'], meshName: 'WoodMesh', nodeName: 'WoodNode' }),
  );

  const port = createLocalTexturePort({ endpointId: 'bank', rootDirectory: bank });
  if (port.statusType !== 'Ok') throw new Error(`the fixture bank could not be opened: ${JSON.stringify(port.diagnostics)}`);

  const declared = {};
  for (const channelType of channels) {
    const entry = textures[channelType];
    declared[channelType] = {
      assetId: entry.assetId,
      contentDigest: entry.contentDigest,
      sourceOrigin: { endpointId: 'bank', relativePath: entry.relativePath },
      colorSpaceType: entry.colorSpaceType,
      uvChannel: 0,
      sampler: { ...entry.sampler },
      displayName: entry.relativePath.split('/').pop(),
      ...(channelType === 'Normal' ? { scale: 1 } : {}),
      ...(channelType === 'Occlusion' ? { strength: 1 } : {}),
    };
  }

  const table = {
    tableVersion: 1,
    assetId: 'asset:wood-source',
    slots: [
      {
        slotIndex: 0,
        materialName: 'MatWood',
        modeType: 'Textured',
        alphaModeType: 'Mask',
        alphaCutoff: WOOD_ALPHA_CUTOFF,
        doubleSided: true,
        baseColorFactor: [...WOOD_BASE_COLOR_FACTOR],
        textures: declared,
      },
    ],
  };

  return { root, bank, sourcePath, textures, table, port: port.value, outputDirectory: (name = 'out') => join(root, name) };
}

/** The solid colour scene: one material slot, no texture at all. */
export function buildSolidScene(t) {
  const root = temporaryDirectory(t, 'solid');
  const sourcePath = join(root, 'stone.glb');
  writeFileSync(
    sourcePath,
    buildGlb({
      ...gridMesh(1, 1),
      indexWidth: 2,
      materialNames: ['MatStone'],
      meshName: 'StoneMesh',
      nodeName: 'StoneNode',
      extraMaterials: [],
    }),
  );
  const table = {
    tableVersion: 1,
    assetId: 'asset:stone-source',
    slots: [
      {
        slotIndex: 0,
        materialName: 'MatStone',
        modeType: 'SolidColor',
        alphaModeType: 'Opaque',
        doubleSided: false,
        solidColorFactor: [0.55, 0.42, 0.31, 1],
        roughness: 0.62,
        metallic: 0.08,
      },
    ],
  };
  return { root, sourcePath, table, outputDirectory: (name = 'out') => join(root, name) };
}

/** Read back the one number a tests needs from a report without a helper package. */
export function codesOf(lossReport) {
  return lossReport.entries.map((entry) => entry.code).sort();
}
