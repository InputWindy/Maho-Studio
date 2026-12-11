/**
 * Native world package export - the project-side contract under test.
 *
 * THE CLAIM
 *   A world a player can load is not a bundle of promises: it is a tree of FILES plus one manifest
 *   that names them. So this file exports a real converted bundle into a real project directory and
 *   then refuses to take the report's word for anything:
 *
 *     - every `glbPath`, `pngPath`, `mmatPath` and `mmatinstPath` the manifest names is opened from
 *       disk, and it has to start with the container magic its extension promises (`glTF`, PNG) or
 *       parse as the `.mmat` / `.mmatinst` document `MaterialAssetJson.h` reads;
 *     - `rotationEuler` is checked as a NUMBER RELATION against the declared scene's `rotateDegrees`,
 *       because a degrees value that is merely plausible is the failure mode this field has
 *       (`ManifestParser.cpp` honours `rotationEuler` verbatim as radians);
 *     - `benchmarkCameras[]` is not decoration: it is derived from the FINAL world box and the FINAL
 *       player start, every corner of the world must fall inside `cam_overview`'s lens and inside its
 *       far plane, and `cam_entry` must stand on the spawn looking AT the world;
 *     - `vertexTintSlot` is `0xFF` on every material, because `COLOR_0` carries the baked semantic
 *       masks and tinting them into albedo is the defect the sentinel exists to prevent;
 *     - the record shapes are compared as EXACT key sets against what the importer reads, so a
 *       field name that drifts cannot pass by being quietly ignored;
 *     - and a second export must compile NOTHING (`compiledUnitCount === 0`) while producing the
 *       byte-identical manifest - that is the stateless-pipeline contract (`describe` ->
 *       `partitionByCache` -> `compile the misses`) actually holding for the project cache.
 *
 * The world package also has to be reachable from the CLI, so `export-world` is exercised end to end
 * against the same bundle, including its usage errors.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';

import { MAHO_MATERIAL_ASSET_KEYS, MAHO_MATERIAL_INSTANCE_KEYS } from '../src/backends/maho_material_emitter.mjs';
import { PGP_CORE_OPERATOR_IDS } from '../src/core/operator_kernel.mjs';
import { GLB_MAGIC } from '../src/executors/deterministic/support/glb_codec.mjs';
import { createSampleBlockoutGuideline, createStudioRuntime } from '../src/operators/index.mjs';
import { generateMockBundle } from './fixtures/mock_ue_bundle.mjs';
import { ingestUeBundle } from '../plugins/ue_bundle/bundle_ingest.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const CLI_PATH = join(REPOSITORY_ROOT, 'src', 'cli.mjs');
const EXPORT_ROOT = join(REPOSITORY_ROOT, 'Saved', 'MahoWorldExportTest');
const BUNDLE_ROOT = join(EXPORT_ROOT, 'bundle');
const PROJECT_ROOT = join(EXPORT_ROOT, 'project');
const CLI_PROJECT_ROOT = join(EXPORT_ROOT, 'project_cli');
const BUNDLE_INGEST_ROOT = join(BUNDLE_ROOT, 'ue_bundle');

/** The PNG container signature a baked map must start with. */
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** `rotationEuler` is the ECS component's radian field; Studio authors degrees. */
const DEGREES_TO_RADIANS = Math.PI / 180;

/** Bake knobs of the probe export: the cheapest resolution the deterministic bakers accept. */
const PROBE_BAKE_RESOLUTION = 256;

/** The exact record shapes `ManifestParser.cpp` reads. */
const MANIFEST_TOP_LEVEL_KEYS = [
  'benchmarkCameras',
  'instances',
  'lights',
  'materials',
  'meshes',
  'playerStarts',
  'sourceEngine',
  'textures',
  'worldBoundsMax',
  'worldBoundsMin',
  'worldName',
];
const CAMERA_KEYS = ['cameraId', 'farZ', 'fovYRadians', 'name', 'nearZ', 'position', 'target'];
const MESH_KEYS = ['collisionProxies', 'glbPath', 'isBackdrop', 'meshId', 'vertexSlotBindings'];
const TEXTURE_KEYS = ['isNormalMap', 'pngPath', 'srgb', 'textureId'];
const MATERIAL_KEYS = [
  'albedoTextureId',
  'baseColorFactor',
  'blendModeType',
  'emissiveFactor',
  'emissiveIntensity',
  'emissiveTextureId',
  'materialId',
  'metallicFactor',
  'mmatPath',
  'mmatinstPath',
  'normalTextureId',
  'ormTextureId',
  'outlineNormalSlot',
  'rampTextureId',
  'roughnessFactor',
  'semanticSurfaceType',
  'shadingModelType',
  'tangentSlot',
  'twoSided',
  'vertexTintSlot',
];
const INSTANCE_KEYS = [
  'castShadow',
  'instanceId',
  'materialIds',
  'meshId',
  'position',
  'rotationEuler',
  'scale',
];

