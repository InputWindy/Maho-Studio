// C24 — the half that needs a real Blender.
//
// With a reachable Blender 4.5 this file runs the complete acceptance workflow: two independent
// layouts, two observation directions each, two pinned resolutions, the material rebuild chain,
// the local repair, every counterexample and the portable evidence package. Every number asserted
// here comes from the real processes; nothing is a recorded golden sample.
//
// Without a reachable Blender the file still runs: the workflow must answer
// `BlockedToolUnavailable`, create no directory and claim no frame. That branch is an assertion,
// not a skip, so the repository suite keeps its zero skipped guarantee.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { detectBlenderBinary, sha256File } from '../../../plugins/blender/session/index.mjs';
import { extractEmbeddedImages } from '../../../tools/review-report/index.mjs';
import { findMachinePaths } from '../../../src/evidence/index.mjs';
import { runAcceptanceWorkflow, APPROVAL_STATUS_TYPE, ACCEPTANCE_SCHEMA_VERSION } from '../../acceptance/workflow_runner.mjs';

const detection = detectBlenderBinary();
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const RESOLUTIONS = new Set(['160x120', '320x240']);

function temporaryRoot(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c24 real ${label} `));
}

function removeRoot(root) {
  if (typeof root !== 'string' || !root.startsWith(os.tmpdir())) throw new Error('refusing to remove a directory outside the temporary root');
  rmSync(root, { recursive: true, force: true });
}

if (detection.statusType === 'Found') {
  test('real: two layouts, two directions, two resolutions, every counterexample and a local repair pass end to end', async () => {
    const root = temporaryRoot('workflow');
    after(() => removeRoot(root));
    const outDir = path.join(root, 'out');
    const report = await runAcceptanceWorkflow({ outDir, blenderPath: detection.binaryPath, timeoutMs: 900000 });

    assert.equal(report.statusType, 'Completed', JSON.stringify({ code: report.code, message: report.message, stages: report.stages }));
    assert.equal(report.schemaVersion, ACCEPTANCE_SCHEMA_VERSION);
    assert.equal(report.approvalStatusType, APPROVAL_STATUS_TYPE);
    assert.equal(report.tool.logicalId, 'blender');
    assert.equal(report.tool.executableDigest, await sha256File(detection.binaryPath));
    assert.match(report.tool.version, /^4\.\d+\.\d+/);

    // Two genuinely different layouts, each with a protected and a mutable part.
    assert.deepEqual(report.layouts.map((layout) => layout.layoutId), ['LayoutAlpha', 'LayoutBeta']);
    for (const layout of report.layouts) {
      assert.equal(layout.partIds.length, 2);
      assert.equal(layout.cameras.length, 2, 'every layout must be observed from at least two directions');
      assert.deepEqual(layout.resolutions.sort(), ['160x120', '320x240']);
      assert.match(layout.baselineAssemblySha256, DIGEST_PATTERN);
      assert.match(layout.repairedAssemblySha256, DIGEST_PATTERN);
      assert.notEqual(layout.baselineAssemblySha256, layout.repairedAssemblySha256, 'the repair must produce new assembly bytes');
      assert.equal(layout.inspectionVerdictBefore, 'ClearanceIntrusion');
      assert.equal(layout.inspectionVerdictAfter, 'Pass');
      assert.equal(layout.coverageBefore.firstHitObjects.includes(layout.layoutId === 'LayoutAlpha' ? 'AlphaScreen' : 'BetaScreen'), true);
      assert.equal(layout.coverageBefore.proposedViewpointVerified, true);
    }

    // Eight frames per revision: two layouts x two cameras x two resolutions.
    assert.equal(report.renders.before.length, 8);
    assert.equal(report.renders.after.length, 8);
    assert.equal(report.renders.distinctFrameCount, 16);
    for (const frame of [...report.renders.before, ...report.renders.after]) {
      assert.match(frame.sha256, DIGEST_PATTERN);
      assert.ok(frame.bytes > 0);
      assert.ok(['preview', 'review'].includes(frame.levelId));
    }

    // The portable package carries every rendered frame, byte for byte.
    const portablePath = path.join(outDir, 'evidence', 'before-after.html');
    const summaryPath = path.join(outDir, 'evidence', 'evidenceSummary.json');
    assert.equal(existsSync(portablePath), true);
    assert.equal(existsSync(summaryPath), true);
    const portableHtml = readFileSync(portablePath, 'utf8');
    assert.equal(/\bhttps?:/i.test(portableHtml), false, 'the portable evidence must stay offline');
    assert.equal(portableHtml.includes('<link'), false);
    assert.equal(portableHtml.includes('src="frames/'), false);
    assert.deepEqual(findMachinePaths(portableHtml), [], 'the portable evidence must not leak a machine path');
    const embedded = extractEmbeddedImages(portableHtml);
    assert.equal(embedded.length, 16);
    for (const image of embedded) {
      assert.match(image.sha256, DIGEST_PATTERN);
      assert.ok(image.byteLength > 0);
    }
    assert.equal(report.evidence.embeddedImages, 16);
    assert.equal(report.evidence.localVerification, 'Ok');
    assert.equal(report.evidence.portableVerification, 'Ok');
    assert.ok(report.evidence.evidenceEvents > 0);

    // The manifest records the two pinned resolutions and the comparability of every cell.
    const manifest = JSON.parse(readFileSync(path.join(outDir, 'evidence', 'before-after', 'manifest.json'), 'utf8'));
    const sizes = new Set((manifest.images ?? []).map((image) => `${image.width}x${image.height}`));
    for (const size of sizes) assert.equal(RESOLUTIONS.has(size), true, `unexpected resolution ${size}`);
    assert.equal((manifest.images ?? []).length, 16);
    assert.equal(manifest.summary?.incomparableCellCount, 0);
    assert.equal(manifest.summary?.comparableCellCount, manifest.summary?.cellCount);

    // Every counterexample is present, measured and blocked.
    const expectedCases = [
      'MissingRequiredObject',
      'TruncatedCandidateWithZeroExit',
      'AssemblyInterfaceConflict',
      'UnauthorizedProtectedRewrite',
      'GeometricIntrusion',
      'EntranceOcclusion',
      'InterruptedRunRecovery',
    ];
    assert.equal(report.counterexamples.length, 13);
    for (const caseId of expectedCases) {
      const entries = report.counterexamples.filter((entry) => entry.caseId === caseId);
      assert.ok(entries.length >= (caseId === 'InterruptedRunRecovery' ? 1 : 2), `missing counterexample ${caseId}`);
      for (const entry of entries) {
        assert.equal(entry.statusType, 'Blocked', `${caseId} must be blocked`);
        assert.ok(typeof entry.detectedBy === 'string' && entry.detectedBy.length > 0);
      }
    }
    for (const entry of report.counterexamples.filter((item) => item.caseId === 'MissingRequiredObject')) {
      assert.equal(entry.code, 'MissingRequiredComponent');
      assert.equal(entry.detail.assembleExitCode, 0, 'the assembling process exited zero, which is exactly why the readback matters');
      assert.ok(entry.detail.missingRequiredObjects.some((missing) => missing.sourceObjectName === 'BoomGirder'));
    }
    for (const entry of report.counterexamples.filter((item) => item.caseId === 'TruncatedCandidateWithZeroExit')) {
      assert.equal(entry.detail.wrapperExitCode, 0, 'the wrapper reported success');
      assert.equal(entry.detail.readbackShaMatchesAuthorized, false);
      assert.equal(entry.detail.assemblyCode, 'PartDigestMismatch');
      assert.equal(entry.detail.assemblyProcessCount, 0, 'a rejected candidate must not start a process');
      assert.equal(entry.detail.storeCode, 'content.length-mismatch');
      assert.equal(entry.detail.isolationCode, 'candidate.tampered');
    }
    for (const entry of report.counterexamples.filter((item) => item.caseId === 'EntranceOcclusion')) {
      assert.equal(entry.detail.proposedViewpointVerified, true);
      assert.ok(entry.detail.proposedVisibleSampleCount > 0);
      assert.ok(entry.detail.firstHitObjects.length > 0);
    }
    const recovery = report.counterexamples.find((entry) => entry.caseId === 'InterruptedRunRecovery');
    assert.equal(recovery.detail.executorCallsBeforeRestart, 2);
    assert.equal(recovery.detail.executorCallsAfterRestart, 2, 'recovery must not re-execute finished work');
    assert.equal(recovery.detail.recoveryStatusType, 'Replayed');
    assert.ok(recovery.detail.recoveryInvalidatedNodes.length > 0);
    assert.ok(recovery.detail.recoveryReusableNodes.length > 0);

    // Protected originals, external textures and layout manifests are byte identical.
    assert.ok(report.repair.originalDigestsBeforeAfter.length >= 6);
    for (const row of report.repair.originalDigestsBeforeAfter) {
      assert.equal(row.unchanged, true, `${row.subjectType} ${row.subject} changed`);
      assert.equal(row.beforeSha256, row.sha256);
    }

    // The protected part is reopened by a fresh readback process: bytes and semantics both hold.
    assert.equal(report.repair.protectedPartReopen.length, 2);
    for (const row of report.repair.protectedPartReopen) {
      assert.equal(row.unchanged, true);
      assert.equal(row.sha256Before, row.sha256After);
      assert.match(row.semanticDigestBefore, DIGEST_PATTERN);
      assert.equal(row.semanticDigestBefore, row.semanticDigestAfter);
    }

    // C19: unrelated regions keep every instance; only the edited region gains its instances.
    assert.equal(report.repair.randomStreams.length, 2);
    for (const stream of report.repair.randomStreams) {
      assert.ok(stream.unchangedRegionIds.length >= 1);
      assert.equal(stream.changedRegionIds.length, 1);
      assert.equal(stream.addedInstanceIds.length, 2);
      assert.equal(stream.changedInstanceCount, 2, 'only the two added instances may count as changed');
      assert.match(stream.summaryDigestBefore, DIGEST_PATTERN);
      assert.match(stream.summaryDigestAfter, DIGEST_PATTERN);
    }

    // C20: the repair invalidates the insert and its dependants, never the protected shell.
    assert.equal(report.repair.protectedVerification, 'Verified');
    assert.equal(report.repair.tamperedProtectedVerification, 'Rejected');
    assert.ok(report.repair.invalidatedNodes.length > 0);
    assert.ok(report.repair.reusableNodes.length > 0);
    for (const layout of report.layouts) {
      const shellNode = `${layout.layoutId}.shell`;
      const mutableNode = `${layout.layoutId}.${layout.partIds[1]}`;
      assert.equal(report.repair.invalidatedNodes.includes(shellNode), false, `${shellNode} must not be rebuilt`);
      assert.equal(report.repair.reusableNodes.includes(shellNode), true, `${shellNode} must be reused with a basis`);
      assert.equal(report.repair.invalidatedNodes.includes(mutableNode), true, `${mutableNode} must be rebuilt`);
    }

    // Traceability: a frame reaches an attempt, a provider and its inputs.
    assert.ok(report.evidence.traceability.length >= 3);
    for (const entry of report.evidence.traceability) {
      assert.ok(entry.attemptCount > 0, `${entry.subject} has no attempt`);
      assert.ok(entry.providerOfferIds.length > 0, `${entry.subject} has no provider`);
      assert.equal(entry.integrityType, 'Verified');
    }
    const renderTrace = report.evidence.traceability.find((entry) => entry.subject === 'render-frame');
    assert.ok(renderTrace.providerOfferIds.includes('offer.c24.build'), 'the render lineage must reach the dispatched build provider');

    // C16/C17: the catalogued texture asset is rebuilt and proven by independent processes.
    assert.equal(report.materialRecovery.length, 2);
    for (const entry of report.materialRecovery) {
      assert.ok(entry.processRoles.includes('NodeReadback'));
      assert.ok(entry.processRoles.includes('Readback'));
      assert.equal(entry.blenderReadback, true);
      assert.match(entry.packedSha256, DIGEST_PATTERN);
      assert.match(entry.assetId, /^asset:sha256:[0-9a-f]{64}$/);
      assert.match(entry.catalogDigest, DIGEST_PATTERN);
    }

    // C10: quota admission, provider selection and the cost ledger were all exercised.
    assert.equal(report.dispatch.executorCalls, 4);
    assert.equal(report.dispatch.costRecords, 4);
    assert.ok(Array.isArray(report.dispatch.quotaSummary.devices));

    // C05/C06: isolated workspaces and their seals.
    assert.equal(report.isolation.workspaceCount, 2);
    assert.equal(report.isolation.sealedCandidates, 2);
    assert.ok(report.isolation.originalCount >= 6);

    // Staged timings are real wall clock measurements.
    assert.ok(report.timingsMs.total > 0);
    for (const stage of report.stages) {
      assert.equal(stage.statusType, 'Completed');
      assert.ok(stage.durationMs >= 0);
    }

    // The evidence summary is sanitised and never approves itself.
    const summaryText = readFileSync(summaryPath, 'utf8');
    const summary = JSON.parse(summaryText);
    assert.equal(summary.approvalStatusType, APPROVAL_STATUS_TYPE);
    assert.equal(summary.reportType, 'C24EvidenceSummary');
    assert.deepEqual(summary.tool, report.tool);
    assert.deepEqual(findMachinePaths(summary), []);
    assert.equal(/\bhttps?:/i.test(summaryText), false);
    assert.equal('score' in summary, false);
    assert.equal(summary.counterexamples.length, 13);
    assert.equal(summary.originalDigestsBeforeAfter.every((row) => row.unchanged), true);
    assert.equal(summary.repair.protectedVerification, 'Verified');
    assert.equal(summary.repair.protectedPartReopen.length, 2);
    assert.equal(summary.repair.protectedPartReopen.every((row) => row.unchanged), true);
    assert.equal(summary.layouts.length, 2);
    assert.equal(summary.layouts.reduce((total, layout) => total + layout.frames.length, 0), 16);
    writeFileSync(path.join(root, 'run.ok'), 'ok\n', 'utf8');
  });
} else {
  test('real: with no reachable Blender the workflow reports BlockedToolUnavailable and creates nothing', async () => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.code, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.deepEqual(detection.diagnostics.map((entry) => entry.code), ['ToolMissing']);
    assert.deepEqual(detectBlenderBinary({ environment: {} }).diagnostics.map((entry) => entry.code), ['ToolMissing']);

    const root = temporaryRoot('blocked');
    try {
      const outDir = path.join(root, 'out');
      const report = await runAcceptanceWorkflow({ outDir, environment: {} });
      assert.equal(report.statusType, 'BlockedToolUnavailable');
      assert.equal(report.code, 'ToolMissing');
      assert.equal(report.approvalStatusType, APPROVAL_STATUS_TYPE);
      assert.equal(report.blocker.statusType, 'BlockedToolUnavailable');
      assert.equal(report.blocker.reasonType, 'BlenderUnavailable');
      assert.equal(report.tool.found, false);
      assert.deepEqual(report.stages, []);
      assert.equal(report.produced.frames, 0);
      assert.equal(report.produced.assemblies, 0);
      assert.equal(report.produced.receipts, 0);
      assert.equal(existsSync(outDir), false, 'a blocked workflow must not create its output directory');
      assert.equal(existsSync(path.join(root, 'evidence')), false);
      assert.equal('score' in report, false);
    } finally {
      removeRoot(root);
    }
  });
}
