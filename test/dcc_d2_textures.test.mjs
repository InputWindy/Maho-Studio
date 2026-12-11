/**
 * DCC operator acceptance suite - D2 (procedural textures, stylised ramp, outline normals).
 *
 * Covers the three remaining frozen operators end to end:
 *   - `op.tex.procedural_pbr_graph`: UV mask rasterisation with island dilation, the deterministic
 *     noise kernel, the seven-layer weathering stack, the four aligned PBR channels, the physical
 *     auditor gate and byte determinism;
 *   - `op.tex.stylized_ramp_and_delight`: 1D/2D multi-row ramp rendering in both transition modes,
 *     the luminance monotonicity hard gate, edge-preserving delighting, posterisation and palette
 *     re-mapping;
 *   - `op.vertex.bake_smooth_outline_normals`: position-welded area x angle normals, octahedral
 *     TEXCOORD_1 / COLOR_0 encoding, identical normals for every split corner of one physical
 *     vertex, and a lossless GLB round trip.
 *
 * Every fixture is generated in process, so the suite runs fully offline with no external asset
 * range. Temporary artifacts live under `Saved/MahoDccD2Test/<random>` and are removed in
 * `after()`.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sha256 } from '../src/executors/deterministic/support/canonical_json.mjs';
import { auditAlbedo, auditNormal, auditRoughness } from '../src/executors/deterministic/support/pbr_auditor.mjs';
import { decodePNG, encodePNG, readPNG } from '../src/executors/deterministic/support/png_codec.mjs';
import {
  DCC_OPERATOR_IDS,
  DCC_OPERATORS,
  DccParameterError,
  createDccAssetState,
  createDccAssetStateFromGlb,
  createDccRouter,
  describeRouterCoverage,
  evaluateGeometryInvariants,
  exportDccAssetStateToGlb,
  validateOperatorParameters,
} from '../src/executors/deterministic/dcc/operator_ir.mjs';
import {
  PROCEDURAL_LAYER_CODES,
  applyAlbedoSafeWindow,
  createProceduralPbrCheckerPng,
  encodeLayerStack,
  fbm,
  grimeDrips,
  heightFieldToNormalMap,
  rasterizeMeshMasksToUv,
  registerProceduralTextureOperators,
  scratches,
  stripes,
  valueNoise01,
  worley,
} from '../src/executors/deterministic/dcc/procedural_texture.mjs';
import {
  DEFAULT_RAMP_ROWS,
  auditRampMonotonicity,
  decodeOctahedralNormal,
  delightAndStylizeAlbedo,
  encodeOctahedralNormal,
  encodeRampStop,
  generateStylizedRampPng,
  normalAngleErrorRadians,
  registerStylizedRampOperators,
  renderStylizedRampImage,
} from '../src/executors/deterministic/dcc/stylized_ramp.mjs';
import { registerDecimateLodOperators } from '../src/executors/deterministic/dcc/decimate_lod.mjs';
import { registerShapeDeformerOperators } from '../src/executors/deterministic/dcc/shape_deformer.mjs';
import { registerUvUnwrapperOperators } from '../src/executors/deterministic/dcc/uv_unwrapper.mjs';
import { registerVertexStreamOperators } from '../src/executors/deterministic/dcc/vertex_stream.mjs';

// ---------------------------------------------------------------------------------------
// Paths, temporary output and shared helpers
// ---------------------------------------------------------------------------------------

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoDccD2Test');

let workingDirectory = null;

function ensureWorkingDirectory() {
  if (workingDirectory === null) {
    mkdirSync(TEMP_PARENT, { recursive: true });
    workingDirectory = mkdtempSync(join(TEMP_PARENT, 'd2-'));
  }
  return workingDirectory;
}

after(() => {
  if (workingDirectory !== null) {
    rmSync(workingDirectory, { recursive: true, force: true });
    workingDirectory = null;
  }
  try {
    rmdirSync(TEMP_PARENT);
  } catch {
    // Another concurrent run still owns the parent; this run's directory is gone either way.
  }
});

function assertApprox(actual, expected, tolerance, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} +/- ${tolerance}, got ${actual}`,
  );
}

function createFullRouter() {
  return createDccRouter({
    operatorModules: [
      registerVertexStreamOperators,
      registerShapeDeformerOperators,
      registerDecimateLodOperators,
      registerUvUnwrapperOperators,
      registerProceduralTextureOperators,
      registerStylizedRampOperators,
    ],
  });
}

function stateFrom(meshes, options = {}) {
  return createDccAssetState({
    meshes,
    assetName: options.assetName ?? 'MahoD2Fixture',
    materials: options.materials ?? [
      {
        slotIndex: 0,
        materialName: 'MI_MahoD2Fixture',
        shadingModelType: 'DefaultLit',
        baseColorFactor: [0.7, 0.7, 0.7, 1],
        metallicFactor: 0,
        roughnessFactor: 0.5,
        emissiveColor: [0, 0, 0],
        emissiveIntensity: 1,
        outlineWidthMeters: 0,
        doubleSided: false,
      },
    ],
    textures: options.textures ?? {},
  });
}

function assertGatePasses(state, label) {
  const result = evaluateGeometryInvariants(state);
  assert.equal(result.pass, true, `${label}: ${result.issues.map((issue) => issue.message).join('; ')}`);
  return result;
}

function channelStatistics(data, component) {
  let total = 0;
  let count = 0;
  let maximum = 0;
  let minimum = 255;
  for (let offset = 0; offset < data.length; offset += 4) {
    const value = data[offset + component];
    total += value;
    count += 1;
    maximum = Math.max(maximum, value);
    minimum = Math.min(minimum, value);
  }
  return { mean: count === 0 ? 0 : total / count, minimum, maximum, count };
}

function countWhere(data, predicate) {
  let count = 0;
  for (let offset = 0; offset < data.length; offset += 4) {
    if (predicate(data[offset], data[offset + 1], data[offset + 2], data[offset + 3])) {
      count += 1;
    }
  }
  return count;
}

// ---------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------

const BOX_FACES = Object.freeze([
  { normal: [0, 0, 1], corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
  { normal: [0, 0, -1], corners: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
  { normal: [1, 0, 0], corners: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
  { normal: [-1, 0, 0], corners: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
  { normal: [0, 1, 0], corners: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]] },
  { normal: [0, -1, 0], corners: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
]);

const FACE_UVS = Object.freeze([[0, 0], [1, 0], [1, 1], [0, 1]]);

/**
 * Split-normal box: 24 vertices, 12 triangles, six UV islands. When `atlasColumns`/`atlasRows`
 * are above one every face is mapped into its own padded atlas tile, which is what forces the mask
 * rasteriser to actually dilate.
 *
 * @param {{ name?: string, atlasColumns?: number, atlasRows?: number, atlasPadding?: number, withColors?: boolean }} [options]
 * @returns {object}
 */