let runtime = null;
let backend = null;
let declaredScene = null;
let compiledScene = null;
let assets = null;
let payloadRootDirectory = null;
let firstReport = null;
let firstManifestText = null;
let firstManifest = null;

/** Drive a real bundle all the way to a DeclaredMaterialScene (the exporter's input). */
async function buildDeclaredScene() {
  generateMockBundle({ outDir: BUNDLE_ROOT });
  const bundleResult = await ingestUeBundle({ rootDirectory: BUNDLE_INGEST_ROOT });
  payloadRootDirectory = bundleResult.payloadRootDirectory;

  runtime = createStudioRuntime();
  backend = runtime.backendRegistry.get('maho-engine');
  const ingest = await runtime.kernel.invoke(
    PGP_CORE_OPERATOR_IDS.decomposeAsset,
    bundleResult.assetSourcePackage,
    { params: {} },
  );
  assets = ingest.outputIR.assets;
  const blockout = await runtime.kernel.invoke(
    PGP_CORE_OPERATOR_IDS.stage1Blockout,
    createSampleBlockoutGuideline(),
    { params: {} },
  );
  const sculpt = await runtime.kernel.invoke(PGP_CORE_OPERATOR_IDS.stage2Sculpt, blockout.outputIR, {
    params: { maxDepth: 1 },
    context: { assets },
  });
  const declared = await runtime.kernel.invoke(
    PGP_CORE_OPERATOR_IDS.stage3bDeclareMaterials,
    sculpt.outputIR,
    { params: {}, context: { assets } },
  );
  declaredScene = declared.outputIR;
  // A REAL compiled scene, for the refusal test: the mistake being guarded against is handing the
  // exporter a Stage-4 result, and a hand-edited `stageType` would only prove the schema validator
  // works. `Op.4` is pure data, so this costs no bake.
  const compiled = await runtime.kernel.invoke(
    PGP_CORE_OPERATOR_IDS.stage4CompileDcc,
    declared.outputIR,
    { params: {}, context: { assets } },
  );
  compiledScene = compiled.outputIR;
}

/** Read one exported file through the project-relative POSIX path the manifest carries. */
function readExported(projectDirectory, relativePosixPath) {
  assert.equal(
    relativePosixPath.startsWith('/') || /^[A-Za-z]:/.test(relativePosixPath),
    false,
    `"${relativePosixPath}" must be project-relative`,
  );
  const absolutePath = join(projectDirectory, ...relativePosixPath.split('/'));
  assert.equal(existsSync(absolutePath), true, `missing exported file ${relativePosixPath}`);
  return readFileSync(absolutePath);
}

/** `true` when every byte of `magic` appears at the start of `buffer`. */
function startsWith(buffer, magic) {
  if (buffer.length < magic.length) {
    return false;
  }
  return magic.every((byte, index) => buffer[index] === byte);
}

/** Run the CLI with file-descriptor stdio (named pipes are unavailable in a confined sandbox). */
function runCli(args) {
  const captureDirectory = join(EXPORT_ROOT, `cli-${randomUUID().slice(0, 8)}`);
  mkdirSync(captureDirectory, { recursive: true });
  const stdoutPath = join(captureDirectory, 'stdout.txt');
  const stderrPath = join(captureDirectory, 'stderr.txt');
  const stdoutFd = openSync(stdoutPath, 'w');
  const stderrFd = openSync(stderrPath, 'w');
  let spawnResult;
  try {
    spawnResult = spawnSync(process.execPath, [CLI_PATH, ...args], {
      cwd: REPOSITORY_ROOT,
      stdio: ['ignore', stdoutFd, stderrFd],
      timeout: 600000,
    });
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
  return {
    status: spawnResult.status,
    stdout: readFileSync(stdoutPath, 'utf8'),
    stderr: readFileSync(stderrPath, 'utf8'),
  };
}

/** Every file under one directory, as project-relative POSIX paths. */
function walkRelative(directory, prefix = '') {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      found.push(...walkRelative(join(directory, entry.name), relativePath));
      continue;
    }
    found.push(relativePath);
  }
  return found;
}

/** Repository-relative POSIX path of one absolute path inside this checkout. */
function repositoryRelative(absolutePath) {
  return absolutePath.slice(REPOSITORY_ROOT.length + 1).split('\\').join('/');
}

before(async () => {
  mkdirSync(EXPORT_ROOT, { recursive: true });
  await buildDeclaredScene();
});

