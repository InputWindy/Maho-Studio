// Work order C11 - the half that requires a real Blender.
//
// The executable is discovered from the environment at run time:
//
//   MAHO_BLENDER_BIN          an absolute Blender executable
//   MAHO_BLENDER_DIR          an installation directory
//   MAHO_PROBE_EXTRA_PATHS    the discovery layer's extra search path
//   PATH                      the platform search path
//
// When no Blender is reachable, this file still runs one honest case: discovery
// must answer `ToolMissing`, the build must answer `Unavailable`, and nothing may
// be fabricated. That fallback is an assertion, not a skip, because a suite that
// silently stops asserting is worse than one that fails.
//
// Every real case builds into a directory whose path contains a space and a
// Chinese segment, and every assertion is made against the *independent readback
// process*, never against the build process's own word.
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  LOSS_CODES,
  detectBlenderBinary,
  executeBlenderBuild,
  flattenCollections,
  readbackBlenderProject,
  recipeDigestOf,
  sha256File,
  validateRecipe,
  verifyReadbackAgainstDeclaration,
} from '../../../plugins/blender/session/index.mjs';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

// A real 8x8 PNG. The same bytes are written to disk and then packed by Blender,
// so the readback digest can be compared with the bytes the test put there.
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX///+/v7+jQ3Y5AAAADklEQVQI12P4AIX8EAgALgAD/aNpbtEAAAAASUVORK5CYII=',
  'base64',
);