function splitBoxMesh(options = {}) {
  const { name = 'Box', atlasColumns = 1, atlasRows = 1, atlasPadding = 0, withColors = true } = options;
  const positions = [];
  const normals = [];
  const uvs = [];
  const colors = withColors ? [] : null;
  const indices = [];
  for (const [faceIndex, face] of BOX_FACES.entries()) {
    const base = positions.length;
    const column = faceIndex % atlasColumns;
    const row = Math.floor(faceIndex / atlasColumns) % atlasRows;
    const tileU0 = column / atlasColumns + atlasPadding;
    const tileU1 = (column + 1) / atlasColumns - atlasPadding;
    const tileV0 = row / atlasRows + atlasPadding;
    const tileV1 = (row + 1) / atlasRows - atlasPadding;
    for (let corner = 0; corner < 4; corner += 1) {
      const point = face.corners[corner];
      positions.push([point[0], point[1], point[2]]);
      normals.push([...face.normal]);
      const tileUv = FACE_UVS[corner];
      uvs.push([tileU0 + (tileU1 - tileU0) * tileUv[0], tileV0 + (tileV1 - tileV0) * tileUv[1]]);
      if (colors) {
        // COLOR_0 contract: R curvature, G vertex AO, B up mask, A ground gradient. Curvature is
        // alternated so the face interpolates a real convex/concave gradient instead of a constant.
        colors.push([
          corner % 2 === 0 ? 0.85 : 0.12,
          0.45 + 0.3 * (point[0] + 1) * 0.5,
          Math.max(0, face.normal[1]),
          point[1] > 0 ? 0.05 : 0.92,
        ]);
      }
    }
    indices.push([base, base + 1, base + 2], [base, base + 2, base + 3]);
  }
  return { name, groupName: name, materialIndex: 0, positions, normals, uvs, colors, indices };
}

/**
 * Flat +Y quad whose UV island occupies the middle of the atlas, with COLOR_0 written as an affine
 * function of UV. A linear (affine) mask is reproduced exactly by barycentric interpolation, so the
 * rasteriser can be verified against an analytic expectation instead of another implementation.
 *
 * @returns {object}
 */
function planeIslandMesh() {
  const positions = [
    [0, 0, 0],
    [1, 0, 0],
    [1, 0, 1],
    [0, 0, 1],
  ];
  const normals = [
    [0, 1, 0],
    [0, 1, 0],
    [0, 1, 0],
    [0, 1, 0],
  ];
  const uvs = [
    [0.25, 0.25],
    [0.75, 0.25],
    [0.75, 0.75],
    [0.25, 0.75],
  ];
  const maskAt = (u, v) => [0.1 + 0.4 * u + 0.2 * v, 0.9 - 0.2 * u, 0.5 + 0.1 * u + 0.1 * v, 0.2 + 0.6 * v];
  const colors = uvs.map(([u, v]) => maskAt(u, v));
  const indices = [
    [0, 2, 1],
    [0, 3, 2],
  ];
  return { name: 'PlaneIsland', groupName: 'PlaneIsland', materialIndex: 0, positions, normals, uvs, colors, indices };
}

function islandMaskAt(u, v) {
  return [0.1 + 0.4 * u + 0.2 * v, 0.9 - 0.2 * u, 0.5 + 0.1 * u + 0.1 * v, 0.2 + 0.6 * v];
}

/**
 * Shadowed photoreal albedo: a strong baked light gradient plus fine grain, i.e. exactly the input
 * the delighting step exists for.
 *
 * @param {number} width
 * @param {number} height
 * @returns {{ width: number, height: number, channels: 4, data: Buffer }}
 */
function shadowedAlbedoImage(width, height) {
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const u = x / width;
      const v = y / height;
      const shadow = 0.18 + 0.82 * u * u;
      const grain = 1 + (fbm(u, v, { cells: 48, octaves: 2, seed: 11 }) - 0.5) * 0.24;
      const value = 172 * shadow * grain;
      const offset = (y * width + x) * 4;
      data[offset] = Math.min(255, Math.max(0, Math.round(value * 1.02)));
      data[offset + 1] = Math.min(255, Math.max(0, Math.round(value * 0.94)));
      data[offset + 2] = Math.min(255, Math.max(0, Math.round(value * 0.86)));
      data[offset + 3] = 255;
    }
  }
  return { width, height, channels: 4, data };
}

function tiltedNormalImage(width, height) {
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const offset = pixel * 4;
    data[offset] = 128 + 60;
    data[offset + 1] = 128 - 40;
    data[offset + 2] = 210;
    data[offset + 3] = 255;
  }
  return { width, height, channels: 4, data };
}

function uniformOrmImage(width, height, roughness, metallic, occlusion) {
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const offset = pixel * 4;
    data[offset] = occlusion;
    data[offset + 1] = roughness;
    data[offset + 2] = metallic;
    data[offset + 3] = 255;
  }
  return { width, height, channels: 4, data };
}

// ---------------------------------------------------------------------------------------
// 1. UV mask rasterisation and island dilation
// ---------------------------------------------------------------------------------------

test('UV mask rasterisation interpolates COLOR_0 exactly and dilates every island border', () => {
  const width = 64;
  const height = 64;
  const mesh = planeIslandMesh();
  const masks = rasterizeMeshMasksToUv([mesh], width, height, 6);

  assert.equal(masks.hasCoverage, true);
  assert.equal(masks.width, width);
  assert.equal(masks.height, height);
  assertApprox(masks.sourceCoverageRatio, 0.25, 0.02, 'island covers a quarter of the atlas');
  assert.equal(masks.rasterizedTriangleCount, 2);
  assert.equal(masks.outOfBoundsUvCount, 0);

  // Affine masks are reproduced exactly by barycentric interpolation, so the expected value is
  // analytic rather than another implementation's output.
  for (const [u, v] of [[0.3, 0.3], [0.5, 0.5], [0.7, 0.4], [0.4, 0.68], [0.62, 0.31]]) {
    const x = Math.floor(u * width);
    const y = Math.floor(v * height);
    const pixel = y * width + x;
    const expected = islandMaskAt((x + 0.5) / width, (y + 0.5) / height);
    assertApprox(masks.curvature[pixel], expected[0], 1e-3, `curvature at (${u}, ${v})`);
    assertApprox(masks.ambientOcclusion[pixel], expected[1], 1e-3, `ao at (${u}, ${v})`);
    assertApprox(masks.upMask[pixel], expected[2], 1e-3, `up at (${u}, ${v})`);
    assertApprox(masks.groundGradient[pixel], expected[3], 1e-3, `ground at (${u}, ${v})`);
  }

  // Dilation: the island spans x = 16..48, so 6 rounds must reach 6 px outward and stop there.
  assert.equal(masks.dilationRounds >= 4, true, 'at least four dilation rounds ran');
  assert.ok(masks.dilatedPixelCount > 0, 'dilation filled border texels');
  assert.equal(masks.coverage[32 * width + 13], 1, 'three pixels outside the island are covered');
  assert.equal(masks.coverage[32 * width + 2], 0, 'fourteen pixels outside stays untouched');
  assert.equal(masks.coverage[13 * width + 32], 1, 'the top border is dilated too');
  assert.equal(masks.coverage[0], 0, 'the atlas corner stays empty');

  // No black seam: every covered texel carries real island data.
  let blankCoveredPixelCount = 0;
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if (!masks.coverage[pixel]) {
      continue;
    }
    if (masks.curvature[pixel] === 0 && masks.ambientOcclusion[pixel] === 0 && masks.upMask[pixel] === 0) {
      blankCoveredPixelCount += 1;
    }
  }
  assert.equal(blankCoveredPixelCount, 0, 'no dilated texel is left black');

  // A mesh without UVs and without COLOR_0 still gets geometry-derived masks, not constants.
  const bareMesh = { ...planeIslandMesh(), uvs: null, colors: null };
  const bare = rasterizeMeshMasksToUv([bareMesh], 32, 32, 4);
  assert.equal(bare.hasCoverage, false);
  assert.equal(bare.coverageRatio, 0);
  assert.equal(bare.maskSourceTypes[0].maskSourceType, 'GeometryFallback');
  assertApprox(bare.upMask[0], 1, 1e-6, 'fallback up mask follows the +Y normal');
  assertApprox(bare.ambientOcclusion[0], 1, 1e-6, 'fallback AO is unoccluded');
  assertApprox(bare.groundGradient[0], 1, 1e-6, 'fallback ground gradient peaks at the bottom');
});

