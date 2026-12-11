/**
 * PGP kernel + IR contract tests.
 *
 * Covers: Canonical JSON and hashing determinism, host path guards, all four
 * frozen IR validators with positive and negative cases (including the
 * `Materials` category ban, premature 3C lock-in and the Grounded3CSpec anchor),
 * operator/executor registries, executor orthogonality, invariant gates, lineage
 * and the engine-agnostic red line for src/core + src/operators.
 */

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PgpError,
  PgpInvariantError,
  PgpSchemaError,
  assertNoMachinePath,
  canonicalJsonFile,
  canonicalStringify,
  compareText,
  containsMachinePath,
  contentHash,
  hashUnitInterval,
  isPlainObject,
  roundMetric,
  sha256Hex,
  toSafeRelativePosixPath,
  uniqueSorted,
} from '../src/core/canonical.mjs';
import {
  ASSET_IR_SCHEMA,
  ASSET_LIBRARY_SCHEMA,
  ASSET_SOURCE_PACKAGE_SCHEMA,
  CONSTRAINT_STRENGTH_TYPES,
  GROUNDED_3C_SPEC_SCHEMA,
  SCENE_HIERARCHY_IR_SCHEMA,
  validateAssetIR,
  validateAssetLibrary,
  validateAssetSourcePackage,
  validateBlockoutGuideline,
  validateGrounded3CSpec,
  validatePipelineRunReport,
  validateSceneHierarchyIR,
} from '../src/core/ir_schemas.mjs';
import {
  CORE_OPERATOR_MODULES,
  createSampleAssetSourcePackage,
  createSampleBlockoutGuideline,
  createStudioRuntime,
  correlateSkillsIndex,
} from '../src/operators/index.mjs';
import {
  ExecutorRegistry,
  InvariantGateRunner,
  LineageTree,
  OperatorKernel,
  OperatorRegistry,
  createDefaultInvariantGateRunner,
} from '../src/core/operator_kernel.mjs';
import { BackendRegistry, defineEngineBackend, validateEngineBackend } from '../src/backends/backend_contract.mjs';
import { createDryRunReferenceBackend } from '../src/backends/dryrun_backend.mjs';
import { createMahoEngineBackend } from '../src/backends/maho_engine_backend.mjs';
import { runPgpPipeline } from '../src/core/pipeline_runner.mjs';
import * as assetDecompose from '../src/operators/op_asset_decompose.mjs';
import * as stage1Blockout from '../src/operators/op_stage1_blockout.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* ------------------------------------------------------------------------- */

function clone(value) {
  return structuredClone(value);
}

// The banned suffix must not appear literally anywhere in the repository,
// including inside fixtures that prove it is rejected.
const BANNED_SUFFIX = ['K', 'ind'].join('');
function bannedKey(prefix) {
  return `${prefix}${BANNED_SUFFIX}`;
}

function expectSchemaFailure(result, code) {
  assert.equal(result.ok, false, `expected schema failure with ${code}`);
  assert.ok(
    result.errors.some((error) => error.code === code),
    `expected error code ${code}, received ${JSON.stringify(result.errors.map((entry) => entry.code))}`,
  );
}

function decomposeSampleAsset() {
  const sourcePackage = createSampleAssetSourcePackage();
  return assetDecompose.decomposeAssetEntry({
    ...sourcePackage.assetEntries[0],
    sourceType: sourcePackage.sourceType,
  });
}

function buildMinimalBlockout(runtime) {
  return runtime.kernel.invoke(
    'pgp.stage1.blockout_synthesize',
    createSampleBlockoutGuideline(),
    { params: {} },
  );
}

function makeSculptedFromBlockout(blockout) {
  const scene = clone(blockout);
  scene.stageType = 'SculptedGeometryScene';
  const root = scene.regions.find((region) => region.regionId === scene.rootRegionId);
  root.environmentPayload = {
    ...root.environmentPayload,
    sun: {
      azimuthDegrees: 180,
      elevationDegrees: 34,
      intensityLux: 32000,
      colorTint: [1, 0.96, 0.9],
      discAngularDiameterDegrees: 0.53,
    },
    sky: {
      skyModelType: 'StylizedGradient',
      turbidity: 2.4,
      horizonTint: [0.72, 0.8, 0.9],
      zenithTint: [0.2, 0.35, 0.66],
      groundTint: [0.24, 0.22, 0.19],
    },
  };
  scene.contentHash = contentHash(scene);
  return scene;
}

function buildOpenRuntime() {
  const operatorRegistry = new OperatorRegistry();
  const executorRegistry = new ExecutorRegistry();
  const invariantGateRunner = createDefaultInvariantGateRunner();
  const lineageTree = new LineageTree();
  for (const operatorModule of CORE_OPERATOR_MODULES) {
    operatorModule.registerOperator({ operatorRegistry, executorRegistry });
  }
  const kernel = new OperatorKernel({
    operatorRegistry,
    executorRegistry,
    invariantGateRunner,
    lineageTree,
  });
  return { operatorRegistry, executorRegistry, invariantGateRunner, lineageTree, kernel };
}

