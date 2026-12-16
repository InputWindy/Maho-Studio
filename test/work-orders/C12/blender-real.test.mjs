// Work order C12 - the half that requires a real Blender.
//
// The executable is discovered from the environment at run time, exactly as C11 does:
//
//   MAHO_BLENDER_BIN          an absolute Blender executable
//   MAHO_BLENDER_DIR          an installation directory
//   MAHO_PROBE_EXTRA_PATHS    the discovery layer's extra search path
//   PATH                      the platform search path
//
// When no Blender is reachable, this file still runs one honest case: discovery must
// answer `ToolMissing`, the assembly must answer `Unavailable`, and nothing may be
// fabricated. That fallback is an assertion, not a skip, because a suite that silently
// stops asserting is worse than one that fails.
//
// The positive case is the one the work order is about: two real part projects that both
// contain an object called `Pillar`, assembled once as `[A, B]` and once as `[B, A]`. The
// two runs must produce the *same* `semanticAssemblyDigest`, a correspondence table that
// tells the two `Pillar`s apart, and source projects whose bytes did not move. The
// negative cases each stop at a named gate and locate the part they stopped on.
//
// No machine path is written into this file; every location is created at run time under
// the platform temporary directory.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { createSceneFixture } from '../../fixtures/blender/scene.mjs';
import { executeBlenderBuild, buildBlenderCommand, createNodeProcessRunner, detectBlenderBinary } from '../../../plugins/blender/session/index.mjs';
import {
  assembleAndVerify,
  assembleScene,
  detectAssemblyBlender,
  partLinearMatrix,
  portWorldPose,
  stableIdOf,
  verifyAssembly,
} from '../../../plugins/blender/assembly/index.mjs';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function temporaryContainer(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c12 real ${label} `));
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

function digestOfFile(filePath) {
  return digestOfBytes(readFileSync(filePath));
}

/**
 * A part recipe: two objects, one of them always called `Pillar` so two parts can collide
 * on the display name, plus two materials so the material identity is exercised as well.
 */
function partRecipe(recipeOptions) {
  const { label, vertices, depth, unitSystem, scaleLength, tone } = recipeOptions;
  return {
    recipeVersion: '1.0.0',
    sceneName: `部件 ${label}`,
    unit: { unitSystem, scaleLength, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 4 },
    collections: [{ name: '构件', children: [{ name: `${label} 基座`, children: [] }] }],
    primitives: [
      {
        name: 'Pillar',
        primitiveType: 'cylinder',
        collection: '构件',
        parameters: { radius: 0.25, depth, vertices },
        location: [0, 0, depth / 2],
        materialNames: ['Stone', `${label}Trim`],
      },
      {
        name: `${label}Base`,
        primitiveType: 'cube',
        collection: `构件/${label} 基座`,
        parameters: { size: 1.0 },
        materialNames: ['Stone'],
      },
    ],
    materials: [
      { name: 'Stone', baseColor: [tone, 0.5, 0.4], roughness: 0.6 },
      { name: `${label}Trim`, baseColor: [0.9, tone, 0.1], metallic: 0.2, roughness: 0.3 },
    ],
  };
}

async function buildPart(container, options) {
  // `variant` lets a test build a *different revision* of the same logical part without
  // overwriting the project the other tests treat as read only.
  const variant = options.variant ?? options.label;
  const directory = path.join(container, `部件 ${variant}`);
  const result = await executeBlenderBuild({
    recipe: partRecipe(options),
    outputDirectory: directory,
    outputFileName: `part${variant}.blend`,
    timeoutMs: 300000,
  });
  assert.equal(result.statusType, 'Produced', `part ${variant}: ${JSON.stringify(result.lossReport.entries)}`);
  const objects = result.readback.objects.filter((entry) => entry.objectType === 'MESH').map((entry) => entry.name);
  const pillar = result.readback.objects.find((entry) => entry.name === 'Pillar');
  return {
    label: options.label,
    path: result.targetPath,
    sha256: result.targetSha256,
    bytes: result.targetBytes,
    objects,
    pillarVertexCount: pillar.mesh.vertexCount,
    unitSystem: result.readback.unit.unitSystem,
    scaleLength: result.readback.unit.scaleLength,
    materials: result.readback.materials.map((entry) => entry.name),
  };
}

function partDeclaration(part, overrides = {}) {
  return {
    partId: part.label,
    producerStatusType: 'Sealed',
    blendPath: part.path,
    expectedSha256: part.sha256,
    sealDigest: part.sha256,
    expectedUnitSystem: 'METRIC',
    expectedScaleLength: 1.0,
    transform: { location: [0, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
    requiredObjects: part.objects,
    interfacePorts: [],
    allowDuplicateNames: true,
    ...overrides,
  };
}

function assemblySpec(parts, overrides = {}) {
  const allowedPartIds = parts.map((part) => part.partId).sort();
  return {
    assemblyVersion: '1.0.0',
    // The same assembly id in every run: a different part order must not become a
    // different manifest.
    assemblyId: 'assembly-real-probe',
    unitSystem: 'METRIC',
    scaleLength: 1.0,
    authorization: {
      grantId: 'grant-real-probe',
      allowedPartIds,
      protectedPartIds: overrides.authorization?.protectedPartIds ?? [],
      allowOverwriteProtected: false,
    },
    parts,
    connections: overrides.connections ?? [],
    protectedParts: overrides.protectedParts ?? [],
    ...overrides,
  };
}

/** The stacked interface: A's top port meets B's base port four metres up. */
function stackedInterface() {
  const portA = { portId: 'top', position: [0, 0, 4], direction: [0, 0, 1] };
  const portB = { portId: 'base', position: [0, 0, 0], direction: [0, 0, 1] };
  const transformB = { location: [0, 0, 4], rotationEuler: [0, 0, Math.PI / 2], scale: [1, 1, 1] };
  const connection = {
    fromPartId: 'A',
    fromPortId: 'top',
    toPartId: 'B',
    toPortId: 'base',
    positionTolerance: 1e-5,
    directionTolerance: 1e-5,
  };
  return { portA, portB, transformB, connection };
}

const detection = detectBlenderBinary();

if (detection.statusType === 'Found') {
  const blenderPath = detection.binaryPath;
  const container = temporaryContainer('suite');
  after(() => removeContainer(container));

  // Built once: each Blender build is a real process and the fixtures are read only.
  const partA = await buildPart(container, { label: 'A', vertices: 16, depth: 4.0, unitSystem: 'METRIC', scaleLength: 1.0, tone: 0.2 });
  const partB = await buildPart(container, { label: 'B', vertices: 32, depth: 2.0, unitSystem: 'METRIC', scaleLength: 1.0, tone: 0.8 });
  const partImperial = await buildPart(container, { label: 'I', vertices: 12, depth: 3.0, unitSystem: 'IMPERIAL', scaleLength: 1.0, tone: 0.4 });
  const partSmallScale = await buildPart(container, { label: 'S', vertices: 12, depth: 3.0, unitSystem: 'METRIC', scaleLength: 0.01, tone: 0.4 });
  const partAChanged = await buildPart(container, {
    label: 'A',
    variant: 'A2',
    vertices: 16,
    depth: 5.0,
    unitSystem: 'METRIC',
    scaleLength: 1.0,
    tone: 0.2,
  });

  assert.equal(partA.unitSystem, 'METRIC');
  assert.equal(partImperial.unitSystem, 'IMPERIAL');
  assert.ok(Math.abs(partSmallScale.scaleLength - 0.01) < 1e-9);
  assert.notEqual(partA.sha256, partAChanged.sha256, 'a rebuilt part with a different pillar must not share bytes');
  assert.notEqual(partA.pillarVertexCount, partB.pillarVertexCount, 'the two Pillars must be different geometry');

  test('real: two parts that both contain a Pillar assemble into a stable, order independent identity', async () => {
    const interfaceFixture = stackedInterface();
    const sourceDigestBefore = { A: digestOfFile(partA.path), B: digestOfFile(partB.path) };

    async function assembleOrder(order) {
      const declarations = order.map((label) =>
        label === 'A'
          ? partDeclaration(partA, { interfacePorts: [interfaceFixture.portA] })
          : partDeclaration(partB, { interfacePorts: [interfaceFixture.portB], transform: interfaceFixture.transformB }),
      );
      const spec = assemblySpec(declarations, { connections: [interfaceFixture.connection] });
      const outputDirectory = path.join(container, `装配 ${order.join('')}`);
      const result = await assembleAndVerify({
        spec,
        outputDirectory,
        outputFileName: 'assembly.blend',
        blenderPath,
        timeoutMs: 300000,
      });
      return { result, outputDirectory, spec };
    }

    const forward = await assembleOrder(['A', 'B']);
    const backward = await assembleOrder(['B', 'A']);

    for (const run of [forward, backward]) {
      const detail =
        run.result.verification === null
          ? `${run.result.assembly.code} ${JSON.stringify(run.result.assembly.findings ?? [])}`
          : JSON.stringify(run.result.verification.findings, null, 2);
      assert.equal(run.result.statusType, 'Verified', `${run.outputDirectory}: ${detail}`);
      assert.equal(run.result.assembly.statusType, 'Assembled');
      assert.equal(run.result.verification.failedCodes.length, 0);
      assert.equal(run.result.conflicts.length, 0);
      assert.match(run.result.semanticAssemblyDigest, DIGEST_PATTERN);
    }

    // The whole point: the delivery order may not reach the manifest or the digest.
    assert.equal(forward.result.assembly.specDigest, backward.result.assembly.specDigest);
    assert.equal(forward.result.semanticAssemblyDigest, backward.result.semanticAssemblyDigest);

    // Three processes per assembly: assemble, read back, read identity.
    for (const run of [forward, backward]) {
      const commands = run.result.assembly.commands.concat(run.result.verification.commands);
      assert.deepEqual(
        commands.map((entry) => entry.roleType),
        ['Assemble', 'Readback', 'Identity'],
      );
      for (const command of commands) {
        assert.equal(command.shell, false);
        assert.deepEqual(command.argv.slice(0, 5), ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3']);
        assert.equal(command.argv.filter((entry) => entry === '--disable-autoexec').length, 1);
      }
      const readbackCommand = run.result.verification.commands.find((entry) => entry.roleType === 'Readback');
      assert.equal(readbackCommand.argv[readbackCommand.argv.indexOf('--python') - 1], run.result.assembly.targetPath);

      // Byte identity: the two independent processes hashed the saved project.
      const verification = run.result.verification;
      assert.equal(verification.assembly.sha256, verification.assembly.readbackSha256);
      assert.equal(verification.assembly.sha256, verification.assembly.identitySha256);
      assert.equal(verification.assembly.sha256, run.result.assembly.targetSha256);
      assert.equal(verification.assembly.sha256Verified, true);
      assert.equal(verification.readback.fileFormat, 'Blend');
      assert.equal(verification.readback.unit.unitSystem, 'METRIC');
      assert.match(verification.readback.blenderVersion, /^4\.\d+\.\d+/);

      // The two Pillars are told apart by stable identity, and each one kept its geometry.
      const pillars = verification.correspondenceTable.filter((row) => row.sourceObjectName === 'Pillar');
      assert.equal(pillars.length, 2);
      assert.deepEqual(pillars.map((row) => row.partId), ['A', 'B']);
      assert.deepEqual(pillars.map((row) => row.stableId), [stableIdOf('A', 'Pillar'), stableIdOf('B', 'Pillar')]);
      assert.equal(new Set(pillars.map((row) => row.displayName)).size, 2, 'both Pillars must exist as distinct objects');
      const observedByName = new Map(verification.readback.objects.map((entry) => [entry.name, entry]));
      const pillarA = observedByName.get(pillars[0].displayName);
      const pillarB = observedByName.get(pillars[1].displayName);
      assert.equal(pillarA.mesh.vertexCount, partA.pillarVertexCount);
      assert.equal(pillarB.mesh.vertexCount, partB.pillarVertexCount);
      assert.ok(pillarA.collectionPaths.some((entry) => entry.endsWith('Assembly/A')), JSON.stringify(pillarA.collectionPaths));
      assert.ok(pillarB.collectionPaths.some((entry) => entry.endsWith('Assembly/B')), JSON.stringify(pillarB.collectionPaths));
      // The correspondence table is complete: nothing was smuggled into a part collection.
      assert.deepEqual(verification.missingReport.unboundObjects, []);
      assert.deepEqual(verification.missingReport.missingRequiredObjects, []);
      assert.deepEqual(verification.missingReport.duplicateNameGroups, [{ sourceObjectName: 'Pillar', partIds: ['A', 'B'] }]);

      // The declared interface was satisfied by the observed anchors, not assumed.
      assert.equal(verification.resolvedConnections.length, 1);
      const resolved = verification.resolvedConnections[0];
      assert.ok(resolved.positionDelta < 1e-4, `position delta ${resolved.positionDelta}`);
      assert.ok(Math.abs(resolved.directionDot - 1) < 1e-4, `direction dot ${resolved.directionDot}`);

      // The project records which manifest produced it.
      assert.equal(verification.readback.nativeManifestStatusType, 'Present');
      assert.equal(verification.readback.nativeManifest.assemblyId, 'assembly-real-probe');
      assert.equal(verification.readback.nativeManifest.specDigest, run.result.assembly.specDigest);

      // The declared transform really is the container transform Blender wrote.
      const predicted = portWorldPose(interfaceFixture.transformB, interfaceFixture.portB);
      const portRow = verification.identity.objects.find((entry) => entry.portId === 'base');
      assert.ok(portRow !== undefined);
      const observed = observedByName.get(portRow.name).worldMatrix;
      for (const axis of [0, 1, 2]) {
        assert.ok(
          Math.abs(observed[axis][3] - predicted.position[axis]) < 1e-5,
          `port axis ${axis}: ${observed[axis][3]} vs ${predicted.position[axis]}`,
        );
        assert.ok(
          Math.abs(observed[axis][2] - predicted.direction[axis]) < 1e-5,
          `port direction ${axis}: ${observed[axis][2]} vs ${predicted.direction[axis]}`,
        );
      }
    }

    // The source part projects are read only inputs: their bytes did not move.
    assert.equal(digestOfFile(partA.path), sourceDigestBefore.A);
    assert.equal(digestOfFile(partB.path), sourceDigestBefore.B);
    for (const run of [forward, backward]) {
      for (const sourcePart of run.result.verification.sourceParts) {
        assert.equal(sourcePart.unchanged, true, `${sourcePart.partId} changed`);
      }
    }
  });

  test('real: preserve nested transforms and inverses, then independently refuse corrupted graphs', async () => {
    const transform = { location: [4.5, -3.5, 0.9], rotationEuler: [0.1, 0.36, -0.45], scale: [1.5, 0.8, 1.1] };
    const sources = new Map();
    const parts = [];
    for (const label of ['East', 'West']) {
      const sample = await createSceneFixture({
        scriptPath: path.join(import.meta.dirname, 'fixtures/hierarchy.py'),
        outputDirectory: path.join(container, label), data: { label },
        expectedObjects: ['Frame', 'Joint', 'Payload'], blenderPath,
      });
      sources.set(label, sample);
      // Leave Payload out of requiredObjects to test full source coverage.
      parts.push(partDeclaration({
        label, path: sample.targetPath, sha256: sample.targetSha256, objects: ['Frame'],
      }, { transform }));
    }
    const spec = assemblySpec(parts);
    const outputDirectory = path.join(container, '父子层级');
    const result = await assembleAndVerify({ spec, outputDirectory, blenderPath });
    assert.equal(result.statusType, 'Verified', JSON.stringify(result.verification?.findings));
    assert.deepEqual(result.assembly.summary.warnings, []);
    assert.equal(result.correspondenceTable.length, 6);
    const identity = result.verification.identity;
    const linear = partLinearMatrix(transform);
    for (const { partId, sourceObjectName, displayName } of result.correspondenceTable) {
      const row = identity.objects.find((obj) => obj.name === displayName);
      const parent = identity.objects.find((obj) => obj.name === row.parentName);
      assert.equal(parent.partId, partId);
      if (sourceObjectName === 'Frame') assert.equal(parent.partContainer, true);
      else assert.equal(parent.sourceObjectName, sourceObjectName === 'Joint' ? 'Frame' : 'Joint');
      const source = sources.get(partId).readback.objects.find((obj) => obj.name === sourceObjectName);
      const saved = result.verification.readback.objects.find((obj) => obj.name === displayName);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 4; c++) {
          const offset = c === 3 ? transform.location[r] : 0;
          const expected = linear[r].reduce((sum, value, i) => sum + value * source.worldMatrix[i][c], offset);
          assert.ok(Math.abs(expected - saved.worldMatrix[r][c]) < 1e-6);
        }
      }
    }
    const command = buildBlenderCommand({
      roleType: 'Build', blenderPath, scriptPath: path.join(import.meta.dirname, 'fixtures/disrupt.py'),
      arguments: [result.assembly.targetPath],
    });
    const run = await createNodeProcessRunner()({ ...command, cwd: outputDirectory, timeoutMs: 300000 });
    assert.equal(run.exitCode, 0, run.stderr + run.stdout);
    for (const [fault, code] of [
      ['detach', 'SourceParentMismatch'],
      ['cross', 'SourceParentMismatch'],
      ['drift', 'SourceTransformMismatch'],
      ['inverse', 'SourceParentInverseMismatch'],
      ['omit', 'MissingSourceObject'],
    ]) {
      const assemblyPath = path.join(outputDirectory, fault + '.blend');
      const verification = await verifyAssembly({ spec, assemblyPath, blenderPath });
      assert.equal(verification.statusType, 'Failed', fault);
      assert.equal(verification.assembly.sha256Verified, true);
      assert.ok(verification.findings.some((f) => f.code === code && f.subject === 'East::Payload'),
        fault + ': ' + JSON.stringify(verification.findings));
      if (fault === 'cross' || fault === 'inverse') assert.deepEqual(verification.failedCodes, [code]);
    }
    for (const sample of sources.values()) assert.equal(digestOfFile(sample.targetPath), sample.targetSha256);

    const unauthorized = structuredClone(spec);
    unauthorized.authorization.allowedPartIds = ['West'];
    const blocked = await verifyAssembly({ spec: unauthorized, assemblyPath: result.assembly.targetPath, blenderPath });
    assert.equal(blocked.code, 'PartNotAuthorized');
    assert.deepEqual(blocked.commands, []);
  });

  test('real: a protected part keeps its bytes and is recorded as protected', async () => {
    const baselineRevision = digestOfBytes(Buffer.from('the revision that was signed off', 'utf8'));
    const spec = assemblySpec(
      [partDeclaration(partA), partDeclaration(partB)],
      {
        authorization: { grantId: 'grant-real-probe', allowedPartIds: ['A', 'B'], protectedPartIds: ['A'], allowOverwriteProtected: false },
        protectedParts: [{ partId: 'A', baselineRevisionDigest: baselineRevision, baselineSha256: partA.sha256 }],
      },
    );
    const result = await assembleAndVerify({
      spec,
      outputDirectory: path.join(container, '保护区 装配'),
      blenderPath,
      timeoutMs: 300000,
    });
    assert.equal(result.statusType, 'Verified', JSON.stringify(result.verification?.findings ?? result.assembly.findings, null, 2));
    const protectedSource = result.verification.sourceParts.find((entry) => entry.partId === 'A');
    assert.equal(protectedSource.unchanged, true);
    assert.equal(protectedSource.sha256, partA.sha256);
    const recorded = result.verification.readback.nativeManifest.partDigests.find((entry) => entry.partId === 'A');
    assert.equal(recorded.sha256, partA.sha256);
  });

  test('real: a part that exits zero while a required component is missing is caught by the readback', async () => {
    const declarations = [
      partDeclaration(partA, { requiredObjects: [...partA.objects, 'Beam'] }),
      partDeclaration(partB),
    ];
    const spec = assemblySpec(declarations);
    const outputDirectory = path.join(container, '缺件 装配');
    const result = await assembleAndVerify({ spec, outputDirectory, blenderPath, timeoutMs: 300000 });

    // The assembling process really did succeed: this is the failure mode the independent
    // readback exists for.
    assert.equal(result.assembly.statusType, 'Assembled');
    assert.equal(result.assembly.processResults[0].exitCode, 0);
    assert.equal(result.assembly.summary.statusType, 'Assembled');
    assert.equal(result.verification.readback.statusType, 'Read');
    assert.equal(result.verification.identity.statusType, 'Read');

    assert.equal(result.statusType, 'Failed');
    assert.equal(result.code, 'MissingRequiredComponent');
    assert.deepEqual(result.missingReport.missingRequiredObjects, [
      { partId: 'A', sourceObjectName: 'Beam', stableId: 'A::Beam' },
    ]);
    assert.ok(result.verification.failedCodes.includes('MissingRequiredComponent'));
    assert.ok(result.verification.findings.some((entry) => entry.subject === 'A::Beam'));
  });

  test('real: a replaced part project is refused before a process starts, and the file is left alone', async () => {
    const replaced = path.join(container, '被替换 部件', 'partB.blend');
    mkdirSync(path.dirname(replaced), { recursive: true });
    copyFileSync(partB.path, replaced);
    const replacedSha256 = digestOfFile(replaced);
    const spec = assemblySpec([partDeclaration(partA), partDeclaration(partB, { blendPath: replaced })]);
    // The project on disk is replaced after the manifest recorded its digest.
    writeFileSync(replaced, Buffer.from('this is no longer the declared part project\n', 'utf8'));
    const tamperedSha256 = digestOfFile(replaced);
    const outputDirectory = path.join(container, '被替换 装配');
    const result = await assembleScene({ spec, outputDirectory, blenderPath, timeoutMs: 300000 });

    assert.equal(result.statusType, 'Failed');
    assert.equal(result.code, 'PartDigestMismatch');
    assert.equal(result.blockingGateType, 'PartDigest');
    assert.equal(result.commands.length, 0, 'a refused assembly starts no process');
    assert.equal(result.processResults.length, 0);
    assert.ok(result.findings.some((entry) => entry.subject === 'B' && entry.detailType === 'DeclaredDigestDiffers'));
    assert.equal(existsSync(outputDirectory), false, 'a refused assembly creates no output directory');
    assert.equal(digestOfFile(replaced), tamperedSha256, 'the replaced file was not touched');
    assert.notEqual(digestOfFile(partA.path), replacedSha256);
  });

  test('real: a half written part, and a lock next to it, are refused as unsealed', async () => {
    const working = path.join(container, '写入中 部件', 'partW.blend');
    mkdirSync(path.dirname(working), { recursive: true });
    copyFileSync(partB.path, working);
    const workingSha256 = digestOfFile(working);
    const outputDirectory = path.join(container, '写入中 装配');

    // 1. The producer status is still `Draft`.
    const draftSpec = assemblySpec([partDeclaration(partB, { blendPath: working, producerStatusType: 'Draft' })]);
    const draftResult = await assembleScene({ spec: draftSpec, outputDirectory, blenderPath, timeoutMs: 300000 });
    assert.equal(draftResult.code, 'UnsealedOrInProgressPart');
    assert.equal(draftResult.blockingGateType, 'Sealing');
    assert.ok(draftResult.findings.some((entry) => entry.detailType === 'ProducerStatusNotSealed'));
    assert.equal(draftResult.commands.length, 0);

    // 2. Sealed, but the file carries no seal digest.
    const unsealedSpec = assemblySpec([partDeclaration(partB, { blendPath: working, sealDigest: null })]);
    const unsealedResult = await assembleScene({ spec: unsealedSpec, outputDirectory, blenderPath, timeoutMs: 300000 });
    assert.equal(unsealedResult.code, 'UnsealedOrInProgressPart');
    assert.ok(unsealedResult.findings.some((entry) => entry.detailType === 'SealDigestMissing'));

    // 3. Sealed and digested, but Blender's save temporary is still standing next to it.
    writeFileSync(`${working}@`, Buffer.from('a save that has not been renamed yet', 'utf8'));
    const markedSpec = assemblySpec([partDeclaration(partB, { blendPath: working, expectedSha256: workingSha256, sealDigest: workingSha256 })]);
    const markedResult = await assembleScene({ spec: markedSpec, outputDirectory, blenderPath, timeoutMs: 300000 });
    assert.equal(markedResult.code, 'UnsealedOrInProgressPart');
    assert.ok(markedResult.findings.some((entry) => entry.detailType === 'WriteInProgressMarker'));
    assert.equal(markedResult.commands.length, 0);
    rmSync(`${working}@`, { force: true });
    assert.equal(existsSync(outputDirectory), false);
  });

  test('real: a part authored in another unit system or scale is refused, not silently scaled', async () => {
    const imperialSpec = assemblySpec([partDeclaration(partImperial, { expectedUnitSystem: 'METRIC' })]);
    const imperialDirectory = path.join(container, '单位 装配');
    const imperialResult = await assembleScene({
      spec: imperialSpec,
      outputDirectory: imperialDirectory,
      blenderPath,
      timeoutMs: 300000,
    });
    assert.equal(imperialResult.statusType, 'Failed');
    assert.equal(imperialResult.code, 'UnitMismatch');
    assert.equal(imperialResult.commands.length, 1);
    assert.notEqual(imperialResult.processResults[0].exitCode, 0, 'the assembling process must exit non zero');
    assert.equal(imperialResult.summary.errorType, 'UnitMismatch');
    assert.equal(imperialResult.summary.stage, 'Units');
    assert.match(imperialResult.summary.diagnostics[0].message, /IMPERIAL/);
    assert.equal(existsSync(path.join(imperialDirectory, 'assembly.blend')), false, 'a refused assembly leaves no project');
    assert.equal(digestOfFile(partImperial.path), partImperial.sha256, 'the source part was not rewritten');

    // The same gate for a part whose scale length is not the declared one.
    const scaleSpec = assemblySpec([partDeclaration(partSmallScale, { expectedScaleLength: 1.0 })]);
    const scaleDirectory = path.join(container, '比例 装配');
    const scaleResult = await assembleScene({
      spec: scaleSpec,
      outputDirectory: scaleDirectory,
      blenderPath,
      timeoutMs: 300000,
    });
    assert.equal(scaleResult.code, 'UnitMismatch');
    assert.notEqual(scaleResult.processResults[0].exitCode, 0);
    assert.equal(scaleResult.summary.stage, 'Units');
    assert.match(scaleResult.summary.diagnostics[0].message, /scale length|scale/);
    assert.equal(existsSync(path.join(scaleDirectory, 'assembly.blend')), false);
  });

  test('real: a protected part may not be delivered over its baseline', async () => {
    const baselineRevision = digestOfBytes(Buffer.from('the protected revision', 'utf8'));
    const spec = assemblySpec(
      [partDeclaration(partAChanged, { partId: 'A' }), partDeclaration(partB)],
      {
        authorization: { grantId: 'grant-real-probe', allowedPartIds: ['A', 'B'], protectedPartIds: ['A'], allowOverwriteProtected: false },
        protectedParts: [{ partId: 'A', baselineRevisionDigest: baselineRevision, baselineSha256: partA.sha256 }],
      },
    );
    const outputDirectory = path.join(container, '重写 装配');
    const result = await assembleScene({ spec, outputDirectory, blenderPath, timeoutMs: 300000 });
    assert.equal(result.statusType, 'Failed');
    assert.equal(result.code, 'UnauthorizedProtectedRewrite');
    assert.equal(result.blockingGateType, 'Authorization');
    assert.ok(result.failedCodes.includes('UnauthorizedProtectedRewrite'));
    assert.ok(result.findings.some((entry) => entry.subject === 'A' && entry.detailType === 'ProtectedBytesChanged'));
    assert.ok(result.findings.some((entry) => entry.subject === 'A' && entry.detailType === 'ProtectedDigestDeviation'));
    assert.equal(result.commands.length, 0);
    assert.equal(existsSync(outputDirectory), false);
    assert.equal(digestOfFile(partAChanged.path), partAChanged.sha256, 'the new revision on disk is left alone too');
  });

  test('real: an unsatisfiable interface is reported and no part is moved', async () => {
    const stateBefore = {
      a: digestOfFile(partA.path),
      b: digestOfFile(partB.path),
    };
    // A's top port is four metres up; B is shipped 0.4 m away from it.
    const driftingTransform = { location: [0.4, 0, 4], rotationEuler: [0, 0, 0], scale: [1, 1, 1] };
    const driftSpec = assemblySpec(
      [
        partDeclaration(partA, { interfacePorts: [stackedInterface().portA] }),
        partDeclaration(partB, { interfacePorts: [stackedInterface().portB], transform: driftingTransform }),
      ],
      { connections: [stackedInterface().connection] },
    );
    const driftSnapshot = JSON.parse(JSON.stringify(driftSpec));
    const driftDirectory = path.join(container, '接口 位置');
    const driftResult = await assembleScene({ spec: driftSpec, outputDirectory: driftDirectory, blenderPath, timeoutMs: 300000 });
    assert.equal(driftResult.statusType, 'Failed');
    assert.equal(driftResult.code, 'InterfaceConflict');
    assert.equal(driftResult.blockingGateType, 'UnitAndInterface');
    assert.equal(driftResult.conflicts.length, 1);
    assert.equal(driftResult.conflicts[0].conflictType, 'PositionMismatch');
    assert.ok(driftResult.conflicts[0].measured.positionDelta > 0.39);
    assert.deepEqual(driftSpec, driftSnapshot, 'the manifest must not be nudged to make the interface fit');
    assert.equal(driftResult.commands.length, 0);
    assert.equal(existsSync(driftDirectory), false);

    // The same two parts, with the second port facing the other way.
    const oppositeSpec = assemblySpec(
      [
        partDeclaration(partA, { interfacePorts: [stackedInterface().portA] }),
        partDeclaration(partB, {
          interfacePorts: [{ portId: 'base', position: [0, 0, 0], direction: [0, 0, -1] }],
          transform: stackedInterface().transformB,
        }),
      ],
      { connections: [stackedInterface().connection] },
    );
    const oppositeResult = await assembleScene({
      spec: oppositeSpec,
      outputDirectory: path.join(container, '接口 朝向'),
      blenderPath,
      timeoutMs: 300000,
    });
    assert.equal(oppositeResult.code, 'InterfaceConflict');
    assert.equal(oppositeResult.conflicts[0].conflictType, 'DirectionMismatch');
    assert.ok(Math.abs(oppositeResult.conflicts[0].measured.directionAngle - Math.PI) < 1e-6);
    assert.equal(oppositeResult.commands.length, 0);

    assert.equal(digestOfFile(partA.path), stateBefore.a);
    assert.equal(digestOfFile(partB.path), stateBefore.b);
  });

  test('real: two parts may only share an object name when every one of them allows it', async () => {
    const spec = assemblySpec([partDeclaration(partA, { allowDuplicateNames: false }), partDeclaration(partB)]);
    const outputDirectory = path.join(container, '同名 装配');
    const result = await assembleScene({ spec, outputDirectory, blenderPath, timeoutMs: 300000 });
    assert.equal(result.statusType, 'Failed');
    assert.equal(result.code, 'DuplicateObjectNameNotAllowed');
    assert.equal(result.commands.length, 1, 'the refusal comes from the assembling process, not the gates');
    assert.notEqual(result.processResults[0].exitCode, 0);
    assert.equal(result.summary.errorType, 'DuplicateObjectNameNotAllowed');
    assert.equal(result.summary.stage, 'Names');
    assert.match(result.summary.diagnostics[0].message, /Pillar/);
    assert.equal(existsSync(path.join(outputDirectory, 'assembly.blend')), false);
    assert.equal(digestOfFile(partA.path), partA.sha256, 'the refused inputs were not touched');
  });

  test('real: verification refuses bytes that are not the ones the assembler claimed', async () => {
    const spec = assemblySpec([partDeclaration(partA), partDeclaration(partB)]);
    const outputDirectory = path.join(container, '字节 装配');
    const assembled = await assembleScene({ spec, outputDirectory, blenderPath, timeoutMs: 300000 });
    assert.equal(assembled.statusType, 'Assembled');

    const verification = await verifyAssembly({
      spec,
      assemblyPath: assembled.targetPath,
      // A digest the saved bytes cannot have. The project itself is perfectly readable:
      // this is the byte identity claim, not a read failure.
      expectedAssemblySha256: digestOfBytes(Buffer.from('a digest from some other assembly', 'utf8')),
      assemblySummary: assembled.summary,
      blenderPath,
      timeoutMs: 300000,
    });
    assert.equal(verification.statusType, 'Failed');
    assert.equal(verification.code, 'AssemblyContentMismatch');
    assert.ok(verification.failedCodes.includes('AssemblyContentMismatch'));
    assert.ok(verification.findings.some((entry) => entry.detailType === 'AssemblerDigestDiffers'));
    assert.equal(verification.readback.statusType, 'Read', 'the project was readable; the claim about it was not');
    assert.equal(verification.identity.statusType, 'Read');
    // The semantic digest is still produced, so a caller can compare the content even
    // when the byte claim is wrong.
    assert.match(verification.semanticAssemblyDigest, DIGEST_PATTERN);
    assert.equal(verification.assembly.readbackSha256, verification.assembly.identitySha256);
  });

  test('real: a part project that is not a project is refused by the assembling process', async () => {
    const garbage = path.join(container, '垃圾 部件', 'partG.blend');
    mkdirSync(path.dirname(garbage), { recursive: true });
    writeFileSync(garbage, Buffer.from('this is not a Blender project at all\n', 'utf8'));
    const garbageSha256 = digestOfFile(garbage);
    const spec = assemblySpec([partDeclaration(partB, { blendPath: garbage, expectedSha256: garbageSha256, sealDigest: garbageSha256 })]);
    const outputDirectory = path.join(container, '垃圾 装配');
    const result = await assembleScene({ spec, outputDirectory, blenderPath, timeoutMs: 300000 });
    assert.equal(result.statusType, 'Failed');
    assert.ok(['PartUnreadable', 'UnitMismatch', 'AssembleCrashed'].includes(result.code), result.code);
    assert.notEqual(result.processResults[0].exitCode, 0);
    assert.equal(existsSync(path.join(outputDirectory, 'assembly.blend')), false);
    assert.equal(digestOfFile(garbage), garbageSha256, 'the refused input was not rewritten');
  });
} else {
  test('real: with no reachable Blender the assembly reports the missing tool honestly', async () => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.code, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.equal(detection.diagnostics[0].code, 'ToolMissing');
    assert.equal(detectAssemblyBlender({ environment: {} }).statusType, 'Missing');
    assert.equal(detectAssemblyBlender({ environment: {} }).code, 'ToolMissing');

    const container = temporaryContainer('no-tool');
    try {
      const partFile = path.join(container, '部件', 'partA.blend');
      mkdirSync(path.dirname(partFile), { recursive: true });
      writeFileSync(partFile, Buffer.from('placeholder part bytes\n', 'utf8'));
      const sha256 = digestOfFile(partFile);
      const spec = assemblySpec([
        partDeclaration({
          label: 'A',
          path: partFile,
          sha256,
          bytes: 0,
          objects: ['Pillar'],
          pillarVertexCount: 0,
          unitSystem: 'METRIC',
          scaleLength: 1,
          materials: [],
        }),
      ]);
      const outputDirectory = path.join(container, '装配');
      const assembly = await assembleScene({ spec, outputDirectory, environment: {} });
      assert.equal(assembly.statusType, 'Unavailable');
      assert.equal(assembly.code, 'ToolMissing');
      assert.equal(assembly.commands.length, 0, 'no command may be assembled for a tool that does not exist');
      assert.equal(existsSync(outputDirectory), false, 'no isolated output may be created without a tool');

      const assemblyFile = path.join(container, '缺 工程.blend');
      writeFileSync(assemblyFile, Buffer.from('no project here\n', 'utf8'));
      const verification = await verifyAssembly({ spec, assemblyPath: assemblyFile, environment: {} });
      assert.equal(verification.statusType, 'Unavailable');
      assert.equal(verification.code, 'ToolMissing');
      assert.equal(verification.commands.length, 0);
      assert.equal(verification.readback, null);
      assert.equal(verification.identity, null);
      assert.equal(verification.semanticAssemblyDigest, null);
    } finally {
      removeContainer(container);
    }
  });
}