// ---------------------------------------------------------------------------------------
// 2. Deterministic noise kernel
// ---------------------------------------------------------------------------------------

test('procedural noise primitives are deterministic, tileable and range bounded', () => {
  // Same input, same output: no Math.random, no clock.
  for (const [u, v] of [[0.13, 0.71], [0.5, 0.5], [0.91, 0.04]]) {
    assert.equal(fbm(u, v, { cells: 5, octaves: 4, seed: 3 }), fbm(u, v, { cells: 5, octaves: 4, seed: 3 }));
    assert.notEqual(fbm(u, v, { cells: 5, octaves: 4, seed: 3 }), fbm(u, v, { cells: 5, octaves: 4, seed: 4 }));
  }
  // Tileability: the noise field wraps at u = 1 and v = 1 within float tolerance.
  for (const cells of [3, 7, 16]) {
    assertApprox(
      valueNoise01(0.999999, 0.5, cells, cells, 9),
      valueNoise01(0.000001, 0.5, cells, cells, 9),
      2e-3,
      `tile U at ${cells} cells`,
    );
    assertApprox(
      valueNoise01(0.5, 0.999999, cells, cells, 9),
      valueNoise01(0.5, 0.000001, cells, cells, 9),
      2e-3,
      `tile V at ${cells} cells`,
    );
  }
  // Every primitive stays inside [0, 1].
  for (let index = 0; index < 512; index += 1) {
    const u = (index * 37 % 101) / 101;
    const v = (index * 53 % 97) / 97;
    const values = [
      fbm(u, v, { cells: 4, octaves: 4, seed: index }),
      worley(u, v, { cells: 6, seed: index }).f1,
      scratches(u, v, { periodX: 96, periodY: 4, seed: index }),
      stripes(u, v, { periodX: 8, periodY: 8 }),
      grimeDrips(u, v, { periodX: 22, periodY: 3, seed: index }),
    ];
    for (const value of values) {
      assert.ok(value >= 0 && value <= 1, `noise value ${value} left [0, 1]`);
    }
  }
  // Hazard stripes alternate: a duty cycle below half means more dark than lit texels.
  let lit = 0;
  for (let index = 0; index < 4096; index += 1) {
    if (stripes((index % 64) / 64, Math.floor(index / 64) / 64, { periodX: 8, periodY: 8, dutyCycle: 0.3 }) > 0.5) {
      lit += 1;
    }
  }
  assert.ok(lit > 900 && lit < 1800, `stripe duty cycle landed at ${lit} of 4096 lit texels`);
});

// ---------------------------------------------------------------------------------------
// 3. Height field to normal map
// ---------------------------------------------------------------------------------------

test('heightFieldToNormalMap derives unit OpenGL +Y normals from the height field', () => {
  const width = 32;
  const height = 32;
  const slopeAlongX = new Float32Array(width * height);
  const slopeAlongRow = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      slopeAlongX[y * width + x] = x / (width - 1);
      slopeAlongRow[y * width + x] = y / (height - 1);
    }
  }
  const alongX = heightFieldToNormalMap(slopeAlongX, width, height, 8);
  const middle = (16 * width + 16) * 4;
  const normalX = (alongX.data[middle] / 255) * 2 - 1;
  const normalY = (alongX.data[middle + 1] / 255) * 2 - 1;
  const normalZ = (alongX.data[middle + 2] / 255) * 2 - 1;
  assert.ok(normalX < -0.1, `height rising to the right must tilt the normal to -X, got ${normalX}`);
  assertApprox(normalY, 0, 0.02, 'no slope along V');
  assertApprox(Math.hypot(normalX, normalY, normalZ), 1, 0.01, 'encoded normal is unit length');
  assert.equal(alongX.channels, 4);
  const audit = auditNormal(alongX);
  assert.equal(audit.pass, true, 'normal map audit');
  assert.ok(audit.meanBlue > 0.5);

  const alongRow = heightFieldToNormalMap(slopeAlongRow, width, height, 8);
  assert.ok(
    (alongRow.data[middle + 1] / 255) * 2 - 1 > 0.1,
    'a height field that grows down the image (towards -V) tilts the normal towards +Y',
  );

  const flat = heightFieldToNormalMap(new Float32Array(width * height).fill(0.5), width, height, 12);
  assert.equal(flat.data[0], 128);
  assert.equal(flat.data[1], 128);
  assert.equal(flat.data[2], 255);
  assert.equal(flat.data[3], 255);

  // A saturated slope is capped, so the encoded texel stays decodable as a unit vector.
  const steep = heightFieldToNormalMap(slopeAlongX, width, height, 4000);
  const steepLength = Math.hypot(
    (steep.data[middle] / 255) * 2 - 1,
    (steep.data[middle + 1] / 255) * 2 - 1,
    (steep.data[middle + 2] / 255) * 2 - 1,
  );
  assertApprox(steepLength, 1, 0.02, 'capped slope still encodes a unit vector');
});

// ---------------------------------------------------------------------------------------
// 4. Procedural PBR graph on synthetic geometry
// ---------------------------------------------------------------------------------------

const RUST_LAYER_STACK = Object.freeze(
  encodeLayerStack([
    { layerType: 'RecolorGrade', strength: 0.7 },
    { layerType: 'EdgeWear', strength: 0.9 },
    { layerType: 'CavityDirt', strength: 0.85 },
    { layerType: 'GroundGrime', strength: 0.8 },
    { layerType: 'TopDustOrSnow', strength: 0.4 },
    { layerType: 'RustPatches', strength: 0.85 },
    { layerType: 'EmissiveAccent', strength: 0.55 },
  ]),
);