/* ------------------------------------------------------------------------- */
/* Canonical JSON + hashing                                                   */
/* ------------------------------------------------------------------------- */

test('canonicalStringify orders keys by Unicode code point and is stable', () => {
  const value = { zeta: 1, alpha: { gamma: [3, 2, 1], beta: true }, mid: null };
  const canonical = canonicalStringify(value);
  assert.equal(canonical, '{"alpha":{"beta":true,"gamma":[3,2,1]},"mid":null,"zeta":1}');
  assert.equal(canonicalStringify(value), canonical);
  // Key insertion order must not matter.
  assert.equal(canonicalStringify({ mid: null, alpha: { beta: true, gamma: [3, 2, 1] }, zeta: 1 }), canonical);
  assert.equal(canonicalJsonFile(value).endsWith('\n'), true);
  assert.equal(canonicalJsonFile(value).slice(0, -1), canonical);
});

test('canonicalStringify rejects non-JSON values, non-finite numbers and cycles', () => {
  assert.throws(() => canonicalStringify(Number.NaN), PgpSchemaError);
  assert.throws(() => canonicalStringify(Number.POSITIVE_INFINITY), PgpSchemaError);
  assert.throws(() => canonicalStringify(undefined), PgpSchemaError);
  assert.throws(() => canonicalStringify({ a: undefined }), PgpSchemaError);
  assert.throws(() => canonicalStringify({ a: 1n }), PgpSchemaError);
  assert.throws(() => canonicalStringify(new Date()), PgpSchemaError);
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  assert.throws(() => canonicalStringify(cyclic), /cyclic references/);
});

test('canonicalStringify normalises negative zero and preserves nesting', () => {
  assert.equal(canonicalStringify(-0), '0');
  assert.equal(canonicalStringify([{ b: 2, a: 1 }]), '[{"a":1,"b":2}]');
});

test('compareText compares code points rather than UTF-16 code units', () => {
  const emoji = '\u{1F600}';
  const replacement = '\uFFFD';
  assert.equal(emoji < replacement, true); // UTF-16 code units put the emoji first
  assert.equal(compareText(emoji, replacement), 1); // code points put it last
  assert.equal(compareText('a', 'a'), 0);
  assert.equal(compareText('a', 'b'), -1);
});

test('sha256Hex and contentHash are deterministic and omit contentHash keys', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const withoutHash = { a: 1, nested: { b: [1, 2, 3] } };
  const withHash = { ...withoutHash, contentHash: 'f'.repeat(64) };
  assert.equal(contentHash(withHash), contentHash(withoutHash));
  assert.equal(contentHash(withoutHash), contentHash(clone(withoutHash)));
  assert.notEqual(
    contentHash(withoutHash),
    contentHash({ a: 2, nested: { b: [1, 2, 3] } }),
  );
  assert.match(contentHash(withoutHash), /^[0-9a-f]{64}$/);
});

test('hashUnitInterval is deterministic and stays in [0, 1)', () => {
  const value = hashUnitInterval('seed', 'salt');
  assert.equal(value, hashUnitInterval('seed', 'salt'));
  assert.notEqual(value, hashUnitInterval('seed', 'other'));
  for (let index = 0; index < 256; index += 1) {
    const sample = hashUnitInterval('seed', `salt-${index}`);
    assert.ok(sample >= 0 && sample < 1);
  }
});

test('roundMetric and uniqueSorted are deterministic helpers', () => {
  assert.equal(roundMetric(1.23456, 3), 1.235);
  assert.equal(Object.is(roundMetric(-0.00001, 2), -0), false);
  assert.deepEqual(uniqueSorted(['b', 'a', 'b']), ['a', 'b']);
  assert.deepEqual(uniqueSorted([3, 1, 3, 2]), [1, 2, 3]);
  assert.throws(() => roundMetric(Number.NaN), PgpSchemaError);
});

/* ------------------------------------------------------------------------- */
/* Host path guards                                                           */
/* ------------------------------------------------------------------------- */

// Machine paths are assembled at runtime so the repository itself never stores
// a literal local path.
const SEP = String.fromCharCode(92);
function windowsPath(segments) {
  return segments.join(SEP);
}
function uncPath(segments) {
  return `${SEP}${SEP}${segments.join(SEP)}`;
}
function posixPath(segments) {
  return `/${segments.join('/')}`;
}

