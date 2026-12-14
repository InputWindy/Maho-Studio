// Work order C11 - the parts of the Blender native session that do not need Blender.
//
// This suite is the half that must pass on every machine, including one with no
// Blender installed. It proves four things without pretending a DCC ran:
//
//   * the recipe and declaration schemas refuse what Blender would silently change
//     (renamed datablocks, truncated names, dropped parameters, a claimed Y-up
//     convention it cannot honour);
//   * the comparator turns "the build exited 0" into "the project is complete" or
//     into a named failure with a loss report;
//   * the command vector carries the three isolation flags, never uses a shell, and
//     survives a directory with a space and a Chinese segment;
//   * the plugin runs as a real child process under C09's managed process runner,
//     and answers the `studio.operator/1.0` Executor interface over `sdk/transport`.
//
// The fake Blender in `fixtures/fake_blender.mjs` is an *emulator of the command
// shape*, not a claim about Blender: `blender-real.test.mjs` is where a real
// Blender is required. No machine path is written into this file; every location
// is created at run time under the platform temporary directory.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { canonicalDigest } from '../../../sdk/index.mjs';
import { createRpcClient, serveExecutor } from '../../../sdk/transport/index.mjs';
import { DEFAULT_ENV_ALLOW_LIST, runManagedProcess } from '../../../host/workers/index.mjs';
import { sha256FileSync } from '../../../environment/discovery/digest.mjs';
import { LOCAL_BINDING_SCHEMA_VERSION, computeBindingDigest, validateLocalBinding } from '../../../environment/discovery/schema.mjs';

import {
  DEVICE_TYPES,
  ENGINE_TYPES,
  LOSS_CODES,
  OFFER_ID,
  REQUIRED_FLAGS,
  buildBlenderCommand,
  createBlenderSessionExecutor,
  deriveExpectedDeclaration,
  detectBlenderBinary,
  executeBlenderBuild,
  flattenCollections,
  readbackBlenderProject,
  recipeDigestOf,
  validateExpectedDeclaration,
  validateRecipe,
  verifyReadbackAgainstDeclaration,
} from '../../../plugins/blender/session/index.mjs';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FIXTURE_DIRECTORY = fileURLToPath(new URL('./fixtures/', import.meta.url));
const FAKE_BLENDER = path.join(FIXTURE_DIRECTORY, 'fake_blender.mjs');
const BUILD_SCRIPT = path.join(REPOSITORY_ROOT, 'plugins', 'blender', 'session', 'scripts', 'build_scene.py');
const READBACK_SCRIPT = path.join(REPOSITORY_ROOT, 'plugins', 'blender', 'session', 'scripts', 'readback_scene.py');
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------------------------
// Temporary containers (never a machine path in the delivered file)
// ---------------------------------------------------------------------------------------------