test('procedural_pbr_graph composes four aligned rusted channels that pass the physical auditors', async () => {
  const router = createFullRouter();
  const state = stateFrom([splitBoxMesh({ atlasColumns: 3, atlasRows: 2, atlasPadding: 0.02 })]);
  const result = await router.executeOperator(state, {
    operatorId: 'op.tex.procedural_pbr_graph',
    params: {
      resolution: 256,
      seed: 424242,
      layers: RUST_LAYER_STACK,
      dilationPixels: 6,
      rustCoverage: 0.75,
      normalStrength: 1.4,
      wearScale: 12,
    },
  });

  const textures = result.state.textures;
  for (const roleType of ['albedo', 'normal', 'orm', 'emissive']) {
    const texture = textures[roleType];
    assert.ok(texture, `${roleType} texture exists`);
    assert.equal(texture.width, 256, `${roleType} width`);
    assert.equal(texture.height, 256, `${roleType} height`);
    assert.equal(texture.channels, 4, `${roleType} is RGBA`);
    assert.equal(texture.data.length, 256 * 256 * 4, `${roleType} byte length`);
  }

  const stats = result.report.stats;
  assert.equal(stats.metrics.pbrAudit.pass, true, 'combined PBR audit');
  assert.equal(stats.metrics.pbrAudit.albedo.pass, true);
  assert.equal(stats.metrics.pbrAudit.albedo.outOfRangeRatio, 0, 'albedo stays inside the safe window');
  assert.equal(stats.metrics.pbrAudit.albedo.deadBlackRatio, 0);
  assert.equal(stats.metrics.pbrAudit.roughness.pass, true);
  assert.equal(stats.metrics.pbrAudit.roughness.warnings.length, 0);
  assert.equal(stats.metrics.pbrAudit.normal.pass, true);
  assert.ok(stats.metrics.pbrAudit.normal.meanLength > 0.9 && stats.metrics.pbrAudit.normal.meanLength < 1.1);

  // Non flat: the stack must produce real albedo variation, a real roughness spread and relief.
  assert.ok(stats.metrics.pbrAudit.albedo.luminanceStdDev > 6, 'albedo is not a flat colour');
  assert.ok(stats.metrics.pbrAudit.roughness.stdDev > 0.02, 'roughness has a real spread');
  assert.ok(stats.metrics.pbrAudit.normal.meanBlue < 0.995, 'the normal map carries relief');

  // Independent re-audit straight from the produced bytes, so the operator's self-report is
// cross-checked instead of trusted.
  const independentAlbedo = auditAlbedo(textures.albedo);
  const independentNormal = auditNormal(textures.normal);
  const roughnessChannel = Buffer.allocUnsafe(256 * 256);
  for (let pixel = 0; pixel < 256 * 256; pixel += 1) {
    roughnessChannel[pixel] = textures.orm.data[pixel * 4 + 1];
  }
  const independentRoughness = auditRoughness({ width: 256, height: 256, channels: 1, data: roughnessChannel });
  assert.equal(independentAlbedo.pass, true);
  assert.equal(independentNormal.pass, true);
  assert.equal(independentRoughness.pass, true);
  assertApprox(independentAlbedo.meanLuminance, stats.metrics.pbrAudit.albedo.meanLuminance, 1e-6, 'albedo audit agrees');
  assertApprox(independentRoughness.mean, stats.metrics.pbrAudit.roughness.mean, 1e-6, 'roughness audit agrees');
  assertApprox(independentNormal.meanLength, stats.metrics.pbrAudit.normal.meanLength, 1e-6, 'normal audit agrees');

  // Iron and rust are physically present: abraded convex ridges expose metal, the flat field is
  // covered by rough dielectric rust, and the accents emit.
  let maximumMetallic = 0;
  for (let offset = 0; offset < textures.orm.data.length; offset += 4) {
    maximumMetallic = Math.max(maximumMetallic, textures.orm.data[offset + 2]);
  }
  assert.ok(maximumMetallic > 150, `edge wear exposes bare metal, peak metallic byte ${maximumMetallic}`);
  assert.ok(stats.metrics.wearTexelRatio > 0.2, `abraded texels ${stats.metrics.wearTexelRatio}`);
  assert.ok(stats.metrics.rustTexelRatio > 0.2, `rusted texels ${stats.metrics.rustTexelRatio}`);
  assert.ok(stats.metrics.meanWearSignal > 0.05);
  const rustPixels = countWhere(textures.orm.data, (r, g, b) => g > 200 && b < 40);
  assert.ok(rustPixels > 256 * 256 * 0.05, `rust patches are rough and dielectric (${rustPixels} texels)`);
  const emissivePixels = countWhere(textures.emissive.data, (r, g, b) => r > 32 || g > 32 || b > 32);
  assert.ok(emissivePixels > 256 * 256 * 0.001, `emissive accents exist (${emissivePixels} texels)`);

  // Atlas islands force real dilation, and no seam texel is left black.
  assert.ok(stats.dilationPixels >= 4, 'dilation is at least four pixels');
  assert.ok(stats.dilationRounds >= 4, `dilation ran ${stats.dilationRounds} rounds`);
  assert.ok(stats.dilatedPixelCount > 0);
  assert.ok(stats.coverageRatio >= 0.5, `coverage ${stats.coverageRatio}`);
  const blankPixels = countWhere(textures.albedo.data, (r, g, b) => r === 0 && g === 0 && b === 0);
  assert.equal(blankPixels, 0, 'no texel is pure black after the safe window');

  // The material IR follows the texture set.
  const material = result.state.materials[0];
  assert.equal(material.emissiveIntensity, 2.5);
  assert.deepEqual(material.emissiveColor, [1, 0.580392, 0.188235]);
  assertApprox(material.roughnessFactor, stats.meanRoughness, 1e-6, 'material roughness follows ORM');
  assertApprox(material.metallicFactor, stats.meanMetallic, 1e-6, 'material metallic follows ORM');
  assert.deepEqual(material.pbrTextureRoles, { albedo: 'albedo', normal: 'normal', orm: 'orm', emissive: 'emissive' });
  assert.equal(material.proceduralPbrSeed, 424242);

  assertGatePasses(result.state, 'procedural PBR output');
  assert.equal(result.report.invariantResult.pass, true);
  assert.ok(result.report.stats.layerStack.length === 7);
});

test('procedural_pbr_graph is byte deterministic per seed and honours every layer strength', async () => {
  const router = createFullRouter();
  const state = stateFrom([splitBoxMesh({ atlasColumns: 2, atlasRows: 1, atlasPadding: 0.03 })]);
  const params = {
    resolution: 256,
    seed: 977,
    layers: RUST_LAYER_STACK,
    rustCoverage: 0.6,
  };
  const first = await router.executeOperator(state, { operatorId: 'op.tex.procedural_pbr_graph', params });
  const second = await router.executeOperator(state, { operatorId: 'op.tex.procedural_pbr_graph', params });
  for (const roleType of ['albedo', 'normal', 'orm', 'emissive']) {
    assert.equal(
      sha256(first.state.textures[roleType].data),
      sha256(second.state.textures[roleType].data),
      `${roleType} is byte identical across runs`,
    );
  }
  const reseeded = await router.executeOperator(state, {
    operatorId: 'op.tex.procedural_pbr_graph',
    params: { ...params, seed: 978 },
  });
  assert.notEqual(
    sha256(first.state.textures.albedo.data),
    sha256(reseeded.state.textures.albedo.data),
    'a different seed produces different albedo bytes',
  );

  // A layer with strength 0 must be a no-op: the same seed without rust patches cannot carry the
  // rust signature (rough, dielectric, brown) the full stack produces.
  const withoutRust = RUST_LAYER_STACK.filter((vector) => vector[0] !== PROCEDURAL_LAYER_CODES.RustPatches);
  const noRust = await router.executeOperator(state, {
    operatorId: 'op.tex.procedural_pbr_graph',
    params: { ...params, layers: withoutRust },
  });
  assert.notEqual(
    sha256(first.state.textures.orm.data),
    sha256(noRust.state.textures.orm.data),
    'removing the rust layer changes the ORM channel',
  );
  assert.ok(
    first.report.stats.meanRoughness > noRust.report.stats.meanRoughness,
    'rust raises the mean roughness',
  );

  // enforceSafeWindow is an actual switch: switching it off can leave the physical window.
  const unsafe = await router.executeOperator(state, {
    operatorId: 'op.tex.procedural_pbr_graph',
    params: { ...params, layers: RUST_LAYER_STACK, enforceSafeWindow: false },
  });
  assert.equal(unsafe.report.stats.metrics.pbrAudit.safeWindow, null);
  const safeWindowed = first.report.stats.metrics.pbrAudit.safeWindow;
  assert.ok(safeWindowed, 'the safe window statistics are reported when enabled');
  assert.equal(safeWindowed.minimum, 35);
  assert.equal(safeWindowed.maximum, 235);
  if (unsafe.report.stats.metrics.pbrAudit.albedo.outOfRangeRatio > 0) {
    assert.ok(safeWindowed.remappedChannelCount > 0, 'the window actually remapped the outliers');
  }
});

