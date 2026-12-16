// Work order C13 - the half that requires a real Blender.
//
// The executable is discovered from the environment at run time:
//
//   MAHO_BLENDER_BIN          an absolute Blender executable
//   MAHO_BLENDER_DIR          an installation directory
//   MAHO_PROBE_EXTRA_PATHS    the discovery layer's extra search path
//   PATH                      the platform search path
//
// When no Blender is reachable this file still runs one honest case: the
// experiment must answer `ToolMissing`/`Unavailable`, create no directory, render
// no frame and leave the source digest alone. That fallback is an assertion, not
// a skip.
//
// Two independent scene fixtures are built by C11's declarative builder, so the
// experiment engine is proved to be scene agnostic: nothing here names a
// production scene, a specific material or a fixed level count.
//
// The cases in this file run in declaration order (node:test's default serial
// mode), because the reuse case consumes the result of the first experiment. Every
// assertion is made against bytes on disk or against the independent auditor, not
// against a process's own word.
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';

import {
  detectBlenderBinary,
  executeBlenderBuild,
  requiredArgumentPrefix,
  sha256File,
} from '../../../plugins/blender/session/index.mjs';
import {
  FAILURE_CODES,
  auditExperimentResult,
  computeFixedConditionsDigest,
  executeRenderExperiment,
  readPngSummary,
} from '../../../plugins/blender/render/index.mjs';
import {
  differingPixelCount,
  digestOfBytes,
  digestOfFile,
  meanLuminance,
  readPngFile,
  removeContainer,
  temporaryContainer,
} from './harness.mjs';

const detection = detectBlenderBinary();