test('containsMachinePath detects machine-specific paths without false positives', () => {
  assert.equal(containsMachinePath(windowsPath(['C:', 'Users', 'someone', 'asset.png'])), true);
  assert.equal(containsMachinePath(['D:', 'workspace', 'assets', 'asset.png'].join('/')), true);
  assert.equal(containsMachinePath(uncPath(['buildhost', 'share', 'asset.png'])), true);
  assert.equal(containsMachinePath(posixPath(['home', 'someone', 'asset.png'])), true);
  assert.equal(containsMachinePath(posixPath(['Users', 'someone', 'asset.png'])), true);
  assert.equal(containsMachinePath(['AppData', 'Local', 'temp'].join('/')), true);
  assert.equal(containsMachinePath('assets/props/asset.png'), false);
  assert.equal(containsMachinePath('textures/compiled/x/albedo.png'), false);
  assert.equal(containsMachinePath('http://example.com/asset.png'), false);
  assert.equal(containsMachinePath('maho.pgp.asset_ir/v1'), false);
});

test('assertNoMachinePath rejects deep values and keys, and accepts clean payloads', () => {
  assert.doesNotThrow(() => assertNoMachinePath({ path: 'assets/x.glb' }));
  assert.throws(
    () => assertNoMachinePath({ deep: [{ path: windowsPath(['C:', 'Users', 'me', 'x.glb']) }] }),
    (error) => error instanceof PgpError && error.code === 'MACHINE_PATH_DETECTED',
  );
  assert.throws(
    () => assertNoMachinePath({ [windowsPath(['C:', 'Users', 'me'])]: 1 }),
    (error) => error.code === 'MACHINE_PATH_DETECTED',
  );
});

test('toSafeRelativePosixPath normalises and rejects escapes', () => {
  assert.equal(toSafeRelativePosixPath(windowsPath(['assets', 'props', 'x.glb'])), 'assets/props/x.glb');
  assert.equal(toSafeRelativePosixPath('./assets//props/x.glb'), 'assets/props/x.glb');
  assert.throws(() => toSafeRelativePosixPath(posixPath(['absolute', 'x.glb'])), PgpError);
  assert.throws(() => toSafeRelativePosixPath(['C:', 'absolute', 'x.glb'].join('/')), PgpError);
  assert.throws(() => toSafeRelativePosixPath('../escape/x.glb'), PgpError);
  assert.throws(() => toSafeRelativePosixPath('assets/../escape.glb'), PgpError);
  assert.throws(() => toSafeRelativePosixPath(['assets', 'C:', 'escape.glb'].join('/')), PgpError);
});

/* ------------------------------------------------------------------------- */
/* AssetIR                                                                    */
/* ------------------------------------------------------------------------- */

test('AssetIR accepts a decomposed sample asset and is hash-stable', () => {
  const asset = decomposeSampleAsset();
  const result = validateAssetIR(asset);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(asset.schemaType, ASSET_IR_SCHEMA);
  assert.equal(asset.initialBindings.constraintStrengthType, 'LockDetail');
  const { lineage, ...assetBody } = asset;
  assert.equal(
    asset.lineage.contentHash,
    contentHash(assetBody),
    'the lineage content hash must cover the asset payload only, never the provenance record',
  );
  assert.equal(asset.categoryType, 'Props');
});

test('AssetIR rejects the Materials category outright', () => {
  const asset = decomposeSampleAsset();
  asset.categoryType = 'Materials';
  const result = validateAssetIR(asset);
  expectSchemaFailure(result, 'ASSET_CATEGORY_MATERIALS_FORBIDDEN');
});

test('AssetIR rejects inconsistent geometry metrics and unknown keys', () => {
  const asset = decomposeSampleAsset();
  asset.geometry.sizeMeters = [9, 9, 9];
  expectSchemaFailure(validateAssetIR(asset), 'SIZE_BOUNDS_MISMATCH');

  const withUnknown = decomposeSampleAsset();
  withUnknown[bannedKey('material')] = 'oops';
  expectSchemaFailure(validateAssetIR(withUnknown), 'UNKNOWN_KEY');

  const missingNormal = decomposeSampleAsset();
  missingNormal.vertexStreams.presentStreamTypes = ['Position', 'TexCoord0'];
  expectSchemaFailure(validateAssetIR(missingNormal), 'MISSING_NORMAL_STREAM');
});

test('AssetIR requires constraint strength when source textures are bound', () => {
  const asset = decomposeSampleAsset();
  asset.initialBindings.constraintStrengthType = 'Unknown';
  const result = validateAssetIR(asset);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(
      (error) =>
        error.code === 'ENUM_OUT_OF_RANGE' || error.code === 'CONSTRAINT_STRENGTH_REQUIRED',
    ),
  );
});

test('AssetIR rejects machine paths inside texture bindings', () => {
  const asset = decomposeSampleAsset();
  asset.initialBindings.textures.albedo = windowsPath(['C:', 'Users', 'me', 'albedo.png']);
  expectSchemaFailure(validateAssetIR(asset), 'MACHINE_PATH_DETECTED');
});

/* ------------------------------------------------------------------------- */
/* BlockoutGuideline                                                          */
/* ------------------------------------------------------------------------- */