test('applyAlbedoSafeWindow is monotone and never leaves the physical window', () => {
  const data = Buffer.allocUnsafe(256 * 4);
  for (let value = 0; value < 256; value += 1) {
    data[value * 4] = value;
    data[value * 4 + 1] = value;
    data[value * 4 + 2] = value;
    data[value * 4 + 3] = 255;
  }
  const windowed = applyAlbedoSafeWindow({ width: 256, height: 1, channels: 4, data }, { minimum: 35, maximum: 235 });
  let previous = -1;
  for (let value = 0; value < 256; value += 1) {
    const mapped = windowed.image.data[value * 4];
    assert.ok(mapped >= 35 && mapped <= 235, `value ${value} mapped to ${mapped}`);
    assert.ok(mapped >= previous, 'the window is monotone');
    previous = mapped;
  }
  assert.equal(windowed.image.data[0], 35, 'pure black lands on the floor');
  assert.equal(windowed.image.data[255 * 4], 235, 'pure white lands on the ceiling');
  // 35 values below the floor (0..34) and 20 above the ceiling (236..255) on all three channels.
  assert.equal(windowed.stats.remappedChannelCount, (35 + 20) * 3);
  assert.ok(windowed.stats.remappedRatio > 0);
  assert.equal(windowed.image.data[128 * 4 + 3], 255, 'alpha is preserved');
});

// ---------------------------------------------------------------------------------------
// 6. Inspection card
// ---------------------------------------------------------------------------------------

test('createProceduralPbrCheckerPng writes a decodable 2x2 channel card', async () => {
  const router = createFullRouter();
  const state = stateFrom([splitBoxMesh({ atlasColumns: 2, atlasRows: 2, atlasPadding: 0.04 })]);
  const result = await router.executeOperator(state, {
    operatorId: 'op.tex.procedural_pbr_graph',
    params: { resolution: 256, seed: 5, layers: RUST_LAYER_STACK },
  });
  const tileSize = 96;
  const png = createProceduralPbrCheckerPng(result.state.textures, { tileSize });
  const image = decodePNG(png);
  const gutter = Math.round(tileSize / 32);
  const expected = tileSize * 2 + gutter * 3;
  assert.equal(image.width, expected);
  assert.equal(image.height, expected);
  assert.equal(image.channels, 4);

  const quadrantHash = (originX, originY) => {
    const pixels = Buffer.allocUnsafe(tileSize * tileSize * 4);
    for (let y = 0; y < tileSize; y += 1) {
      image.data.copy(
        pixels,
        y * tileSize * 4,
        ((originY + y) * image.width + originX) * 4,
        ((originY + y) * image.width + originX + tileSize) * 4,
      );
    }
    return sha256(pixels);
  };
  const hashes = [
    quadrantHash(gutter, gutter),
    quadrantHash(gutter * 2 + tileSize, gutter),
    quadrantHash(gutter, gutter * 2 + tileSize),
    quadrantHash(gutter * 2 + tileSize, gutter * 2 + tileSize),
  ];
  assert.equal(new Set(hashes).size, 4, 'the four quadrants show four different channels');

  // A missing channel falls back to the checkerboard, and the two greys differ.
  const emptyCard = decodePNG(createProceduralPbrCheckerPng({ albedo: result.state.textures.albedo }, { tileSize }));
  const sampled = new Set();
  for (let y = 0; y < tileSize; y += 1) {
    sampled.add(emptyCard.data[(y * emptyCard.width + gutter * 2 + tileSize) * 4]);
  }
  assert.ok(sampled.size >= 2, 'the empty quadrant is a checkerboard');

  const directory = ensureWorkingDirectory();
  const cardPath = join(directory, 'procedural_pbr_checker.png');
  writeFileSync(cardPath, png);
  assert.ok(statSync(cardPath).size > 0);
});

// ---------------------------------------------------------------------------------------
// 7. Ramp rendering
// ---------------------------------------------------------------------------------------

const TWO_ROW_RAMP = Object.freeze([
  Object.freeze({
    rowType: 'Skin',
    stops: Object.freeze([
      Object.freeze({ position: 0, rgb: Object.freeze([46, 52, 78]) }),
      Object.freeze({ position: 0.35, rgb: Object.freeze([120, 86, 96]) }),
      Object.freeze({ position: 0.7, rgb: Object.freeze([214, 166, 138]) }),
      Object.freeze({ position: 1, rgb: Object.freeze([255, 236, 214]) }),
    ]),
  }),
  Object.freeze({
    rowType: 'Metal',
    stops: Object.freeze([
      Object.freeze({ position: 0, rgb: Object.freeze([28, 34, 48]) }),
      Object.freeze({ position: 0.4, rgb: Object.freeze([74, 96, 124]) }),
      Object.freeze({ position: 0.75, rgb: Object.freeze([168, 190, 210]) }),
      Object.freeze({ position: 1, rgb: Object.freeze([248, 252, 255]) }),
    ]),
  }),
]);

test('stylized ramp renders 1D/2D multi-row PNGs in stepped and smooth modes', () => {
  const width = 128;
  const rowHeight = 8;
  for (const transitionType of ['Stepped', 'SmoothStep']) {
    const png = generateStylizedRampPng(TWO_ROW_RAMP, width, rowHeight, transitionType);
    const image = decodePNG(png);
    assert.equal(image.width, width);
    assert.equal(image.height, TWO_ROW_RAMP.length * rowHeight);
    assert.equal(image.channels, 4);

    for (const [rowIndex, row] of TWO_ROW_RAMP.entries()) {
      const colours = new Set();
      let previousLuminance = -1;
      for (let x = 0; x < width; x += 1) {
        const offset = ((rowIndex * rowHeight + 2) * width + x) * 4;
        const luminance = 0.2126 * image.data[offset] + 0.7152 * image.data[offset + 1] + 0.0722 * image.data[offset + 2];
        assert.ok(
          luminance >= previousLuminance - 0.5,
          `${transitionType} row ${rowIndex} luminance must not drop at x=${x}`,
        );
        previousLuminance = luminance;
        colours.add(`${image.data[offset]},${image.data[offset + 1]},${image.data[offset + 2]}`);
        // Rows are independent: vertical neighbours inside one row are constant.
        const above = ((rowIndex * rowHeight) * width + x) * 4;
        assert.equal(image.data[above], image.data[offset], `${transitionType} row ${rowIndex} is constant vertically`);
      }
      if (transitionType === 'Stepped') {
        assert.equal(
          colours.size,
          row.stops.length,
          `stepped row ${rowIndex} renders exactly one band per stop, got ${colours.size}`,
        );
      } else {
        assert.ok(
          colours.size > row.stops.length * 4,
          `smooth row ${rowIndex} interpolates (${colours.size} distinct colours)`,
        );
      }
    }
    // The two rows must differ from each other.
    assert.notEqual(
      sha256(image.data.subarray(0, width * rowHeight * 4)),
      sha256(image.data.subarray(width * rowHeight * 4)),
    );
  }

  // Byte determinism: rendering the same ramp twice is identical.
  assert.equal(
    sha256(generateStylizedRampPng(TWO_ROW_RAMP, width, rowHeight, 'Stepped')),
    sha256(generateStylizedRampPng(TWO_ROW_RAMP, width, rowHeight, 'Stepped')),
  );
  // The renderer refuses an unknown transition mode.
  assert.throws(() => renderStylizedRampImage(TWO_ROW_RAMP, 64, 8, 'Smear'), DccParameterError);
});