after(() => {
  rmSync(EXPORT_ROOT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- */
/* 1. The export itself                                                      */
/* ------------------------------------------------------------------------- */

describe('exportMahoWorldPackage: a project tree a renderer can load', () => {
  test('it writes the world package and reports what it wrote', async () => {
    firstReport = await backend.exportMahoWorldPackage({
      declaredScene,
      assets,
      payloadRootDirectory,
      projectOutDir: PROJECT_ROOT,
      bakeResolution: PROBE_BAKE_RESOLUTION,
    });

    assert.deepEqual(Object.keys(firstReport).sort(), [
      'cachedUnitCount',
      'compiledUnitCount',
      'instanceCount',
      'manifestPath',
      'masterMaterialCount',
      'materialCount',
      'materialInstanceCount',
      'meshCount',
      'textureCount',
      'worldName',
    ]);
    assert.equal(firstReport.compiledUnitCount > 0, true, 'a cold export must compile the misses');
    assert.equal(firstReport.cachedUnitCount, 0);
    assert.equal(firstReport.meshCount > 0, true);
    assert.equal(firstReport.textureCount > 0, true);
    assert.equal(firstReport.materialCount > 0, true);
    assert.equal(firstReport.instanceCount > 0, true);
    assert.equal(firstReport.masterMaterialCount > 0, true);
    assert.equal(firstReport.materialInstanceCount, firstReport.materialCount);

    // The manifest lives where the requirement and the engine's recursive search expect it.
    assert.match(firstReport.manifestPath, /^Content\/Worlds\/[A-Za-z0-9]+\/world_scene_manifest\.json$/);
    const manifestBytes = readExported(PROJECT_ROOT, firstReport.manifestPath);
    assert.equal(startsWith(manifestBytes, [0xef, 0xbb, 0xbf]), false, 'no UTF-8 BOM');
    firstManifestText = manifestBytes.toString('utf8');
    assert.equal(firstManifestText.includes('\r'), false, 'LF only');
    assert.equal(firstManifestText.endsWith('\n'), true, 'one trailing LF');
    firstManifest = JSON.parse(firstManifestText);

    // No absolute host path may leak into a document a project ships.
    assert.equal(/[A-Za-z]:[\\/]/.test(firstManifestText), false, 'no literal machine path');
    assert.equal(firstManifestText.includes(repositoryRelative(EXPORT_ROOT)), false);
  });

  test('the manifest names the pipeline and its world', () => {
    assert.deepEqual(Object.keys(firstManifest).sort(), [...MANIFEST_TOP_LEVEL_KEYS].sort());
    assert.equal(firstManifest.sourceEngine, 'MahoStudio');
    assert.equal(firstManifest.worldName, firstReport.worldName);
    assert.match(firstManifest.worldName, /^[A-Za-z0-9]+$/);
    for (const bounds of [firstManifest.worldBoundsMin, firstManifest.worldBoundsMax]) {
      assert.equal(bounds.length, 3);
      assert.equal(bounds.every((value) => Number.isFinite(value)), true);
    }
    assert.equal(
      firstManifest.worldBoundsMin.every((value, axis) => value <= firstManifest.worldBoundsMax[axis]),
      true,
      'the world box must be non-inverted',
    );
  });

  test('every mesh record is a real GLB, and it declares its collision and its slots', () => {
    assert.equal(firstManifest.meshes.length, firstReport.meshCount);
    for (const mesh of firstManifest.meshes) {
      assert.deepEqual(Object.keys(mesh).sort(), [...MESH_KEYS].sort());
      assert.match(mesh.meshId, /^[a-z0-9_]+$/);
      assert.match(mesh.glbPath, /^Content\/.+\.glb$/);
      assert.equal(mesh.isBackdrop, false);

      const bytes = readExported(PROJECT_ROOT, mesh.glbPath);
      assert.deepEqual([...bytes.subarray(0, 4)], [0x67, 0x6c, 0x54, 0x46], `${mesh.glbPath} magic`);
      assert.equal(bytes.readUInt32LE(0), GLB_MAGIC);
      assert.equal(bytes.readUInt32LE(8), bytes.length, 'the container length must describe the file');

      assert.equal(Array.isArray(mesh.collisionProxies), true);
      assert.equal(mesh.collisionProxies.length > 0, true, 'a mesh with geometry must collide');
      for (const proxy of mesh.collisionProxies) {
        assert.deepEqual(Object.keys(proxy).sort(), ['max', 'min']);
        for (let axis = 0; axis < 3; axis += 1) {
          assert.equal(Number.isFinite(proxy.min[axis]), true);
          assert.equal(Number.isFinite(proxy.max[axis]), true);
          assert.equal(proxy.min[axis] <= proxy.max[axis], true);
        }
      }

      // A declared slot must be inside the engine's `[0, KVertexAuxSlotCount)` range and carry the
      // PHYSICAL metadata of its role, because that metadata is what a QEM and a transform apply.
      for (const binding of mesh.vertexSlotBindings) {
        assert.equal(Number.isInteger(binding.slotIndex), true);
        assert.equal(binding.slotIndex >= 0 && binding.slotIndex < 4, true);
        assert.equal(typeof binding.gltfAttribute, 'string');
        assert.equal(binding.gltfAttribute.length > 0, true);
        assert.equal(typeof binding.roleType, 'string');
      }
      const byAttribute = new Map(mesh.vertexSlotBindings.map((binding) => [binding.gltfAttribute, binding]));
      if (byAttribute.has('TANGENT')) {
        assert.equal(byAttribute.get('TANGENT').slotIndex, 0);
        assert.equal(byAttribute.get('TANGENT').transformType, 'Tangent4');
      }
      if (byAttribute.has('COLOR_0')) {
        assert.equal(byAttribute.get('COLOR_0').slotIndex, 1);
        assert.equal(byAttribute.get('COLOR_0').roleType, 'SemanticMask');
        // A mask is not a direction: it must be passed through, never transformed.
        assert.equal(byAttribute.get('COLOR_0').transformType, 'None');
      }
    }
  });

  test('every texture record is a real PNG with the colour space its role needs', () => {
    assert.equal(firstManifest.textures.length, firstReport.textureCount);
    const srgbInputTypes = ['albedo', 'emissive', 'stylizedramp'];
    for (const texture of firstManifest.textures) {
      assert.deepEqual(Object.keys(texture).sort(), [...TEXTURE_KEYS].sort());
      assert.match(texture.pngPath, /^Content\/.+\.png$/);
      assert.equal(
        startsWith(readExported(PROJECT_ROOT, texture.pngPath), PNG_MAGIC),
        true,
        `${texture.pngPath} magic`,
      );

      const fileName = texture.pngPath.slice(texture.pngPath.lastIndexOf('/') + 1).toLowerCase();
      const isSrgbRole = srgbInputTypes.some((inputType) => fileName.startsWith(`${inputType}_`));
      const isNormalRole = fileName.startsWith('normal_');
      // An sRGB flag on an ORM / normal map (or its absence on albedo) silently shifts every value
      // the shader samples, so the rule is asserted from the file name the bake chose.
      assert.equal(texture.srgb, isSrgbRole, `${texture.pngPath} srgb`);
      assert.equal(texture.isNormalMap, isNormalRole, `${texture.pngPath} isNormalMap`);
    }
  });

  test('every material is a real .mmat / .mmatinst pair with the engine parameter surface', () => {
    assert.equal(firstManifest.materials.length, firstReport.materialCount);
    const textureIds = new Set(firstManifest.textures.map((texture) => texture.textureId));
    const mmatPaths = new Set();
    for (const material of firstManifest.materials) {
      assert.deepEqual(Object.keys(material).sort(), [...MATERIAL_KEYS].sort());

      // Never a tint slot: `COLOR_0` carries the semantic masks, not artist vertex colour.
      assert.equal(material.vertexTintSlot, 255, 'semantic masks must never be multiplied into albedo');
      assert.equal(material.tangentSlot, 0);
      assert.equal(material.outlineNormalSlot === 255 || material.outlineNormalSlot === 2, true);
      assert.equal(material.baseColorFactor.length, 4);
      assert.equal(material.emissiveFactor.length, 3);
      for (const value of [
        material.roughnessFactor,
        material.metallicFactor,
        material.emissiveIntensity,
        ...material.baseColorFactor,
        ...material.emissiveFactor,
      ]) {
        assert.equal(Number.isFinite(value), true);
      }
      // The importer clamps both factors, so an out-of-range value would be silently rewritten.
      assert.equal(material.roughnessFactor >= 0.02 && material.roughnessFactor <= 1, true);
      assert.equal(material.metallicFactor >= 0 && material.metallicFactor <= 1, true);

      // Every bound texture id must resolve to a file the same manifest publishes.
      for (const field of [
        'albedoTextureId',
        'normalTextureId',
        'ormTextureId',
        'emissiveTextureId',
        'rampTextureId',
      ]) {
        const textureId = material[field];
        assert.equal(typeof textureId, 'string');
        if (textureId !== '') {
          assert.equal(textureIds.has(textureId), true, `${material.materialId} binds a phantom ${field}`);
        }
      }

      // A real engine document, not a descriptor: the exact keys `MaterialAssetJson.h` reads.
      const masterDocument = JSON.parse(readExported(PROJECT_ROOT, material.mmatPath).toString('utf8'));
      assert.deepEqual(Object.keys(masterDocument).sort(), [...MAHO_MATERIAL_ASSET_KEYS].sort());
      assert.match(masterDocument.Guid, /^[0-9a-f]{32}$/);
      assert.equal(masterDocument.Version, 1);
      assert.equal(masterDocument.SurfaceCode, '', 'an empty surface code selects the built-in surface');
      assert.equal(Array.isArray(masterDocument.Params), true);
      assert.equal(masterDocument.Params.length > 0, true);
      mmatPaths.add(material.mmatPath);

      const instanceDocument = JSON.parse(
        readExported(PROJECT_ROOT, material.mmatinstPath).toString('utf8'),
      );
      assert.deepEqual(Object.keys(instanceDocument).sort(), [...MAHO_MATERIAL_INSTANCE_KEYS].sort());
      assert.match(instanceDocument.Guid, /^[0-9a-f]{32}$/);
      assert.equal(instanceDocument.ParentGuid, masterDocument.Guid);
      assert.notEqual(instanceDocument.Guid, masterDocument.Guid);

      // An override the parent never declared is inert in the engine, so it must not exist.
      const declaredParameterNames = new Set(masterDocument.Params.map((parameter) => parameter.Name));
      for (const override of [
        ...instanceDocument.ScalarOverrides,
        ...instanceDocument.VectorOverrides,
        ...instanceDocument.TextureOverrides,
        ...instanceDocument.IntOverrides,
        ...instanceDocument.BoolOverrides,
        ...instanceDocument.StaticSwitchOverrides,
      ]) {
        assert.equal(
          declaredParameterNames.has(override.Name),
          true,
          `instance "${instanceDocument.Name}" overrides undeclared "${override.Name}"`,
        );
      }
    }
    assert.equal(mmatPaths.size, firstReport.masterMaterialCount);
  });

  test('every instance is placed, posed in radians, and grounded in the scene geometry', () => {
    assert.equal(firstManifest.instances.length, firstReport.instanceCount);
    const meshIds = new Set(firstManifest.meshes.map((mesh) => mesh.meshId));
    const materialIds = new Set(firstManifest.materials.map((material) => material.materialId));

    // Expected transforms, keyed by the position the entity was authored at.
    const transformByPosition = new Map();
    for (const region of declaredScene.regions) {
      for (const entity of region.geometryEntities) {
        transformByPosition.set(
          entity.transform.translateMeters.map((value) => value.toFixed(3)).join('|'),
          entity.transform,
        );
      }
    }

    let rotatedInstanceCount = 0;
    for (const instance of firstManifest.instances) {
      assert.deepEqual(Object.keys(instance).sort(), [...INSTANCE_KEYS].sort());
      assert.equal(meshIds.has(instance.meshId), true, `${instance.instanceId} names a phantom mesh`);
      assert.equal(instance.castShadow, true);
      assert.equal(instance.materialIds.length, 1);
      for (const materialId of instance.materialIds) {
        assert.equal(materialIds.has(materialId), true);
      }
      for (const vector of [instance.position, instance.rotationEuler, instance.scale]) {
        assert.equal(vector.length, 3);
        assert.equal(vector.every((value) => Number.isFinite(value)), true);
      }

      const authored = transformByPosition.get(instance.position.map((value) => value.toFixed(3)).join('|'));
      assert.notEqual(authored, undefined, `${instance.instanceId} is not an authored placement`);

      for (let axis = 0; axis < 3; axis += 1) {
        // THE conversion under test: `rotateDegrees` -> `rotationEuler` in radians.
        const expected = authored.rotateDegrees[axis] * DEGREES_TO_RADIANS;
        assert.ok(
          Math.abs(instance.rotationEuler[axis] - expected) <= 1e-6,
          `${instance.instanceId} rotation[${axis}] ${instance.rotationEuler[axis]} is not ${expected} radians`,
        );
        assert.ok(
          Math.abs(instance.rotationEuler[axis]) <= 2 * Math.PI + 1e-6,
          `${instance.instanceId} rotation[${axis}] looks like degrees, not radians`,
        );
      }
      if (authored.rotateDegrees.some((degrees) => Math.abs(degrees) > 1)) {
        rotatedInstanceCount += 1;
      }
      // The placement itself must be the authored one, in metres.
      assert.deepEqual(
        instance.position.map((value) => Number(value.toFixed(3))),
        authored.translateMeters.map((value) => Number(value.toFixed(3))),
      );
    }
    assert.equal(rotatedInstanceCount > 0, true, 'the probe scene must contain a rotated placement');
  });

  test('the L0 sun becomes a usable directional light and the player start is grounded', () => {
    assert.equal(firstManifest.lights.length >= 1, true);
    const sun = firstManifest.lights[0];
    assert.equal(sun.lightType, 'Directional');
    assert.equal(sun.castShadow, true);
    assert.equal(sun.direction.length, 3);
    assert.equal(sun.direction.every((value) => Number.isFinite(value)), true);
    const length = Math.hypot(...sun.direction);
    assert.ok(Math.abs(length - 1) <= 1e-5, `the sun direction must be a unit vector, got ${length}`);
    // `direction` is the direction the light TRAVELS: a sun above the horizon travels downwards.
    assert.ok(sun.direction[1] < 0, 'a sun above the horizon must travel downwards');
    assert.equal(sun.intensity > 0, true);
    assert.equal(sun.color.length, 3);
    assert.equal(sun.color.every((value) => Number.isFinite(value) && value >= 0), true);

    const rootRegion = declaredScene.regions.find((region) => region.regionId === declaredScene.rootRegionId);
    const authoredSun = rootRegion.environmentPayload.sun;
    assert.equal(sun.intensity, authoredSun.intensityLux);
    // The vertical component of the travel direction is `-sin(elevation)`.
    const authoredElevation = authoredSun.elevationDegrees * DEGREES_TO_RADIANS;
    assert.ok(Math.abs(sun.direction[1] + Math.sin(authoredElevation)) <= 1e-5);

    assert.equal(firstManifest.playerStarts.length >= 1, true);
    const start = firstManifest.playerStarts[0];
    assert.equal(typeof start.name, 'string');
    assert.equal(start.position.length, 3);
    assert.equal(start.position.every((value) => Number.isFinite(value)), true);
    assert.equal(Number.isFinite(start.yawRadians), true);
    for (let axis = 0; axis < 3; axis += 1) {
      assert.equal(
        start.position[axis] >= firstManifest.worldBoundsMin[axis] &&
          start.position[axis] <= firstManifest.worldBoundsMax[axis],
        true,
        `player start axis ${axis} must be inside the world box`,
      );
    }
  });

  test('the benchmark poses are parseable, and they really frame the world they claim to', () => {
    const cameras = firstManifest.benchmarkCameras;
    assert.equal(Array.isArray(cameras), true, 'a world without poses has nothing to review');
    assert.equal(cameras.length >= 2, true, 'a review needs at least two poses');

    const cameraIds = new Set();
    for (const camera of cameras) {
      // The record is compared as an EXACT key set: a renamed field would be silently ignored by the
      // importer, which is the same failure as a missing one, only harder to see.
      assert.deepEqual(Object.keys(camera).sort(), [...CAMERA_KEYS].sort());
      assert.equal(typeof camera.cameraId, 'string');
      assert.equal(camera.cameraId.length > 0, true);
      assert.equal(cameraIds.has(camera.cameraId), false, `duplicate cameraId ${camera.cameraId}`);
      cameraIds.add(camera.cameraId);
      assert.equal(typeof camera.name, 'string');
      assert.equal(camera.name.length > 0, true);

      for (const vector of [camera.position, camera.target]) {
        assert.equal(Array.isArray(vector), true);
        assert.equal(vector.length, 3);
        assert.equal(vector.every((value) => Number.isFinite(value)), true);
      }
      // An eye and a target at the same point describe no view at all.
      assert.equal(
        camera.position.some((value, axis) => value !== camera.target[axis]),
        true,
        `${camera.cameraId} has a zero-length view vector`,
      );

      assert.equal(Number.isFinite(camera.fovYRadians), true);
      assert.equal(camera.fovYRadians > 0, true);
      // `ManifestParser.cpp` clamps the lens to `[0.15, 2.6]` and replaces a non-positive near plane,
      // so a value outside those windows is a value the engine silently rewrites.
      assert.equal(camera.fovYRadians >= 0.15 && camera.fovYRadians <= 2.6, true);
      assert.equal(camera.nearZ > 0, true);
      assert.equal(camera.farZ > camera.nearZ, true);
    }

    const centre = [0, 1, 2].map(
      (axis) => (firstManifest.worldBoundsMin[axis] + firstManifest.worldBoundsMax[axis]) / 2,
    );

    // ── cam_overview: the whole world, from an elevated 3/4 bearing ──────────────────────────────
    const overview = cameras.find((camera) => camera.cameraId === 'cam_overview');
    assert.notEqual(overview, undefined, 'the whole-world pose must exist');
    for (let axis = 0; axis < 3; axis += 1) {
      assert.ok(
        Math.abs(overview.target[axis] - centre[axis]) <= 1e-3,
        `the whole-world pose must aim at the world centre on axis ${axis}`,
      );
    }
    assert.equal(
      overview.position.some(
        (value, axis) =>
          value < firstManifest.worldBoundsMin[axis] || value > firstManifest.worldBoundsMax[axis],
      ),
      true,
      'an overview of the whole world must stand outside the world it frames',
    );
    assert.ok(overview.position[1] > centre[1], 'the overview must look down from above the centre');

    // THE framing relation, not a plausible-looking constant: every corner of the world box has to
    // fall inside the lens cone AND inside the far plane. A pose that clips its own subject is a
    // pose that reports a world it never showed.
    const overviewViewLength = Math.hypot(
      ...overview.target.map((value, axis) => value - overview.position[axis]),
    );
    assert.ok(overviewViewLength > 0);
    const overviewView = overview.target.map(
      (value, axis) => (value - overview.position[axis]) / overviewViewLength,
    );
    for (const x of [firstManifest.worldBoundsMin[0], firstManifest.worldBoundsMax[0]]) {
      for (const y of [firstManifest.worldBoundsMin[1], firstManifest.worldBoundsMax[1]]) {
        for (const z of [firstManifest.worldBoundsMin[2], firstManifest.worldBoundsMax[2]]) {
          const toCorner = [
            x - overview.position[0],
            y - overview.position[1],
            z - overview.position[2],
          ];
          const cornerDistance = Math.hypot(...toCorner);
          assert.ok(
            cornerDistance <= overview.farZ,
            `corner ${x},${y},${z} is beyond the overview's far plane`,
          );
          const cosine = Math.min(
            1,
            Math.max(
              -1,
              (toCorner[0] * overviewView[0] +
                toCorner[1] * overviewView[1] +
                toCorner[2] * overviewView[2]) /
                cornerDistance,
            ),
          );
          assert.ok(
            Math.acos(cosine) <= overview.fovYRadians / 2 + 1e-3,
            `corner ${x},${y},${z} falls outside the overview's lens`,
          );
        }
      }
    }

    // ── cam_entry: the spawn's own eye line ──────────────────────────────────────────────────────
    const spawn = firstManifest.playerStarts[0];
    const entry = cameras.find((camera) => camera.cameraId === 'cam_entry');
    assert.notEqual(entry, undefined, 'the spawn pose must exist');
    // The eye stands where the player stands, raised above the start: a camera written at the
    // grounded start's own `y` would sit in the terrain surface with half its frame below ground.
    assert.ok(Math.abs(entry.position[0] - spawn.position[0]) <= 1e-3);
    assert.ok(Math.abs(entry.position[2] - spawn.position[2]) <= 1e-3);
    assert.ok(entry.position[1] > spawn.position[1], 'the eye must be above the grounded start');
    // A level eye line: aiming at the centre's height would pitch a ground-level camera into the
    // ground it is standing on.
    assert.ok(Math.abs(entry.target[1] - entry.position[1]) <= 1e-6);

    const bearing = [centre[0] - spawn.position[0], centre[2] - spawn.position[2]];
    const bearingLength = Math.hypot(...bearing);
    const look = [entry.target[0] - entry.position[0], entry.target[2] - entry.position[2]];
    const lookLength = Math.hypot(...look);
    assert.ok(lookLength > 0, 'the spawn pose must carry a horizontal view vector');
    if (bearingLength > 1e-3) {
      // Only a spawn sitting exactly on the centre has no bearing to it; everywhere else the pose
      // must look AT the world instead of away from it.
      const cosine = (look[0] * bearing[0] + look[1] * bearing[1]) / (lookLength * bearingLength);
      assert.ok(cosine > 0.999999, `the spawn pose looks away from the world centre (cos ${cosine})`);
    }
  });
});

/* ------------------------------------------------------------------------- */
/* 2. The project cache                                                      */
/* ------------------------------------------------------------------------- */

describe('the project cache', () => {
  test('re-exporting the same scene compiles nothing and rewrites the same manifest', async () => {
    const secondReport = await backend.exportMahoWorldPackage({
      declaredScene,
      assets,
      payloadRootDirectory,
      projectOutDir: PROJECT_ROOT,
      bakeResolution: PROBE_BAKE_RESOLUTION,
    });
    assert.equal(secondReport.compiledUnitCount, 0, 'a warm project must compile nothing');
    assert.equal(secondReport.cachedUnitCount, firstReport.compiledUnitCount);
    assert.equal(secondReport.manifestPath, firstReport.manifestPath);
    assert.deepEqual(
      { ...secondReport, compiledUnitCount: -1, cachedUnitCount: -1 },
      { ...firstReport, compiledUnitCount: -1, cachedUnitCount: -1 },
    );

    const secondManifestText = readExported(PROJECT_ROOT, secondReport.manifestPath).toString('utf8');
    assert.equal(secondManifestText, firstManifestText, 'a cache hit must produce the byte-identical manifest');
  });

  test('a half-populated unit is a miss, because half a unit is not a unit', async () => {
    const partialRoot = join(EXPORT_ROOT, 'project_partial');
    const report = await backend.exportMahoWorldPackage({
      declaredScene,
      assets,
      payloadRootDirectory,
      projectOutDir: partialRoot,
      bakeResolution: PROBE_BAKE_RESOLUTION,
    });
    assert.equal(report.compiledUnitCount, firstReport.compiledUnitCount);

    // Delete one compiled mesh: the unit that owns it is no longer held, so it must be recompiled.
    const partialManifest = JSON.parse(readExported(partialRoot, report.manifestPath).toString('utf8'));
    const victim = partialManifest.meshes[0].glbPath;
    rmSync(join(partialRoot, ...victim.split('/')), { force: true });

    const repaired = await backend.exportMahoWorldPackage({
      declaredScene,
      assets,
      payloadRootDirectory,
      projectOutDir: partialRoot,
      bakeResolution: PROBE_BAKE_RESOLUTION,
    });
    assert.equal(repaired.compiledUnitCount, 1, 'exactly the broken unit must be recompiled');
    assert.equal(existsSync(join(partialRoot, ...victim.split('/'))), true, 'the mesh must come back');
    rmSync(partialRoot, { recursive: true, force: true });
  });
});

/* ------------------------------------------------------------------------- */
/* 3. Refusals                                                               */
/* ------------------------------------------------------------------------- */

describe('the exporter refuses what it cannot honour', () => {
  test('a scene that is not declared yet, or a restyle it never compiled, is refused', async () => {
    const compiledButWrongStage = compiledScene;
    await assert.rejects(
      () =>
        backend.exportMahoWorldPackage({
          declaredScene: compiledButWrongStage,
          assets,
          payloadRootDirectory,
          projectOutDir: PROJECT_ROOT,
        }),
      (error) => error.code === 'WRONG_SCENE_STAGE',
    );
    await assert.rejects(
      () =>
        backend.exportMahoWorldPackage({
          declaredScene,
          assets,
          payloadRootDirectory,
          projectOutDir: PROJECT_ROOT,
          styleType: declaredScene.styleType === 'Realistic' ? 'Stylized' : 'Realistic',
        }),
      (error) => error.code === 'STYLE_NOT_DECLARED',
    );
    await assert.rejects(
      () =>
        backend.exportMahoWorldPackage({
          declaredScene,
          assets,
          payloadRootDirectory,
          projectOutDir: PROJECT_ROOT,
          styleType: 'Cubist',
        }),
      (error) => error.code === 'INVALID_STYLE_TYPE',
    );
    await assert.rejects(
      () => backend.exportMahoWorldPackage({ declaredScene, assets, projectOutDir: PROJECT_ROOT }),
      (error) => error.code === 'PAYLOAD_ROOT_REQUIRED',
    );
    await assert.rejects(
      () =>
        backend.exportMahoWorldPackage({
          declaredScene,
          assets,
          payloadRootDirectory,
          projectOutDir: '',
        }),
      (error) => error.code === 'PROJECT_OUT_DIR_REQUIRED',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* 4. The CLI command                                                        */
/* ------------------------------------------------------------------------- */

describe('CLI export-world', () => {
  test('it exports a package from an external source and reports it as JSON', () => {
    const relativeProject = repositoryRelative(CLI_PROJECT_ROOT);
    const relativeBundle = repositoryRelative(BUNDLE_INGEST_ROOT);
    const result = runCli([
      'export-world',
      '--ingest-source=UeBundleExport',
      `--ingest-root=${relativeBundle}`,
      `--out-dir=${relativeProject}`,
      '--max-depth=1',
      `--bake-resolution=${PROBE_BAKE_RESOLUTION}`,
      '--json',
    ]);
    assert.equal(result.status, 0, `export-world failed: ${result.stderr}`);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.schemaType, 'maho.pgp.cli_export_world_output/v1');
    assert.equal(payload.backendId, 'maho-engine');
    assert.equal(payload.ingestSourceType, 'UeBundleExport');
    assert.equal(payload.report.compiledUnitCount > 0, true);
    assert.equal(payload.report.cachedUnitCount, 0);

    const manifestPath = join(CLI_PROJECT_ROOT, ...payload.report.manifestPath.split('/'));
    assert.equal(existsSync(manifestPath), true, 'the CLI must write the manifest where it says');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.sourceEngine, 'MahoStudio');
    assert.equal(manifest.worldName, payload.report.worldName);
    assert.equal(manifest.meshes.length, payload.report.meshCount);
    assert.equal(manifest.instances.length, payload.report.instanceCount);

    // Everything the manifest names must really exist under the directory the user named.
    const exportedFiles = walkRelative(CLI_PROJECT_ROOT);
    for (const mesh of manifest.meshes) {
      assert.equal(exportedFiles.includes(mesh.glbPath), true, `missing ${mesh.glbPath}`);
    }
    for (const material of manifest.materials) {
      assert.equal(exportedFiles.includes(material.mmatPath), true, `missing ${material.mmatPath}`);
      assert.equal(exportedFiles.includes(material.mmatinstPath), true, `missing ${material.mmatinstPath}`);
    }

    // A second invocation must be a pure cache hit, exactly like the library API.
    const warm = runCli([
      'export-world',
      '--ingest-source=UeBundleExport',
      `--ingest-root=${relativeBundle}`,
      `--out-dir=${relativeProject}`,
      '--max-depth=1',
      `--bake-resolution=${PROBE_BAKE_RESOLUTION}`,
      '--json',
    ]);
    assert.equal(warm.status, 0, `warm export-world failed: ${warm.stderr}`);
    const warmPayload = JSON.parse(warm.stdout);
    assert.equal(warmPayload.report.compiledUnitCount, 0);
    assert.equal(warmPayload.report.cachedUnitCount, payload.report.compiledUnitCount);
  });

  test('missing or invalid flags are usage errors, not crashes', () => {
    assert.equal(runCli(['export-world', '--json']).status, 2);
    assert.equal(runCli(['export-world', '--ingest-source=UeBundleExport', '--json']).status, 2);
    assert.equal(
      runCli([
        'export-world',
        '--ingest-source=UeBundleExport',
        '--ingest-root=Saved',
        '--out-dir=Saved/export-world-usage-error',
        '--bake-resolution=1024',
        '--json',
      ]).status,
      2,
    );
    assert.equal(
      runCli([
        'export-world',
        '--ingest-source=UeBundleExport',
        '--ingest-root=Saved',
        '--out-dir=Saved/export-world-usage-error',
        '--style=Cubist',
        '--json',
      ]).status,
      2,
    );
    assert.equal(
      runCli([
        'export-world',
        '--ingest-source=UeBundleExport',
        '--ingest-root=Saved',
        '--out-dir=Saved/export-world-usage-error',
        '--max-depth=7',
        '--json',
      ]).status,
      2,
    );
  });
});