test('BlockoutGuideline accepts the sample and rejects malformed plans', () => {
  const guideline = createSampleBlockoutGuideline();
  assert.equal(validateBlockoutGuideline(guideline).ok, true);

  const duplicate = clone(guideline);
  duplicate.biomePlans[1].regionId = duplicate.biomePlans[0].regionId;
  expectSchemaFailure(validateBlockoutGuideline(duplicate), 'DUPLICATE_REGION_ID');

  const unknownNeighbour = clone(guideline);
  unknownNeighbour.biomePlans[0].neighborRegionIds = ['biome_missing'];
  expectSchemaFailure(validateBlockoutGuideline(unknownNeighbour), 'UNKNOWN_NEIGHBOUR');

  const tooDeep = clone(guideline);
  tooDeep.maxDepth = 4;
  expectSchemaFailure(validateBlockoutGuideline(tooDeep), 'NUMBER_OUT_OF_RANGE');

  const badFanout = clone(guideline);
  badFanout.microAreaFanoutRange = [5, 2];
  expectSchemaFailure(validateBlockoutGuideline(badFanout), 'NUMBER_OUT_OF_RANGE');

  const unknownKey = clone(guideline);
  unknownKey[bannedKey('style')] = 'Stylized';
  expectSchemaFailure(validateBlockoutGuideline(unknownKey), 'UNKNOWN_KEY');
});

/* ------------------------------------------------------------------------- */
/* SceneHierarchyIR                                                           */
/* ------------------------------------------------------------------------- */

test('BlockoutScene validates, carries soft 3C intent and never locks a 3C spec', async () => {
  const studio = createStudioRuntime();
  const blockout = await buildMinimalBlockout(studio);
  const scene = blockout.outputIR;
  assert.equal(validateSceneHierarchyIR(scene).ok, true, JSON.stringify(validateSceneHierarchyIR(scene).errors));
  assert.equal(scene.stageType, 'BlockoutScene');
  assert.equal(
    scene.regions.some((region) => region.rough3cFlowIntent === null),
    false,
    'every BlockoutScene region must carry rough3cFlowIntent',
  );
  assert.equal(Object.prototype.hasOwnProperty.call(scene, 'grounded3CSpec'), false);

  const premature = clone(scene);
  premature.grounded3CSpec = {};
  expectSchemaFailure(validateSceneHierarchyIR(premature), 'PREMATURE_3C_SPEC');

  const nonCanonical = clone(scene);
  nonCanonical.grounded3cSpec = {};
  expectSchemaFailure(validateSceneHierarchyIR(nonCanonical), 'NON_CANONICAL_3C_KEY');

  const mutated3c = clone(scene);
  mutated3c.grounded3CSpec = null;
  expectSchemaFailure(validateSceneHierarchyIR(mutated3c), 'PREMATURE_3C_SPEC');
});

test('SceneHierarchyIR rejects broken topology, adjacency and blend buffers', async () => {
  const studio = createStudioRuntime();
  const scene = (await buildMinimalBlockout(studio)).outputIR;

  const noIntent = clone(scene);
  noIntent.regions[1].rough3cFlowIntent = null;
  expectSchemaFailure(validateSceneHierarchyIR(noIntent), 'ROUGH_3C_INTENT_REQUIRED');

  const asymmetric = clone(scene);
  const biome = asymmetric.regions.find((region) => region.regionRoleType === 'Biome');
  const neighbourId = biome.neighborRegionIds[0];
  const neighbour = asymmetric.regions.find((region) => region.regionId === neighbourId);
  neighbour.neighborRegionIds = neighbour.neighborRegionIds.filter((regionId) => regionId !== biome.regionId);
  expectSchemaFailure(validateSceneHierarchyIR(asymmetric), 'NEIGHBOUR_ASYMMETRIC');

  const zeroBlend = clone(scene);
  zeroBlend.regions[0].spatialFootprint.blendBufferMeters = 0;
  expectSchemaFailure(validateSceneHierarchyIR(zeroBlend), 'NUMBER_OUT_OF_RANGE');

  const orphan = clone(scene);
  orphan.regions.push({
    ...clone(orphan.regions[1]),
    regionId: 'biome_orphan',
    parentRegionId: orphan.rootRegionId,
    childRegionIds: [],
    neighborRegionIds: [],
  });
  expectSchemaFailure(validateSceneHierarchyIR(orphan), 'CHILD_LINK_MISSING');

  const duplicated = clone(scene);
  duplicated.regions.push(clone(duplicated.regions[1]));
  expectSchemaFailure(validateSceneHierarchyIR(duplicated), 'DUPLICATE_REGION_ID');

  const entityInBlockout = clone(scene);
  entityInBlockout.regions[1].geometryEntities.push({
    entityId: 'probe_entity',
    assetId: 'env_prop_sm_crate04',
    regionId: entityInBlockout.regions[1].regionId,
    transform: { translateMeters: [0, 0, 0], rotateDegrees: [0, 0, 0], scaleMeters: [1, 1, 1] },
    geometryOnly: true,
    declaredMaterialArchetypeId: null,
    vertexStreamPlan: { presentStreamTypes: ['Position', 'Normal'], requiredStreamTypes: ['Position', 'Normal'] },
    textureInputTypes: [],
  });
  expectSchemaFailure(validateSceneHierarchyIR(entityInBlockout), 'BLOCKOUT_ENTITY_FORBIDDEN');
});