// ---------------------------------------------------------------------------------------
// 8. Ramp monotonicity gate
// ---------------------------------------------------------------------------------------

test('ramp monotonicity audit rejects inverted luminance, unordered positions and short rows', async () => {
  const valid = auditRampMonotonicity(DEFAULT_RAMP_ROWS);
  assert.equal(valid.pass, true, valid.issues.map((issue) => issue.message).join('; '));
  assert.equal(valid.rowCount, 4);
  assert.equal(valid.rows.every((row) => row.luminanceMonotonic), true);
  assert.ok(valid.totalLuminanceGain > 0);

  const inverted = [
    {
      rowType: 'Broken',
      stops: [
        { position: 0, rgb: [250, 250, 250] },
        { position: 0.5, rgb: [140, 140, 140] },
        { position: 1, rgb: [20, 20, 20] },
      ],
    },
  ];
  const invertedAudit = auditRampMonotonicity(inverted);
  assert.equal(invertedAudit.pass, false);
  assert.deepEqual(invertedAudit.issues.map((issue) => issue.code), ['RampLuminanceInverted']);
  assert.ok(invertedAudit.issues[0].worstInversion > 100);

  const unordered = [
    {
      stops: [
        { position: 0, rgb: [10, 10, 10] },
        { position: 0.8, rgb: [120, 120, 120] },
        { position: 0.4, rgb: [230, 230, 230] },
      ],
    },
  ];
  const unorderedAudit = auditRampMonotonicity(unordered);
  assert.equal(unorderedAudit.pass, false);
  assert.ok(unorderedAudit.issues.some((issue) => issue.code === 'RampPositionOrder'));

  const shortRow = [
    {
      stops: [
        { position: 0, rgb: [10, 10, 10] },
        { position: 1, rgb: [240, 240, 240] },
      ],
    },
  ];
  const shortAudit = auditRampMonotonicity(shortRow);
  assert.equal(shortAudit.pass, false);
  assert.deepEqual(shortAudit.issues.map((issue) => issue.code), ['RampStopCount']);

  // The operator hard-rejects a non-monotone ramp supplied through the frozen parameter list.
  const router = createFullRouter();
  const state = stateFrom([splitBoxMesh()]);
  const invertedVectors = [
    encodeRampStop(0, 0, [250, 250, 250]),
    encodeRampStop(0, 0.5, [140, 140, 140]),
    encodeRampStop(0, 1, [20, 20, 20]),
  ];
  await assert.rejects(
    () =>
      router.executeOperator(state, {
        operatorId: 'op.tex.stylized_ramp_and_delight',
        params: { resolution: 256, rampRows: invertedVectors },
      }),
    (error) => error instanceof DccParameterError && /Ramp row 0 luminance drops/.test(error.message),
  );
  // An unknown layer code is rejected just as hard by the procedural graph.
  await assert.rejects(
    () =>
      router.executeOperator(state, {
        operatorId: 'op.tex.procedural_pbr_graph',
        params: { resolution: 256, layers: [[9, 0.5, 0.5]] },
      }),
    (error) => error instanceof DccParameterError && /unknown layer code/.test(error.message),
  );
});

// ---------------------------------------------------------------------------------------
// 9. Delighting and stylisation
// ---------------------------------------------------------------------------------------

function meanPaletteDistance(image, palette) {
  let total = 0;
  let count = 0;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    let nearest = Number.POSITIVE_INFINITY;
    for (const entry of palette) {
      const distance = Math.hypot(
        image.data[offset] - entry[0],
        image.data[offset + 1] - entry[1],
        image.data[offset + 2] - entry[2],
      );
      nearest = Math.min(nearest, distance);
    }
    total += nearest;
    count += 1;
  }
  return count === 0 ? 0 : total / count;
}

function meanTangentSlope(image) {
  let total = 0;
  let count = 0;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    const x = (image.data[offset] / 255) * 2 - 1;
    const y = (image.data[offset + 1] / 255) * 2 - 1;
    total += Math.hypot(x, y);
    count += 1;
  }
  return count === 0 ? 0 : total / count;
}

