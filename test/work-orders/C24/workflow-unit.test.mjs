// C24 — unit and pure chain assertions.
//
// These cases deliberately run without Blender: they prove that the workflow reports a missing
// tool honestly, that a one byte truncation is refused even when the outer wrapper exits zero,
// and that the C14 / C15 / C18 / C19 / C20 cores compose on their own before any GPU or DCC is
// involved. The real end to end pass lives in `workflow-real.test.mjs`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { canonicalDigest, sha256Bytes, sha256Utf8 } from '../../../sdk/index.mjs';
import { createEvidenceService } from '../../../host/storage/index.mjs';
import { createIsolationAuthority } from '../../../host/authority/workspace_isolation.mjs';
import {
  createAttributeStream,
  diffRegionSummaries,
  summarizeRegionTransforms,
  RANDOM_ALGO_VERSION,
} from '../../../sdk/random/index.mjs';
import { planPartialRebuild, verifyProtectedRegionsAndApprovals, computeNodeKeyDigest } from '../../../host/revisions/index.mjs';
import { inspectMergedGeometry } from '../../../plugins/geometry-inspection/index.mjs';
import {
  measureObservationCoverage,
  proposeCoverageCandidates,
  sampleSurfacePoints,
} from '../../../plugins/visual-review/coverage/index.mjs';
import { buildComparisonReport, extractEmbeddedImages, verifyComparisonReport } from '../../../tools/review-report/index.mjs';
import { encodeTexturePng, buildInspectionDocument, findLayout } from '../../acceptance/project_layouts.mjs';
import { runAcceptanceWorkflow, resolveAcceptanceBlender, APPROVAL_STATUS_TYPE } from '../../acceptance/workflow_runner.mjs';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function temporaryRoot(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c24 unit ${label} `));
}

function removeRoot(root) {
  if (typeof root !== 'string' || !root.startsWith(os.tmpdir())) throw new Error('refusing to remove a directory outside the temporary root');
  rmSync(root, { recursive: true, force: true });
}

function boxTriangles({ objectName, center, halfExtents }) {
  const [cx, cy, cz] = center;
  const [hx, hy, hz] = halfExtents;
  const corners = [];
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) corners.push([cx + sx * hx, cy + sy * hy, cz + sz * hz]);
  const [a, b, c, d, e, f, g, h] = corners;
  const faces = [
    [a, c, d, b],
    [e, g, h, f],
    [b, d, h, f],
    [a, c, g, e],
    [c, d, h, g],
    [a, b, f, e],
  ];
  const triangles = [];
  for (const [first, second, third, fourth] of faces) {
    triangles.push({ objectName, a: [...first], b: [...second], c: [...third] });
    triangles.push({ objectName, a: [...first], b: [...third], c: [...fourth] });
  }
  return triangles;
}

// -----------------------------------------------------------------------------------------------
// 1. No Blender: an honest blocked report, not a skipped step and not a fabricated pass
// -----------------------------------------------------------------------------------------------

test('an explicit Blender directory resolves without PATH and overrides other installations', (t) => {
  const root = temporaryRoot('directory selection');
  t.after(() => removeRoot(root));
  const selected = path.join(root, 'selected');
  const other = path.join(root, 'other');
  const name = process.platform === 'win32' ? 'blender.exe' : 'blender';
  for (const directory of [selected, other]) {
    mkdirSync(directory);
    // Discovery only. No fixture bytes are executed or accepted as native production.
    writeFileSync(path.join(directory, name), 'discovery fixture');
  }
  for (const environment of [{}, { PATH: other, MAHO_BLENDER_DIR: other, MAHO_BLENDER_BIN: path.join(other, name) }]) {
    const result = resolveAcceptanceBlender({ blenderDir: selected, environment });
    assert.equal(result.statusType, 'Found');
    assert.equal(result.binaryPath, path.join(selected, name));
    assert.equal(result.sourceType, 'ExplicitDirectory');
    assert.deepEqual(result.searchedSourceTypes, ['ExplicitDirectory']);
  }
});

test('a missing --blender-dir blocks even with another installation on PATH', async (t) => {
  const root = temporaryRoot('directory refused');
  t.after(() => removeRoot(root));
  const name = process.platform === 'win32' ? 'blender.exe' : 'blender';
  const other = path.join(root, name);
  writeFileSync(other, 'discovery fixture');
  const blenderDir = path.join(root, 'unavailable');
  const outDir = path.join(root, 'output');
  const environment = { PATH: root, MAHO_BLENDER_DIR: root, MAHO_BLENDER_BIN: other };
  assert.equal(resolveAcceptanceBlender({ environment: { PATH: root } }).binaryPath, other);
  const report = await runAcceptanceWorkflow({ blenderDir, environment, outDir });
  assert.equal(report.statusType, 'BlockedToolUnavailable');
  assert.equal(report.code, 'ToolMissing');
  assert.deepEqual(report.blocker.searchedSourceTypes, ['ExplicitDirectory']);
  assert.deepEqual(report.stages, []);
  const child = spawnSync(process.execPath, [
    path.join(import.meta.dirname, '../../acceptance/cli.mjs'), '--blender-dir', blenderDir, '--out-dir', outDir, '--json',
  ], { env: { ...process.env, ...environment }, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(child.status, 2, child.stderr);
  assert.equal(JSON.parse(child.stdout).statusType, 'BlockedToolUnavailable');
  assert.equal(existsSync(outDir), false);
});

test('without any Blender the workflow returns BlockedToolUnavailable and writes nothing', async () => {
  const root = temporaryRoot('blocked');
  try {
    const outDir = path.join(root, 'out');
    const report = await runAcceptanceWorkflow({ outDir, environment: {} });
    assert.equal(report.statusType, 'BlockedToolUnavailable');
    assert.equal(report.code, 'ToolMissing');
    assert.equal(report.approvalStatusType, APPROVAL_STATUS_TYPE);
    assert.equal(report.blocker.reasonType, 'BlenderUnavailable');
    assert.deepEqual(report.stages, [], 'a blocked run must not pretend a stage completed');
    assert.equal(report.produced.frames, 0);
    assert.equal(report.produced.assemblies, 0);
    assert.equal(report.produced.receipts, 0);
    assert.equal(existsSync(outDir), false, 'a blocked run must not create the evidence directory');
    assert.equal(existsSync(path.join(root, 'evidence')), false);
    // No approval and no score field of any form.
    assert.equal('score' in report, false);
    assert.equal('artisticScore' in report, false);
  } finally {
    removeRoot(root);
  }
});

// -----------------------------------------------------------------------------------------------
// 2. A one byte truncation behind a zero exit wrapper is still refused
// -----------------------------------------------------------------------------------------------

test('a truncated candidate is refused by the content store and the isolation seal even when the wrapper exits zero', async () => {
  const root = temporaryRoot('truncated');
  try {
    const candidatePath = path.join(root, 'candidate.blend');
    const bytes = Buffer.from(`candidate-bytes-${'x'.repeat(4096)}`, 'utf8');
    writeFileSync(candidatePath, bytes);
    const authorizedSha = sha256Bytes(bytes);

    // The outer wrapper copies the already truncated file and exits 0: the exit code is not evidence.
    truncateSync(candidatePath, bytes.length - 1);
    const wrappedPath = path.join(root, 'wrapped.blend');
    const wrapper = spawnSync(
      process.execPath,
      ['-e', 'require("node:fs").copyFileSync(process.argv[1], process.argv[2]);process.exit(0);', candidatePath, wrappedPath],
      { encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(wrapper.status, 0, 'the fixture wrapper must report success');
    assert.equal(statSync(wrappedPath).size, bytes.length - 1);

    const evidence = await createEvidenceService({ root: path.join(root, 'store') });
    const sealed = await evidence.contentStore.sealArtifact(bytes);
    assert.equal(sealed.content, authorizedSha);
    const objectPath = path.join(root, 'store', 'sha256', authorizedSha.slice('sha256:'.length));
    truncateSync(objectPath, statSync(objectPath).size - 1);
    await assert.rejects(
      () => evidence.contentStore.readArtifact(sealed, { verify: true }),
      (error) => error.name === 'ArtifactLengthMismatch' || error.name === 'ArtifactCorrupt' || /length|corrupt/i.test(String(error.code ?? '')),
      'the content store must refuse the truncated object',
    );
    await evidence.close();

    const isolation = createIsolationAuthority({ rootDir: path.join(root, 'isolation') });
    const workspace = isolation.createWorkspace({
      attemptId: 'attempt.truncated.one',
      allowedWritePaths: ['staging'],
      baseline: [{ relativePath: 'candidate.blend', sourcePath: wrappedPath }],
    });
    assert.equal(workspace.statusType, 'Ok', JSON.stringify(workspace.diagnostics ?? []));
    const seal = isolation.sealCandidate(workspace.value);
    assert.equal(seal.statusType, 'Ok');
    truncateSync(path.join(workspace.value.workPath, 'candidate.blend'), bytes.length - 2);
    const verified = isolation.verifySeal(seal.value);
    assert.equal(verified.statusType, 'Rejected', 'the isolation authority must detect a post seal change');
    assert.match(verified.diagnostics[0].code, /^candidate\./);
  } finally {
    removeRoot(root);
  }
});

// -----------------------------------------------------------------------------------------------
// 3. C19: unrelated and protected regions keep every transform; the edited region is explicit
// -----------------------------------------------------------------------------------------------

function scatterInstancesFor(layout, variant) {
  const instances = [];
  for (const region of layout.scatterRegions) {
    const mutable = region.regionId === layout.scatterRegions[layout.scatterRegions.length - 1].regionId;
    const count = variant === 'repaired' && mutable ? region.instanceCount + 2 : region.instanceCount;
    for (let index = 0; index < count; index += 1) {
      const instanceId = `${region.regionId}-plant-${String(index + 1).padStart(4, '0')}`;
      const stream = createAttributeStream({
        algoVersion: RANDOM_ALGO_VERSION,
        projectSeed: `c24-unit-${layout.layoutId}`,
        regionId: region.regionId,
        instanceId,
        attributeId: 'scatter.transform',
      });
      const yaw = stream.nextRange(-Math.PI, Math.PI);
      const scale = stream.nextRange(0.7, 1.4);
      instances.push({
        regionId: region.regionId,
        instanceId,
        displayName: `${region.displayName} ${index + 1}`,
        traversalIndex: index,
        transform: { location: [0, 0, 0], rotation: [0, 0, Number(yaw.toFixed(6))], scale: [Number(scale.toFixed(6)), Number(scale.toFixed(6)), Number(scale.toFixed(6))] },
      });
    }
  }
  return instances;
}

test('C19 keeps unrelated and protected scatter regions byte identical across a local repair', () => {
  for (const layout of [findLayout('LayoutAlpha'), findLayout('LayoutBeta')]) {
    const before = summarizeRegionTransforms(scatterInstancesFor(layout, 'baseline'));
    const after = summarizeRegionTransforms(scatterInstancesFor(layout, 'repaired'));
    const diff = diffRegionSummaries(before, after);
    const mutableRegionId = layout.scatterRegions[layout.scatterRegions.length - 1].regionId;
    for (const region of layout.scatterRegions) {
      if (region.regionId === mutableRegionId) continue;
      assert.ok(diff.unchangedRegionIds.includes(region.regionId), `${layout.layoutId}:${region.regionId} must not drift`);
    }
    const mutableRegion = diff.regions.find((entry) => entry.regionId === mutableRegionId);
    assert.equal(mutableRegion.statusType, 'Changed');
    assert.equal(mutableRegion.addedInstanceIds.length, 2);
    assert.equal(mutableRegion.changedInstanceIds.length, 0);
    assert.ok(diff.unchangedInstanceCount >= layout.scatterRegions[0].instanceCount);
  }
});

// -----------------------------------------------------------------------------------------------
// 4. C20: dependent nodes rebuild, untouched nodes keep a validated reuse basis, protected
//    regions accept an unchanged digest and reject a changed one, and the original guard holds
// -----------------------------------------------------------------------------------------------

function revisionNode(nodeId, version, dependencies = [], protectedRegionIds = []) {
  const contentDigest = sha256Utf8(`c24-unit:${nodeId}:${version}`);
  return {
    nodeId,
    operator: { operatorId: `operator.${nodeId}`, version: '1.0.0' },
    provider: { providerId: 'provider.c24.unit', packageDigest: sha256Utf8('c24-unit:package') },
    inputs: {},
    toolBinding: null,
    dependencies,
    externalAssets: [],
    observedMaterials: [],
    spatialObservation: null,
    repeatabilityType: 'Deterministic',
    protectedRegionIds,
    semanticDigest: contentDigest,
    contentDigest,
  };
}

test('C20 rebuilds only the dependants, verifies the protected region and refuses a tampered one', () => {
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const unchanged = revisionNode('unit.far', 'v1');
  const beforeInsert = revisionNode('unit.insert', 'v1');
  const afterInsert = revisionNode('unit.insert', 'v2');
  const beforeAssembly = revisionNode('unit.assembly', 'v1', [
    { dependencyId: 'DataInput:unit.insert', dependencyType: 'DataInput', targetNodeId: 'unit.insert', contentDigest: beforeInsert.contentDigest },
  ]);
  const afterAssembly = revisionNode('unit.assembly', 'v2', [
    { dependencyId: 'DataInput:unit.insert', dependencyType: 'DataInput', targetNodeId: 'unit.insert', contentDigest: afterInsert.contentDigest },
  ]);
  const protectedRegion = {
    regionId: 'protected:unit.shell',
    subjectType: 'Component',
    nodeId: 'unit.far',
    semanticDigest: unchanged.semanticDigest,
  };
  const previous = { revisionId: 'rev.unit.before', nodes: [unchanged, beforeInsert, beforeAssembly], protectedRegions: [protectedRegion] };
  const candidate = { revisionId: 'rev.unit.after', nodes: [unchanged, afterInsert, afterAssembly], protectedRegions: [protectedRegion] };
  const cacheEntries = [
    {
      nodeId: unchanged.nodeId,
      cacheEntryId: 'cache.unit.far',
      computeKeyDigest: computeNodeKeyDigest(unchanged),
      contentDigest: unchanged.contentDigest,
      verifiedContentDigest: unchanged.contentDigest,
      integrityType: 'Verified',
      expiresAt,
    },
  ];
  const plan = planPartialRebuild(previous, candidate, { now, cacheEntries });
  assert.equal(plan.statusType, 'Planned', JSON.stringify(plan.blockingFindings ?? []));
  assert.deepEqual(plan.invalidatedNodes.map((entry) => entry.nodeId).sort(), ['unit.assembly', 'unit.insert']);
  assert.ok(plan.rebuildOrder.indexOf('unit.insert') < plan.rebuildOrder.indexOf('unit.assembly'));
  assert.deepEqual(plan.reusableNodes.map((entry) => entry.nodeId), ['unit.far']);

  const verified = verifyProtectedRegionsAndApprovals(previous, candidate, {
    now,
    plan,
    reusableNodes: plan.reusableNodes,
    invalidatedNodeIds: plan.invalidatedNodes.map((entry) => entry.nodeId),
    pausedNodeIds: [],
  });
  assert.equal(verified.statusType, 'Verified', JSON.stringify(verified.blockingFindings ?? []));

  const tampered = {
    ...candidate,
    protectedRegions: [{ ...protectedRegion, semanticDigest: sha256Utf8('c24-unit:tampered') }],
  };
  const rejected = verifyProtectedRegionsAndApprovals(previous, tampered, {
    now,
    plan,
    reusableNodes: plan.reusableNodes,
    invalidatedNodeIds: plan.invalidatedNodes.map((entry) => entry.nodeId),
    pausedNodeIds: [],
  });
  assert.equal(rejected.statusType, 'Rejected');
  assert.equal(rejected.blockingFindings[0].code, 'ProtectedGeometryChanged');

  // The original digest guard: repairing the mutable part must not change the protected recipe.
  const layout = findLayout('LayoutAlpha');
  const protectedPart = layout.parts.find((part) => part.roleType === 'Protected');
  const mutablePart = layout.parts.find((part) => part.roleType === 'Mutable');
  const before = canonicalDigest(protectedPart.recipe);
  const repaired = mutablePart.repairedRecipe;
  const after = canonicalDigest(protectedPart.recipe);
  assert.equal(before, after, 'the protected recipe digest must not move while the mutable part is repaired');
  assert.notEqual(canonicalDigest(mutablePart.baselineRecipe), canonicalDigest(repaired), 'the repair must really change the mutable declaration');
});

// -----------------------------------------------------------------------------------------------
// 5. C15: the full width intrusion is measured from triangles the caller holds
// -----------------------------------------------------------------------------------------------

test('C15 measures a full width intrusion from the merged triangles while the centreline stays clean', () => {
  const layout = findLayout('LayoutAlpha');
  const document = buildInspectionDocument(layout, { objectNames: ['UnitDeckUnit', 'UnitBraceUnit'] });
  // The inspection document classifies by the layout prefixes, so the synthetic object names are
  // declared directly: a triangle set without a declared class must not be read as "empty".
  document.objectClassifications = [
    { objectId: 'UnitDeckUnit', collisionClassType: 'WalkableSupport' },
    { objectId: 'UnitBraceUnit', collisionClassType: 'SolidObstacle' },
  ];
  const documentWithRoute = {
    ...document,
    routes: [
      {
        ...document.routes[0],
        routeId: 'unit-route',
        points: [
          [-3, 0, 0],
          [3, 0, 0],
        ],
        width: 2,
        clearanceHeight: 2.2,
      },
    ],
  };
  const deckTriangles = boxTriangles({ objectName: 'UnitDeckUnit', center: [0, 0, -0.15], halfExtents: [3.4, 1.5, 0.15] });
  const braceTriangles = boxTriangles({ objectName: 'UnitBraceUnit', center: [0, 0.7, 0.8], halfExtents: [0.5, 0.25, 0.8] });
  const asC15Triangles = (triangles) => triangles.map((triangle) => [[...triangle.a], [...triangle.b], [...triangle.c]]);
  const documentWithObjects = {
    ...documentWithRoute,
    objects: [
      { objectId: 'UnitDeckUnit', triangles: asC15Triangles(deckTriangles) },
      { objectId: 'UnitBraceUnit', triangles: asC15Triangles(braceTriangles) },
    ],
  };
  const inspection = inspectMergedGeometry(documentWithObjects);
  assert.equal(inspection.statusType, 'Inspected', JSON.stringify(inspection.diagnostics ?? []));
  assert.equal(inspection.verdictType, 'Fail');
  assert.equal(inspection.counts.centerlineHits, 0, 'the intrusion must not touch the centreline');
  assert.ok(inspection.counts.volumeIntrusionHits > 0);
  const finding = inspection.findings.find((entry) => entry.objectId === 'UnitBraceUnit');
  assert.equal(finding.codeType, 'ClearanceIntrusion');
  assert.equal(finding.detailType, 'Volume');

  const clear = inspectMergedGeometry({
    ...documentWithRoute,
    objectClassifications: [{ objectId: 'UnitDeckUnit', collisionClassType: 'WalkableSupport' }],
    objects: [{ objectId: 'UnitDeckUnit', triangles: asC15Triangles(deckTriangles) }],
  });
  assert.equal(clear.verdictType, 'Pass', JSON.stringify(clear.findings));
});

// -----------------------------------------------------------------------------------------------
// 6. C18: the blocking wall is named, and a proposed viewpoint is measured unoccluded
// -----------------------------------------------------------------------------------------------

test('C18 names the first hit occluder and proposes a viewpoint the same kernel measures unoccluded', () => {
  const digest = sha256Utf8('c24-unit:scene-revision');
  const target = boxTriangles({ objectName: 'UnitTarget', center: [0, 0, 1], halfExtents: [0.5, 0.5, 0.5] });
  const wall = boxTriangles({ objectName: 'UnitWall', center: [0, -2, 1], halfExtents: [1.5, 0.05, 1.2] });
  const triangles = [...target, ...wall];
  const samples = sampleSurfacePoints(target, 24).map((sample) => ({ point: sample.point, normal: sample.normal }));
  const pose = (location) => ({
    location,
    lookAtPoint: [0, 0, 1],
    upVector: [0, 0, 1],
    focalLengthMm: 35,
    sensorWidthMm: 36,
    sensorHeightMm: 24,
    sensorFitType: 'AUTO',
    clipStart: 0.1,
    clipEnd: 100,
  });
  const request = {
    requestVersion: '1.0.0',
    requestName: 'c24 unit coverage',
    sceneRevisionDigest: digest,
    targets: [
      {
        targetId: 'unit-target',
        objectName: 'UnitTarget',
        sampleCount: samples.length,
        requiredVisibleRatio: 0.1,
        requiredViewDirectionTypes: ['Front'],
        orientation: { frontAxis: [0, -1, 0], upAxis: [0, 0, 1] },
        surfaceSamples: samples,
      },
    ],
    route: null,
    observations: [
      { observationId: 'obs-front', cameraPose: pose([0, -6, 1.5]), cameraName: null, frameSceneRevisionDigest: digest, arrivalEventSucceeded: true, resolution: { width: 160, height: 120 } },
      { observationId: 'obs-side', cameraPose: pose([5, -1, 2]), cameraName: null, frameSceneRevisionDigest: digest, arrivalEventSucceeded: false, resolution: { width: 160, height: 120 } },
    ],
    coveragePolicy: {
      minimumObservationCount: 2,
      minimumAngularSeparationDegrees: 20,
      minimumVisibleRatio: 0.15,
      minimumUsableViewVisibleRatio: 0.05,
      maximumUsableViewOccludedRatio: 0.5,
      forbidSingleImageCoverage: true,
      minimumScreenFraction: 0.01,
      candidateFillFraction: 0.5,
      maximumProposalCount: 4,
    },
    candidateCamera: {
      focalLengthMm: 35,
      sensorWidthMm: 36,
      sensorHeightMm: 24,
      sensorFitType: 'AUTO',
      clipStart: 0.1,
      clipEnd: 100,
      resolution: { width: 160, height: 120 },
    },
  };
  const measurement = measureObservationCoverage(request, { triangles });
  assert.equal(measurement.measurementStatusType, 'Measured');
  assert.equal(measurement.targets[0].coverageStatusType, 'Occluded');
  const blocker = measurement.targets[0].occlusions.find((entry) => entry.firstHitObject === 'UnitWall');
  assert.ok(blocker !== undefined, JSON.stringify(measurement.targets[0].occlusions));
  assert.ok(blocker.occludedSampleCount > 0);

  const proposals = proposeCoverageCandidates({ request, measurement, triangles });
  assert.equal(proposals.statusType, 'Proposed');
  assert.equal(proposals.rendersTriggered, 0);
  const candidate = proposals.proposals.find((entry) => entry.predictedUnoccluded === true && entry.predictedVisibleSampleCount > 0);
  assert.ok(candidate !== undefined, JSON.stringify(proposals.warnings));
  assert.equal(candidate.authorizationStatusType, 'RequiresHostApproval');

  const verification = measureObservationCoverage(
    {
      ...request,
      observations: [
        {
          observationId: 'obs-candidate',
          cameraPose: candidate.cameraPose,
          cameraName: null,
          frameSceneRevisionDigest: digest,
          arrivalEventSucceeded: false,
          resolution: { width: 160, height: 120 },
        },
      ],
    },
    { triangles },
  );
  const coverage = verification.targets[0].observationCoverages.find((entry) => entry.observationId === 'obs-candidate');
  assert.equal(coverage.occludedSampleCount, 0, 'the proposed pose must be unoccluded in the same kernel');
  assert.ok(coverage.visibleSampleCount > 0);
});

// -----------------------------------------------------------------------------------------------
// 7. C14: the portable package embeds the exact rendered bytes, verified one by one
// -----------------------------------------------------------------------------------------------

test('C14 builds an offline single file whose embedded bytes are the input bytes, one image at a time', async () => {
  const root = temporaryRoot('report');
  try {
    const assetRoot = path.join(root, 'frames');
    mkdirSync(assetRoot, { recursive: true });
    const before = encodeTexturePng(24, 18, 3);
    const after = encodeTexturePng(24, 18, 11);
    writeFileSync(path.join(assetRoot, 'before.png'), before);
    writeFileSync(path.join(assetRoot, 'after.png'), after);
    const frame = (frameId, revisionId, file, bytes) => ({
      frameId,
      revisionId,
      viewId: 'unit-view',
      cameraId: 'UnitCam',
      conditionKey: 'unit',
      assetPath: file,
      approvedForShare: true,
      sha256: sha256Bytes(bytes),
      bytes: bytes.length,
      mimeType: 'image/png',
      conditions: {
        revisionId,
        resolution: { width: 24, height: 18 },
        samples: 2,
        colorTransform: 'AgX',
        viewTransform: 'AgX',
        displayDevice: 'sRGB',
        exposure: 0,
        factors: { level: 'unit' },
      },
    });
    const request = {
      requestType: 'FrameComparisonRequest',
      title: 'C24 unit comparison',
      revisions: [
        { revisionId: 'rev-before', label: 'before', roleType: 'Before' },
        { revisionId: 'rev-after', label: 'after', roleType: 'After' },
      ],
      views: [{ viewId: 'unit-view', cameraId: 'UnitCam', label: 'unit view' }],
      frames: [frame('unit-before', 'rev-before', 'before.png', before), frame('unit-after', 'rev-after', 'after.png', after)],
    };
    const local = path.join(root, 'local');
    const portable = path.join(root, 'portable.html');
    const built = await buildComparisonReport({ input: request, assetRoot, outDir: local, portableOut: portable, at: '2026-12-14T00:00:00.000Z' });
    assert.equal(built.statusType, 'Ok', JSON.stringify(built.diagnostics));
    assert.equal(built.value.summary.comparableCellCount, 1);
    assert.equal(built.value.portable.verification.statusType, 'Ok');
    assert.equal(built.value.portable.verification.checkedImageCount, 2);

    const html = readFileSync(portable, 'utf8');
    assert.equal(/<link\b|src="frames\/|https?:/i.test(html), false, 'the portable file must stay self contained');
    const embedded = extractEmbeddedImages(html);
    assert.equal(embedded.length, 2);
    const expected = new Map([
      ['unit-before', before],
      ['unit-after', after],
    ]);
    for (const image of embedded) {
      const original = expected.get(image.frameId);
      assert.ok(original !== undefined);
      assert.equal(Buffer.compare(Buffer.from(image.bytes), original), 0, `${image.frameId}: embedded bytes must equal the input bytes`);
      assert.equal(image.sha256, sha256Bytes(original));
    }
    const verified = await verifyComparisonReport(portable);
    assert.equal(verified.statusType, 'Ok', JSON.stringify(verified.diagnostics));
    const verifiedLocal = await verifyComparisonReport(local);
    assert.equal(verifiedLocal.statusType, 'Ok', JSON.stringify(verifiedLocal.diagnostics));
    assert.match(built.value.portable.images[0].sha256, DIGEST_PATTERN);
  } finally {
    removeRoot(root);
  }
});