if (detection.statusType === 'Found') {
  const blenderPath = detection.binaryPath;
  const worldFixture = path.join(import.meta.dirname, 'fixtures', 'add_world.py');

  let container = null;
  let sceneOne = null;
  let sceneTwo = null;
  let worldScene = null;
  let firstSpec = null;
  let firstResult = null;
  let firstFrameBytes = null;

  before(async () => {
    container = temporaryContainer('real');
    sceneOne = await buildScene(path.join(container, '场景 一'), withReferencePlane(controlledSceneRecipe()));
    sceneTwo = await buildScene(path.join(container, '场景 二'), withReferencePlane(secondSceneRecipe()));
    worldScene = installWorld(container, sceneTwo.blendPath);
  });

  after(() => {
    if (container !== null) removeContainer(container);
  });

  // -----------------------------------------------------------------------------------------
  // Fixtures
  // -----------------------------------------------------------------------------------------

  /** A generic stage: two independently controllable emissive props and two cameras. */
  function controlledSceneRecipe() {
    return {
      recipeVersion: '1.0.0',
      sceneName: '受控 变量 舞台',
      unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
      baseline: { baselineType: 'Empty' },
      render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 4 },
      collections: [{ name: '舞台', children: [] }],
      primitives: [
        { name: 'Floor', primitiveType: 'plane', collection: '舞台', parameters: { size: 12 }, materialNames: ['MatFloor'] },
        {
          name: 'GlowA',
          primitiveType: 'cube',
          collection: '舞台',
          parameters: { size: 1.4 },
          location: [-1.6, 0, 0.8],
          materialNames: ['MatGlowA'],
        },
        {
          name: 'GlowB',
          primitiveType: 'cube',
          collection: '舞台',
          parameters: { size: 1.4 },
          location: [1.6, 0, 0.8],
          materialNames: ['MatGlowB'],
        },
      ],
      cameras: [
        {
          name: 'CamFront',
          collection: '舞台',
          location: [0, -8, 2.4],
          rotationEuler: [1.35, 0, 0],
          lensMm: 35,
          sensorWidthMm: 36,
          sensorFitType: 'AUTO',
          clipStart: 0.1,
          clipEnd: 200,
        },
        {
          name: 'CamSide',
          collection: '舞台',
          location: [8, -2, 2.2],
          rotationEuler: [1.3, 0, 1.31],
          lensMm: 35,
          sensorWidthMm: 36,
          sensorFitType: 'AUTO',
          clipStart: 0.1,
          clipEnd: 200,
        },
      ],
      materials: [
        { name: 'MatFloor', baseColor: [0.15, 0.15, 0.15], roughness: 0.8, metallic: 0, emissionColor: [0, 0, 0], emissionStrength: 0, textures: [] },
        {
          name: 'MatGlowA',
          baseColor: [0.2, 0.2, 0.2],
          roughness: 0.5,
          metallic: 0,
          emissionColor: [1.0, 0.2, 0.1],
          emissionStrength: 0,
          textures: [],
        },
        {
          name: 'MatGlowB',
          baseColor: [0.2, 0.2, 0.2],
          roughness: 0.5,
          metallic: 0,
          emissionColor: [0.1, 0.4, 1.0],
          emissionStrength: 0.6,
          textures: [],
        },
      ],
    };
  }

  /** A different stage, different names, a hidden collection and a numeric material knob. */
  function secondSceneRecipe() {
    return {
      recipeVersion: '1.0.0',
      sceneName: '第二 独立 舞台',
      unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
      baseline: { baselineType: 'Empty' },
      render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 2 },
      collections: [{ name: 'Stage', children: [{ name: 'Props', children: [] }] }],
      primitives: [
        { name: 'Ground', primitiveType: 'plane', collection: 'Stage', parameters: { size: 10 }, materialNames: ['MatGround'] },
        {
          name: 'Lamp',
          primitiveType: 'cube',
          collection: 'Stage',
          parameters: { size: 1.2 },
          location: [-1.5, 0, 0.8],
          materialNames: ['MatLamp'],
        },
        {
          name: 'PropGlow',
          primitiveType: 'cube',
          collection: 'Stage/Props',
          parameters: { size: 1.2 },
          location: [1.5, 0, 0.8],
          materialNames: ['MatProp'],
        },
      ],
      cameras: [
        {
          name: 'CamLeft',
          collection: 'Stage',
          location: [0, -8, 2.4],
          rotationEuler: [1.35, 0, 0],
          lensMm: 35,
          sensorWidthMm: 36,
          sensorFitType: 'AUTO',
          clipStart: 0.1,
          clipEnd: 200,
        },
        {
          name: 'CamRight',
          collection: 'Stage',
          location: [8, -2, 2.2],
          rotationEuler: [1.3, 0, 1.31],
          lensMm: 35,
          sensorWidthMm: 36,
          sensorFitType: 'AUTO',
          clipStart: 0.1,
          clipEnd: 200,
        },
      ],
      materials: [
        { name: 'MatGround', baseColor: [0.12, 0.13, 0.15], roughness: 0.85, metallic: 0, emissionColor: [0, 0, 0], emissionStrength: 0, textures: [] },
        {
          name: 'MatLamp',
          baseColor: [0.25, 0.22, 0.18],
          roughness: 0.4,
          metallic: 0,
          emissionColor: [1.0, 0.75, 0.35],
          emissionStrength: 0,
          textures: [],
        },
        {
          name: 'MatProp',
          baseColor: [0.18, 0.2, 0.25],
          roughness: 0.6,
          metallic: 0,
          emissionColor: [0.2, 0.55, 1.0],
          emissionStrength: 0.8,
          textures: [],
        },
      ],
    };
  }

  // A fixed emissive floor keeps the silhouette in view even when the two
  // independent variables turn off every other source of light.
  function withReferencePlane(recipe) {
    const floor = recipe.primitives.find(p => p.primitiveType === 'plane');
    const material = recipe.materials.find(m => m.name === floor.materialNames[0]);
    material.emissionColor = [1, 1, 1];
    material.emissionStrength = 0.04;
    return recipe;
  }

  async function buildScene(directory, recipe) {
    const built = await executeBlenderBuild({ recipe, outputDirectory: directory, blenderPath, timeoutMs: 300000 });
    assert.equal(built.statusType, 'Produced', JSON.stringify(built.lossReport?.entries ?? [], null, 2));
    return { blendPath: built.targetPath, sha256: await sha256File(built.targetPath), bytes: built.targetBytes };
  }

  function installWorld(directory, sourceBlendPath) {
    const target = path.join(directory, '世界 场景', 'scene-with-world.blend');
    mkdirSync(path.dirname(target), { recursive: true });
    const outcome = spawnSync(blenderPath, [...requiredArgumentPrefix(), '--python', worldFixture, '--', sourceBlendPath, target], {
      encoding: 'utf8',
      timeout: 180000,
    });
    assert.equal(outcome.status, 0, `the world fixture exited ${String(outcome.status)}: ${String(outcome.stderr ?? '').slice(-800)}`);
    assert.equal(existsSync(target), true, 'the world fixture must write its own copy');
    return { blendPath: target, sha256: digestOfFile(target) };
  }

  function fixedConditions(resolution, samples) {
    return {
      resolution,
      samples,
      engineType: 'CYCLES',
      deviceType: 'CPU',
      colorManagement: { displayDevice: 'sRGB', viewTransform: 'AgX', exposure: 0, gamma: 1 },
      fileFormat: 'PNG',
    };
  }

  function sceneOneSpec() {
    return {
      experimentName: '两机位 两个独立开关',
      sourceBlendPath: sceneOne.blendPath,
      expectedSourceSha256: sceneOne.sha256,
      cameras: [{ name: 'CamFront' }, { name: 'CamSide' }],
      fixedConditions: fixedConditions({ width: 64, height: 48 }, 4),
      variables: [
        {
          variableId: 'glowA',
          variableType: 'MaterialInputToggle',
          target: { materialName: 'MatGlowA', nodeName: 'Principled BSDF', inputName: 'Emission Strength' },
          levels: [false, true],
        },
        {
          variableId: 'glowB',
          variableType: 'ObjectVisibility',
          target: { objectName: 'GlowB' },
          levels: [false, true],
        },
      ],
    };
  }

  function sceneTwoSpec() {
    return {
      experimentName: '第二 场景 不同 分辨率',
      sourceBlendPath: sceneTwo.blendPath,
      expectedSourceSha256: sceneTwo.sha256,
      cameras: [{ name: 'CamLeft' }, { name: 'CamRight' }],
      fixedConditions: fixedConditions({ width: 80, height: 60 }, 2),
      variables: [
        {
          variableId: 'propVisible',
          variableType: 'CollectionVisibility',
          target: { collectionName: 'Props' },
          levels: [false, true],
        },
        {
          variableId: 'lampStrength',
          variableType: 'MaterialNodeParam',
          target: { materialName: 'MatLamp', nodeName: 'Principled BSDF', inputName: 'Emission Strength' },
          levels: [0, 2.5],
        },
      ],
    };
  }

  function frameMap(result) {
    const images = new Map();
    for (const frame of result.frames) images.set(frame.conditionKey, readPngFile(frame.framePath));
    return images;
  }

  function assertFrameFiles(result, resolution) {
    assert.equal(result.frames.length, result.conditionCount);
    for (const frame of result.frames) {
      assert.equal(existsSync(frame.framePath), true, `the frame ${frame.framePath} must exist`);
      const summary = readPngSummary(frame.framePath);
      assert.equal(summary.pngSignatureValid, true, 'every frame starts with the PNG signature');
      assert.equal(summary.iendPresent, true, 'every frame is a complete PNG');
      assert.equal(summary.width, resolution.width);
      assert.equal(summary.height, resolution.height);
      assert.equal(summary.sha256, frame.frameSha256);
      assert.equal(summary.bytes, frame.frameBytes);
    }
    assert.equal(new Set(result.frames.map((frame) => frame.frameSha256)).size, result.frames.length, 'every condition produced distinct pixels');
    const pixels = result.frames.map(frame => digestOfBytes(readPngFile(frame.framePath).pixels));
    assert.equal(new Set(pixels).size, result.frames.length, 'the decoded pixel buffers must also be distinct');
  }

  test('real: two different cameras in darkness produce the same image without incidental metadata differences', async () => {
    for (const [recipe, spec, dark] of [
      [controlledSceneRecipe(), sceneOneSpec(), '::glowA=false|glowB=false'],
      [secondSceneRecipe(), sceneTwoSpec(), '::propVisible=false|lampStrength=0'],
    ]) {
      const directory = path.join(container, 'unlit', recipe.sceneName);
      const original = await buildScene(path.join(directory, 'source'), recipe);
      const result = await executeRenderExperiment({
        spec: { ...spec, sourceBlendPath: original.blendPath, expectedSourceSha256: original.sha256 },
        outputDirectory: path.join(directory, 'frames'), blenderPath, timeoutMs: 600000,
      });
      assert.equal(result.comparisonValidityType, 'Valid', JSON.stringify(result.failures));
      const pair = result.frames.filter(frame => frame.conditionKey.endsWith(dark));
      assert.equal(pair.length, 2);
      const [left, right] = pair;
      assert.notEqual(left.cameraDigest, right.cameraDigest);
      assert.deepEqual(readPngFile(left.framePath).pixels, readPngFile(right.framePath).pixels);
      assert.equal(left.frameSha256, right.frameSha256);
      assert.equal(readPngSummary(left.framePath).safeChunks, true);
    }
  });

  // -----------------------------------------------------------------------------------------
  // Positive case 1: 2 cameras x 2 x 2 = 8 true frames
  // -----------------------------------------------------------------------------------------

  test('real: a 2x2x2 controlled experiment renders eight true PNG frames and leaves the source untouched', async () => {
    const outputDirectory = path.join(container, '实验 一');
    firstSpec = sceneOneSpec();
    firstResult = await executeRenderExperiment({ spec: firstSpec, outputDirectory, blenderPath, timeoutMs: 600000 });

    assert.equal(firstResult.statusType, 'Completed', JSON.stringify(firstResult.failures, null, 2));
    assert.equal(firstResult.comparisonValidityType, 'Valid');
    assert.deepEqual(firstResult.failures, []);
    assert.equal(firstResult.conditionCount, 8);
    assert.equal(firstResult.renderedCount, 8);
    assert.equal(firstResult.reusedCount, 0);
    assert.equal(firstResult.fixedConditionsDigest, computeFixedConditionsDigest(firstSpec.fixedConditions));

    // Two processes, in this order, both carrying the frozen isolation flags.
    assert.deepEqual(
      firstResult.processResults.map((entry) => entry.stageType),
      ['Inventory', 'Render'],
    );
    assert.deepEqual(
      firstResult.processResults.map((entry) => entry.exitCode),
      [0, 0],
    );
    assert.equal(firstResult.commands.length, 2);
    for (const command of firstResult.commands) {
      assert.equal(command.shell, false);
      assert.deepEqual(command.argv.slice(0, 5), ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3']);
      assert.equal(command.argv.filter((entry) => entry === '--disable-autoexec').length, 1);
      assert.equal(command.argv.filter((entry) => entry === '--').length, 1);
    }

    // Eight distinct PNGs at the pinned resolution, hashed from the bytes.
    assertFrameFiles(firstResult, { width: 64, height: 48 });
    for (const frame of firstResult.frames) {
      assert.equal(frame.executionModeType, 'Rendered');
      assert.equal(frame.sourceSha256, sceneOne.sha256);
      assert.equal(frame.fixedConditionsDigest, firstResult.fixedConditionsDigest);
    }

    // Pixel differences follow the switches, in both observation points.
    const images = frameMap(firstResult);
    for (const camera of ['CamFront', 'CamSide']) {
      const luminance = (glowA, glowB) => meanLuminance(images.get(`${camera}::glowA=${glowA}|glowB=${glowB}`));
      assert.ok(luminance('true', 'true') > luminance('false', 'true'), `${camera}: the emission toggle must brighten the frame`);
      assert.ok(luminance('false', 'true') > luminance('false', 'false'), `${camera}: hiding the emissive prop must darken the frame`);
      assert.ok(
        differingPixelCount(images.get(`${camera}::glowA=false|glowB=false`), images.get(`${camera}::glowA=true|glowB=true`)) > 100,
        `${camera}: the two extreme conditions must differ in many pixels`,
      );
    }

    // The applied-variable readback is the evidence, per condition.
    const brightest = firstResult.conditions.find((condition) => condition.conditionKey === 'CamFront::glowA=true|glowB=true');
    assert.equal(brightest.statusType, 'Rendered');
    const toggle = brightest.appliedVariables.find((entry) => entry.variableId === 'glowA');
    assert.equal(toggle.statusType, 'Applied');
    assert.equal(toggle.observedValue, 1);
    assert.equal(toggle.expectedValue, 1);
    const visibility = brightest.appliedVariables.find((entry) => entry.variableId === 'glowB');
    assert.equal(visibility.statusType, 'Applied');
    assert.equal(visibility.observedValue, true);
    assert.equal(firstResult.checks.filter((entry) => entry.code === 'VariableApplied').length, 16);

    // The fixed conditions and the camera summary were read back, not assumed.
    assert.equal(firstResult.fixedConditionsObserved.resolution.width, 64);
    assert.equal(firstResult.fixedConditionsObserved.resolution.height, 48);
    assert.equal(firstResult.fixedConditionsObserved.samples, 4);
    assert.equal(firstResult.fixedConditionsObserved.engineType, 'CYCLES');
    assert.equal(firstResult.fixedConditionsObserved.deviceType, 'CPU');
    assert.equal(firstResult.fixedConditionsObserved.colorManagement.viewTransform, 'AgX');
    assert.equal(firstResult.fixedConditionsObserved.colorManagement.look, 'None');
    assert.equal(firstResult.fixedConditionsObserved.fileFormat, 'PNG');
    assert.equal(firstResult.cameras.length, 2);
    for (const frame of firstResult.frames) {
      const camera = firstResult.cameras.find((entry) => entry.name === frame.cameraName);
      assert.equal(frame.cameraDigest, camera.cameraDigest, 'the frame carries the locked camera summary');
    }

    // The source revision is byte identical before and after, and the render only
    // ever opened an isolated copy.
    assert.equal(digestOfFile(sceneOne.blendPath), sceneOne.sha256);
    assert.equal(firstResult.sourceBaseline.observedSha256Before, sceneOne.sha256);
    assert.equal(firstResult.sourceBaseline.observedSha256After, sceneOne.sha256);
    assert.equal(firstResult.sourceBaseline.bytesUnchanged, true);
    assert.equal(firstResult.sourceBaseline.isolatedCopySha256, sceneOne.sha256);
    assert.notEqual(path.resolve(firstResult.sourceBaseline.isolatedCopyPath), path.resolve(sceneOne.blendPath));
    assert.equal(existsSync(firstResult.sourceBaseline.isolatedCopyPath), true);

    firstFrameBytes = new Map(firstResult.frames.map((frame) => [frame.conditionKey, readFileSync(frame.framePath)]));
  });

  // -----------------------------------------------------------------------------------------
  // Positive case 2: only the missing observations are re-rendered
  // -----------------------------------------------------------------------------------------

  test('real: onlyMissing re-renders exactly the two conditions whose frame was deleted', async () => {
    assert.notEqual(firstResult, null, 'the first experiment must have run');
    const outputDirectory = path.join(container, '实验 一');
    const victims = [firstResult.frames[0], firstResult.frames[5]];
    for (const frame of victims) rmSync(frame.framePath, { force: true });

    const second = await executeRenderExperiment({
      spec: { ...firstSpec, existingFrames: firstResult.frames },
      outputDirectory,
      onlyMissing: true,
      blenderPath,
      timeoutMs: 600000,
    });
    assert.equal(second.statusType, 'Completed', JSON.stringify(second.failures, null, 2));
    assert.equal(second.comparisonValidityType, 'Valid');
    assert.equal(second.renderedCount, 2);
    assert.equal(second.reusedCount, 6);
    assert.equal(second.conditionCount, 8);
    assert.deepEqual(
      second.conditions.filter((condition) => condition.executionModeType === 'Rendered').map((condition) => condition.conditionKey),
      [...victims.map((frame) => frame.conditionKey)].sort(),
    );
    assert.deepEqual(second.existingFrameRejections.map((entry) => entry.conditionKey).sort(), [...victims.map((frame) => frame.conditionKey)].sort());
    assert.ok(second.existingFrameRejections.every((entry) => entry.code === 'ExistingFrameFileMissing'));
    assert.deepEqual(
      second.processResults.map((entry) => entry.stageType),
      ['Inventory', 'Render'],
    );
    assertFrameFiles(second, { width: 64, height: 48 });
    assert.equal(digestOfFile(sceneOne.blendPath), sceneOne.sha256);

    // Nothing is missing any more: the camera summary is re-proved, but no frame
    // is rendered and no render process is started.
    const third = await executeRenderExperiment({
      spec: { ...firstSpec, existingFrames: second.frames },
      outputDirectory,
      onlyMissing: true,
      blenderPath,
      timeoutMs: 300000,
    });
    assert.equal(third.statusType, 'Completed', JSON.stringify(third.failures, null, 2));
    assert.equal(third.comparisonValidityType, 'Valid');
    assert.equal(third.renderedCount, 0);
    assert.equal(third.reusedCount, 8);
    assert.equal(third.processResults.length, 1);
    assert.equal(third.processResults[0].stageType, 'Inventory');
    assert.equal(third.commands.length, 1);
    assertFrameFiles(third, { width: 64, height: 48 });
    assert.equal(digestOfFile(sceneOne.blendPath), sceneOne.sha256);
  });

  // -----------------------------------------------------------------------------------------
  // Positive case 3: a second independent scene at another resolution
  // -----------------------------------------------------------------------------------------

  test('real: a second independent scene at another resolution repeats the comparison with zero hardcoding', async () => {
    const spec = sceneTwoSpec();
    const result = await executeRenderExperiment({
      spec,
      outputDirectory: path.join(container, '实验 二'),
      blenderPath,
      timeoutMs: 600000,
    });
    assert.equal(result.statusType, 'Completed', JSON.stringify(result.failures, null, 2));
    assert.equal(result.comparisonValidityType, 'Valid');
    assert.equal(result.conditionCount, 8);
    assert.equal(result.renderedCount, 8);
    assert.equal(result.fixedConditionsObserved.resolution.width, 80);
    assert.equal(result.fixedConditionsObserved.resolution.height, 60);
    assert.equal(result.fixedConditionsObserved.samples, 2);
    assert.deepEqual(
      result.cameras.map((camera) => camera.name).sort(),
      ['CamLeft', 'CamRight'],
    );
    assertFrameFiles(result, { width: 80, height: 60 });

    const images = frameMap(result);
    for (const camera of ['CamLeft', 'CamRight']) {
      const luminance = (propVisible, lampStrength) =>
        meanLuminance(images.get(`${camera}::propVisible=${propVisible}|lampStrength=${lampStrength}`));
      assert.ok(luminance('true', '2.5') > luminance('true', '0'), `${camera}: the numeric material parameter must brighten the frame`);
      assert.ok(luminance('true', '0') > luminance('false', '0'), `${camera}: showing the emissive collection must brighten the frame`);
      assert.ok(differingPixelCount(images.get(`${camera}::propVisible=false|lampStrength=0`), images.get(`${camera}::propVisible=true|lampStrength=2.5`)) > 100);
    }

    assert.equal(digestOfFile(sceneTwo.blendPath), sceneTwo.sha256);
    assert.equal(result.sourceBaseline.observedSha256After, sceneTwo.sha256);
    assert.equal(result.sourceBaseline.bytesUnchanged, true);
    // The two experiments really are different documents over different bytes.
    assert.notEqual(sceneTwo.blendPath, sceneOne.blendPath);
    assert.notEqual(sceneTwo.sha256, sceneOne.sha256);
  });

  // -----------------------------------------------------------------------------------------
  // Positive case 4: the world parameter actually takes effect
  // -----------------------------------------------------------------------------------------

  test('real: a world parameter is applied, read back and compared', async () => {
    const spec = {
      experimentName: '世界 参数',
      sourceBlendPath: worldScene.blendPath,
      expectedSourceSha256: worldScene.sha256,
      cameras: [{ name: 'CamLeft' }],
      fixedConditions: fixedConditions({ width: 64, height: 48 }, 2),
      variables: [
        {
          variableId: 'worldBrightness',
          variableType: 'WorldParam',
          target: { nodeName: 'Background', inputName: 'Strength' },
          levels: [0, 1.5],
        },
      ],
    };
    const result = await executeRenderExperiment({
      spec,
      outputDirectory: path.join(container, '实验 三'),
      blenderPath,
      timeoutMs: 600000,
    });
    assert.equal(result.statusType, 'Completed', JSON.stringify(result.failures, null, 2));
    assert.equal(result.comparisonValidityType, 'Valid');
    assert.equal(result.conditionCount, 2);
    assertFrameFiles(result, { width: 64, height: 48 });

    const images = frameMap(result);
    const dim = meanLuminance(images.get('CamLeft::worldBrightness=0'));
    const bright = meanLuminance(images.get('CamLeft::worldBrightness=1.5'));
    assert.ok(bright > dim, `the world strength must brighten the frame: ${dim} -> ${bright}`);

    const condition = result.conditions.find((entry) => entry.conditionKey === 'CamLeft::worldBrightness=1.5');
    assert.equal(condition.appliedVariables[0].statusType, 'Applied');
    assert.equal(condition.appliedVariables[0].observedValue, 1.5);
    assert.equal(digestOfFile(worldScene.blendPath), worldScene.sha256);
  });

  // -----------------------------------------------------------------------------------------
  // Negative case 1: the camera does not exist
  // -----------------------------------------------------------------------------------------

  test('real: a changed look prevents reuse, changes pixels and is read back in the render', async () => {
    const spec = { ...sceneOneSpec(), variables: [], cameras: [{ name: 'CamFront' }] };
    const outputDirectory = path.join(container, 'display look');
    const baseline = await executeRenderExperiment({ spec, outputDirectory, blenderPath });
    assert.equal(baseline.statusType, 'Completed', JSON.stringify(baseline.failures));
    const original = readPngFile(baseline.frames[0].framePath);
    spec.fixedConditions.colorManagement.look = 'AgX - High Contrast';
    const changed = await executeRenderExperiment({
      spec: { ...spec, existingFrames: baseline.frames }, outputDirectory, blenderPath, onlyMissing: true,
    });
    assert.equal(changed.statusType, 'Completed', JSON.stringify(changed.failures));
    assert.equal(changed.reusedCount, 0);
    assert.deepEqual(changed.existingFrameRejections.map(entry => entry.code), ['ExistingFrameFixedConditionsMismatch']);
    assert.equal(changed.renderedCount, 1);
    assert.equal(changed.fixedConditionsObserved.colorManagement.look, 'AgX - High Contrast');
    assert.equal(changed.conditions[0].fixedConditionsObserved.colorManagement.look, 'AgX - High Contrast');
    assert.notEqual(changed.fixedConditionsDigest, baseline.fixedConditionsDigest);
    assert.ok(differingPixelCount(original, readPngFile(changed.frames[0].framePath)) > 0);
  });

  test('real: an incompatible look and view transform are refused at inventory', async () => {
    const spec = { ...sceneOneSpec(), variables: [] };
    Object.assign(spec.fixedConditions.colorManagement, { viewTransform: 'Standard', look: 'AgX - High Contrast' });
    const result = await executeRenderExperiment({ spec, outputDirectory: path.join(container, 'wrong look'), blenderPath });
    assert.equal(result.statusType, 'Failed');
    assert.equal(result.comparisonValidityType, 'Invalid');
    assert.equal(result.frames.length, 0);
    assert.ok(result.failures.some(entry => entry.code === FAILURE_CODES.fixedConditionLockFailed));
    assert.equal(digestOfFile(sceneOne.blendPath), sceneOne.sha256);
  });

  test('real: a declared camera that does not exist is CameraNotFound and the comparison is Invalid', async () => {
    const result = await executeRenderExperiment({
      spec: { ...sceneOneSpec(), cameras: [{ name: 'CamFront' }, { name: 'CamGhost' }] },
      outputDirectory: path.join(container, '实验 缺失机位'),
      blenderPath,
      timeoutMs: 300000,
    });
    assert.equal(result.statusType, 'Failed');
    assert.equal(result.comparisonValidityType, 'Invalid');
    assert.ok(result.failures.some((entry) => entry.code === FAILURE_CODES.cameraNotFound && entry.subject === 'CamGhost'));
    assert.equal(result.frames.length, 0);
    assert.equal(result.renderedCount, 0);
    assert.equal(result.conditions.length, 0, 'no condition may be attempted without its observation point');
    assert.equal(result.processResults.length, 1, 'the run stops after the inventory process');
    assert.equal(result.commands.length, 1);
    assert.equal(digestOfFile(sceneOne.blendPath), sceneOne.sha256);
  });

  // -----------------------------------------------------------------------------------------
  // Negative case 2: the variable cannot be applied
  // -----------------------------------------------------------------------------------------

  test('real: a variable that does not exist is VariableNotApplied and the comparison is Invalid', async () => {
    const result = await executeRenderExperiment({
      spec: {
        ...sceneOneSpec(),
        variables: [
          {
            variableId: 'noInput',
            variableType: 'MaterialInputToggle',
            target: { materialName: 'MatGlowA', nodeName: 'Principled BSDF', inputName: 'No Such Input' },
            levels: [false, true],
          },
          {
            variableId: 'noObject',
            variableType: 'ObjectVisibility',
            target: { objectName: 'No Such Object' },
            levels: [false, true],
          },
        ],
      },
      outputDirectory: path.join(container, '实验 变量未生效'),
      blenderPath,
      timeoutMs: 300000,
    });
    assert.equal(result.statusType, 'Failed');
    assert.equal(result.comparisonValidityType, 'Invalid');
    const notApplied = result.failures.filter((entry) => entry.code === FAILURE_CODES.variableNotApplied);
    assert.ok(notApplied.some((entry) => entry.subject === 'noInput'));
    assert.ok(notApplied.some((entry) => entry.subject === 'noObject'));
    assert.ok(notApplied.every((entry) => typeof entry.conditionKey === 'string'));
    assert.equal(result.frames.length, 0, 'a condition whose variable did not take effect produces no comparable frame');
    assert.equal(result.renderedCount, 0);
    assert.equal(result.conditions.length, 8);
    assert.ok(result.conditions.every((condition) => condition.statusType === 'Failed'));
    assert.deepEqual(
      result.processResults.map((entry) => entry.stageType),
      ['Inventory', 'Render'],
    );
    assert.equal(digestOfFile(sceneOne.blendPath), sceneOne.sha256);
  });

  // -----------------------------------------------------------------------------------------
  // Negative case 3: fixed-condition drift and a missing frame
  // -----------------------------------------------------------------------------------------

  test('real: the auditor refuses a drifted fixed condition and a missing frame on real evidence', () => {
    assert.notEqual(firstResult, null, 'the first experiment must have run');
    assert.notEqual(firstFrameBytes, null, 'the first experiment must have produced frame bytes');

    // Re-materialise the recorded bytes under fresh paths, so this case is not
    // affected by the reuse case having re-rendered two of the original frames.
    const directory = path.join(container, '审计 证据');
    mkdirSync(directory, { recursive: true });
    const clone = structuredClone(firstResult);
    for (const frame of clone.frames) {
      const framePath = path.join(directory, `${frame.conditionDigest.slice('sha256:'.length, 'sha256:'.length + 16)}.png`);
      writeFileSync(framePath, firstFrameBytes.get(frame.conditionKey));
      frame.framePath = framePath;
    }
    const clean = auditExperimentResult(clone, { spec: firstSpec });
    assert.equal(clean.comparisonValidityType, 'Valid', JSON.stringify(clean.failures, null, 2));

    const missing = structuredClone(clone);
    missing.frames[0].framePath = path.join(directory, 'never-written.png');
    const missingAudit = auditExperimentResult(missing, { spec: firstSpec });
    assert.equal(missingAudit.comparisonValidityType, 'Invalid');
    assert.ok(missingAudit.failures.some((entry) => entry.code === FAILURE_CODES.missingFrame));

    const driftedFrame = structuredClone(clone);
    driftedFrame.frames[0].fixedConditionsDigest = `sha256:${'0'.repeat(64)}`;
    const driftAudit = auditExperimentResult(driftedFrame, { spec: firstSpec });
    assert.equal(driftAudit.comparisonValidityType, 'Invalid');
    assert.ok(driftAudit.failures.some((entry) => entry.code === FAILURE_CODES.fixedConditionDrift));

    const driftedLock = structuredClone(clone);
    driftedLock.fixedConditionsObserved.resolution.width += 8;
    const lockAudit = auditExperimentResult(driftedLock, { spec: firstSpec });
    assert.equal(lockAudit.comparisonValidityType, 'Invalid');
    assert.ok(lockAudit.failures.some((entry) => entry.code === FAILURE_CODES.fixedConditionDrift && entry.subject === 'resolution.width'));

    const deletedRecord = structuredClone(clone);
    deletedRecord.frames = deletedRecord.frames.filter((frame) => frame.conditionKey !== deletedRecord.conditions[0].conditionKey);
    const recordAudit = auditExperimentResult(deletedRecord, { spec: firstSpec });
    assert.equal(recordAudit.comparisonValidityType, 'Invalid');
    assert.ok(recordAudit.failures.some((entry) => entry.code === FAILURE_CODES.missingFrame));
  });
} else {
  test('real: with no reachable Blender the experiment reports the missing tool honestly', async () => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.code, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.equal(detection.diagnostics[0].code, 'ToolMissing');
    assert.equal(detection.searchedSourceTypes.includes('PathEnvironment'), true, 'PATH is always searched and reported');

    const directory = temporaryContainer('no tool');
    try {
      const blendPath = path.join(directory, 'fixture.blend');
      writeFileSync(blendPath, Buffer.from('a locked revision that only has to hash the same\n', 'utf8'));
      const expectedSourceSha256 = digestOfFile(blendPath);
      const spec = {
        experimentName: 'no tool',
        sourceBlendPath: blendPath,
        expectedSourceSha256,
        cameras: [{ name: 'CamA' }],
        fixedConditions: {
          resolution: { width: 32, height: 24 },
          samples: 2,
          engineType: 'CYCLES',
          deviceType: 'CPU',
          colorManagement: { displayDevice: 'sRGB', viewTransform: 'AgX', exposure: 0, gamma: 1 },
          fileFormat: 'PNG',
        },
        variables: [{ variableId: 'visible', variableType: 'ObjectVisibility', target: { objectName: 'Cube' }, levels: [false, true] }],
      };
      const outputDirectory = path.join(directory, 'experiment');
      const result = await executeRenderExperiment({ spec, outputDirectory, environment: {} });
      assert.equal(result.statusType, 'Unavailable');
      assert.equal(result.code, 'ToolMissing');
      assert.equal(result.comparisonValidityType, 'Invalid');
      assert.ok(result.failures.some((entry) => entry.code === FAILURE_CODES.toolMissing));
      assert.equal(result.commands.length, 0, 'no command may be assembled for a tool that does not exist');
      assert.equal(result.processResults.length, 0);
      assert.equal(result.renderedCount, 0);
      assert.equal(result.reusedCount, 0);
      assert.equal(result.frames.length, 0);
      assert.equal(existsSync(outputDirectory), false, 'no isolated output may be created without a tool');
      assert.equal(digestOfFile(blendPath), expectedSourceSha256, 'the source was never touched');
    } finally {
      removeContainer(directory);
    }
  });
}