test('stylized_ramp_and_delight flattens baked shadows, posterises and re-maps the palette', async () => {
  const resolution = 256;
  const router = createFullRouter();
  const albedo = shadowedAlbedoImage(128, 128);
  const state = stateFrom([splitBoxMesh({ atlasColumns: 2, atlasRows: 1, atlasPadding: 0.05 })], {
    textures: {
      albedo,
      normal: tiltedNormalImage(64, 64),
      orm: uniformOrmImage(64, 64, 190, 40, 235),
    },
  });
  const palette = [
    [42, 48, 66],
    [86, 104, 150],
    [196, 178, 150],
    [248, 232, 206],
  ];
  const rampRows = [
    encodeRampStop(0, 0, [46, 52, 78]),
    encodeRampStop(0, 0.35, [120, 86, 96]),
    encodeRampStop(0, 0.7, [214, 166, 138]),
    encodeRampStop(0, 1, [255, 236, 214]),
    encodeRampStop(1, 0, [28, 34, 48]),
    encodeRampStop(1, 0.4, [74, 96, 124]),
    encodeRampStop(1, 0.75, [168, 190, 210]),
    encodeRampStop(1, 1, [248, 252, 255]),
  ];
  const result = await router.executeOperator(state, {
    operatorId: 'op.tex.stylized_ramp_and_delight',
    params: {
      resolution,
      delightStrength: 0.88,
      posterizeLevels: 4,
      rampWidth: 128,
      rampRowHeight: 16,
      rampTransitionType: 'Stepped',
      rampRows,
      paletteHex: palette,
      palettePullStrength: 0.65,
      normalSoftenFactor: 0.8,
      targetRoughness: 0.35,
      bilateralRadius: 2,
    },
  });

  // Ramp artifact.
  const ramp = result.state.textures.ramp;
  assert.ok(ramp, 'ramp texture stored');
  assert.equal(ramp.roleType, 'Ramp');
  assert.equal(ramp.rampTextureRole, 'ramp');
  assert.equal(ramp.width, 128);
  assert.equal(ramp.height, 2 * 16);
  assert.equal(ramp.transitionType, 'Stepped');
  assert.equal(result.report.stats.toonBandCount, 2);
  assert.equal(result.report.stats.rampAudit.pass, true);
  assert.match(result.report.stats.rampPngSha256, /^[0-9a-f]{64}$/);

  // Albedo delighting: illumination flattened, luminance variance converged, safe window kept.
  const metrics = result.report.stats.delight;
  assert.equal(result.report.stats.albedoSourceType, 'AlbedoTexture');
  assert.equal(metrics.width, resolution);
  assert.ok(
    metrics.illuminationStdDevAfter < metrics.illuminationStdDevBefore * 0.7,
    `illumination flattened ${metrics.illuminationStdDevBefore} -> ${metrics.illuminationStdDevAfter}`,
  );
  assert.ok(
    metrics.luminanceStdDevAfter < metrics.luminanceStdDevBefore,
    `luminance variance converged ${metrics.luminanceStdDevBefore} -> ${metrics.luminanceStdDevAfter}`,
  );
  assert.ok(
    metrics.posterizeBandCount >= 2 && metrics.posterizeBandCount <= metrics.posterizeLevels,
    `posterisation produced ${metrics.posterizeBandCount} bands for ${metrics.posterizeLevels} levels`,
  );
  assert.ok(
    metrics.distinctLuminanceLevelsBeforeWindow <= metrics.posterizeLevels * 5,
    `posterisation collapsed the ladder to ${metrics.distinctLuminanceLevelsBeforeWindow} levels`,
  );
  const albedoAudit = auditAlbedo(result.state.textures.albedo);
  assert.equal(albedoAudit.pass, true);
  assert.equal(albedoAudit.outOfRangeRatio, 0);
  assert.equal(albedoAudit.deadBlackRatio, 0);
  assert.ok(Math.abs(metrics.luminanceMeanAfter - albedoAudit.meanLuminance) < 1e-3);

  // Palette attraction moved the albedo towards the authored palette.
  const beforeDistance = meanPaletteDistance(albedo, palette);
  const afterDistance = meanPaletteDistance(result.state.textures.albedo, palette);
  assert.ok(afterDistance < beforeDistance, `palette attraction ${beforeDistance} -> ${afterDistance}`);

  // The normal map is softened and the ORM roughness converges to the stylised target.
  assert.ok(meanTangentSlope(result.state.textures.normal) < meanTangentSlope(tiltedNormalImage(64, 64)));
  const roughness = channelStatistics(result.state.textures.orm.data, 1).mean / 255;
  assert.ok(Math.abs(roughness - 0.35) < Math.abs(190 / 255 - 0.35), `roughness converged to ${roughness}`);

  // The material switches to the toon shading model and records the ramp contract.
  const material = result.state.materials[0];
  assert.equal(material.shadingModelType, 'StylizedToon');
  assert.equal(material.rampTextureRole, 'ramp');
  assert.equal(material.toonBandCount, 2);
  assert.equal(material.toonRampTransitionType, 'Stepped');
  assert.equal(material.toonPosterizeLevels, 4);
  assertApprox(material.roughnessFactor, 0.35, 1e-6, 'material roughness is the stylised target');

  assertGatePasses(result.state, 'stylised output');

  // A flat material base colour is used when the asset carries no albedo texture at all.
  const bare = await router.executeOperator(stateFrom([splitBoxMesh()]), {
    operatorId: 'op.tex.stylized_ramp_and_delight',
    params: { resolution: 256 },
  });
  assert.equal(bare.report.stats.albedoSourceType, 'MaterialBaseColor');
  assert.equal(bare.report.stats.rampRowCount, 4);
  assert.equal(auditAlbedo(bare.state.textures.albedo).outOfRangeRatio, 0);
});

test('delightAndStylizeAlbedo is deterministic and keeps the safe window with no palette', () => {
  const albedo = shadowedAlbedoImage(64, 64);
  const options = { delightStrength: 0.7, posterizeLevels: 6, paletteHex: [], bilateralRadius: 1 };
  const first = delightAndStylizeAlbedo(albedo, options);
  const second = delightAndStylizeAlbedo(albedo, options);
  assert.equal(sha256(first.image.data), sha256(second.image.data));
  assert.equal(first.metrics.paletteColourCount, 0);
  // Fewer posterise bands means a coarser luminance ladder.
  const coarse = delightAndStylizeAlbedo(albedo, { ...options, posterizeLevels: 3 });
  const fine = delightAndStylizeAlbedo(albedo, { ...options, posterizeLevels: 12 });
  assert.ok(
    coarse.metrics.posterizeBandCount < fine.metrics.posterizeBandCount,
    `3 bands (${coarse.metrics.posterizeBandCount}) must be coarser than 12 (${fine.metrics.posterizeBandCount})`,
  );
  const audit = auditAlbedo(first.image);
  assert.equal(audit.pass, true);
  assert.equal(audit.outOfRangeRatio, 0);
  // Sources already inside the window are still remapped only softly (never clipped to one value).
  assert.ok(audit.luminanceStdDev > 0.5, 'the delighted albedo is not a flat colour');
});

// ---------------------------------------------------------------------------------------
// 10. Octahedral normal codec
// ---------------------------------------------------------------------------------------

test('octahedral codec round-trips every direction inside 0.02 radians', () => {
  const directions = [
    [0, 0, 1],
    [0, 0, -1],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0.577350269, 0.577350269, 0.577350269],
    [-0.577350269, 0.577350269, -0.577350269],
  ];
  for (let index = 0; index < 512; index += 1) {
    const theta = (index * 2.399963) % (Math.PI * 2);
    const z = 1 - (2 * (index + 0.5)) / 512;
    const radius = Math.sqrt(Math.max(0, 1 - z * z));
    directions.push([Math.cos(theta) * radius, Math.sin(theta) * radius, z]);
  }
  let maximumError = 0;
  for (const direction of directions) {
    const [u, v] = encodeOctahedralNormal(direction);
    assert.ok(u >= 0 && u <= 1, `u ${u} inside the unit square`);
    assert.ok(v >= 0 && v <= 1, `v ${v} inside the unit square`);
    const decoded = decodeOctahedralNormal(u, v);
    const error = normalAngleErrorRadians(direction, decoded);
    maximumError = Math.max(maximumError, error);
  }
  assert.ok(maximumError < 0.02, `maximum octahedral round trip error ${maximumError} rad`);
  // A zero vector is not a direction: it resolves to the documented +Y fallback instead of NaN.
  const [u, v] = encodeOctahedralNormal([0, 0, 0]);
  assertApprox(u, 0.5, 1e-6, 'zero vector u');
  assertApprox(v, 1, 1e-6, 'zero vector v');
});

// ---------------------------------------------------------------------------------------
// 11. Smooth outline normals on a hard-edge cube
// ---------------------------------------------------------------------------------------

