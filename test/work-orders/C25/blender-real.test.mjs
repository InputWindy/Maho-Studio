// Work order C25 - the half that requires a real Blender.
//
// The executable is discovered from the environment at run time:
//
//   MAHO_BLENDER_BIN          an absolute Blender executable
//   MAHO_BLENDER_DIR          an installation directory
//   MAHO_PROBE_EXTRA_PATHS    the discovery layer's extra search path
//   PATH                      the platform search path
//
// When no Blender is reachable, this file still runs one honest case: discovery must
// answer `ToolMissing`, the build must answer `Unavailable`, no command may be
// assembled and no project may be created. That fallback is an assertion, not a skip,
// because a suite that silently stops asserting is worse than one that fails.
//
// Every real case builds into a directory whose path contains a space and a Chinese
// segment, and every assertion is made against the *independent readback process*: the
// builder's own summary is only compared against, never believed.
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  FRAME_MODE_TYPES,
  detectBlenderBinary,
  executeCurveSweep,
  planCurveSweep,
  readbackCurveSweep,
} from '../../../plugins/blender/sweep/index.mjs';

const RECTANGLE = Object.freeze({
  points: [[-0.5, -0.2], [0.5, -0.2], [0.5, 0.2], [-0.5, 0.2]],
  origin: [0, 0],
  closed: true,
});

const OPEN_STRIP = Object.freeze({
  points: [[-0.4, -0.05], [-0.2, 0.0], [0.0, 0.05], [0.2, 0.0], [0.4, -0.05]],
  origin: [0, 0],
  closed: false,
});