function temporaryContainer(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c11 real ${label} `));
}

function removeContainer(container) {
  if (typeof container !== 'string' || !container.startsWith(os.tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(container, { recursive: true, force: true });
}

function digestOfBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** A recipe that exercises every generic primitive and every binding the schema has. */
function realRecipe(textureDirectory) {
  const packedTexture = path.join(textureDirectory, '围栏 基色.png');
  const looseTexture = path.join(textureDirectory, '地面 花纹.png');
  return {
    recipeVersion: '1.0.0',
    sceneName: '回读 验证场景',
    unit: { unitSystem: 'METRIC', scaleLength: 1.0, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 8 },
    collections: [
      { name: '场地', children: [{ name: '台基', children: [{ name: '细部', children: [] }] }] },
      { name: '原型', children: [{ name: '构件', children: [] }] },
    ],
    primitives: [
      { name: 'Plinth', primitiveType: 'cube', collection: '场地', parameters: { size: 2.0 }, materialNames: ['MatBase'] },
      {
        name: 'PlinthCopy',
        primitiveType: 'cube',
        collection: '场地/台基',
        parameters: { size: 2.0 },
        location: [3, 0, 0],
        scale: [0.5, 0.5, 0.5],
        sharedDataFrom: 'Plinth',
        materialNames: ['MatBase'],
      },
      {
        name: 'Post',
        primitiveType: 'cylinder',
        collection: '场地/台基/细部',
        parameters: { radius: 0.2, depth: 3.0, vertices: 24 },
        location: [0, 2, 1.5],
        materialNames: ['MatPacked'],
      },
      { name: 'Panel', primitiveType: 'plane', collection: '原型/构件', parameters: { size: 4.0 }, materialNames: ['MatLoose'] },
      { name: 'Dome', primitiveType: 'uv_sphere', collection: '场地/台基', parameters: { radius: 0.75, segments: 24, rings: 12 }, location: [0, 0, 2] },
      { name: 'Anchor', primitiveType: 'empty', collection: '场地' },
    ],
    collectionInstances: [
      {
        name: 'PrototypeInstance',
        instanceType: 'COLLECTION',
        collection: '场地',
        sourceCollection: '原型/构件',
        location: [8, 0, 0],
      },
    ],
    cameras: [
      {
        name: 'CamMain',
        collection: '场地',
        location: [7.5, -7.0, 5.0],
        rotationEuler: [1.1, 0, 0.8],
        lensMm: 50,
        sensorWidthMm: 36,
        clipStart: 0.1,
        clipEnd: 500,
      },
    ],
    materials: [
      { name: 'MatBase', baseColor: [0.55, 0.42, 0.31], metallic: 0.15, roughness: 0.45 },
      {
        name: 'MatPacked',
        baseColor: [0.8, 0.8, 0.8],
        metallic: 0.0,
        roughness: 0.35,
        textures: [{ imageName: 'TexPacked', filePath: packedTexture, packImages: true, colorSpaceType: 'sRGB' }],
      },
      {
        name: 'MatLoose',
        baseColor: [0.9, 0.9, 0.9],
        roughness: 0.6,
        textures: [{ imageName: 'TexLoose', filePath: looseTexture, packImages: false, colorSpaceType: 'sRGB' }],
      },
    ],
  };
}

function expectedDeclaration(recipe, packedSha256) {
  const normalized = validateRecipe(recipe);
  const flat = flattenCollections(normalized.collections);
  return {
    declarationVersion: '1.0.0',
    recipeDigest: recipeDigestOf(recipe),
    unit: { unitSystem: 'METRIC', scaleLength: 1.0, upAxis: 'Z', forwardAxis: '-Y' },
    render: { engineType: 'CYCLES', deviceType: 'CPU' },
    collections: flat.map((entry) => ({ path: entry.path, parentPath: entry.parentPath })),
    objects: normalized.primitives.map((entry) => ({
      name: entry.name,
      objectType: entry.primitiveType === 'empty' ? 'EMPTY' : 'MESH',
      materialNames: entry.materialNames,
      sharedDataWith: entry.sharedDataFrom === null ? [] : [entry.sharedDataFrom],
    })).concat([
      { name: 'PrototypeInstance', objectType: 'EMPTY' },
      { name: 'CamMain', objectType: 'CAMERA' },
    ]),
    instances: [{ name: 'PrototypeInstance', sourceCollection: '原型/构件', instanceType: 'COLLECTION' }],
    cameras: [{ name: 'CamMain', lensMm: 50, clipStart: 0.1, clipEnd: 500 }],
    materials: [
      { name: 'MatPacked', textures: [{ imageName: 'TexPacked', packImages: true, sha256: packedSha256 }] },
      { name: 'MatLoose', textures: [{ imageName: 'TexLoose', packImages: false, sha256: null }] },
    ],
  };
}

function writeTextures(directory) {
  mkdirSync(directory, { recursive: true });
  const packedPath = path.join(directory, '围栏 基色.png');
  const loosePath = path.join(directory, '地面 花纹.png');
  writeFileSync(packedPath, PNG_BYTES);
  writeFileSync(loosePath, PNG_BYTES);
  return { packedPath, loosePath, packedSha256: digestOfBytes(PNG_BYTES) };
}

function projectDirectory(container) {
  // A space and a Chinese segment, every time: the argument vector must never
  // depend on shell quoting.
  return path.join(container, '工程 输出', '第一 轮');
}

const detection = detectBlenderBinary();

if (detection.statusType === 'Found') {
  const blenderPath = detection.binaryPath;

  test('real: a nested project is built and an independent process reads it back exactly', async () => {
    const container = temporaryContainer('positive');
    try {
      const textures = writeTextures(path.join(container, '贴图 目录'));
      const recipe = realRecipe(path.join(container, '贴图 目录'));
      const outputDirectory = projectDirectory(container);
      const result = await executeBlenderBuild({
        recipe,
        expected: expectedDeclaration(recipe, textures.packedSha256),
        outputDirectory,
        blenderPath,
        timeoutMs: 300000,
      });

      assert.equal(result.statusType, 'Produced', JSON.stringify(result.lossReport.entries, null, 2));
      assert.equal(result.verification.statusType, 'Verified');
      assert.equal(result.lossReport.entries.length, 0);

      // Two processes, in this order, both with the isolation flags and no shell.
      assert.equal(result.commands.length, 2);
      assert.deepEqual(result.commands.map((entry) => entry.roleType), ['Build', 'Readback']);
      for (const command of result.commands) {
        assert.equal(command.shell, false);
        assert.deepEqual(command.argv.slice(0, 5), ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3']);
        assert.equal(command.argv.filter((entry) => entry === '--disable-autoexec').length, 1);
        assert.ok(command.argv.includes('--'));
      }
      assert.equal(result.processResults.length, 2);
      assert.equal(result.processResults[0].exitCode, 0);
      assert.equal(result.processResults[1].exitCode, 0);
      // The readback process opened the saved project, not a scene it built.
      const readbackCommand = result.commands[1];
      assert.equal(readbackCommand.argv[readbackCommand.argv.indexOf('--python') - 1], result.targetPath);

      const readback = result.readback;
      assert.equal(readback.statusType, 'Read');
      assert.equal(readback.fileFormat, 'Blend');
      assert.match(readback.blenderVersion, /^4\.\d+\.\d+/);
      assert.equal(readback.blenderVersion, result.buildSummary.blenderVersion);
      assert.deepEqual(readback.blenderVersionTuple.slice(0, 2), result.buildSummary.blenderVersionTuple.slice(0, 2));

      // Byte identity: the independent process hashed the same file the build saved.
      assert.equal(readback.fileSha256, result.targetSha256);
      assert.match(readback.fileSha256, DIGEST_PATTERN);
      assert.equal(readback.fileBytes, result.targetBytes);
      assert.equal(path.resolve(readback.filePath), path.resolve(result.targetPath));

      // Units and the coordinate convention survived the round trip.
      assert.equal(readback.unit.unitSystem, 'METRIC');
      assert.equal(readback.unit.scaleLength, 1);
      assert.deepEqual(readback.coordinateConvention, { upAxis: 'Z', forwardAxis: '-Y' });
      assert.equal(readback.render.engineType, 'CYCLES');
      assert.equal(readback.render.cyclesDevice, 'CPU');
      assert.equal(readback.render.requiredDeviceType, 'CPU');
      assert.equal(readback.render.requiredDeviceVerified, true);
      assert.equal(readback.nativeManifestStatusType, 'Present');
      assert.equal(readback.nativeManifest.recipeDigest, recipeDigestOf(recipe));
      assert.equal(readback.nativeManifest.buildId, result.buildSummary.buildId);

      // The nested collection tree, read from the file, has exactly the declared shape.
      const declaredPaths = flattenCollections(validateRecipe(recipe).collections).map((entry) => entry.path);
      const actualPaths = readback.collections.map((entry) => entry.relativePath).filter((entry) => entry !== '');
      assert.deepEqual(actualPaths.sort(), [...declaredPaths].sort());
      const detail = readback.collections.find((entry) => entry.relativePath === '场地/台基/细部');
      assert.equal(detail.relativeParentPath, '场地/台基');
      assert.equal(detail.depth, 3);
      assert.deepEqual(detail.objectNames, ['Post']);
      const terrace = readback.collections.find((entry) => entry.relativePath === '场地/台基');
      assert.deepEqual([...terrace.objectNames].sort(), ['Dome', 'PlinthCopy']);

      // Shared mesh data: one data block, two objects, both reported.
      const plinth = readback.objects.find((entry) => entry.name === 'Plinth');
      const copy = readback.objects.find((entry) => entry.name === 'PlinthCopy');
      assert.equal(plinth.dataName, copy.dataName);
      assert.equal(plinth.dataUsers, 2);
      assert.deepEqual(plinth.mesh.sharedWithObjectNames, ['PlinthCopy']);
      assert.equal(plinth.mesh.vertexCount, 8);
      assert.equal(copy.scale[0], 0.5);

      // A collection instance is a real instance, not a duplicated hierarchy.
      const instance = readback.objects.find((entry) => entry.name === 'PrototypeInstance');
      assert.equal(instance.objectType, 'EMPTY');
      assert.equal(instance.instanceType, 'COLLECTION');
      assert.equal(instance.instanceCollectionPath, 'Scene Collection/原型/构件');

      // The packed texture: the bytes in the file are the bytes on disk.
      const image = readback.images.find((entry) => entry.name === 'TexPacked');
      assert.equal(image.packed, true);
      assert.equal(image.packedSha256, textures.packedSha256);
      assert.equal(image.missing, false);
      assert.equal(image.width, 8);
      assert.equal(image.colorSpaceType, 'sRGB');
      const material = readback.materials.find((entry) => entry.name === 'MatPacked');
      assert.equal(material.principled.baseColorLinked, true);
      assert.equal(material.textures[0].packedSha256, textures.packedSha256);
      assert.equal(material.textures[0].imageName, 'TexPacked');
      // The Principled parameters of the untextured material survived.
      const baseMaterial = readback.materials.find((entry) => entry.name === 'MatBase');
      assert.ok(Math.abs(baseMaterial.principled.baseColor[0] - 0.55) < 1e-3, `base colour ${baseMaterial.principled.baseColor[0]}`);
      assert.ok(Math.abs(baseMaterial.principled.metallic - 0.15) < 1e-3);
      assert.ok(Math.abs(baseMaterial.principled.roughness - 0.45) < 1e-3);

      // The unpacked texture is declared as an external dependency and is present.
      const loose = readback.images.find((entry) => entry.name === 'TexLoose');
      assert.equal(loose.packed, false);
      assert.equal(loose.missing, false);
      assert.ok(loose.filePath.startsWith('//'), `the external reference stays project relative: ${loose.filePath}`);
      assert.ok(readback.externalDependencies.images.some((entry) => entry.name === 'TexLoose' && entry.missing === false));
      assert.deepEqual(readback.externalDependencies.missingFiles, []);

      // The camera optics are the declared ones.
      const camera = readback.cameras.find((entry) => entry.name === 'CamMain');
      assert.equal(camera.lensMm, 50);
      assert.equal(camera.sensorWidthMm, 36);
      assert.equal(camera.clipStart, 0.1);
      assert.equal(camera.clipEnd, 500);

      // Everything the readback found was also declared: the comparator proved it.
      assert.ok(result.verification.passedCount > 20, `expected a broad proof, saw ${result.verification.passedCount}`);
      assert.deepEqual(result.verification.lossReport.unassertedDeclarationMembers, []);
    } finally {
      removeContainer(container);
    }
  });

  test('real: a GPU device is either verified on the project or refused explicitly', async () => {
    const container = temporaryContainer('device');
    try {
      const textures = writeTextures(path.join(container, '贴图 目录'));
      const recipe = realRecipe(path.join(container, '贴图 目录'));
      recipe.render = { engineType: 'CYCLES', deviceType: 'CUDA', samples: 4 };
      const declaration = expectedDeclaration(recipe, textures.packedSha256);
      declaration.render = { engineType: 'CYCLES', deviceType: 'CUDA' };
      const result = await executeBlenderBuild({
        recipe,
        expected: declaration,
        outputDirectory: path.join(container, 'Gpu 输出'),
        blenderPath,
        timeoutMs: 300000,
      });
      if (result.statusType === 'Produced') {
        // The machine has a CUDA device: the project must record that it was
        // verified, and the independent readback must agree.
        assert.equal(result.statusType, 'Produced', JSON.stringify(result.lossReport.entries));
        assert.equal(result.readback.render.requiredDeviceType, 'CUDA');
        assert.equal(result.readback.render.requiredDeviceVerified, true);
        assert.ok(result.readback.render.availableDeviceTypes.includes('CUDA'));
        assert.equal(result.readback.render.cyclesDevice, 'GPU');
        assert.equal(result.buildSummary.render.requiredDeviceVerified, true);
        assert.ok(result.buildSummary.render.boundDeviceNames.length > 0);
        assert.equal(result.verification.statusType, 'Verified');
      } else {
        // No CUDA device here: refusing is the only honest answer, and the refusal
        // must be the structured device classification.
        assert.equal(result.statusType, 'Failed');
        assert.equal(result.code, LOSS_CODES.unavailableRenderDevice);
        assert.equal(result.processResults.length, 1, 'the build must stop before any readback');
        assert.notEqual(result.processResults[0].exitCode, 0);
        assert.ok(result.buildSummary !== null && result.buildSummary.errorType === 'UnavailableRenderDevice');
        assert.ok(result.lossReport.unavailableDevices.includes('CUDA'));
      }
    } finally {
      removeContainer(container);
    }
  });

  test('real: a texture that does not exist fails the build with MissingTextureDependency', async () => {
    const container = temporaryContainer('missing-texture');
    try {
      writeTextures(path.join(container, '贴图 目录'));
      const recipe = realRecipe(path.join(container, '贴图 目录'));
      recipe.materials[1].textures[0].filePath = path.join(container, '贴图 目录', '从未 存在.png');
      const result = await executeBlenderBuild({
        recipe,
        outputDirectory: path.join(container, '缺图 输出'),
        blenderPath,
        timeoutMs: 300000,
      });
      assert.equal(result.statusType, 'Failed');
      assert.equal(result.code, LOSS_CODES.missingTextureDependency);
      assert.equal(result.processResults.length, 1, 'no readback may follow a failed build');
      assert.notEqual(result.processResults[0].exitCode, 0);
      assert.equal(result.buildSummary.errorType, 'MissingTextureDependency');
      assert.equal(result.buildSummary.stage, 'Textures');
      assert.ok(result.lossReport.missingTextures.length > 0);
      assert.ok(result.lossReport.entries.some((entry) => entry.code === LOSS_CODES.missingTextureDependency));
      assert.equal(existsSync(result.targetPath), false, 'a refused build leaves no project behind');
    } finally {
      removeContainer(container);
    }
  });

  test('real: an unavailable render device is refused instead of degrading to CPU', async () => {
    const container = temporaryContainer('missing-device');
    try {
      writeTextures(path.join(container, '贴图 目录'));
      const recipe = realRecipe(path.join(container, '贴图 目录'));
      // METAL does not exist on this platform's Blender build, and this request
      // must never be answered by quietly rendering on the CPU.
      recipe.render = { engineType: 'CYCLES', deviceType: 'METAL', samples: 4 };
      const result = await executeBlenderBuild({
        recipe,
        outputDirectory: path.join(container, '缺设备 输出'),
        blenderPath,
        timeoutMs: 300000,
      });
      assert.equal(result.statusType, 'Failed');
      assert.equal(result.code, LOSS_CODES.unavailableRenderDevice);
      assert.equal(result.processResults.length, 1);
      assert.notEqual(result.processResults[0].exitCode, 0, 'the build process must exit non zero');
      assert.equal(result.buildSummary.errorType, 'UnavailableRenderDevice');
      assert.equal(result.buildSummary.stage, 'Device');
      assert.ok(result.lossReport.unavailableDevices.includes('METAL'));
      assert.equal(result.readback, null);
      assert.match(result.buildSummary.diagnostics[0].message, /METAL/);
    } finally {
      removeContainer(container);
    }
  });

  test('real: a corrupt project is rejected by the independent readback', async () => {
    const container = temporaryContainer('corrupt');
    try {
      writeTextures(path.join(container, '贴图 目录'));
      const recipe = realRecipe(path.join(container, '贴图 目录'));
      const outputDirectory = projectDirectory(container);
      const built = await executeBlenderBuild({ recipe, outputDirectory, blenderPath, timeoutMs: 300000 });
      assert.equal(built.statusType, 'Produced');

      // 1. A file that is not a Blender project at all.
      const notAProject = path.join(container, '垃圾 字节.blend');
      writeFileSync(notAProject, Buffer.from('this is not a project at all', 'utf8'));
      const garbage = await readbackBlenderProject({ blendPath: notAProject, blenderPath, timeoutMs: 120000 });
      assert.equal(garbage.statusType, 'Failed');
      assert.equal(garbage.code, 'CorruptBlendFile');
      assert.ok(garbage.lossReport.corruptBlendFiles.length > 0);
      assert.notEqual(garbage.processResult.exitCode, 0);

      // 2. A real project, truncated: Blender must refuse to open it.
      const truncated = path.join(container, '截断 工程.blend');
      copyFileSync(built.targetPath, truncated);
      const originalBytes = statSync(truncated).size;
      truncateSync(truncated, Math.floor(originalBytes / 2));
      const cut = await readbackBlenderProject({ blendPath: truncated, blenderPath, timeoutMs: 120000 });
      assert.equal(cut.statusType, 'Failed');
      assert.equal(cut.code, 'CorruptBlendFile');
      assert.notEqual(cut.processResult.exitCode, 0);
      assert.equal(cut.readback, null);

      // 3. A digest mismatch between a declaration and a readback of a different
      // project is caught by the comparator even though both opened successfully.
      const readback = await readbackBlenderProject({ blendPath: built.targetPath, blenderPath, timeoutMs: 120000 });
      assert.equal(readback.statusType, 'Readable');
      const wrongDeclaration = expectedDeclaration(recipe, digestOfBytes(PNG_BYTES));
      wrongDeclaration.recipeDigest = `sha256:${'0'.repeat(64)}`;
      const mismatch = verifyReadbackAgainstDeclaration(readback.readback, wrongDeclaration);
      assert.equal(mismatch.statusType, 'Failed');
      assert.ok(mismatch.lossReport.entries.some((entry) => entry.code === LOSS_CODES.recipeProvenanceMismatch));
    } finally {
      removeContainer(container);
    }
  });

  test('real: a build that exits 0 with a declared object missing is caught by the readback', async () => {
    const container = temporaryContainer('exit-zero');
    try {
      const textures = writeTextures(path.join(container, '贴图 目录'));
      const recipe = realRecipe(path.join(container, '贴图 目录'));
      const declaration = expectedDeclaration(recipe, textures.packedSha256);
      declaration.objects = [...declaration.objects, { name: '图纸里有但从未构建', objectType: 'MESH' }];
      const result = await executeBlenderBuild({
        recipe,
        expected: declaration,
        outputDirectory: projectDirectory(container),
        blenderPath,
        timeoutMs: 300000,
      });

      // The build process really did succeed: this is the failure mode the
      // independent readback exists for.
      assert.equal(result.processResults[0].exitCode, 0);
      assert.equal(result.buildSummary.statusType, 'Built');
      assert.equal(result.processResults[1].exitCode, 0);
      assert.equal(result.readback.statusType, 'Read');

      assert.equal(result.statusType, 'Failed');
      assert.equal(result.verification.statusType, 'Failed');
      assert.deepEqual(result.lossReport.missingDeclaredObjects, ['图纸里有但从未构建']);
      assert.ok(result.lossReport.entries.some((entry) => entry.code === LOSS_CODES.missingDeclaredObject));
      assert.ok(result.failedCodes.includes(LOSS_CODES.missingDeclaredObject));
      assert.equal(result.targetSha256, result.readback.fileSha256, 'the file itself was fine; the declaration was not met');
    } finally {
      removeContainer(container);
    }
  });

  test('real: a second engine binds its own sample control and is read back as declared', async () => {
    const container = temporaryContainer('engine');
    try {
      const recipe = {
        recipeVersion: '1.0.0',
        sceneName: '引擎 切换',
        unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
        baseline: { baselineType: 'Empty' },
        render: { engineType: 'BLENDER_EEVEE_NEXT', deviceType: 'CPU', samples: 16 },
        collections: [{ name: '舞台', children: [] }],
        primitives: [
          { name: 'Stage', primitiveType: 'cube', collection: '舞台', parameters: { size: 3.0 } },
          { name: 'Screen', primitiveType: 'plane', collection: '舞台', parameters: { size: 2.0 }, location: [0, 0, 1.6] },
        ],
        cameras: [{ name: 'CamStage', collection: '舞台', location: [6, -6, 4], rotationEuler: [1.05, 0, 0.78], lensMm: 35 }],
      };
      const result = await executeBlenderBuild({
        recipe,
        expected: {
          declarationVersion: '1.0.0',
          recipeDigest: null,
          render: { engineType: 'BLENDER_EEVEE_NEXT', deviceType: 'CPU' },
          collections: [{ path: '舞台', parentPath: null, objectNames: ['Stage', 'Screen', 'CamStage'] }],
          objects: [
            { name: 'Stage', objectType: 'MESH' },
            { name: 'Screen', objectType: 'MESH' },
            { name: 'CamStage', objectType: 'CAMERA' },
          ],
          cameras: [{ name: 'CamStage', lensMm: 35 }],
        },
        outputDirectory: path.join(container, '引擎 输出'),
        blenderPath,
        timeoutMs: 300000,
      });
      assert.equal(result.statusType, 'Produced', JSON.stringify(result.lossReport.entries));
      assert.equal(result.readback.render.engineType, 'BLENDER_EEVEE_NEXT');
      assert.equal(result.readback.render.eeveeSamples, 16);
      assert.equal(result.readback.render.requiredDeviceType, 'CPU');
      assert.equal(result.buildSummary.render.engineType, 'BLENDER_EEVEE_NEXT');
      assert.equal(result.verification.statusType, 'Verified');
    } finally {
      removeContainer(container);
    }
  });

  test('real: a read only baseline project is copied into the isolated output and never rewritten', async () => {
    const container = temporaryContainer('baseline');
    try {
      const textureDirectory = path.join(container, '贴图 目录');
      const textures = writeTextures(textureDirectory);
      const firstRecipe = realRecipe(textureDirectory);
      const baselineResult = await executeBlenderBuild({
        recipe: firstRecipe,
        outputDirectory: path.join(container, '基线 工程'),
        blenderPath,
        timeoutMs: 300000,
      });
      assert.equal(baselineResult.statusType, 'Produced');
      const baselinePath = baselineResult.targetPath;
      const baselineBytes = readFileSync(baselinePath);
      const baselineSha256 = digestOfBytes(baselineBytes);

      const secondRecipe = {
        recipeVersion: '1.0.0',
        sceneName: '追加 场景',
        unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
        baseline: { baselineType: 'File', filePath: baselinePath },
        render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 4 },
        collections: [{ name: '追加 集合', children: [] }],
        primitives: [{ name: 'ExtraBlock', primitiveType: 'cube', collection: '追加 集合', parameters: { size: 1.0 } }],
        cameras: [{ name: 'CamExtra', collection: '追加 集合', location: [4, -4, 3], rotationEuler: [1, 0, 0.7], lensMm: 35 }],
        materials: [],
      };
      const appended = await executeBlenderBuild({
        recipe: secondRecipe,
        // One level deeper than the baseline: a relative asset reference that was
        // not rebased onto the new location would now resolve to the wrong folder.
        outputDirectory: path.join(container, '追加 输出', '第二 轮'),
        blenderPath,
        timeoutMs: 300000,
      });
      assert.equal(appended.statusType, 'Produced', JSON.stringify(appended.lossReport.entries));
      assert.equal(appended.baseline.sourceSha256, baselineSha256);
      assert.equal(digestOfBytes(readFileSync(baselinePath)), baselineSha256, 'the read only baseline kept its bytes');
      assert.notEqual(path.resolve(appended.targetPath), path.resolve(baselinePath));

      // The appended project still carries the baseline content and the addition.
      assert.ok(appended.readback.objects.some((entry) => entry.name === 'Plinth'));
      assert.ok(appended.readback.objects.some((entry) => entry.name === 'ExtraBlock'));
      assert.ok(appended.readback.collections.some((entry) => entry.relativePath === '场地/台基/细部'));
      assert.ok(appended.readback.collections.some((entry) => entry.relativePath === '追加 集合'));
      // The baseline texture was packed, so the copy carries it without the source file.
      const image = appended.readback.images.find((entry) => entry.name === 'TexPacked');
      assert.equal(image.packed, true);
      assert.equal(image.packedSha256, textures.packedSha256);
      // The unpacked baseline texture was rebased onto the copy's directory, so the
      // project still finds it from a deeper output directory instead of losing it.
      const loose = appended.readback.images.find((entry) => entry.name === 'TexLoose');
      assert.equal(loose.packed, false);
      assert.equal(loose.missing, false, `the rebased reference must still resolve: ${loose.filePath}`);
      assert.deepEqual(appended.readback.externalDependencies.missingFiles, []);
    } finally {
      removeContainer(container);
    }
  });
} else {
  test('real: with no reachable Blender every step reports the missing tool honestly', async () => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.code, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.equal(detection.diagnostics[0].code, 'ToolMissing');
    assert.deepEqual(detection.searchedSourceTypes.includes('PathEnvironment'), true, 'PATH is always searched and reported');

    const container = temporaryContainer('no-tool');
    try {
      const recipe = realRecipe(path.join(container, '贴图 目录'));
      writeTextures(path.join(container, '贴图 目录'));
      const outputDirectory = projectDirectory(container);
      const result = await executeBlenderBuild({ recipe, outputDirectory, environment: {} });
      assert.equal(result.statusType, 'Unavailable');
      assert.equal(result.code, 'ToolMissing');
      assert.equal(result.targetPath, undefined);
      assert.equal(result.readback, null);
      assert.equal(result.commands.length, 0, 'no command may be assembled for a tool that does not exist');
      assert.equal(existsSync(outputDirectory), false, 'no isolated output may be created without a tool');

      const readback = await readbackBlenderProject({ blendPath: path.join(container, '缺 工程.blend'), environment: {} });
      assert.equal(readback.statusType, 'Unavailable');
      assert.equal(readback.code, 'ToolMissing');
      assert.equal(readback.readback, null);
      assert.equal(readback.command, null);
    } finally {
      removeContainer(container);
    }
  });
}