test('SculptedGeometryScene requires L0 sun and sky and geometry-only entities', async () => {
  const studio = createStudioRuntime();
  const scene = makeSculptedFromBlockout((await buildMinimalBlockout(studio)).outputIR);
  const result = validateSceneHierarchyIR(scene);
  assert.equal(result.ok, true, JSON.stringify(result.errors));

  const noSun = clone(scene);
  delete noSun.regions[0].environmentPayload.sun;
  expectSchemaFailure(validateSceneHierarchyIR(noSun), 'MISSING_SUN');

  const noSky = clone(scene);
  delete noSky.regions[0].environmentPayload.sky;
  expectSchemaFailure(validateSceneHierarchyIR(noSky), 'MISSING_SKY');

  const noHash = clone(scene);
  noHash.contentHash = null;
  expectSchemaFailure(validateSceneHierarchyIR(noHash), 'SCULPTED_HASH_REQUIRED');

  const withDeclaration = clone(scene);
  withDeclaration.regions[1].materialDeclarations.push({
    declarationId: 'decl_probe',
    entityId: 'probe_entity',
    slotIndex: 0,
    slotName: 'Probe',
    semanticSurfaceType: 'Stone',
    uvLayoutType: 'Tileable',
    materialArchetypeId: 'mmat_stone_realistic',
    requiredVertexStreamTypes: ['Position', 'Normal'],
    requiredTextureInputTypes: ['Albedo'],
    constraintStrengthType: 'GuideStructure',
    materialParameters: { scalars: {}, vectors: {} },
  });
  expectSchemaFailure(validateSceneHierarchyIR(withDeclaration), 'PREMATURE_MATERIAL_DECLARATION');
});

/* ------------------------------------------------------------------------- */
/* Grounded3CSpec                                                             */
/* ------------------------------------------------------------------------- */

async function buildCalibratedSpec() {
  const studio = createStudioRuntime();
  const sculpted = makeSculptedFromBlockout((await buildMinimalBlockout(studio)).outputIR);
  const calibration = await studio.kernel.invoke('pgp.gameplay.calibrate_3c', sculpted, {
    params: {},
    context: { assets: [] },
  });
  return { sculpted, calibration: calibration.outputIR, spec: calibration.outputIR.grounded3CSpec };
}

test('Grounded3CSpec is anchored to the frozen sculpted scene hash', async () => {
  const { sculpted, calibration, spec } = await buildCalibratedSpec();
  assert.equal(spec.schemaType, GROUNDED_3C_SPEC_SCHEMA);
  assert.equal(spec.sourceStageType, 'SculptedGeometryScene');
  assert.equal(spec.sculptedSceneContentHash, sculpted.contentHash);
  assert.equal(spec.evidence.calibratedFromHash, sculpted.contentHash);
  assert.equal(validateGrounded3CSpec(spec).ok, true, JSON.stringify(validateGrounded3CSpec(spec).errors));
  assert.equal(calibration.gameplayLogicPlan.checkpoints.length > 0, true);
});

test('Grounded3CSpec rejects a missing or mismatched anchor', async () => {
  const { spec } = await buildCalibratedSpec();

  const emptyAnchor = clone(spec);
  emptyAnchor.sculptedSceneContentHash = '';
  expectSchemaFailure(validateGrounded3CSpec(emptyAnchor), 'SCULPTED_HASH_ANCHOR_REQUIRED');

  const missingAnchor = clone(spec);
  delete missingAnchor.sculptedSceneContentHash;
  expectSchemaFailure(validateGrounded3CSpec(missingAnchor), 'MISSING_KEY');

  const wrongEvidence = clone(spec);
  wrongEvidence.evidence.calibratedFromHash = 'a'.repeat(64);
  expectSchemaFailure(validateGrounded3CSpec(wrongEvidence), 'EVIDENCE_ANCHOR_MISMATCH');

  const placeholder = clone(spec);
  placeholder.sculptedSceneContentHash = '0'.repeat(64);
  expectSchemaFailure(validateGrounded3CSpec(placeholder), 'HASH_PLACEHOLDER');
});