function temporaryContainer(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c25 real ${label} `));
}

function removeContainer(container) {
  if (typeof container !== 'string' || !container.startsWith(os.tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(container, { recursive: true, force: true });
}

function planOf(overrides = {}) {
  return {
    curveId: 'railing-ramp',
    unitSystem: 'METRIC',
    scaleLength: 1,
    path: { pathType: 'CatmullRom', points: [[0, 0, 0], [4, 0, 1.5], [8, 1, 3], [12, 2, 3.5]], closed: false },
    profile: { ...RECTANGLE, points: RECTANGLE.points.map((point) => [...point]) },
    frameModeType: 'ParallelTransport',
    chordTolerance: 1e-3,
    angleToleranceRad: 0.1,
    repeatPlacements: { spacing: 1.5, startOffset: 0.25, memberSize: [0.08, 0.08, 0.6] },
    ...overrides,
  };
}

/**
 * The same ramp with a start interface that describes the opening the sweep really has.
 *
 * The interface is a *physical* opening, not a profile coordinate pair: its normal is
 * the direction the sweep travels through it, and its width and height are the
 * horizontal and vertical extents the cross-section occupies. On this ramp the
 * transported normal is horizontal and the binormal is nearly the world up, so the
 * opening is 1.0 high and 0.4 wide.
 */
function planWithInterface(overrides = {}) {
  const base = planOf(overrides);
  const probe = planCurveSweep(base);
  assert.equal(probe.statusType, 'Planned', JSON.stringify(probe.diagnostics));
  return {
    ...base,
    startInterface: {
      point: probe.samples[0].position,
      normal: probe.samples[0].tangent,
      width: 0.4,
      height: 1.0,
      positionTolerance: 1e-3,
      normalAngleToleranceRad: 1e-3,
      widthTolerance: 1e-3,
      heightTolerance: 1e-3,
    },
  };
}

const detection = detectBlenderBinary();

if (detection.statusType === 'Found') {
  const blenderPath = detection.binaryPath;

  test('real: a ramp sweep is built and an independent process reads back length, frames, seam and members', async () => {
    const container = temporaryContainer('ramp');
    try {
      const plan = planWithInterface();
      const outputDirectory = path.join(container, '工程 输出', '第一 轮');
      const result = await executeCurveSweep({ plan, outputDirectory, blenderPath, timeoutMs: 300000 });

      assert.equal(
        result.statusType,
        'Produced',
        JSON.stringify(result.lossReport?.entries ?? result.diagnostics, null, 2),
      );
      assert.equal(result.verification.statusType, 'Verified');
      assert.deepEqual(result.lossReport.entries, []);
      assert.equal(result.plan.statusType, 'Planned');

      // Two independent processes, in this order, each with the three isolation flags.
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
      // The readback opened the saved project, not a scene it built itself.
      const readbackCommand = result.commands[1];
      assert.equal(readbackCommand.argv[readbackCommand.argv.indexOf('--python') - 1], result.targetPath);

      // Byte identity: the independent process hashed the file the build saved.
      const readback = result.readback;
      assert.equal(readback.statusType, 'Read');
      assert.equal(readback.fileSha256, result.targetSha256);
      assert.equal(readback.fileBytes, result.targetBytes);
      assert.equal(readback.fileFormat, 'Blend');
      assert.match(readback.blenderVersion, /^4\.[0-9]+\.[0-9]+/);
      assert.equal(path.resolve(readback.filePath).toLowerCase(), path.resolve(result.targetPath).toLowerCase());
      assert.ok(existsSync(result.targetPath));
      assert.ok(statSync(result.targetPath).size > 1000);
      assert.equal(readback.autoExecutionDisabled, true);

      // Units and provenance survived.
      assert.equal(readback.unit.unitSystem, 'METRIC');
      assert.equal(readback.unit.scaleLength, 1);
      assert.equal(readback.planDigest, result.planDigest);
      assert.equal(readback.sweep.curveId, plan.curveId);
      assert.equal(readback.nativeManifestStatusType, 'Present');
      assert.equal(readback.nativeManifest.planDigest, result.planDigest);
      assert.equal(readback.nativeManifest.buildId, result.buildSummary.buildId);

      // Topology: the declared ring grid is what the file carries.
      assert.equal(readback.sweep.ringCount, result.plan.totals.sampleCount);
      assert.equal(readback.sweep.ringVertexCount, 4);
      assert.equal(readback.sweep.vertexOrderType, 'RingMajor');
      assert.equal(readback.sweep.vertexCount, readback.sweep.ringCount * readback.sweep.ringVertexCount);
      assert.equal(result.buildSummary.counts.loftVertexCount, readback.sweep.vertexCount);
      assert.ok(readback.sweep.polygonCount > 100, `only ${readback.sweep.polygonCount} polygons`);

      // Length: the mesh measured through the recovered ring centres is the declared
      // polyline length, not "approximately" it. The budget is the single precision
      // floor of Blender's mesh storage, not a modelling tolerance.
      assert.ok(
        Math.abs(readback.sweep.measuredArcLength - result.plan.totals.pathLength) < 1e-5,
        `measured ${readback.sweep.measuredArcLength} against ${result.plan.totals.pathLength}`,
      );
      assert.ok(result.verification.arcLengthError < 1e-5);

      // Frames: the recovered basis of every ring is the declared one.
      assert.ok(readback.sweep.maxFrameAngleError < 1e-5, `frame angle ${readback.sweep.maxFrameAngleError}`);
      assert.ok(readback.sweep.maxRingCenterOffset < 1e-6, `centre offset ${readback.sweep.maxRingCenterOffset}`);
      // Profile rigidity and chordal budget.
      assert.ok(readback.sweep.maxProfileDeviation < 1e-6, `profile deviation ${readback.sweep.maxProfileDeviation}`);
      assert.ok(
        readback.sweep.maxChordDeviation <= result.plan.tolerance.chordTolerance * (1 + 1e-6),
        `chord deviation ${readback.sweep.maxChordDeviation}`,
      );

      // The interfaces are measured on the real first and last ring.
      assert.equal(readback.seam.statusType, 'Continuous');
      assert.equal(readback.seam.startInterface.statusType, 'Continuous');
      assert.ok(readback.seam.startInterface.planeDistance < 1e-3);
      assert.ok(Math.abs(readback.seam.startInterface.measuredHeight - 1.0) < 1e-6);
      assert.ok(Math.abs(readback.seam.startInterface.measuredWidth - 0.4) < 1e-6);
      assert.equal(readback.seam.endInterface, null);

      // The repeated members: identity, arc length, transform and one shared mesh.
      assert.equal(readback.placements.length, result.plan.placements.length);
      assert.equal(readback.placementSummary.uniqueIdCount, result.plan.placements.length);
      assert.equal(readback.placementSummary.sharedMeshUsers, result.plan.placements.length);
      assert.equal(readback.placementSummary.missingIdentityCount, 0);
      assert.deepEqual(readback.placements.map((entry) => entry.placementId).sort(), result.plan.placements.map((entry) => entry.placementId).sort());
      for (const [index, placement] of readback.placements.entries()) {
        const declared = result.plan.placements[index];
        assert.equal(placement.placementId, declared.placementId);
        assert.ok(Math.abs(placement.arcLength - declared.arcLength) < 1e-5, `member ${index} arc length`);
        assert.ok(
          Math.hypot(
            placement.location[0] - declared.position[0],
            placement.location[1] - declared.position[1],
            placement.location[2] - declared.position[2],
          ) < 1e-5,
          `member ${index} position`,
        );
        assert.ok(Math.abs(placement.memberDimensions[0] - 0.08) < 1e-6);
        assert.ok(Math.abs(placement.memberDimensions[2] - 0.6) < 1e-6);
      }
      // Every member is a real object in the file, and they share one mesh block.
      assert.equal(readback.objects.filter((entry) => entry.name.startsWith('SweepMember_')).length, result.plan.placements.length);
      assert.equal(readback.meshDataBlocks.filter((entry) => entry.name.startsWith('SweepMember_')).length, 1);

      // The author's control curve is still there, with the exact control points.
      assert.equal(readback.controlCurve.cyclic, false);
      assert.equal(readback.controlCurve.pointCount, plan.path.points.length);
      for (const [index, point] of plan.path.points.entries()) {
        const restored = readback.controlCurve.points[index];
        assert.ok(Math.hypot(restored[0] - point[0], restored[1] - point[1], restored[2] - point[2]) < 1e-5, `control point ${index}`);
      }

      // And the plan in the result is the plan that was built.
      assert.equal(result.plan.planDigest, result.readback.planDigest);
      assert.ok(result.verification.passedCount >= 15, `only ${result.verification.passedCount} passed checks`);
      assert.equal(result.verification.failedCount, 0);
    } finally {
      removeContainer(container);
    }
  });

  test('real: a closed ring with an open profile is built, measured and closes at the seam', async () => {
    const container = temporaryContainer('ring');
    try {
      const knots = [];
      for (let index = 0; index < 8; index += 1) {
        const angle = (index / 8) * Math.PI * 2;
        knots.push([Math.cos(angle) * 3, Math.sin(angle) * 3, 0]);
      }
      const plan = {
        curveId: 'ring-loop',
        path: { pathType: 'CatmullRom', points: knots, closed: true },
        profile: { ...OPEN_STRIP, points: OPEN_STRIP.points.map((point) => [...point]) },
        frameModeType: 'ParallelTransport',
        chordTolerance: 1e-3,
        angleToleranceRad: 0.08,
        repeatPlacements: { spacing: 0.9, memberSize: [0.05, 0.05, 0.3] },
      };
      const result = await executeCurveSweep({ plan, outputDirectory: path.join(container, '环形 输出'), blenderPath, timeoutMs: 300000 });
      assert.equal(result.statusType, 'Produced', JSON.stringify(result.lossReport?.entries ?? result.diagnostics, null, 2));
      assert.equal(result.verification.statusType, 'Verified');

      const readback = result.readback;
      assert.equal(readback.sweep.closed, true);
      assert.equal(readback.sweep.ringVertexCount, 5);
      assert.equal(result.plan.totals.profileEdgeCount, 4);
      assert.equal(readback.seam.statusType, 'Continuous');
      // The closing band is the chord the plan declared, and it leaves the first ring at
      // the declared angle: the seam is continuous on the built mesh.
      assert.ok(Math.abs(readback.seam.closingChordLength - result.plan.seamReport.closingChordLength) < 1e-6);
      assert.ok(Math.abs(readback.seam.closingChordAngleRad - result.plan.seamReport.closingChordAngleRad) < 1e-5);
      assert.ok(result.plan.seamReport.closingChordAngleRad > 0);
      assert.ok(
        Math.abs(readback.sweep.measuredArcLength - result.plan.totals.pathLength) < 1e-5,
        `measured ${readback.sweep.measuredArcLength} against ${result.plan.totals.pathLength}`,
      );
      // The open profile keeps its border: an open strip is not turned into a tube.
      assert.ok(readback.sweep.polygonCount > 50);
      assert.equal(readback.placements.length, result.plan.placements.length);

      // The readback can also be asked for on its own, in a third process, against the
      // same bytes: it must reach the same measurement without the build in the loop.
      const again = await readbackCurveSweep({
        blendPath: result.targetPath,
        requestPath: result.requestPath,
        readbackPath: path.join(container, '再次 回读.json'),
        blenderPath,
        timeoutMs: 300000,
      });
      assert.equal(again.statusType, 'Readable', JSON.stringify(again.diagnostics));
      assert.equal(again.readback.fileSha256, result.targetSha256);
      assert.equal(again.readback.sweep.ringCount, readback.sweep.ringCount);
      assert.ok(Math.abs(again.readback.sweep.measuredArcLength - readback.sweep.measuredArcLength) < 1e-9);
      assert.equal(again.command.roleType, 'Readback');
      assert.deepEqual(again.command.argv.slice(0, 5), ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3']);
      assert.equal(again.processResult.exitCode, 0);
    } finally {
      removeContainer(container);
    }
  });

  test('real: a ZUpConstrained deck with no repeated member is built and verified', async () => {
    const container = temporaryContainer('deck');
    try {
      // A deck surface: horizontal cross-section (ZUpConstrained), an open profile (a
      // strip, so no end caps), and no repeated member at all. This is the branch where
      // the project must carry zero member objects and still verify.
      const plan = {
        curveId: 'deck-surface',
        unitSystem: 'METRIC',
        scaleLength: 1,
        path: { pathType: 'CatmullRom', points: [[0, 0, 0], [5, 0, 0.6], [10, 1.5, 1.2], [15, 1.5, 1.8]], closed: false },
        profile: { points: [[-1, 0], [-0.5, 0.05], [0, 0.1], [0.5, 0.05], [1, 0]], origin: [0, 0.1], closed: false },
        frameModeType: 'ZUpConstrained',
        chordTolerance: 1e-3,
        angleToleranceRad: 0.1,
      };
      const result = await executeCurveSweep({ plan, outputDirectory: path.join(container, '桥面 输出'), blenderPath, timeoutMs: 300000 });
      assert.equal(result.statusType, 'Produced', JSON.stringify(result.lossReport?.entries ?? result.diagnostics, null, 2));
      assert.equal(result.verification.statusType, 'Verified');
      assert.equal(result.plan.placements.length, 0);
      assert.equal(result.readback.placements.length, 0);
      assert.equal(result.readback.placementSummary.sharedMeshUsers, 0);
      assert.equal(result.readback.placementSummary.sharedMeshName, null);

      // Every cross-section is horizontal: the recovered normal has no vertical part.
      assert.ok(result.plan.samples.every((sample) => Math.abs(sample.normal[2]) < 1e-9), 'the deck cross-section must be horizontal');
      const readback = result.readback;
      assert.equal(readback.sweep.ringVertexCount, 5);
      assert.equal(readback.sweep.vertexCount, readback.sweep.ringCount * 5);
      // An open profile sweeps a strip: 4 quads per band and no end caps.
      assert.equal(readback.sweep.polygonCount, (readback.sweep.ringCount - 1) * 4);
      assert.ok(readback.sweep.maxFrameAngleError < 1e-5, `frame angle ${readback.sweep.maxFrameAngleError}`);
      assert.ok(Math.abs(readback.sweep.measuredArcLength - result.plan.totals.pathLength) < 1e-5);
      // No member mesh is created at all, so the file carries one mesh data block.
      assert.equal(readback.meshDataBlocks.length, 1);
    } finally {
      removeContainer(container);
    }
  });

  test('real: a refused plan never starts a Blender process and leaves no project behind', async () => {
    const container = temporaryContainer('refused');
    try {
      const outputDirectory = path.join(container, '拒绝 输出');
      const result = await executeCurveSweep({
        plan: planOf({
          curveId: 'degenerate',
          path: { pathType: 'CatmullRom', points: [[0, 0, 0], [1, 0, 0], [1, 0, 0], [2, 0, 0]], closed: false },
        }),
        outputDirectory,
        blenderPath,
        timeoutMs: 120000,
      });
      assert.equal(result.statusType, 'Failed');
      assert.equal(result.code, 'ZeroLengthOrDegeneratePath');
      assert.equal(result.commands.length, 0, 'a refused plan must not assemble a command');
      assert.equal(result.processResults.length, 0, 'a refused plan must not start a process');
      assert.equal(existsSync(outputDirectory), false, 'a refused plan must not create an output directory');
      assert.ok(result.plan.invalidSegments.length > 0);
      // The refusal is about the curve and the control points are untouched.
      assert.deepEqual(result.plan.controlPoints, [[0, 0, 0], [1, 0, 0], [1, 0, 0], [2, 0, 0]]);
      assert.ok(result.lossReport.entries.some((entry) => entry.code === 'ZeroLengthOrDegeneratePath'));
    } finally {
      removeContainer(container);
    }
  });
} else {
  test('real: with no reachable Blender the sweep reports the missing tool honestly', async () => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.code, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.equal(detection.diagnostics[0].code, 'ToolMissing');
    assert.equal(detection.searchedSourceTypes.includes('PathEnvironment'), true, 'PATH is always searched and reported');

    const container = temporaryContainer('no-tool');
    try {
      const outputDirectory = path.join(container, '缺工具 输出');
      const result = await executeCurveSweep({ plan: planOf(), outputDirectory, environment: {} });
      assert.equal(result.statusType, 'Unavailable');
      assert.equal(result.code, 'ToolMissing');
      assert.equal(result.commands.length, 0, 'no command may be assembled for a tool that does not exist');
      assert.equal(result.readback, null);
      assert.equal(result.verification, null);
      assert.equal(existsSync(outputDirectory), false, 'no isolated output may be created without a tool');
      // The plan itself was still computed: the missing tool does not hide the geometry.
      assert.equal(result.plan.statusType, 'Planned');
      assert.ok(result.plan.samples.length > 10);
      // A plan that cannot be swept is refused before the tool is even looked for.
      const refused = await executeCurveSweep({
        plan: planOf({ path: { pathType: 'Polyline', points: [[0, 0, 0]], closed: false } }),
        outputDirectory,
        environment: {},
      });
      assert.equal(refused.statusType, 'Failed');
      assert.equal(refused.code, 'ZeroLengthOrDegeneratePath');
    } finally {
      removeContainer(container);
    }
  });
}

test('the plugin exposes the sweep surface it promises', () => {
  // The three entry points the work order names, plus the frame mode vocabulary.
  assert.equal(typeof executeCurveSweep, 'function');
  assert.equal(typeof planCurveSweep, 'function');
  assert.equal(typeof detectBlenderBinary, 'function');
  assert.deepEqual([...FRAME_MODE_TYPES], ['ParallelTransport', 'ZUpConstrained']);
  // A planned document is JSON serialisable without a NaN or an Infinity sneaking in.
  const planned = planCurveSweep(planOf());
  assert.equal(planned.statusType, 'Planned');
  const roundTripped = JSON.parse(JSON.stringify({
    curveId: planned.curveId,
    planDigest: planned.planDigest,
    samples: planned.samples.map((sample) => ({ position: sample.position, normal: sample.normal })),
    totals: planned.totals,
  }));
  assert.equal(roundTripped.curveId, 'railing-ramp');
  assert.ok(Number.isFinite(roundTripped.totals.pathLength));
  assert.ok(readFileSync(new URL('../../../plugins/blender/sweep/index.mjs', import.meta.url), 'utf8').includes('executeCurveSweep'));
});