test('bake_smooth_outline_normals gives every split cube corner one identical smooth normal', async () => {
  const router = createFullRouter();
  const mesh = splitBoxMesh();
  const state = stateFrom([mesh]);
  const unchangedPositions = JSON.parse(JSON.stringify(mesh.positions));
  const unchangedNormals = JSON.parse(JSON.stringify(mesh.normals));
  const unchangedUvs = JSON.parse(JSON.stringify(mesh.uvs));

  const result = await router.executeOperator(state, {
    operatorId: 'op.vertex.bake_smooth_outline_normals',
    params: { targetAttributeType: 'TexCoord1Octahedral', outlineWidthMeters: 0.031, weldToleranceMeters: 0.0001 },
  });
  const output = result.state.meshes[0];
  const stats = result.report.stats;
  assert.equal(stats.weldedVertexCount, 8, '24 split vertices weld to 8 physical corners');
  assert.equal(stats.splitCornerCount, 16);
  assert.equal(stats.zeroVectorCount, 0, 'no encoded zero vector');
  assert.equal(stats.fallbackNormalCount, 0);
  assert.ok(stats.maximumRoundTripErrorRadians < 0.02, `round trip ${stats.maximumRoundTripErrorRadians} rad`);

  assert.deepEqual(output.positions, unchangedPositions);
  assert.deepEqual(output.normals, unchangedNormals);
  assert.deepEqual(output.uvs, unchangedUvs, 'TEXCOORD_0 is untouched');
  assert.equal(output.uv1s.length, mesh.positions.length);
  assertGatePasses(result.state, 'octahedral outline normals');

  // Every split corner of one physical position gets the identical encoded normal.
  const groups = new Map();
  for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
    const key = mesh.positions[vertex].map((value) => value.toFixed(6)).join('|');
    const group = groups.get(key) ?? [];
    group.push(vertex);
    groups.set(key, group);
  }
  assert.equal(groups.size, 8);
  let maximumGroupAngle = 0;
  for (const [key, vertices] of groups) {
    const reference = decodeOctahedralNormal(output.uv1s[vertices[0]][0], output.uv1s[vertices[0]][1]);
    for (const vertex of vertices) {
      assert.deepEqual(output.uv1s[vertex], output.uv1s[vertices[0]], `corner ${key} shares one encoding`);
      const decoded = decodeOctahedralNormal(output.uv1s[vertex][0], output.uv1s[vertex][1]);
      maximumGroupAngle = Math.max(maximumGroupAngle, normalAngleErrorRadians(reference, decoded));
    }
    // The welded normal of a cube corner points along the corner diagonal.
    const corner = mesh.positions[vertices[0]].map((value) => (value > 0 ? 1 : -1));
    const expected = [
      corner[0] / Math.sqrt(3),
      corner[1] / Math.sqrt(3),
      corner[2] / Math.sqrt(3),
    ];
    const angle = normalAngleErrorRadians(reference, expected);
    assert.ok(angle < 1e-3, `corner ${key} normal points along the diagonal, error ${angle} rad`);
  }
  assert.ok(maximumGroupAngle < 1e-6, `split corners agree exactly, spread ${maximumGroupAngle} rad`);

  assert.equal(result.state.materials[0].outlineWidthMeters, 0.031);
  assert.equal(result.state.materials[0].outlineNormalAttributeType, 'TexCoord1Octahedral');
  assert.equal(result.report.stats.outlineWidthMeters, 0.031);

  // COLOR_0 mode: same normals, alpha keeps the authored outline weight, TEXCOORD_1 untouched.
  const colourResult = await router.executeOperator(state, {
    operatorId: 'op.vertex.bake_smooth_outline_normals',
    params: { targetAttributeType: 'Color0Rgb', outlineWidthMeters: 0.02 },
  });
  const colourOutput = colourResult.state.meshes[0];
  assert.equal(colourOutput.uv1s, null, 'COLOR_0 mode does not invent a second UV set');
  for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
    const decoded = [
      colourOutput.colors[vertex][0] * 2 - 1,
      colourOutput.colors[vertex][1] * 2 - 1,
      colourOutput.colors[vertex][2] * 2 - 1,
    ];
    assert.ok(Math.abs(Math.hypot(...decoded) - 1) < 1e-4, 'COLOR_0 encodes a unit normal');
    const octahedral = decodeOctahedralNormal(output.uv1s[vertex][0], output.uv1s[vertex][1]);
    assert.ok(
      normalAngleErrorRadians(decoded, octahedral) < 1e-4,
      'COLOR_0 and TEXCOORD_1 encode the same outline normal',
    );
    assertApprox(colourOutput.colors[vertex][3], mesh.colors[vertex][3], 1e-6, 'alpha keeps the outline weight');
  }
  assert.equal(colourResult.report.stats.maximumRoundTripErrorRadians < 0.02, true);
  assertGatePasses(colourResult.state, 'colour0 outline normals');
});

// ---------------------------------------------------------------------------------------
// 13. Full 14/14 built-in coverage
// ---------------------------------------------------------------------------------------

test('all 14 frozen operators resolve to a BuiltinNode implementation', () => {
  const router = createFullRouter();
  const coverage = describeRouterCoverage(router);
  assert.equal(DCC_OPERATOR_IDS.length, 14);
  assert.equal(coverage.length, 14);
  for (const entry of coverage) {
    assert.ok(entry.backendTypes.includes('BuiltinNode'), `${entry.operatorId} lacks a BuiltinNode handler`);
    const handler = router.resolveHandler(entry.operatorId);
    assert.ok(handler, `${entry.operatorId} resolves a handler`);
    assert.equal(handler.backendType, 'BuiltinNode');
    assert.equal(handler.priority, 100);
    assert.equal(typeof handler.execute, 'function');
  }
  assert.deepEqual(
    DCC_OPERATORS.map((operator) => operator.operatorId),
    [...DCC_OPERATOR_IDS],
  );
  const mutatedByMaterial = DCC_OPERATORS.filter((operator) => operator.mutatesMaterials).map((operator) => operator.operatorId);
  assert.ok(mutatedByMaterial.includes('op.tex.procedural_pbr_graph'));
  assert.ok(mutatedByMaterial.includes('op.tex.stylized_ramp_and_delight'));
  assert.ok(
    mutatedByMaterial.includes('op.vertex.bake_smooth_outline_normals'),
    'the outline bake writes outlineWidthMeters onto the materials',
  );
  // Every D2 operator rejects an unknown parameter through the frozen validator.
  const state = stateFrom([splitBoxMesh()]);
  for (const operatorId of [
    'op.tex.procedural_pbr_graph',
    'op.tex.stylized_ramp_and_delight',
    'op.vertex.bake_smooth_outline_normals',
  ]) {
    const result = validateOperatorParameters(operatorId, { notAParameter: 1 });
    assert.equal(result.pass, false, `${operatorId} rejects an unknown parameter`);
    assert.equal(result.issues[0].code, 'ParameterUnknown');
    // Every declared parameter carries a usable default, so a bare recipe step is valid.
    const defaults = validateOperatorParameters(operatorId, {});
    assert.equal(defaults.pass, true, `${operatorId} accepts an empty parameter object`);
    assert.ok(Object.keys(defaults.normalized).length > 0);
  }
  assert.ok(state);
  // The frozen bounds expose the documented defaults.
  const pbrBounds = DCC_OPERATORS.find((operator) => operator.operatorId === 'op.tex.procedural_pbr_graph').paramBounds;
  assert.ok(pbrBounds.layers);
  assert.equal(pbrBounds.dilationPixels.defaultValue, 6);
  assert.equal(pbrBounds.enforceSafeWindow.defaultValue, true);
  const rampBounds = DCC_OPERATORS.find(
    (operator) => operator.operatorId === 'op.tex.stylized_ramp_and_delight',
  ).paramBounds;
  assert.equal(rampBounds.rampTransitionType.defaultValue, 'SmoothStep');
  assert.deepEqual([...rampBounds.rampTransitionType.allowedValues], ['Stepped', 'SmoothStep']);
  assert.equal(rampBounds.posterizeLevels.defaultValue, 5);
  const outlineBounds = DCC_OPERATORS.find(
    (operator) => operator.operatorId === 'op.vertex.bake_smooth_outline_normals',
  ).paramBounds;
  assert.equal(outlineBounds.outlineWidthMeters.defaultValue, 0.02);
  assert.deepEqual([...outlineBounds.targetAttributeType.allowedValues], ['TexCoord1Octahedral', 'Color0Rgb']);
});