test('Grounded3CSpec rejects physically inconsistent locomotion, camera and collision', async () => {
  const { spec } = await buildCalibratedSpec();

  const slowRun = clone(spec);
  slowRun.locomotion.runSpeedMetersPerSecond = slowRun.locomotion.walkSpeedMetersPerSecond - 0.1;
  expectSchemaFailure(validateGrounded3CSpec(slowRun), 'LOCOMOTION_INCONSISTENT');

  const lowJump = clone(spec);
  lowJump.locomotion.jumpApexHeightMeters = lowJump.locomotion.stepHeightMeters;
  expectSchemaFailure(validateGrounded3CSpec(lowJump), 'LOCOMOTION_INCONSISTENT');

  const invertedPitch = clone(spec);
  invertedPitch.camera.pitchMinDegrees = 40;
  invertedPitch.camera.pitchMaxDegrees = 20;
  expectSchemaFailure(validateGrounded3CSpec(invertedPitch), 'CAMERA_INCONSISTENT');

  const highClimb = clone(spec);
  highClimb.collision.maxClimbAngleDegrees = spec.locomotion.slopeLimitDegrees + 5;
  expectSchemaFailure(validateGrounded3CSpec(highClimb), 'COLLISION_INCONSISTENT');
});

/* ------------------------------------------------------------------------- */
/* Registries and kernel                                                      */
/* ------------------------------------------------------------------------- */

test('OperatorRegistry freezes the six core operators with unique skill bindings', () => {
  const studio = createStudioRuntime();
  const definitions = studio.operatorRegistry.list();
  assert.equal(definitions.length, 6);
  assert.equal(new Set(definitions.map((entry) => entry.operatorId)).size, 6);
  assert.equal(new Set(definitions.map((entry) => entry.skillId)).size, 6);
  assert.deepEqual(
    definitions.map((entry) => entry.operatorId),
    [
      'pgp.ingest.decompose_asset',
      'pgp.stage1.blockout_synthesize',
      'pgp.stage2.sculpt_geometry_vcycle',
      'pgp.gameplay.calibrate_3c',
      'pgp.stage3.declare_material_vcycle',
      'pgp.stage4.compile_dcc_lookdev',
    ],
  );
  assert.equal(studio.operatorRegistry.isFrozen, true);
  assert.throws(
    () =>
      studio.operatorRegistry.register({
        ...definitions[0],
        operatorId: 'pgp.test.duplicate_probe',
      }),
    (error) => error.code === 'REGISTRY_FROZEN',
  );
  assert.throws(() => studio.operatorRegistry.get('pgp.missing.operator'), (error) => error.code === 'UNKNOWN_OPERATOR');
});

test('ExecutorRegistry routes by backend and rejects ambiguity', () => {
  const studio = createStudioRuntime();
  const resolved = studio.executorRegistry.resolve('pgp.stage1.blockout_synthesize', {
    backendType: 'dryrun-reference',
  });
  assert.equal(resolved.executorModeType, 'DeterministicCode');
  // A wildcard executor is the backend-neutral default and serves any backend id.
  const neutral = studio.executorRegistry.resolve('pgp.stage1.blockout_synthesize', {
    backendType: 'unreal-engine',
  });
  assert.equal(neutral.executorModeType, 'DeterministicCode');
  assert.throws(
    () =>
      studio.executorRegistry.resolve('pgp.stage1.blockout_synthesize', {
        backendType: 'unreal-engine',
        executorModeType: 'AgentSwarm',
      }),
    (error) => error.code === 'EXECUTOR_NOT_FOUND',
  );

  const registry = new ExecutorRegistry();
  registry.register({
    operatorId: 'pgp.stage1.blockout_synthesize',
    executorModeType: 'DeterministicCode',
    handler: async () => ({}),
  });
  assert.throws(
    () =>
      registry.register({
        operatorId: 'pgp.stage1.blockout_synthesize',
        executorModeType: 'DeterministicCode',
        handler: async () => ({}),
      }),
    (error) => error.code === 'DUPLICATE_EXECUTOR',
  );
});

test('execution bodies are orthogonal to the operator contract', async () => {
  const open = buildOpenRuntime();
  let alternateInvocations = 0;
  open.executorRegistry.register({
    operatorId: 'pgp.stage1.blockout_synthesize',
    executorModeType: 'AgentSwarm',
    backendTypes: ['swarm-sim'],
    label: 'agent swarm simulation',
    handler: async (context) => {
      alternateInvocations += 1;
      const delegated = await stage1Blockout.executor(context);
      return {
        ...delegated,
        diagnostics: { ...delegated.diagnostics, executorMarker: 'agent-swarm-simulation' },
      };
    },
  });

  const deterministic = await open.kernel.invoke(
    'pgp.stage1.blockout_synthesize',
    createSampleBlockoutGuideline(),
    { params: {} },
  );
  assert.equal(deterministic.executorModeType, 'DeterministicCode');

  const swarm = await open.kernel.invoke(
    'pgp.stage1.blockout_synthesize',
    createSampleBlockoutGuideline(),
    {
      params: {},
      backendPreference: 'swarm-sim',
      executorModePreference: 'AgentSwarm',
    },
  );
  assert.equal(swarm.executorModeType, 'AgentSwarm');
  assert.equal(swarm.diagnostics.executorMarker, 'agent-swarm-simulation');
  assert.equal(alternateInvocations, 1);
  // Same operator contract, same output schema.
  assert.equal(swarm.outputIR.stageType, deterministic.outputIR.stageType);
  assert.equal(swarm.outputIR.contentHash, deterministic.outputIR.contentHash);
});