function temporaryContainer(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c11 ${label} `));
}

function removeContainer(container) {
  if (typeof container !== 'string' || !container.startsWith(os.tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(container, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function genericRecipe(overrides = {}) {
  return {
    recipeVersion: '1.0.0',
    sceneName: 'GenericScene',
    unit: { unitSystem: 'METRIC', scaleLength: 1.0, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 16 },
    collections: [
      {
        name: 'Site',
        children: [{ name: 'Terrace', children: [{ name: 'Detail', children: [] }] }],
      },
      { name: 'Prototype', children: [{ name: 'Parts', children: [] }] },
    ],
    primitives: [
      {
        name: 'Block',
        primitiveType: 'cube',
        collection: 'Site',
        parameters: { size: 2.0 },
        location: [0, 0, 0],
        materialNames: ['MatBase'],
      },
      {
        name: 'BlockCopy',
        primitiveType: 'cube',
        collection: 'Site/Terrace',
        parameters: { size: 2.0 },
        location: [3, 0, 0],
        scale: [0.5, 0.5, 0.5],
        sharedDataFrom: 'Block',
        materialNames: ['MatBase'],
      },
      {
        name: 'Post',
        primitiveType: 'cylinder',
        collection: 'Site/Terrace/Detail',
        parameters: { radius: 0.2, depth: 3.0, vertices: 24 },
        location: [0, 2, 1.5],
        materialNames: ['MatTextured'],
      },
      { name: 'Marker', primitiveType: 'empty', collection: 'Site' },
      { name: 'Part', primitiveType: 'plane', collection: 'Prototype/Parts' },
    ],
    collectionInstances: [
      {
        name: 'TerraceInstance',
        instanceType: 'COLLECTION',
        collection: 'Site',
        sourceCollection: 'Site/Terrace',
        location: [10, 0, 0],
      },
    ],
    cameras: [
      {
        name: 'CamA',
        collection: 'Site',
        location: [7.5, -7.0, 5.0],
        rotationEuler: [1.1, 0, 0.8],
        lensMm: 50,
        sensorWidthMm: 36,
        clipStart: 0.1,
        clipEnd: 500,
      },
    ],
    materials: [
      { name: 'MatBase', baseColor: [0.6, 0.6, 0.6], metallic: 0.0, roughness: 0.4 },
      {
        name: 'MatTextured',
        textures: [{ imageName: 'TexPacked', filePath: 'textures/tex.png', packImages: true }],
      },
    ],
    ...overrides,
  };
}

const PACKED_SHA256 = `sha256:${'b'.repeat(64)}`;

/**
 * A complete readback document of the fixture scene.
 *
 * It is a *document*, not a live capture: the real client of this shape is
 * `readback_scene.py`, and `blender-real.test.mjs` proves the two agree on a real
 * project. Here it lets the comparator be exercised down every branch without a
 * DCC, and it deliberately carries the same field names the Python script emits.
 */
function readbackDocument(options = {}) {
  const filePath = options.filePath ?? path.join(os.tmpdir(), '未 使用', 'scene.blend');
  const manifestStatus = options.nativeManifestStatusType ?? 'Present';
  const objects = [
    {
      name: 'Block',
      objectType: 'MESH',
      collectionPaths: ['Scene Collection/Site'],
      dataName: 'BlockMesh',
      dataBlockType: 'Mesh',
      dataUsers: 2,
      location: [0, 0, 0],
      rotationEuler: [0, 0, 0],
      scale: [1, 1, 1],
      worldMatrix: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
      boundBox: { min: [-1, -1, -1], max: [1, 1, 1] },
      instanceType: 'NONE',
      instanceCollectionPath: null,
      mesh: { vertexCount: 8, edgeCount: 12, polygonCount: 6, loopCount: 24, materialNames: ['MatBase'], sharedWithObjectNames: ['BlockCopy'] },
    },
    {
      name: 'BlockCopy',
      objectType: 'MESH',
      collectionPaths: ['Scene Collection/Site/Terrace'],
      dataName: 'BlockMesh',
      dataBlockType: 'Mesh',
      dataUsers: 2,
      location: [3, 0, 0],
      rotationEuler: [0, 0, 0],
      scale: [0.5, 0.5, 0.5],
      worldMatrix: [[0.5, 0, 0, 3], [0, 0.5, 0, 0], [0, 0, 0.5, 0], [0, 0, 0, 1]],
      boundBox: { min: [2.5, -0.5, -0.5], max: [3.5, 0.5, 0.5] },
      instanceType: 'NONE',
      instanceCollectionPath: null,
      mesh: { vertexCount: 8, edgeCount: 12, polygonCount: 6, loopCount: 24, materialNames: ['MatBase'], sharedWithObjectNames: ['Block'] },
    },
    {
      name: 'Marker',
      objectType: 'EMPTY',
      collectionPaths: ['Scene Collection/Site'],
      dataName: null,
      dataBlockType: null,
      dataUsers: 0,
      location: [1, 1, 0],
      rotationEuler: [0, 0, 0],
      scale: [1, 1, 1],
      worldMatrix: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 0], [0, 0, 0, 1]],
      boundBox: null,
      instanceType: 'NONE',
      instanceCollectionPath: null,
      mesh: null,
    },
    {
      name: 'Post',
      objectType: 'MESH',
      collectionPaths: ['Scene Collection/Site/Terrace/Detail'],
      dataName: 'PostMesh',
      dataBlockType: 'Mesh',
      dataUsers: 1,
      location: [0, 2, 1.5],
      rotationEuler: [0, 0, 0],
      scale: [1, 1, 1],
      worldMatrix: [[1, 0, 0, 0], [0, 1, 0, 2], [0, 0, 1, 1.5], [0, 0, 0, 1]],
      boundBox: { min: [-0.2, 1.8, 0], max: [0.2, 2.2, 3] },
      instanceType: 'NONE',
      instanceCollectionPath: null,
      mesh: { vertexCount: 48, edgeCount: 96, polygonCount: 50, loopCount: 192, materialNames: ['MatTextured'], sharedWithObjectNames: [] },
    },
    {
      name: 'Part',
      objectType: 'MESH',
      collectionPaths: ['Scene Collection/Prototype/Parts'],
      dataName: 'PartMesh',
      dataBlockType: 'Mesh',
      dataUsers: 1,
      location: [0, 0, 0],
      rotationEuler: [0, 0, 0],
      scale: [1, 1, 1],
      worldMatrix: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
      boundBox: { min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0] },
      instanceType: 'NONE',
      instanceCollectionPath: null,
      mesh: { vertexCount: 4, edgeCount: 4, polygonCount: 1, loopCount: 4, materialNames: [], sharedWithObjectNames: [] },
    },
    {
      name: 'TerraceInstance',
      objectType: 'EMPTY',
      collectionPaths: ['Scene Collection/Site'],
      dataName: null,
      dataBlockType: null,
      dataUsers: 0,
      location: [10, 0, 0],
      rotationEuler: [0, 0, 0],
      scale: [1, 1, 1],
      worldMatrix: [[1, 0, 0, 10], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
      boundBox: null,
      instanceType: 'COLLECTION',
      instanceCollectionPath: 'Scene Collection/Site/Terrace',
      mesh: null,
    },
    {
      name: 'CamA',
      objectType: 'CAMERA',
      collectionPaths: ['Scene Collection/Site'],
      dataName: 'CamACamera',
      dataBlockType: 'Camera',
      dataUsers: 1,
      location: [7.5, -7, 5],
      rotationEuler: [1.1, 0, 0.8],
      scale: [1, 1, 1],
      worldMatrix: [[1, 0, 0, 7.5], [0, 1, 0, -7], [0, 0, 1, 5], [0, 0, 0, 1]],
      boundBox: null,
      instanceType: 'NONE',
      instanceCollectionPath: null,
      mesh: null,
    },
  ];
  if (options.omitObject !== undefined) {
    const index = objects.findIndex((entry) => entry.name === options.omitObject);
    if (index !== -1) objects.splice(index, 1);
  }
  const packed = options.texturePacked ?? true;
  const textureSha256 = options.textureSha256 ?? PACKED_SHA256;
  const textureMissing = options.textureMissing ?? false;
  const materialTextures = [
    {
      nodeName: 'Image TexPacked',
      imageName: 'TexPacked',
      imageFilePath: '//textures/tex.png',
      packed,
      packedBytes: packed ? 128 : 0,
      packedSha256: packed ? textureSha256 : null,
      colorSpaceType: 'sRGB',
      missing: textureMissing,
    },
  ];
  const lossEntries = textureMissing
    ? [
        {
          code: 'MissingTextureDependency',
          severityType: 'Error',
          subjectType: 'Image',
          subject: 'TexPacked',
          message: 'the texture TexPacked is not packed and its file is missing',
        },
      ]
    : [];
  return {
    readbackVersion: '1.0.0',
    statusType: 'Read',
    errorType: null,
    startedAtUtc: '2026-01-01T00:00:00.000Z',
    completedAtUtc: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
    blenderVersion: '4.5.13 LTS',
    blenderVersionTuple: [4, 5, 13],
    blenderBuildHash: 'daeeeca98fb0',
    blenderBuildDate: '2026-08-25',
    pythonVersion: '3.11.13',
    filePath,
    fileBytes: options.fileBytes ?? 4096,
    fileSha256: options.fileSha256 ?? `sha256:${'c'.repeat(64)}`,
    fileFormat: 'Blend',
    sceneName: 'GenericScene',
    sceneCount: 1,
    unit: { unitSystem: 'METRIC', scaleLength: 1, lengthUnit: 'METERS' },
    coordinateConvention: { upAxis: 'Z', forwardAxis: '-Y' },
    render: {
      engineType: 'CYCLES',
      cyclesDevice: 'CPU',
      cyclesSamples: 16,
      eeveeSamples: 64,
      computeDeviceType: 'NONE',
      availableDeviceTypes: options.availableDeviceTypes ?? ['CPU', 'CUDA', 'OPTIX', 'HIP'],
      availableDevices: [
        { name: 'Fixture CPU', deviceType: 'CPU', enabled: false },
        { name: 'Fixture GPU', deviceType: 'CUDA', enabled: true },
      ],
      requiredDeviceType: manifestStatus === 'Present' ? options.requiredDeviceType ?? 'CPU' : null,
      requiredDeviceVerified: manifestStatus === 'Present' ? options.requiredDeviceVerified ?? true : null,
      deviceBindingType: 'CyclesDevice',
      boundDeviceNames: ['Fixture CPU'],
      resolutionX: 1920,
      resolutionY: 1080,
      resolutionPercent: 100,
      filmTransparent: false,
    },
    nativeManifestStatusType: manifestStatus,
    nativeManifest:
      manifestStatus === 'Present'
        ? {
            manifestVersion: '1.0.0',
            buildId: 'build-fixture',
            recipeDigest: options.recipeDigest ?? `sha256:${'d'.repeat(64)}`,
            recipeVersion: '1.0.0',
            sceneName: 'GenericScene',
            unitSystem: 'METRIC',
            scaleLength: 1,
            upAxis: 'Z',
            forwardAxis: '-Y',
            engineType: 'CYCLES',
            requiredDeviceType: options.requiredDeviceType ?? 'CPU',
            requiredDeviceVerified: options.requiredDeviceVerified ?? true,
            deviceBindingType: 'CyclesDevice',
            boundDeviceNames: ['Fixture CPU'],
            availableDeviceTypes: ['CPU', 'CUDA'],
            blenderVersion: '4.5.13 LTS',
            blenderVersionTuple: [4, 5, 13],
            builtAtUtc: '2026-01-01T00:00:00.000Z',
          }
        : null,
    collections: [
      {
        name: 'Scene Collection',
        path: 'Scene Collection',
        parentPath: null,
        relativePath: '',
        relativeParentPath: null,
        depth: 0,
        childPaths: ['Scene Collection/Site', 'Scene Collection/Prototype'],
        relativeChildPaths: ['Site', 'Prototype'],
        objectNames: [],
        objectCount: 0,
      },
      {
        name: 'Site',
        path: 'Scene Collection/Site',
        parentPath: 'Scene Collection',
        relativePath: 'Site',
        relativeParentPath: null,
        depth: 1,
        childPaths: ['Scene Collection/Site/Terrace'],
        relativeChildPaths: ['Site/Terrace'],
        objectNames: ['Block', 'Marker', 'TerraceInstance', 'CamA'],
        objectCount: 4,
      },
      {
        name: 'Terrace',
        path: 'Scene Collection/Site/Terrace',
        parentPath: 'Scene Collection/Site',
        relativePath: 'Site/Terrace',
        relativeParentPath: 'Site',
        depth: 2,
        childPaths: ['Scene Collection/Site/Terrace/Detail'],
        relativeChildPaths: ['Site/Terrace/Detail'],
        objectNames: ['BlockCopy'],
        objectCount: 1,
      },
      {
        name: 'Detail',
        path: 'Scene Collection/Site/Terrace/Detail',
        parentPath: 'Scene Collection/Site/Terrace',
        relativePath: 'Site/Terrace/Detail',
        relativeParentPath: 'Site/Terrace',
        depth: 3,
        childPaths: [],
        relativeChildPaths: [],
        objectNames: ['Post'],
        objectCount: 1,
      },
      {
        name: 'Prototype',
        path: 'Scene Collection/Prototype',
        parentPath: 'Scene Collection',
        relativePath: 'Prototype',
        relativeParentPath: null,
        depth: 1,
        childPaths: ['Scene Collection/Prototype/Parts'],
        relativeChildPaths: ['Prototype/Parts'],
        objectNames: [],
        objectCount: 0,
      },
      {
        name: 'Parts',
        path: 'Scene Collection/Prototype/Parts',
        parentPath: 'Scene Collection/Prototype',
        relativePath: 'Prototype/Parts',
        relativeParentPath: 'Prototype',
        depth: 2,
        childPaths: [],
        relativeChildPaths: [],
        objectNames: ['Part'],
        objectCount: 1,
      },
    ],
    objects,
    cameras: [
      {
        name: 'CamA',
        objectName: 'CamA',
        dataName: 'CamACamera',
        collectionPaths: ['Scene Collection/Site'],
        lensMm: options.cameraLensMm ?? 50,
        sensorWidthMm: 36,
        sensorHeightMm: 24,
        sensorFitType: 'AUTO',
        clipStart: options.cameraClipStart ?? 0.1,
        clipEnd: options.cameraClipEnd ?? 500,
        location: [7.5, -7, 5],
        rotationEuler: [1.1, 0, 0.8],
        worldMatrix: [[1, 0, 0, 7.5], [0, 1, 0, -7], [0, 0, 1, 5], [0, 0, 0, 1]],
        isActiveSceneCamera: true,
      },
    ],
    materials: [
      {
        name: 'MatBase',
        users: 1,
        useNodes: true,
        nodeNames: ['Material Output', 'Principled BSDF'],
        principled: { baseColor: [0.6, 0.6, 0.6, 1], metallic: 0, roughness: 0.4, emissionColor: [0, 0, 0, 1], emissionStrength: 0, baseColorLinked: false },
        textures: [],
      },
      {
        name: 'MatTextured',
        users: 1,
        useNodes: true,
        nodeNames: ['Material Output', 'Principled BSDF', 'Image TexPacked'],
        principled: { baseColor: [0.8, 0.8, 0.8, 1], metallic: 0, roughness: 0.5, emissionColor: [0, 0, 0, 1], emissionStrength: 0, baseColorLinked: true },
        textures: materialTextures,
      },
    ],
    images: [
      {
        name: 'TexPacked',
        sourceType: 'FILE',
        filePath: '//textures/tex.png',
        absolutePath: path.join(os.tmpdir(), '未 使用', 'textures', 'tex.png'),
        packed,
        packedBytes: packed ? 128 : 0,
        packedSha256: packed ? textureSha256 : null,
        missing: textureMissing,
        width: 16,
        height: 16,
        channels: 4,
        colorSpaceType: 'sRGB',
        hasData: true,
      },
    ],
    meshDataBlocks: [
      { name: 'BlockMesh', users: 2, vertexCount: 8, polygonCount: 6, objectNames: ['Block', 'BlockCopy'] },
    ],
    externalDependencies: {
      images: [
        {
          name: 'TexPacked',
          filePath: '//textures/tex.png',
          absolutePath: path.join(os.tmpdir(), '未 使用', 'textures', 'tex.png'),
          packed,
          missing: textureMissing,
        },
      ],
      libraries: [],
      missingFiles: textureMissing ? ['TexPacked'] : [],
    },
    lossReport: {
      entries: lossEntries,
      missingTextureNames: textureMissing ? ['TexPacked'] : [],
      missingLibraryPaths: [],
      zeroVertexMeshNames: [],
      invalidCameraNames: [],
    },
    counts: { collections: 6, objects: objects.length, meshes: 1, cameras: 1, materials: 2, images: 1 },
  };
}

function fixtureDeclaration(overrides = {}) {
  return {
    declarationVersion: '1.0.0',
    recipeDigest: null,
    unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
    render: { engineType: 'CYCLES', deviceType: 'CPU' },
    collections: [
      { path: 'Site', parentPath: null, objectNames: ['Block', 'Marker', 'TerraceInstance', 'CamA'] },
      { path: 'Site/Terrace', parentPath: 'Site', objectNames: ['BlockCopy'] },
      { path: 'Site/Terrace/Detail', parentPath: 'Site/Terrace', objectNames: ['Post'] },
      { path: 'Prototype/Parts', parentPath: 'Prototype', objectNames: ['Part'] },
    ],
    objects: [
      { name: 'Block', objectType: 'MESH', materialNames: ['MatBase'], sharedDataWith: ['BlockCopy'] },
      { name: 'BlockCopy', objectType: 'MESH', materialNames: ['MatBase'], sharedDataWith: ['Block'] },
      { name: 'Marker', objectType: 'EMPTY' },
      { name: 'TerraceInstance', objectType: 'EMPTY' },
      { name: 'Post', objectType: 'MESH', materialNames: ['MatTextured'] },
      { name: 'Part', objectType: 'MESH' },
      { name: 'CamA', objectType: 'CAMERA' },
    ],
    instances: [{ name: 'TerraceInstance', sourceCollection: 'Site/Terrace', instanceType: 'COLLECTION' }],
    cameras: [{ name: 'CamA', lensMm: 50, clipStart: 0.1, clipEnd: 500 }],
    materials: [
      {
        name: 'MatTextured',
        textures: [{ imageName: 'TexPacked', packImages: true, sha256: PACKED_SHA256 }],
      },
    ],
    ...overrides,
  };
}

function lossCodesOf(verification) {
  return verification.lossReport.entries.map((entry) => entry.code);
}

// ---------------------------------------------------------------------------------------------
// Recipe schema
// ---------------------------------------------------------------------------------------------

test('recipe: a complete generic recipe normalises, digests and re-validates identically', () => {
  const recipe = genericRecipe();
  const normalized = validateRecipe(recipe);

  // The frozen vocabularies are part of the contract, not an implementation detail.
  assert.deepEqual([...ENGINE_TYPES], ['CYCLES', 'BLENDER_EEVEE_NEXT', 'WORKBENCH']);
  assert.deepEqual([...DEVICE_TYPES], ['CPU', 'CUDA', 'OPTIX', 'HIP', 'METAL', 'ONEAPI']);

  assert.equal(normalized.recipeVersion, '1.0.0');
  assert.deepEqual(normalized.unit, { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' });
  assert.deepEqual(normalized.render, { engineType: 'CYCLES', deviceType: 'CPU', samples: 16 });

  // The tree is resolved into path annotated collections, parents first.
  assert.deepEqual(
    flattenCollections(normalized.collections).map((entry) => [entry.path, entry.parentPath, entry.depth]),
    [
      ['Site', null, 0],
      ['Site/Terrace', 'Site', 1],
      ['Site/Terrace/Detail', 'Site/Terrace', 2],
      ['Prototype', null, 0],
      ['Prototype/Parts', 'Prototype', 1],
    ],
  );
  assert.equal(normalized.collections[0].children[0].path, 'Site/Terrace');
  assert.equal(normalized.collections[0].children[0].children[0].path, 'Site/Terrace/Detail');

  // Every default is filled in, so the build script never has to guess one.
  const block = normalized.primitives.find((entry) => entry.name === 'Block');
  assert.deepEqual(block.parameters, { size: 2 });
  assert.deepEqual(block.location, [0, 0, 0]);
  assert.deepEqual(block.scale, [1, 1, 1]);
  assert.equal(block.dataName, null);
  assert.equal(block.sharedDataFrom, null);
  const post = normalized.primitives.find((entry) => entry.name === 'Post');
  assert.deepEqual(post.parameters, { radius: 0.2, depth: 3, vertices: 24 });
  const camera = normalized.cameras[0];
  assert.equal(camera.sensorFitType, 'AUTO');
  assert.equal(camera.clipStart, 0.1);
  assert.equal(camera.clipEnd, 500);
  const material = normalized.materials.find((entry) => entry.name === 'MatTextured');
  assert.deepEqual(material.textures[0], {
    imageName: 'TexPacked',
    filePath: 'textures/tex.png',
    packImages: true,
    colorSpaceType: 'sRGB',
  });
  assert.equal(material.metallic, 0);
  assert.equal(material.roughness, 0.5);

  // Validation is idempotent and the digest is a function of the document only.
  const again = validateRecipe(normalized);
  assert.deepEqual(again, normalized);
  assert.match(recipeDigestOf(recipe), DIGEST_PATTERN);
  assert.equal(recipeDigestOf(normalized), recipeDigestOf(recipe));
  const reordered = genericRecipe();
  reordered.collections = [...reordered.collections].reverse();
  assert.notEqual(recipeDigestOf(reordered), recipeDigestOf(recipe), 'a different collection order is a different document');

  // The derived declaration names every object the recipe asked for.
  const derived = deriveExpectedDeclaration(recipe);
  assert.deepEqual(
    derived.objects.map((entry) => entry.name).sort(),
    ['Block', 'BlockCopy', 'CamA', 'Marker', 'Part', 'Post', 'TerraceInstance'],
  );
  assert.deepEqual(derived.instances, [{ name: 'TerraceInstance', sourceCollection: 'Site/Terrace', instanceType: 'COLLECTION' }]);
  const shared = derived.objects.find((entry) => entry.name === 'Block');
  assert.deepEqual(shared.sharedDataWith, ['BlockCopy']);
  const derivedMaterial = derived.materials.find((entry) => entry.name === 'MatTextured');
  assert.deepEqual(derivedMaterial.textures, [{ imageName: 'TexPacked', packImages: true, sha256: null }]);
  assert.equal(derived.recipeDigest, null);
});

function refusalCode(action) {
  try {
    action();
  } catch (error) {
    return typeof error.code === 'string' ? error.code : null;
  }
  return null;
}

test('recipe: what Blender would silently change is refused by name', () => {
  // Two collections may not share a name: bpy.data.collections is one namespace
  // and Blender renames the second one behind the declaration's back.
  const duplicateCollection = genericRecipe();
  duplicateCollection.collections = [
    { name: 'Site', children: [{ name: 'Parts', children: [] }] },
    { name: 'Prototype', children: [{ name: 'Parts', children: [] }] },
  ];
  assert.equal(refusalCode(() => validateRecipe(duplicateCollection)), 'RecipeNameDuplicate');

  // Blender truncates a datablock name at 63 bytes.
  const longName = genericRecipe();
  longName.primitives = [{ ...longName.primitives[0], name: '名'.repeat(30) }];
  assert.equal(refusalCode(() => validateRecipe(longName)), 'RecipeSchema');

  const undeclaredCollection = genericRecipe();
  undeclaredCollection.primitives = [{ ...undeclaredCollection.primitives[0], collection: 'Site/Nowhere' }];
  assert.equal(refusalCode(() => validateRecipe(undeclaredCollection)), 'RecipeCollectionReference');

  const undeclaredMaterial = genericRecipe();
  undeclaredMaterial.primitives = [{ ...undeclaredMaterial.primitives[0], materialNames: ['MatMissing'] }];
  assert.equal(refusalCode(() => validateRecipe(undeclaredMaterial)), 'RecipeMaterialReference');

  // A shared data block carries one geometry; two parameter sets is a contradiction.
  const contradictorySharedData = genericRecipe();
  contradictorySharedData.primitives = [
    contradictorySharedData.primitives[0],
    { ...contradictorySharedData.primitives[1], parameters: { size: 4.0 } },
  ];
  assert.equal(refusalCode(() => validateRecipe(contradictorySharedData)), 'RecipeDataReference');

  const yUp = genericRecipe();
  yUp.unit = { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Y', forwardAxis: 'Z' };
  assert.equal(refusalCode(() => validateRecipe(yUp)), 'RecipeCoordinateConvention');

  const unknownEngine = genericRecipe();
  unknownEngine.render = { engineType: 'EEVEE', deviceType: 'CPU' };
  assert.equal(refusalCode(() => validateRecipe(unknownEngine)), 'RecipeSchema');

  const unknownDevice = genericRecipe();
  unknownDevice.render = { engineType: 'CYCLES', deviceType: 'TPU' };
  assert.equal(refusalCode(() => validateRecipe(unknownDevice)), 'RecipeSchema');

  const impossibleParameter = genericRecipe();
  impossibleParameter.render = { engineType: 'WORKBENCH', deviceType: 'CPU', samples: 32 };
  assert.equal(refusalCode(() => validateRecipe(impossibleParameter)), 'UnsupportedParameterForEngine');

  const unknownField = genericRecipe();
  unknownField.primitives = [{ ...unknownField.primitives[0], wobble: 3 }];
  assert.equal(refusalCode(() => validateRecipe(unknownField)), 'RecipeSchema');

  const unknownParameter = genericRecipe();
  unknownParameter.primitives = [{ ...unknownParameter.primitives[0], parameters: { size: 2, wobble: 3 } }];
  assert.equal(refusalCode(() => validateRecipe(unknownParameter)), 'RecipeSchema');

  const duplicateMeshData = genericRecipe();
  duplicateMeshData.primitives = [
    { ...duplicateMeshData.primitives[0], dataName: 'SharedMesh' },
    { ...duplicateMeshData.primitives[2], dataName: 'SharedMesh' },
  ];
  assert.equal(refusalCode(() => validateRecipe(duplicateMeshData)), 'RecipeNameDuplicate');

  const missingTexturePath = genericRecipe();
  missingTexturePath.materials = [{ name: 'MatTextured', textures: [{ imageName: 'TexPacked' }] }];
  assert.equal(refusalCode(() => validateRecipe(missingTexturePath)), 'RecipeSchema');

  const duplicateImageInMaterial = genericRecipe();
  duplicateImageInMaterial.materials = [
    {
      name: 'MatTextured',
      textures: [
        { imageName: 'TexPacked', filePath: 'a.png', packImages: true },
        { imageName: 'TexPacked', filePath: 'b.png', packImages: true },
      ],
    },
  ];
  assert.equal(refusalCode(() => validateRecipe(duplicateImageInMaterial)), 'RecipeNameDuplicate');

  const badVersion = genericRecipe();
  badVersion.recipeVersion = '2.0.0';
  assert.equal(refusalCode(() => validateRecipe(badVersion)), 'RecipeVersion');
});

test('declaration: strict, idempotent and digest shaped', () => {
  const declaration = validateExpectedDeclaration(fixtureDeclaration());
  assert.equal(declaration.declarationVersion, '1.0.0');
  assert.equal(declaration.recipeDigest, null);
  assert.deepEqual(validateExpectedDeclaration(declaration), declaration);

  assert.equal(refusalCode(() => validateExpectedDeclaration({ ...fixtureDeclaration(), unknown: true })), 'RecipeSchema');
  assert.equal(refusalCode(() => validateExpectedDeclaration({ ...fixtureDeclaration(), declarationVersion: '9.9.9' })), 'DeclarationVersion');
  assert.equal(refusalCode(() => validateExpectedDeclaration({ ...fixtureDeclaration(), recipeDigest: 'sha256:xyz' })), 'DeclarationDigest');
  assert.equal(
    refusalCode(() =>
      validateExpectedDeclaration({
        ...fixtureDeclaration(),
        materials: [{ name: 'M', textures: [{ imageName: 'T', sha256: 'not-a-digest' }] }],
      }),
    ),
    'DeclarationDigest',
  );
  assert.equal(
    refusalCode(() => validateExpectedDeclaration({ ...fixtureDeclaration(), objects: [{ name: 'A', objectType: 'LIGHT' }] })),
    'RecipeSchema',
  );

  const empty = validateExpectedDeclaration({ declarationVersion: '1.0.0' });
  assert.deepEqual(
    [empty.unit, empty.render, empty.collections, empty.objects, empty.instances, empty.cameras, empty.materials],
    [null, null, [], [], [], [], []],
  );
});

// ---------------------------------------------------------------------------------------------
// Command construction
// ---------------------------------------------------------------------------------------------

test('command: the isolation flags are injected once, the vector is an array and no shell runs', () => {
  const directory = path.join(os.tmpdir(), '空 格 目录', '项目 场景');
  const projectPath = path.join(directory, '场景 工程.blend');
  const requestPath = path.join(directory, '请求 文件.json');

  const build = buildBlenderCommand({
    roleType: 'Build',
    blenderPath: path.join(directory, 'blender.exe'),
    scriptPath: BUILD_SCRIPT,
    arguments: [requestPath, path.join(directory, '摘要 文件.json')],
    workingDirectory: directory,
  });
  assert.equal(build.shell, false);
  assert.deepEqual(build.argv.slice(0, REQUIRED_FLAGS.length + 2), [...REQUIRED_FLAGS, '--python-exit-code', '3']);
  assert.equal(build.argv.filter((entry) => entry === '--background').length, 1);
  assert.equal(build.argv.filter((entry) => entry === '--factory-startup').length, 1);
  assert.equal(build.argv.filter((entry) => entry === '--disable-autoexec').length, 1);
  assert.equal(build.argv[build.argv.indexOf('--python') + 1], BUILD_SCRIPT);
  assert.ok(build.argv.includes('--'));
  // The paths are single argv entries: a shell would have to quote them, and no
  // shell is involved anywhere.
  assert.ok(build.argv.includes(requestPath));
  assert.ok(build.argv.includes(path.join(directory, '摘要 文件.json')));
  assert.equal(build.argv.filter((entry) => entry === '--').length, 1);

  const readback = buildBlenderCommand({
    roleType: 'Readback',
    blenderPath: path.join(directory, 'blender.exe'),
    scriptPath: READBACK_SCRIPT,
    blendPath: projectPath,
    arguments: [path.join(directory, '回读 结果.json')],
  });
  assert.equal(readback.shell, false);
  const pythonIndex = readback.argv.indexOf('--python');
  assert.equal(readback.argv[pythonIndex - 1], projectPath, 'the project is opened before the readback script runs');
  assert.equal(readback.argv[readback.argv.indexOf('--') + 1], path.join(directory, '回读 结果.json'));
  assert.ok(readback.argv.indexOf(projectPath) < pythonIndex);
  // The flag that disables embedded execution must be applied before the project
  // is opened; argument order is what makes that true.
  assert.ok(readback.argv.indexOf('--disable-autoexec') < readback.argv.indexOf(projectPath));

  // A relative location would silently depend on the working directory.
  assert.throws(() => buildBlenderCommand({ roleType: 'Build', blenderPath: 'blender.exe', scriptPath: BUILD_SCRIPT, arguments: [] }), /absolute/);
  assert.throws(() => buildBlenderCommand({ roleType: 'Build', blenderPath: path.join(directory, 'b.exe'), scriptPath: 'build_scene.py', arguments: [] }), /absolute/);
  assert.throws(() => buildBlenderCommand({ roleType: 'Edit', blenderPath: path.join(directory, 'b.exe'), scriptPath: BUILD_SCRIPT, arguments: [] }), /roleType/);
  assert.throws(
    () => buildBlenderCommand({ roleType: 'Readback', blenderPath: path.join(directory, 'b.exe'), scriptPath: READBACK_SCRIPT, blendPath: 'scene.blend' }),
    /absolute/,
  );
  assert.throws(
    () => buildBlenderCommand({ roleType: 'Build', blenderPath: path.join(directory, 'b.exe'), scriptPath: BUILD_SCRIPT, arguments: ['a\u0000b'] }),
    /NUL/,
  );
});

// ---------------------------------------------------------------------------------------------
// Binary discovery
// ---------------------------------------------------------------------------------------------

test('discovery: a missing executable is reported as ToolMissing, not guessed', () => {
  const container = temporaryContainer('discovery');
  try {
    const missing = detectBlenderBinary({ environment: {} });
    assert.equal(missing.statusType, 'Missing');
    assert.equal(missing.code, 'ToolMissing');
    assert.equal(missing.binaryPath, null);
    assert.equal(missing.diagnostics.length, 1);
    assert.equal(missing.diagnostics[0].code, 'ToolMissing');
    assert.equal(missing.diagnostics[0].severityType, 'Error');
    assert.ok(!/[/\\]/.test(missing.diagnostics[0].message.replace(/MAHO_[A-Z_]+|PATH/g, '')), 'the message names variables, never a location');

    // A directory that holds nothing usable must not be reported as found.
    const emptyDirectory = path.join(container, '空的 目录');
    mkdirSync(emptyDirectory, { recursive: true });
    assert.equal(detectBlenderBinary({ environment: { MAHO_BLENDER_DIR: emptyDirectory } }).statusType, 'Missing');

    // An installation directory is found through MAHO_BLENDER_DIR.
    const installed = path.join(container, '安装 目录');
    mkdirSync(installed, { recursive: true });
    writeFileSync(path.join(installed, 'blender.exe'), 'fixture');
    const fromDirectory = detectBlenderBinary({ environment: { MAHO_BLENDER_DIR: installed } });
    assert.equal(fromDirectory.statusType, 'Found');
    assert.equal(fromDirectory.sourceType, 'DirectoryEnvironment');
    assert.equal(fromDirectory.binaryPath, path.join(installed, 'blender.exe'));
    assert.deepEqual(fromDirectory.diagnostics, []);

    // A versioned install directory below the configured one is found too.
    const versionedParent = path.join(container, '厂商 安装');
    const versioned = path.join(versionedParent, 'blender-4.5.13');
    mkdirSync(versioned, { recursive: true });
    writeFileSync(path.join(versioned, 'blender.exe'), 'fixture');
    assert.equal(
      detectBlenderBinary({ environment: { MAHO_BLENDER_DIR: versionedParent } }).binaryPath,
      path.join(versioned, 'blender.exe'),
    );

    // An explicit executable wins over a directory.
    const explicit = path.join(container, '自定义', 'blender.exe');
    mkdirSync(path.dirname(explicit), { recursive: true });
    writeFileSync(explicit, 'fixture');
    const fromBinary = detectBlenderBinary({ environment: { MAHO_BLENDER_BIN: explicit, MAHO_BLENDER_DIR: installed } });
    assert.equal(fromBinary.sourceType, 'BinaryEnvironment');
    assert.equal(fromBinary.binaryPath, explicit);

    // MAHO_PROBE_EXTRA_PATHS and PATH are searched, in that order.
    const probeDirectory = path.join(container, '探测 路径');
    mkdirSync(probeDirectory, { recursive: true });
    writeFileSync(path.join(probeDirectory, 'blender.exe'), 'fixture');
    const fromProbe = detectBlenderBinary({ environment: { MAHO_PROBE_EXTRA_PATHS: probeDirectory } });
    assert.equal(fromProbe.sourceType, 'ProbeSearchPath');
    assert.equal(fromProbe.binaryPath, path.join(probeDirectory, 'blender.exe'));

    const fromPath = detectBlenderBinary({ environment: { PATH: probeDirectory } });
    assert.equal(fromPath.sourceType, 'PathEnvironment');
    assert.equal(fromPath.binaryPath, path.join(probeDirectory, 'blender.exe'));

    // The search order is published so a host can recreate it.
    const ordered = detectBlenderBinary({ environment: { MAHO_BLENDER_BIN: explicit, MAHO_BLENDER_DIR: installed, MAHO_PROBE_EXTRA_PATHS: probeDirectory, PATH: probeDirectory } });
    assert.deepEqual(ordered.searchedSourceTypes, ['BinaryEnvironment', 'DirectoryEnvironment', 'ProbeSearchPath', 'PathEnvironment']);
  } finally {
    removeContainer(container);
  }
});

// ---------------------------------------------------------------------------------------------
// Comparator
// ---------------------------------------------------------------------------------------------

test('comparator: a complete readback verifies and reports what it proved', () => {
  const readback = readbackDocument();
  const verification = verifyReadbackAgainstDeclaration(readback, fixtureDeclaration());

  assert.equal(verification.statusType, 'Verified');
  assert.equal(verification.failedCount, 0);
  assert.equal(verification.lossReport.entries.length, 0);
  assert.ok(verification.passedCount >= 15, `expected the comparison to prove many members, saw ${verification.passedCount}`);
  assert.ok(verification.checks.some((entry) => entry.subject === 'collections.Site/Terrace/Detail'));
  assert.ok(verification.checks.some((entry) => entry.subject === 'instances.TerraceInstance'));
  assert.ok(verification.checks.some((entry) => entry.subject === 'materials.MatTextured.TexPacked'));
});

test('comparator: exit code 0 with a declared object missing still fails', () => {
  const readback = readbackDocument({ omitObject: 'Block' });
  assert.equal(readback.statusType, 'Read', 'the readback itself is a success: it opened the project');
  const verification = verifyReadbackAgainstDeclaration(readback, fixtureDeclaration());

  assert.equal(verification.statusType, 'Failed');
  assert.equal(verification.failedCount, 1);
  assert.deepEqual(verification.lossReport.missingDeclaredObjects, ['Block']);
  assert.deepEqual(lossCodesOf(verification), [LOSS_CODES.missingDeclaredObject]);
  assert.match(verification.lossReport.entries[0].message, /Block/);
  assert.equal(verification.lossReport.entries[0].severityType, 'Error');
});

test('comparator: a missing collection, a wrong hierarchy and a wrong instance all fail', () => {
  const readback = readbackDocument();
  readback.collections = readback.collections.filter((entry) => entry.relativePath !== 'Prototype/Parts');
  const missing = verifyReadbackAgainstDeclaration(readback, fixtureDeclaration());
  assert.equal(missing.statusType, 'Failed');
  assert.deepEqual(missing.lossReport.missingCollections, ['Prototype/Parts']);
  assert.ok(lossCodesOf(missing).includes(LOSS_CODES.missingCollection));

  const wrongParent = readbackDocument();
  const detail = wrongParent.collections.find((entry) => entry.relativePath === 'Site/Terrace/Detail');
  detail.relativeParentPath = 'Site';
  const hierarchy = verifyReadbackAgainstDeclaration(wrongParent, fixtureDeclaration());
  assert.equal(hierarchy.statusType, 'Failed');
  assert.ok(lossCodesOf(hierarchy).includes(LOSS_CODES.collectionHierarchyMismatch));

  const wrongInstance = readbackDocument();
  const instance = wrongInstance.objects.find((entry) => entry.name === 'TerraceInstance');
  instance.instanceCollectionPath = 'Scene Collection/Prototype/Parts';
  const instanceResult = verifyReadbackAgainstDeclaration(wrongInstance, fixtureDeclaration());
  assert.equal(instanceResult.statusType, 'Failed');
  assert.ok(lossCodesOf(instanceResult).includes(LOSS_CODES.instanceTargetMismatch));

  const notAnInstance = readbackDocument();
  notAnInstance.objects.find((entry) => entry.name === 'TerraceInstance').instanceType = 'NONE';
  const notAnInstanceResult = verifyReadbackAgainstDeclaration(notAnInstance, fixtureDeclaration());
  assert.equal(notAnInstanceResult.statusType, 'Failed');
  assert.deepEqual(notAnInstanceResult.lossReport.missingInstances, ['TerraceInstance']);
});

test('comparator: a missing texture, an unpacked texture and a different digest all fail', () => {
  const missingPacked = readbackDocument({ texturePacked: false });
  const unpacked = verifyReadbackAgainstDeclaration(missingPacked, fixtureDeclaration());
  assert.equal(unpacked.statusType, 'Failed');
  assert.ok(lossCodesOf(unpacked).includes(LOSS_CODES.packedTextureMissing));
  assert.deepEqual(unpacked.lossReport.missingTextures, ['TexPacked']);

  const missingFile = readbackDocument({ textureMissing: true, texturePacked: false });
  const missing = verifyReadbackAgainstDeclaration(missingFile, fixtureDeclaration());
  assert.equal(missing.statusType, 'Failed');
  assert.ok(lossCodesOf(missing).includes(LOSS_CODES.missingTextureDependency));
  assert.deepEqual(missing.lossReport.missingTextures, ['TexPacked']);

  const otherDigest = readbackDocument({ textureSha256: `sha256:${'e'.repeat(64)}` });
  const digest = verifyReadbackAgainstDeclaration(otherDigest, fixtureDeclaration());
  assert.equal(digest.statusType, 'Failed');
  assert.ok(lossCodesOf(digest).includes(LOSS_CODES.textureDigestMismatch));

  const unboundImage = readbackDocument();
  unboundImage.materials.find((entry) => entry.name === 'MatTextured').textures = [];
  const unbound = verifyReadbackAgainstDeclaration(unboundImage, fixtureDeclaration());
  assert.equal(unbound.statusType, 'Failed');
  assert.ok(lossCodesOf(unbound).includes(LOSS_CODES.missingDeclaredTexture));
});

test('comparator: an unavailable or unproven render device fails instead of degrading', () => {
  const cpuOnly = readbackDocument({ availableDeviceTypes: ['CPU'], requiredDeviceType: 'CUDA', requiredDeviceVerified: true });
  const unavailable = verifyReadbackAgainstDeclaration(cpuOnly, fixtureDeclaration({ render: { engineType: 'CYCLES', deviceType: 'CUDA' } }));
  assert.equal(unavailable.statusType, 'Failed');
  assert.ok(lossCodesOf(unavailable).includes(LOSS_CODES.unavailableRenderDevice));
  assert.deepEqual(unavailable.lossReport.unavailableDevices, ['CUDA']);

  const notVerified = readbackDocument({ requiredDeviceVerified: false, requiredDeviceType: 'CUDA' });
  const unproven = verifyReadbackAgainstDeclaration(notVerified, fixtureDeclaration({ render: { engineType: 'CYCLES', deviceType: 'CUDA' } }));
  assert.equal(unproven.statusType, 'Failed');
  assert.ok(lossCodesOf(unproven).includes(LOSS_CODES.unavailableRenderDevice));

  // A silent fallback to CPU: the device was asked for and the project records CPU.
  const fellBack = readbackDocument({ requiredDeviceType: 'CPU' });
  const fallback = verifyReadbackAgainstDeclaration(fellBack, fixtureDeclaration({ render: { engineType: 'CYCLES', deviceType: 'CUDA' } }));
  assert.equal(fallback.statusType, 'Failed');
  assert.ok(lossCodesOf(fallback).includes(LOSS_CODES.renderDeviceMismatch));

  // No manifest at all: the device cannot be proven, which is a failure, not a pass.
  const noManifest = readbackDocument({ nativeManifestStatusType: 'Absent' });
  const missingManifest = verifyReadbackAgainstDeclaration(noManifest, fixtureDeclaration());
  assert.equal(missingManifest.statusType, 'Failed');
  assert.ok(lossCodesOf(missingManifest).includes(LOSS_CODES.unverifiedRenderDevice));

  const wrongEngine = readbackDocument();
  const engine = verifyReadbackAgainstDeclaration(wrongEngine, fixtureDeclaration({ render: { engineType: 'WORKBENCH', deviceType: 'CPU' } }));
  assert.equal(engine.statusType, 'Failed');
  assert.ok(lossCodesOf(engine).includes(LOSS_CODES.engineMismatch));
});

test('comparator: a corrupt project and a recipe mismatch are terminal failures', () => {
  const corrupt = {
    readbackVersion: '1.0.0',
    statusType: 'Failed',
    errorType: 'CorruptBlendFile',
    filePath: path.join(os.tmpdir(), '未 使用', 'truncated.blend'),
    diagnostics: [{ code: 'CorruptBlendFile', severityType: 'Error', message: 'the project could not be read' }],
    lossReport: {
      entries: [{ code: 'CorruptBlendFile', severityType: 'Error', subjectType: 'Project', subject: 'project', message: 'Missing DNA block' }],
      missingTextureNames: [],
      missingLibraryPaths: [],
      zeroVertexMeshNames: [],
      invalidCameraNames: [],
    },
  };
  const verification = verifyReadbackAgainstDeclaration(corrupt, fixtureDeclaration());
  assert.equal(verification.statusType, 'Failed');
  assert.ok(lossCodesOf(verification).includes(LOSS_CODES.corruptBlendFile));
  assert.equal(verification.lossReport.corruptBlendFiles.length, 1);

  const readback = readbackDocument({ recipeDigest: `sha256:${'f'.repeat(64)}` });
  const bound = verifyReadbackAgainstDeclaration(readback, fixtureDeclaration(), { recipeDigest: `sha256:${'a'.repeat(64)}` });
  assert.equal(bound.statusType, 'Failed');
  assert.ok(lossCodesOf(bound).includes(LOSS_CODES.recipeProvenanceMismatch));

  const declarationWithoutDigest = verifyReadbackAgainstDeclaration(readbackDocument(), fixtureDeclaration());
  assert.equal(declarationWithoutDigest.statusType, 'Verified', 'without a bound digest the provenance check is not asserted');

  const nothing = verifyReadbackAgainstDeclaration(null, fixtureDeclaration());
  assert.equal(nothing.statusType, 'Failed');
  assert.ok(lossCodesOf(nothing).includes(LOSS_CODES.missingReadbackDocument));

  const noDeclaration = verifyReadbackAgainstDeclaration(readbackDocument(), null);
  assert.equal(noDeclaration.statusType, 'Failed');
  assert.ok(lossCodesOf(noDeclaration).includes('DeclarationInvalid'));

  // A declaration that omits a member is reported as unasserted, not as proved.
  const partial = verifyReadbackAgainstDeclaration(readbackDocument(), {
    declarationVersion: '1.0.0',
    objects: [{ name: 'Block' }],
  });
  assert.equal(partial.statusType, 'Verified');
  assert.ok(partial.lossReport.unassertedDeclarationMembers.includes('collections'));
  assert.ok(partial.lossReport.unassertedDeclarationMembers.includes('materials'));
});

test('comparator: unit, camera and material slot mismatches are named', () => {
  const imperial = readbackDocument();
  imperial.unit = { unitSystem: 'IMPERIAL', scaleLength: 0.01, lengthUnit: 'FEET' };
  const unit = verifyReadbackAgainstDeclaration(imperial, fixtureDeclaration());
  assert.equal(unit.statusType, 'Failed');
  assert.deepEqual(lossCodesOf(unit).filter((code) => code === LOSS_CODES.unitMismatch).length, 2);

  const rotated = readbackDocument();
  rotated.coordinateConvention = { upAxis: 'Y', forwardAxis: 'Z' };
  const convention = verifyReadbackAgainstDeclaration(rotated, fixtureDeclaration());
  assert.equal(convention.statusType, 'Failed');
  assert.ok(lossCodesOf(convention).includes(LOSS_CODES.coordinateConventionMismatch));

  const wrongLens = readbackDocument({ cameraLensMm: 85, cameraClipEnd: 100 });
  const camera = verifyReadbackAgainstDeclaration(wrongLens, fixtureDeclaration());
  assert.equal(camera.statusType, 'Failed');
  assert.equal(lossCodesOf(camera).filter((code) => code === LOSS_CODES.cameraParameterMismatch).length, 2);

  const noSlot = readbackDocument();
  noSlot.objects.find((entry) => entry.name === 'Block').mesh.materialNames = [];
  const slot = verifyReadbackAgainstDeclaration(noSlot, fixtureDeclaration());
  assert.equal(slot.statusType, 'Failed');
  assert.ok(lossCodesOf(slot).includes(LOSS_CODES.materialSlotMismatch));

  const unshared = readbackDocument();
  unshared.objects.find((entry) => entry.name === 'Block').mesh.sharedWithObjectNames = [];
  const shared = verifyReadbackAgainstDeclaration(unshared, fixtureDeclaration());
  assert.equal(shared.statusType, 'Failed');
  assert.ok(lossCodesOf(shared).includes(LOSS_CODES.sharedDataMismatch));

  const wrongType = readbackDocument();
  wrongType.objects.find((entry) => entry.name === 'Marker').objectType = 'MESH';
  const type = verifyReadbackAgainstDeclaration(wrongType, fixtureDeclaration());
  assert.equal(type.statusType, 'Failed');
  assert.ok(lossCodesOf(type).includes(LOSS_CODES.objectTypeMismatch));
});

// ---------------------------------------------------------------------------------------------
// No tool
// ---------------------------------------------------------------------------------------------

test('session: with no Blender the build reports Unavailable and writes nothing', async () => {
  const container = temporaryContainer('no-tool');
  try {
    const outputDirectory = path.join(container, '输出 目录');
    const result = await executeBlenderBuild({
      recipe: genericRecipe(),
      outputDirectory,
      environment: {},
    });
    assert.equal(result.statusType, 'Unavailable');
    assert.equal(result.code, 'ToolMissing');
    assert.equal(result.targetPath, undefined);
    assert.equal(result.readback, null);
    assert.equal(result.diagnostics[0].code, 'ToolMissing');
    assert.equal(result.lossReport.entries[0].code, 'ToolMissing');
    assert.deepEqual(readdirSync(container), [], 'no isolated output may be created when no tool exists');

    const readback = await readbackBlenderProject({
      blendPath: path.join(container, '什么 都没有.blend'),
      environment: {},
    });
    assert.equal(readback.statusType, 'Unavailable');
    assert.equal(readback.code, 'ToolMissing');
  } finally {
    removeContainer(container);
  }
});

// ---------------------------------------------------------------------------------------------
// C09 managed process runner
// ---------------------------------------------------------------------------------------------

function privateBinding(executablePath) {
  const binding = {
    bindingSchemaVersion: LOCAL_BINDING_SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    environmentDigest: canonicalDigest({ fixture: 'c11:environment' }),
    tools: [
      {
        logicalId: 'blender',
        executablePath,
        executableDigest: sha256FileSync(executablePath),
        revisionDigest: null,
        version: 'fixture',
        lastVerifiedAt: new Date().toISOString(),
        managementType: 'UserManaged',
        statusType: 'Runnable',
        availabilityType: 'Ready',
        resolvedFromPathEnvironment: false,
      },
    ],
    searchTrace: { searchPaths: [], pathEnvironmentUsed: false, searchNames: [] },
    device: {
      diskTargetDirectory: null,
      cpuModelSummary: 'fixture',
      memoryTotalBytes: 1,
      memoryAvailableBytes: 1,
      diskTotalBytes: 1,
      diskAvailableBytes: 1,
      gpuSupportType: 'CpuOnly',
    },
  };
  binding.bindingDigest = computeBindingDigest(binding);
  validateLocalBinding(binding);
  return binding;
}

/**
 * Adapt the plugin's process port to C09's managed process runner.
 *
 * The adapter is the host side of the port: the plugin says "run this executable
 * with this argument vector", and the host decides what that means. Here every
 * argument becomes a declared `Text` template parameter, so the managed runner
 * still refuses a raw command line and still re-hashes the bound executable before
 * the spawn.
 */
function createManagedProcessRunnerAdapter(options) {
  const { binding, container, environment } = options;
  return async function adapter(request) {
    const templateId = 'blender-argument-vector';
    const parameters = {};
    const templateParameters = [];
    for (const [index, value] of request.argv.entries()) {
      parameters[`a${index}`] = value;
      templateParameters.push({ name: `a${index}`, argumentType: 'Text', allowLeadingDash: true, maxLength: 8192 });
    }
    const template = { templateId, fixedArgs: [FAKE_BLENDER], parameters: templateParameters };
    const receipt = await runManagedProcess(
      {
        logicalId: 'blender',
        templateId,
        parameters,
        cwd: request.cwd ?? container,
        timeoutMs: request.timeoutMs ?? 120000,
        env: environment,
      },
      {
        binding,
        templates: { [templateId]: template },
        allowedRoots: [container],
        timeoutMs: 180000,
        baseEnv: process.env,
        envAllowList: DEFAULT_ENV_ALLOW_LIST,
        sampleIntervalMs: 0,
      },
    );
    return {
      exitCode: receipt.exitCode,
      signalType: receipt.signalType,
      stdout: receipt.capturedStdout,
      stderr: receipt.capturedStderr,
      durationMs: receipt.durationMs,
      timedOut: receipt.timedOut,
      cancelled: receipt.cancelled,
      receipt,
    };
  };
}

function fixtureEnvironment(container, recipeDigest, extra = {}) {
  const templatePath = path.join(container, 'readback-template.json');
  const document = readbackDocument();
  delete document.filePath;
  delete document.fileSha256;
  delete document.fileBytes;
  writeFileSync(templatePath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const argvLog = path.join(container, 'argv-log.ndjson');
  writeFileSync(argvLog, '', 'utf8');
  return {
    environment: {
      MAHO_C11_FIXTURE_READBACK: templatePath,
      MAHO_C11_FIXTURE_RECIPE_DIGEST: recipeDigest,
      MAHO_C11_FIXTURE_ARGV_LOG: argvLog,
      ...extra,
    },
    templatePath,
    argvLog,
  };
}

function readArgvLog(argvLog) {
  return readFileSync(argvLog, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

test('port: the build runs as a real child process under the C09 managed runner', async () => {
  const container = temporaryContainer('managed');
  try {
    const recipe = genericRecipe();
    const digest = recipeDigestOf(recipe);
    const fixtures = fixtureEnvironment(container, digest);
    const binding = privateBinding(process.execPath);
    const runner = createManagedProcessRunnerAdapter({ binding, container, environment: fixtures.environment });
    const outputDirectory = path.join(container, '隔离 输出 目录');

    const result = await executeBlenderBuild({
      recipe,
      expected: fixtureDeclaration(),
      outputDirectory,
      runner,
      blenderPath: process.execPath,
    });

    assert.equal(result.statusType, 'Produced', JSON.stringify(result.lossReport.entries));
    assert.equal(result.verification.statusType, 'Verified');
    assert.equal(result.lossReport.entries.length, 0);
    assert.equal(result.processResults.length, 2);
    assert.equal(result.processResults[0].exitCode, 0);
    assert.equal(result.processResults[1].exitCode, 0);
    assert.equal(result.processResults[0].receipt.shellUsed, false, 'the managed runner never started a shell');
    assert.equal(result.processResults[0].receipt.spawnType, 'Direct');
    assert.match(result.targetSha256, DIGEST_PATTERN);
    assert.equal(result.readback.fileSha256, result.targetSha256);
    assert.equal(result.readback.nativeManifest.recipeDigest, digest);

    const log = readArgvLog(fixtures.argvLog);
    assert.equal(log.length, 2);
    const buildCall = log.find((entry) => entry.roleType === 'Build');
    const readbackCall = log.find((entry) => entry.roleType === 'Readback');
    assert.ok(buildCall !== undefined && readbackCall !== undefined);
    for (const call of [buildCall, readbackCall]) {
      assert.deepEqual(call.argv.slice(0, REQUIRED_FLAGS.length + 2), [...REQUIRED_FLAGS, '--python-exit-code', '3']);
      assert.equal(call.argv.filter((entry) => entry === '--').length, 1);
    }
    // The space and the Chinese segment survived the managed runner untouched.
    assert.ok(buildCall.argv.includes(path.join(outputDirectory, 'build-request.json')));
    assert.ok(buildCall.argv.includes(path.join(outputDirectory, 'build-summary.json')));
    assert.equal(readbackCall.argv[readbackCall.argv.indexOf('--python') - 1], result.targetPath);
    assert.ok(readbackCall.argv.includes(path.join(outputDirectory, 'readback.json')));
    assert.equal(buildCall.scriptArguments.length, 2);
    assert.equal(readbackCall.scriptArguments.length, 1);
  } finally {
    removeContainer(container);
  }
});

test('port: a managed build whose summary says the texture is missing fails with that code', async () => {
  const container = temporaryContainer('managed-failure');
  try {
    const recipe = genericRecipe();
    const digest = recipeDigestOf(recipe);
    const fixtures = fixtureEnvironment(container, digest, { MAHO_C11_FIXTURE_MODE: 'fail-texture' });
    const binding = privateBinding(process.execPath);
    const runner = createManagedProcessRunnerAdapter({ binding, container, environment: fixtures.environment });
    const result = await executeBlenderBuild({
      recipe,
      expected: fixtureDeclaration(),
      outputDirectory: path.join(container, '失败 输出'),
      runner,
      blenderPath: process.execPath,
    });
    assert.equal(result.statusType, 'Failed');
    assert.equal(result.code, LOSS_CODES.missingTextureDependency);
    assert.equal(result.processResults.length, 1, 'a failed build is never followed by a readback');
    assert.equal(result.processResults[0].exitCode, 3);
    assert.ok(result.lossReport.missingTextures.length > 0);
  } finally {
    removeContainer(container);
  }
});

// ---------------------------------------------------------------------------------------------
// Executor protocol
// ---------------------------------------------------------------------------------------------

function protocolValue(typeId, value) {
  return { type: { id: typeId, version: '1.0.0', digest: canonicalDigest({ typeId }) }, storageType: 'Inline', value };
}

function executeRequestFor(executorManifest, environmentDigest, recipe, overrides = {}) {
  const attempt = { runId: 'run.c11', taskId: 'task.c11', attemptId: overrides.attemptId ?? 'attempt-1', planRevision: 1 };
  return {
    invocation: {
      attempt,
      provider: {
        manifest: executorManifest,
        packageDigest: canonicalDigest({ package: 'c11:plugin' }),
        offerId: OFFER_ID,
        environment: environmentDigest,
      },
      operator: { id: 'operator.c11.blender-session', version: '1.0.0', digest: canonicalDigest({ operator: 'c11:blender-session' }) },
      inputs: {
        recipe: protocolValue('blender.scene-recipe', recipe),
        ...(overrides.expected === undefined ? {} : { expected: protocolValue('blender.expected-scene', overrides.expected) }),
      },
      grantId: `grant.${attempt.attemptId}`,
      deadline: new Date(Date.now() + 120000).toISOString(),
      limits: { wallMs: 120000 },
      effectType: 'Compute',
    },
    workspace: { attemptId: attempt.attemptId, inputs: [], staging: 'staging' },
  };
}

test('executor: the operator protocol round trip produces a sealed artifact and a readback', async () => {
  const container = temporaryContainer('protocol');
  try {
    const recipe = genericRecipe();
    const digest = recipeDigestOf(recipe);
    const fixtures = fixtureEnvironment(container, digest);
    const binding = privateBinding(process.execPath);
    const runner = createManagedProcessRunnerAdapter({ binding, container, environment: fixtures.environment });
    const workspaceRoot = path.join(container, '工作 区');
    mkdirSync(workspaceRoot, { recursive: true });
    const executor = createBlenderSessionExecutor({ workspaceRoot, blenderPath: process.execPath, runner });

    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const connection = serveExecutor(executor, { readable: toServer, writable: toClient });
    const client = createRpcClient({ readable: toClient, writable: toServer, expectedManifest: executor.manifest });
    try {
      const session = await client.start();
      assert.equal(session.protocol, 'studio.operator/1.0');
      assert.equal(session.manifest, executor.manifest);

      const probe = await client.probe(OFFER_ID);
      assert.equal(probe.availabilityType, 'Ready');
      assert.match(probe.environment, DIGEST_PATTERN);

      const request = executeRequestFor(executor.manifest, probe.environment, recipe, { expected: fixtureDeclaration() });
      const outcome = await client.execute(request);
      assert.equal(outcome.statusType, 'Produced', JSON.stringify(outcome.diagnostics));
      assert.equal(outcome.artifacts.length, 2);
      assert.equal(outcome.outputs.project.storageType, 'Artifact');
      assert.equal(outcome.outputs.readback.storageType, 'Artifact');
      assert.equal(outcome.outputs.readback.artifact.dependencies[0], outcome.outputs.project.artifact.content);
      assert.equal(outcome.outputs.verification.storageType, 'Inline');
      assert.equal(outcome.outputs.verification.value.statusType, 'Verified');

      // The artifact really is on disk at the content addressed location, and the
      // bytes hash to the digest the outcome declared.
      const hex = outcome.outputs.project.artifact.content.slice('sha256:'.length);
      const artifactPath = path.join(workspaceRoot, 'staging', 'sha256', hex);
      assert.equal(sha256FileSync(artifactPath), outcome.outputs.project.artifact.content);
      assert.equal(readFileSync(artifactPath).subarray(0, 7).toString('latin1'), 'BLENDER');

      // A declaration that names an object the fixture never emitted must fail the
      // attempt, even though both child processes exited 0.
      const incomplete = fixtureDeclaration();
      incomplete.objects = [...incomplete.objects, { name: '从未构建', objectType: 'MESH' }];
      const failing = await client.execute(executeRequestFor(executor.manifest, probe.environment, recipe, { expected: incomplete, attemptId: 'attempt-2' }));
      assert.equal(failing.statusType, 'Failed');
      const codes = failing.diagnostics.map((entry) => entry.code);
      assert.ok(codes.includes(LOSS_CODES.missingDeclaredObject), codes.join(', '));

      // A control request for an attempt that is not running is refused, not routed.
      assert.deepEqual(await client.cancel('attempt-404'), { received: false });
      assert.deepEqual(await client.suspend('attempt-404'), { received: false });
    } finally {
      client.close('Done');
      await connection.completion;
    }
  } finally {
    removeContainer(container);
  }
});

test('executor: the protocol refuses a request without a recipe and reports the tool honestly', async () => {
  const container = temporaryContainer('protocol-inputs');
  try {
    const executor = createBlenderSessionExecutor({
      workspaceRoot: path.join(container, '工作 区'),
      blenderPath: process.execPath,
      runner: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      environment: {},
    });
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const connection = serveExecutor(executor, { readable: toServer, writable: toClient });
    const client = createRpcClient({ readable: toClient, writable: toServer, expectedManifest: executor.manifest });
    try {
      await client.start();
      const probe = await client.probe(OFFER_ID);
      const request = executeRequestFor(executor.manifest, probe.environment, genericRecipe());
      delete request.invocation.inputs.recipe;
      const outcome = await client.execute(request);
      assert.equal(outcome.statusType, 'Failed');
      assert.equal(outcome.diagnostics[0].code, 'ExecutorInputInvalid');
    } finally {
      client.close('Done');
      await connection.completion;
    }

    const unavailable = createBlenderSessionExecutor({ workspaceRoot: path.join(container, '空 工作区'), environment: {} });
    const probe = await unavailable.probe(OFFER_ID);
    assert.equal(probe.availabilityType, 'Unavailable');
    assert.equal(probe.diagnostics[0].code, 'ToolMissing');

    // This layer produces isolated candidates and cannot publish; a Publish
    // invocation reaching it is refused instead of being answered with a
    // candidate that pretends to be a commit.
    const publish = await unavailable.execute(
      { invocation: { effectType: 'Publish' }, workspace: { attemptId: 'attempt-p', inputs: [], staging: 'staging' } },
      null,
    );
    assert.equal(publish.statusType, 'Failed');
    assert.equal(publish.diagnostics[0].code, 'UnsupportedEffectType');
  } finally {
    removeContainer(container);
  }
});

test('session: a baseline project is copied and its source bytes are never rewritten', async () => {
  const container = temporaryContainer('baseline');
  try {
    const baselinePath = path.join(container, '基 线', '原始 工程.blend');
    mkdirSync(path.dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `BLENDER${'y'.repeat(1024)}`, 'latin1');
    const before = sha256FileSync(baselinePath);
    const fixture = fixtureEnvironment(container, recipeDigestOf(genericRecipe()));
    const runner = createManagedProcessRunnerAdapter({
      binding: privateBinding(process.execPath),
      container,
      environment: fixture.environment,
    });
    const recipe = genericRecipe({ baseline: { baselineType: 'File', filePath: baselinePath } });
    const result = await executeBlenderBuild({
      recipe,
      expected: fixtureDeclaration(),
      outputDirectory: path.join(container, '输出 目录'),
      runner,
      blenderPath: process.execPath,
    });
    assert.equal(result.statusType, 'Produced', JSON.stringify(result.lossReport.entries));
    assert.equal(sha256FileSync(baselinePath), before, 'the read only baseline must keep its bytes');
    assert.equal(result.baseline.baselineType, 'File');
    assert.equal(result.baseline.sourceSha256, before);
    assert.equal(result.baseline.copiedToTarget, true);
    assert.equal(result.targetSha256, result.readback.fileSha256);

    // Pointing the build at its own baseline is refused before any process starts.
    const selfOverwrite = await executeBlenderBuild({
      recipe: genericRecipe({ baseline: { baselineType: 'File', filePath: path.join(container, '输出 目录', 'scene.blend') } }),
      outputDirectory: path.join(container, '输出 目录'),
      runner,
      blenderPath: process.execPath,
      expected: fixtureDeclaration(),
    });
    assert.equal(selfOverwrite.statusType, 'Failed');
    assert.equal(selfOverwrite.code, 'BaselineOverwriteRefused');
    assert.equal(selfOverwrite.processResults.length, 0);
  } finally {
    removeContainer(container);
  }
});