test('invariant gates reject invalid operator output and missing gates are fatal', async () => {
  const operatorRegistry = new OperatorRegistry();
  const executorRegistry = new ExecutorRegistry();
  const invariantGateRunner = createDefaultInvariantGateRunner();
  invariantGateRunner.register('gate.test.always-fail', {
    description: 'test gate that always fails',
    check: () => ({ passed: false, message: 'deliberate gate failure' }),
  });
  operatorRegistry.register({
    operatorId: 'pgp.test.gate_probe',
    operatorScopeType: 'Stage',
    skillId: 'pgp-test-gate-probe',
    inputSchemaType: ASSET_SOURCE_PACKAGE_SCHEMA,
    outputSchemaType: ASSET_LIBRARY_SCHEMA,
    executorModeType: 'DeterministicCode',
    childOperatorIds: [],
    invariantGateIds: ['gate.test.always-fail'],
    description: 'test-only operator used to prove gate enforcement',
    stageOrdinal: 9,
    expectedInputStageType: null,
    expectedOutputStageType: null,
  });
  executorRegistry.register({
    operatorId: 'pgp.test.gate_probe',
    executorModeType: 'DeterministicCode',
    handler: async (context) => assetDecompose.executor(context),
  });
  const kernel = new OperatorKernel({ operatorRegistry, executorRegistry, invariantGateRunner });
  await assert.rejects(
    () => kernel.invoke('pgp.test.gate_probe', createSampleAssetSourcePackage(), { params: {} }),
    (error) => error instanceof PgpInvariantError && error.code === 'INVARIANT_GATE_FAILED',
  );

  const gateRunner = new InvariantGateRunner();
  gateRunner.register('gate.test.pass', { check: () => true });
  const outcome = await gateRunner.run(['gate.test.pass'], {});
  assert.equal(outcome.passed, true);
  await assert.rejects(() => gateRunner.run(['gate.test.missing'], {}), (error) => error.code === 'UNKNOWN_GATE');
});

test('executor failures and malformed executor results surface as executor errors', async () => {
  const operatorRegistry = new OperatorRegistry();
  const executorRegistry = new ExecutorRegistry();
  operatorRegistry.register({
    operatorId: 'pgp.test.executor_probe',
    operatorScopeType: 'Stage',
    skillId: 'pgp-test-executor-probe',
    inputSchemaType: ASSET_SOURCE_PACKAGE_SCHEMA,
    outputSchemaType: ASSET_LIBRARY_SCHEMA,
    executorModeType: 'DeterministicCode',
    childOperatorIds: [],
    invariantGateIds: ['gate.output.canonical-json'],
    description: 'test-only operator used to prove executor error wrapping',
    stageOrdinal: 9,
    expectedInputStageType: null,
    expectedOutputStageType: null,
  });
  executorRegistry.register({
    operatorId: 'pgp.test.executor_probe',
    executorModeType: 'DeterministicCode',
    handler: async () => {
      throw new Error('boom');
    },
  });
  const kernel = new OperatorKernel({
    operatorRegistry,
    executorRegistry,
    invariantGateRunner: createDefaultInvariantGateRunner(),
  });
  await assert.rejects(
    () => kernel.invoke('pgp.test.executor_probe', createSampleAssetSourcePackage(), { params: {} }),
    (error) => error.code === 'EXECUTOR_THROWN' && error.cause?.message === 'boom',
  );
});

test('lineage records are deterministic, hashed, idempotent and tree-ordered', async () => {
  const studio = createStudioRuntime();
  const first = await studio.kernel.invoke(
    'pgp.ingest.decompose_asset',
    createSampleAssetSourcePackage(),
    { params: {} },
  );
  const second = await studio.kernel.invoke(
    'pgp.ingest.decompose_asset',
    createSampleAssetSourcePackage(),
    { params: {} },
  );
  assert.equal(first.lineageRecord.lineId, second.lineageRecord.lineId);
  assert.equal(first.lineageRecord.inputHash, second.lineageRecord.inputHash);
  assert.equal(first.lineageRecord.outputHash, second.lineageRecord.outputHash);
  assert.match(first.lineageRecord.lineId, /^lin_[0-9a-f]{24}$/);
  assert.deepEqual(first.lineageRecord.invariantGateIds, [...first.lineageRecord.invariantGateIds].sort());
  // Identical reruns coalesce instead of duplicating provenance.
  assert.equal(studio.lineageTree.size, 1);
  await studio.kernel.invoke('pgp.ingest.decompose_asset', createSampleAssetSourcePackage(), {
    params: { probe: 1 },
  });
  assert.equal(studio.lineageTree.size, 2);
  const tree = studio.lineageTree.toJson();
  assert.equal(tree.recordCount, 2);
  assert.match(studio.lineageTree.hash(), /^[0-9a-f]{64}$/);
});

/* ------------------------------------------------------------------------- */
/* Full report + backends + engine-agnostic red line                           */
/* ------------------------------------------------------------------------- */

test('the complete pipeline emits a schema-valid run report', async () => {
  const studio = createStudioRuntime();
  const backend = studio.backendRegistry.get('dryrun-reference');
  const result = await runPgpPipeline({
    kernel: studio.kernel,
    backend,
    assetSourcePackage: createSampleAssetSourcePackage(),
    blockoutGuideline: createSampleBlockoutGuideline(),
    maxDepth: 3,
  });
  const reportCheck = validatePipelineRunReport(result.report);
  assert.equal(reportCheck.ok, true, JSON.stringify(reportCheck.errors));
  assert.equal(result.report.totals.materialDeclarationCount, result.report.totals.compileCacheHits + result.report.totals.uniqueCompilationCount);
  assert.equal(result.report.concurrencyPlan.stage3aParallelWithMaterialChain, true);
  assert.equal(result.report.stageReports.length, 6);
});

test('backend contract validation and registry behave as a frozen contract', () => {
  const dryRun = createDryRunReferenceBackend();
  const maho = createMahoEngineBackend();
  assert.equal(validateEngineBackend(dryRun).ok, true);
  assert.equal(validateEngineBackend(maho).ok, true);
  assert.equal(dryRun.contractVersion, 1);
  assert.equal(maho.engineFamilyType, 'MahoEngine');

  assert.equal(validateEngineBackend({ ...dryRun, backendId: 'Bad ID' }).ok, false);
  const missingMethod = { ...maho };
  delete missingMethod.compileSceneBundle;
  assert.equal(validateEngineBackend(missingMethod).ok, false);
  assert.throws(() => defineEngineBackend(missingMethod), (error) => error.code === 'PGP_BACKEND_CONTRACT_FAILED');

  const registry = new BackendRegistry();
  registry.register(dryRun);
  assert.throws(() => registry.register(dryRun), (error) => error.code === 'DUPLICATE_BACKEND');
  assert.equal(registry.resolve().backendId, 'dryrun-reference');
  assert.throws(() => registry.get('missing'), (error) => error.code === 'UNKNOWN_BACKEND');
});

test('src/core and operator implementations stay engine-agnostic', async () => {
  const forbiddenPatterns = [
    /\bMahoEngine\b/,
    /world_scene_manifest/,
    /MASP\/1/,
    /\.(?:exe|dll|dylib)\b/i,
    /Engine[\\/]Binaries/,
    /FMaterialAsset/,
    /FMaterialInstanceAsset/,
    /from '\.\.\/backends\//,
  ];
  const targets = [];
  for (const entry of await readdir(path.join(REPO_ROOT, 'src', 'core'))) {
    if (entry.endsWith('.mjs')) {
      targets.push(`src/core/${entry}`);
    }
  }
  // `src/operators/index.mjs` is the composition root and registers both engine
  // backends symmetrically; only the operator implementations must stay neutral.
  for (const entry of await readdir(path.join(REPO_ROOT, 'src', 'operators'))) {
    if (entry.startsWith('op_') && entry.endsWith('.mjs')) {
      targets.push(`src/operators/${entry}`);
    }
  }
  const offenders = [];
  for (const relativePath of targets) {
    const content = await readFile(path.join(REPO_ROOT, ...relativePath.split('/')), 'utf8');
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(content)) {
        offenders.push({ relativePath, pattern: String(pattern) });
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `engine-specific vocabulary leaked into the engine-agnostic layers: ${JSON.stringify(offenders)}`,
  );
});

test('skills index correlates 1:1 with the operator registry', async () => {
  const studio = createStudioRuntime();
  const indexPath = path.join(REPO_ROOT, 'skills', 'index.json');
  const skillsIndex = JSON.parse(await readFile(indexPath, 'utf8'));
  const correlation = correlateSkillsIndex(skillsIndex, studio.operatorRegistry);
  assert.equal(correlation.ok, true, JSON.stringify(correlation.errors));
  assert.equal(skillsIndex.skillCount, 6);
  assert.equal(correlation.entries.length, 6);
  for (const entry of correlation.entries) {
    assert.equal(
      entry.skillId,
      studio.operatorRegistry.get(entry.operatorId).skillId,
      `skill ${entry.skillId} must match its operator`,
    );
  }
  for (const constraint of CONSTRAINT_STRENGTH_TYPES) {
    assert.equal(typeof constraint, 'string');
  }
  assert.equal(validateAssetLibrary({ schemaType: ASSET_LIBRARY_SCHEMA, schemaVersion: 1, assets: [] }).ok, false);
  assert.equal(isPlainObject(skillsIndex), true);
  assert.equal(validateAssetSourcePackage(createSampleAssetSourcePackage()).ok, true);
  assert.equal(SCENE_HIERARCHY_IR_SCHEMA.endsWith('/v1'), true);
});