// C24 —cross module real workflow acceptance runner.
//
// `runAcceptanceWorkflow` drives one honest end to end pass over the already accepted modules:
//
//   C02 + C08   read only device/tool discovery and a non applied setup plan
//   C05 + C06   content addressed originals, an isolated write set per layout, sealed candidates
//   C10         quota admission, provider selection and the cost ledger, wrapped around the
//               real C11 part builds
//   C11 + C12   native `.blend` parts, isolated multi part assembly, independent readback
//   C16 + C17   catalogued external textures, an explicit binding table, a rebuilt GLB and an
//               independent readback process
//   C13 + C14   real Blender renders at two resolutions and two directions, sealed frames, the
//               offline single file comparison and per image byte verification
//   C15 + C18   full width clearance inspection and first hit occlusion measurement with a
//               proposed unoccluded viewpoint
//   C19 + C20   isolated random streams, dependency driven local rebuild planning and the
//               protected region check
//   C07         a scheduler run that is closed, restarted and recovered without re-execution
//
// The result never approves itself: `approvalStatusType` is always `RequiresIndependentReview`
// and no artistic score, pass mark or automatic conclusion is produced. When no real Blender is
// reachable the runner returns `BlockedToolUnavailable` before it creates a directory, a frame or
// a receipt —a missing tool is a result, never a reason to skip a step.
//
// Every path is created at run time under the platform temporary directory (or under an explicit
// `outDir`); no delivered file contains a machine path.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { canonicalDigest, computeRef, sha256Bytes, sha256Utf8 } from '../../sdk/index.mjs';
import { computeComputeKey } from '../../src/core/validators.mjs';
import { discoverEnvironment } from '../../environment/discovery/index.mjs';
import { createSetupPlan } from '../../environment/setup/index.mjs';
import { createEvidenceService } from '../../host/storage/index.mjs';
import { createIsolationAuthority } from '../../host/authority/workspace_isolation.mjs';
import { createDispatcher, createPolicyGate, createSelector } from '../../host/dispatch/index.mjs';
import { createCostLedger, createQuotaPool } from '../../host/resources/index.mjs';
import { createRuntime, declarePolicy } from '../../src/runtime/index.mjs';
import { planAndVerify, verifyProtectedRegionsAndApprovals, computeNodeKeyDigest } from '../../host/revisions/index.mjs';
import {
  executeBlenderBuild,
  detectBlenderBinary,
  readbackBlenderProject,
  sha256File,
} from '../../plugins/blender/session/index.mjs';
import { assembleAndVerify, assembleScene } from '../../plugins/blender/assembly/index.mjs';
import { executeRenderExperiment } from '../../plugins/blender/render/index.mjs';
import { buildComparisonReport, extractEmbeddedImages, verifyComparisonReport } from '../../tools/review-report/index.mjs';
import { inspectBlenderAssembly } from '../../plugins/geometry-inspection/index.mjs';
import {
  buildAssetCatalog,
  createLocalFileRepository,
  queryAssetCatalog,
  verifyAssetEntry,
} from '../../plugins/asset-library/catalog/index.mjs';
import { rebuildMaterialBindings } from '../../plugins/asset-compiler/bindings/index.mjs';
import {
  measureBlenderCoverage,
  proposeCoverageCandidates,
  sampleSurfacePoints,
} from '../../plugins/visual-review/coverage/index.mjs';
import {
  RANDOM_ALGO_VERSION,
  createAttributeStream,
  diffRegionSummaries,
  summarizeRegionTransforms,
} from '../../sdk/random/index.mjs';

import {
  LAYOUTS,
  RENDER_RESOLUTIONS,
  buildInspectionDocument,
  buildQuadAssetGlb,
  cameraPose,
  encodeTexturePng,
  findLayout,
  mutableFaultBoxes,
  unclassifiedObjectNames,
} from './project_layouts.mjs';

export const ACCEPTANCE_SCHEMA_VERSION = '1.0.0';
export const APPROVAL_STATUS_TYPE = 'RequiresIndependentReview';
export const ACCEPTANCE_RUN_ID = 'run.c24.acceptance';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

class AcceptanceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AcceptanceError';
    this.code = code;
    this.details = details;
  }
}

// -----------------------------------------------------------------------------------------------
// Generic helpers
// -----------------------------------------------------------------------------------------------

export function digestOfBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export function digestOfFile(filePath) {
  return digestOfBytes(readFileSync(filePath));
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function relativePathOf(baseDirectory, target) {
  return path.relative(baseDirectory, target).split(path.sep).join('/');
}

function expectOk(result, label) {
  if (result === null || typeof result !== 'object' || result.statusType !== 'Ok') {
    const diagnostics = result?.diagnostics ?? [];
    throw new AcceptanceError(
      'ContractRejected',
      `${label} was rejected: ${diagnostics.map((entry) => `${entry.code}: ${entry.message}`).join('; ')}`,
      { label, diagnostics },
    );
  }
  return result.value;
}

function expectStatus(value, expected, label) {
  if (value?.statusType !== expected) {
    throw new AcceptanceError(
      'UnexpectedStatus',
      `${label} is ${String(value?.statusType)} (${String(value?.code)}), expected ${expected}: ` +
        JSON.stringify(value?.diagnostics ?? value?.findings ?? value?.failures ?? []).slice(0, 3000),
      { label, observedStatusType: value?.statusType ?? null },
    );
  }
  return value;
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8' });
}

async function runStage(stages, stageId, work) {
  const startedAt = performance.now();
  const value = await work();
  const durationMs = roundMs(performance.now() - startedAt);
  stages.push({ stageId, statusType: 'Completed', durationMs, summary: value?.summary ?? null });
  return { ...value, durationMs };
}

// -----------------------------------------------------------------------------------------------
// Blocked report: a missing tool is a reported outcome, not a skipped step
// -----------------------------------------------------------------------------------------------

function blockedReport(tool, startedAt, extra = {}) {
  return {
    reportType: 'C24WorkflowAcceptance',
    schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
    statusType: 'BlockedToolUnavailable',
    code: 'ToolMissing',
    approvalStatusType: APPROVAL_STATUS_TYPE,
    message: tool.diagnostic?.message ?? 'no Blender executable was reachable',
    blocker: {
      statusType: 'BlockedToolUnavailable',
      reasonType: 'BlenderUnavailable',
      logicalId: 'blender',
      searchedSourceTypes: tool.searchedSourceTypes ?? [],
      diagnostic: tool.diagnostic ?? null,
    },
    tool: { logicalId: 'blender', found: false, sourceType: tool.sourceType ?? null },
    stages: [],
    timingsMs: { total: roundMs(performance.now() - startedAt) },
    produced: { directories: [], frames: 0, assemblies: 0, receipts: 0 },
    ...extra,
  };
}

// -----------------------------------------------------------------------------------------------
// Input materialisation: textures, the GLB asset tree and the catalog descriptors
// -----------------------------------------------------------------------------------------------

function materializeLayoutInputs(layout, root) {
  const inputsDirectory = path.join(root, 'inputs', layout.layoutId);
  const textureDirectory = path.join(inputsDirectory, 'textures');
  mkdirSync(textureDirectory, { recursive: true });
  const textures = [];
  for (const asset of layout.textureAssets) {
    const filePath = path.join(inputsDirectory, ...asset.relativePath.split('/'));
    mkdirSync(path.dirname(filePath), { recursive: true });
    const bytes = encodeTexturePng(asset.width, asset.height, asset.seed);
    writeFileSync(filePath, bytes);
    textures.push({
      ...asset,
      absolutePath: filePath,
      sha256: digestOfBytes(bytes),
      bytes: bytes.length,
    });
  }

  // One catalogued asset: a real GLB quad, the two texture channels and a machine readable licence.
  const assetRoot = path.join(root, 'assets', layout.layoutId);
  const bundleDirectory = path.join(assetRoot, 'props', 'bundle');
  mkdirSync(bundleDirectory, { recursive: true });
  const glbBytes = buildQuadAssetGlb();
  writeFileSync(path.join(bundleDirectory, 'bundle.glb'), glbBytes);
  for (const texture of textures) {
    copyFileSync(texture.absolutePath, path.join(bundleDirectory, path.basename(texture.relativePath)));
  }
  const license = {
    licenseId: `c24-${layout.layoutId.toLowerCase()}-internal`,
    grantedUses: ['InternalReview', 'AutomatedAcceptance'],
  };
  writeFileSync(path.join(bundleDirectory, 'license.json'), `${JSON.stringify(license, null, 2)}\n`);
  const dependencies = textures.map((texture) => ({
    relativePath: path.basename(texture.relativePath),
    roleType: texture.channel,
  }));
  const descriptor = {
    descriptorVersion: 1,
    assetName: `${layout.layoutId} deck panel bundle`,
    primaryPath: 'bundle.glb',
    formatType: 'glb',
    tags: ['panel', 'textured', layout.layoutId.toLowerCase()],
    bounds: { min: [-1, -1, 0], max: [1, 1, 0] },
    triangleCount: 2,
    dependencies,
    license: { recordPath: 'license.json' },
  };
  writeFileSync(path.join(bundleDirectory, 'bundle.asset.json'), `${JSON.stringify(descriptor, null, 2)}\n`);
  return {
    inputsDirectory,
    assetRoot,
    bundleDirectory,
    textures,
    glbPath: path.join(bundleDirectory, 'bundle.glb'),
    glbSha256: digestOfBytes(glbBytes),
    descriptor,
  };
}

// -----------------------------------------------------------------------------------------------
// C19 —isolated random streams per layout region
// -----------------------------------------------------------------------------------------------

function scatterInstances(layout, variant) {
  const instances = [];
  for (const region of layout.scatterRegions) {
    const isMutableRegion = region.instanceCount > 0 && region.regionId.endsWith(layout.layoutId === 'LayoutAlpha' ? 'span-seats' : 'ramp-edges');
    const count = variant === 'repaired' && isMutableRegion ? region.instanceCount + 2 : region.instanceCount;
    for (let index = 0; index < count; index += 1) {
      const instanceId = `${region.regionId}-plant-${String(index + 1).padStart(4, '0')}`;
      const spec = {
        algoVersion: RANDOM_ALGO_VERSION,
        projectSeed: `c24-acceptance-${layout.layoutId}`,
        regionId: region.regionId,
        instanceId,
        attributeId: 'scatter.transform',
      };
      const stream = createAttributeStream(spec);
      const yaw = stream.nextRange(-Math.PI, Math.PI);
      const scale = stream.nextRange(0.7, 1.4);
      const along = stream.nextRange(-1, 1);
      const lateral = stream.nextRange(-1, 1);
      instances.push({
        regionId: region.regionId,
        instanceId,
        displayName: `${region.displayName} ${index + 1}`,
        traversalIndex: index,
        transform: {
          location: [Number(along.toFixed(6)), Number(lateral.toFixed(6)), 0],
          rotation: [0, 0, Number(yaw.toFixed(6))],
          scale: [Number(scale.toFixed(6)), Number(scale.toFixed(6)), Number(scale.toFixed(6))],
        },
      });
    }
  }
  return instances;
}

// -----------------------------------------------------------------------------------------------
// C18 —target triangles and requests
// -----------------------------------------------------------------------------------------------

function boxTriangles({ objectName, center, halfExtents }) {
  const [cx, cy, cz] = center;
  const [hx, hy, hz] = halfExtents;
  const corners = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) corners.push([cx + sx * hx, cy + sy * hy, cz + sz * hz]);
    }
  }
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

function sceneTrianglesOf(layout, mutableVersion) {
  const focus = layout.focusBounds;
  const triangles = boxTriangles({
    objectName: layout.focusObjectName,
    center: (focus.min.map((value, index) => (value + focus.max[index]) / 2)),
    halfExtents: focus.min.map((value, index) => (focus.max[index] - value) / 2),
  });
  for (const box of mutableFaultBoxes(layout.layoutId, mutableVersion)) triangles.push(...boxTriangles(box));
  return triangles;
}

function coveragePolicy() {
  return {
    minimumObservationCount: 2,
    minimumAngularSeparationDegrees: 20,
    minimumVisibleRatio: 0.2,
    minimumUsableViewVisibleRatio: 0.05,
    maximumUsableViewOccludedRatio: 0.5,
    forbidSingleImageCoverage: true,
    minimumScreenFraction: 0.01,
    candidateFillFraction: 0.5,
    maximumProposalCount: 6,
  };
}

function coverageRequestFor(layout, sceneRevisionDigest, observations, surfaceSamples, resolution) {
  const focus = layout.focusBounds;
  return {
    requestVersion: '1.0.0',
    requestName: `coverage ${layout.layoutId}`,
    sceneRevisionDigest,
    targets: [
      {
        targetId: `${layout.layoutId.toLowerCase()}-focus`,
        objectName: layout.focusObjectName,
        sampleCount: surfaceSamples.length,
        requiredVisibleRatio: 0.2,
        requiredViewDirectionTypes: ['Front'],
        orientation: { frontAxis: [0, -1, 0], upAxis: [0, 0, 1] },
        surfaceSamples: surfaceSamples.map((sample) => ({ point: sample.point, normal: sample.normal })),
      },
    ],
    route: null,
    observations,
    coveragePolicy: coveragePolicy(),
    candidateCamera: {
      focalLengthMm: 35,
      sensorWidthMm: 36,
      sensorHeightMm: 24,
      sensorFitType: 'AUTO',
      clipStart: 0.1,
      clipEnd: 200,
      resolution: { width: resolution.width, height: resolution.height },
    },
  };
}

function observationOf(layout, observationId, sceneRevisionDigest, cameraId, resolution) {
  return {
    observationId,
    cameraPose: null,
    cameraName: layout.cameras.find((entry) => entry.cameraId === cameraId).name,
    frameSceneRevisionDigest: sceneRevisionDigest,
    arrivalEventSucceeded: observationId.includes('arrival'),
    resolution: { width: resolution.width, height: resolution.height },
  };
}

// -----------------------------------------------------------------------------------------------
// C10 —dispatch fixture: a real C11 build runs inside a dispatched attempt
// -----------------------------------------------------------------------------------------------

const NOTE_TYPE = Object.freeze({
  id: 'c24.note',
  version: '1.0.0',
  semantics: sha256Utf8('c24:type:note'),
  storageType: 'Inline',
  shape: { shapeType: 'Text' },
});
const BLEND_TYPE = Object.freeze({ id: 'c24.blend', version: '1.0.0', semantics: sha256Utf8('c24:type:blend'), storageType: 'Artifact' });
const FRAME_TYPE = Object.freeze({ id: 'c24.frame', version: '1.0.0', semantics: sha256Utf8('c24:type:frame'), storageType: 'Artifact' });
const REPORT_TYPE = Object.freeze({ id: 'c24.report', version: '1.0.0', semantics: sha256Utf8('c24:type:report'), storageType: 'Artifact' });
const TYPE_REF_NOTE = Object.freeze({ id: NOTE_TYPE.id, version: NOTE_TYPE.version, digest: canonicalDigest(NOTE_TYPE) });
const TYPE_REF_BLEND = Object.freeze({ id: BLEND_TYPE.id, version: BLEND_TYPE.version, digest: canonicalDigest(BLEND_TYPE) });
const TYPE_REF_FRAME = Object.freeze({ id: FRAME_TYPE.id, version: FRAME_TYPE.version, digest: canonicalDigest(FRAME_TYPE) });
const TYPE_REF_REPORT = Object.freeze({ id: REPORT_TYPE.id, version: REPORT_TYPE.version, digest: canonicalDigest(REPORT_TYPE) });

const C24_OPERATOR_BLEND = Object.freeze({
  id: 'c24.build.blend',
  version: '1.0.0',
  semantics: sha256Utf8('c24:semantics:build.blend'),
  inputs: { source: { type: computeRef(NOTE_TYPE), optional: false } },
  outputs: { result: { type: computeRef(BLEND_TYPE), optional: false } },
  effectType: 'Compute',
});

function dispatchProvider(environment) {
  return {
    manifest: sha256Utf8('c24:provider:manifest'),
    packageDigest: sha256Utf8('c24:provider:package'),
    offerId: 'offer.c24.build',
    environment,
  };
}

function dispatchPlanFor(taskId) {
  return {
    contracts: {
      types: [NOTE_TYPE, BLEND_TYPE],
      operators: [C24_OPERATOR_BLEND],
    },
    plan: {
      budget: { attempts: 16 },
      tasks: [
        {
          taskId,
          need: { operator: computeRef(C24_OPERATOR_BLEND), features: [] },
          inputs: {
            source: {
              sourceType: 'Value',
              value: { type: computeRef(NOTE_TYPE), storageType: 'Inline', value: `build ${taskId}` },
            },
          },
          after: [],
          reads: [],
          requires: [],
          maxAttempts: 1,
          timeoutMs: 600000,
        },
      ],
    },
  };
}

function dispatchExecutor(blenderPath, timeoutMs) {
  const calls = [];
  return {
    calls,
    async run(context) {
      calls.push({ dispatchId: context.dispatchId, taskId: context.taskId, attemptId: context.attemptId });
      const execution = context.execution ?? {};
      const built = await executeBlenderBuild({
        recipe: execution.recipe,
        recipeDirectory: execution.recipeDirectory,
        outputDirectory: execution.outputDirectory,
        outputFileName: execution.outputFileName,
        blenderPath,
        timeoutMs,
      });
      if (built.statusType !== 'Produced') {
        return {
          statusType: 'Failed',
          diagnostics: [
            {
              code: built.code ?? 'BuildFailed',
              severityType: 'Error',
              message: `the part build did not produce a verified project: ${JSON.stringify(built.lossReport?.entries ?? []).slice(0, 2000)}`,
            },
          ],
          usage: {
            actualCost: {
              costStatusType: 'Measured',
              values: { wallMs: built.durationMs ?? 0 },
              measuredAt: new Date().toISOString(),
              sourceType: 'MeasuredWallClock',
            },
          },
        };
      }
      return {
        statusType: 'Succeeded',
        diagnostics: [],
        outcome: { statusType: 'Produced', outputs: {}, diagnostics: [] },
        usage: {
          actualCost: {
            costStatusType: 'Measured',
            values: { wallMs: built.durationMs ?? 0, budgetUnits: 1 },
            measuredAt: new Date().toISOString(),
            sourceType: 'MeasuredWallClock',
          },
        },
      };
    },
    async suspend() {
      return { received: true };
    },
    async cancel() {
      return { received: true };
    },
  };
}

function createDispatchHarness(blenderPath, timeoutMs, provider) {
  const pool = createQuotaPool({
    devices: [
      { deviceId: 'cpu:0', capacity: { workerSlots: 4, ramMib: 32768, cpuCores: 16 } },
      { deviceId: 'gpu:0', capacity: { vramMib: 12288, workerSlots: 2 } },
    ],
  });
  const ledger = createCostLedger();
  const gate = createPolicyGate({
    allowedProviders: [provider],
    toolBindings: [{ toolId: 'blender', statusType: 'Verified' }],
    providerPermissions: { [provider.offerId]: ['ExecuteTool', 'ReadInput'] },
    allowedWritePaths: ['staging'],
    dataEgressType: 'LocalOnly',
  });
  const executor = dispatchExecutor(blenderPath, timeoutMs);
  const dispatcher = createDispatcher({
    policyGate: gate,
    selector: createSelector(),
    quotaPool: pool,
    costLedger: ledger,
    executor,
  });
  return { provider, pool, ledger, gate, executor, dispatcher };
}

// -----------------------------------------------------------------------------------------------
// C05 —evidence receipts and lineage
// -----------------------------------------------------------------------------------------------

async function sealFile(store, filePath, dependencies = []) {
  const sorted = [...new Set(dependencies)].sort();
  return store.sealArtifact(readFileSync(filePath), sorted);
}

async function recordReceipt(service, options) {
  const { attemptId, taskId, operator, provider, inputRef, outputRef, outputType, inputType } = options;
  // A receipt binds the frozen operator reference, not the operator definition: the definition's
  // environment inputs belong to the dispatch plan, the digest only names identity and semantics.
  const operatorRef = operator.semantics === undefined ? operator : computeRef(operator);
  const attempt = { runId: ACCEPTANCE_RUN_ID, taskId, attemptId, planRevision: 1 };
  const inputs = {};
  if (inputRef !== undefined) {
    inputs.source = { type: inputType ?? TYPE_REF_BLEND, storageType: 'Artifact', artifact: inputRef };
  }
  if (options.inputs !== undefined) Object.assign(inputs, options.inputs);
  const resultOutputs = {};
  if (outputRef !== undefined) resultOutputs.out = { type: outputType ?? TYPE_REF_BLEND, storageType: 'Artifact', artifact: outputRef };
  const receipt = {
    attempt,
    operator: operatorRef,
    provider,
    actorId: 'host_c24',
    inputs,
    grantId: `grant.${attemptId}`,
    digest: computeComputeKey({ operator: operatorRef, provider, inputs }),
    resolutionType: 'Executed',
    dispositionType: 'Accepted',
    diagnostics: [],
    result: {
      statusType: 'Produced',
      outputs: resultOutputs,
      diagnostics: [],
      ...(outputRef === undefined ? {} : { artifacts: [outputRef] }),
    },
  };
  expectOk(await service.recordReceipt(attempt, receipt, { actorId: 'host_c24' }), `recordReceipt(${attemptId})`);
  return attempt;
}

// -----------------------------------------------------------------------------------------------
// C07 —a scheduler run that is restarted and recovered
// -----------------------------------------------------------------------------------------------

function runtimeFixture() {
  const noteType = RUNTIME_NOTE_TYPE;
  const composeOperator = {
    id: 'c24.runtime.compose',
    version: '1.0.0',
    semantics: sha256Utf8('c24:runtime:operator:compose'),
    inputs: { source: { type: computeRef(noteType), optional: false } },
    outputs: { result: { type: computeRef(noteType), optional: false } },
    effectType: 'Compute',
  };
  const manifest = {
    pluginId: 'plugin.c24.runtime',
    version: '1.0.0',
    protocols: ['studio.operator/1.0'],
    offers: [
      {
        offerId: 'offer.c24.runtime.compose',
        operator: computeRef(composeOperator),
        features: [],
        repeatabilityType: 'Deterministic',
        commitType: 'None',
      },
    ],
  };
  const provider = {
    manifest: canonicalDigest(manifest),
    packageDigest: sha256Utf8('c24:runtime:package'),
    offerId: 'offer.c24.runtime.compose',
    environment: sha256Utf8('c24:runtime:environment'),
  };
  const tasks = ['task.c24.recover.one', 'task.c24.recover.two'].map((taskId) => ({
    taskId,
    need: { operator: computeRef(composeOperator), features: [] },
    inputs: {
      source: {
        sourceType: 'Value',
        value: { type: computeRef(noteType), storageType: 'Inline', value: `runtime ${taskId}` },
      },
    },
    after: [],
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 60000,
  }));
  return {
    catalog: { contracts: { types: [noteType], operators: [composeOperator] }, manifests: [manifest], providers: [provider] },
    plan: { tasks, budget: { attempts: 8 } },
    provider,
    noteType,
  };
}

function runtimeExecutors() {
  const calls = [];
  return {
    calls,
    resolveExecutor(provider) {
      if (provider.offerId !== 'offer.c24.runtime.compose') throw new Error('unexpected offer');
      return {
        async execute(request) {
          calls.push({ taskId: request.taskId, attemptId: request.attemptId, at: new Date().toISOString() });
          return {
            statusType: 'Produced',
            outputs: {
              result: {
                type: runnerNoteTypeRef(),
                storageType: 'Inline',
                value: `recovered output for ${request.taskId}`,
              },
            },
            diagnostics: [],
          };
        },
        async suspend() {
          return { received: true };
        },
        async cancel() {
          return { received: true };
        },
      };
    },
  };
}

const RUNTIME_NOTE_TYPE = Object.freeze({
  id: 'c24.runtime.note',
  version: '1.0.0',
  semantics: sha256Utf8('c24:runtime:type:note'),
  storageType: 'Inline',
  shape: { shapeType: 'Text' },
});

function runnerNoteTypeRef() {
  return computeRef(RUNTIME_NOTE_TYPE);
}

async function driveRuntime(runtime, runId, commandPrefix) {
  for (let round = 0; round < 8; round += 1) {
    expectOk(await runtime.runUntilQuiescent(runId), 'runUntilQuiescent');
    const view = expectOk(await runtime.inspect(runId), 'inspect');
    if (view.statusType === 'Closed') return view;
    const suspended = Object.entries(view.tasks)
      .filter(([, state]) => state === 'Suspended')
      .map(([taskId]) => taskId);
    const authorizationGaps = [];
    for (const taskId of suspended) {
      const inspection = expectOk(await runtime.inspectGap(runId, taskId), 'inspectGap');
      if (inspection.gap !== null && inspection.gap.gapType === 'AuthorizationMissing') authorizationGaps.push(taskId);
    }
    if (authorizationGaps.length === 0) return view;
    for (const taskId of authorizationGaps) {
      const request = expectOk(await runtime.grantRequest(runId, taskId), 'grantRequest');
      const grant = {
        grantId: `grant.${taskId}.${round + 1}`,
        runId: request.runId,
        taskId: request.taskId,
        provider: request.provider,
        subject: request.subject,
        permissions: [request.permission],
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        issuerId: 'host_c24',
      };
      const beforeBind = expectOk(await runtime.inspect(runId), 'inspect');
      expectOk(
        await runtime.bind({ commandId: `${commandPrefix}-bind-${taskId}-${round}`, runId, expectedSeq: beforeBind.seq }, grant),
        'bind',
      );
      const beforeResume = expectOk(await runtime.inspect(runId), 'inspect');
      expectOk(
        await runtime.resume({ commandId: `${commandPrefix}-resume-${taskId}-${round}`, runId, expectedSeq: beforeResume.seq }, taskId),
        'resume',
      );
    }
  }
  throw new AcceptanceError('RuntimeLoop', 'the runtime driver did not converge within 8 rounds');
}

// -----------------------------------------------------------------------------------------------
// C20 —revision nodes derived from the real artifacts
// -----------------------------------------------------------------------------------------------

function revisionNode(options) {
  return {
    nodeId: options.nodeId,
    operator: { operatorId: `operator.${options.nodeId}`, version: '1.0.0' },
    provider: { providerId: 'provider.c24.acceptance', packageDigest: sha256Utf8('c24:provider:package') },
    inputs: options.inputs ?? {},
    toolBinding: options.toolBinding ?? null,
    dependencies: options.dependencies ?? [],
    externalAssets: options.externalAssets ?? [],
    observedMaterials: options.observedMaterials ?? [],
    spatialObservation: options.spatialObservation ?? null,
    repeatabilityType: 'Deterministic',
    protectedRegionIds: options.protectedRegionIds ?? [],
    semanticDigest: options.semanticDigest,
    contentDigest: options.contentDigest,
  };
}

function dataInputDependency(targetNodeId, contentDigest) {
  return {
    dependencyId: `DataInput:${targetNodeId}`,
    dependencyType: 'DataInput',
    targetNodeId,
    contentDigest,
  };
}

function cacheEntryFor(node, now, expiresAt) {
  return {
    nodeId: node.nodeId,
    cacheEntryId: `cache.${node.nodeId}`,
    computeKeyDigest: computeNodeKeyDigest(node),
    contentDigest: node.contentDigest,
    verifiedContentDigest: node.contentDigest,
    integrityType: 'Verified',
    expiresAt,
    verifiedAt: now,
  };
}

// -----------------------------------------------------------------------------------------------
// C13 frame evidence and C14 comparison documents
// -----------------------------------------------------------------------------------------------

function frameFactsOf(result, layout) {
  const frames = [];
  for (const frame of result.frames) {
    const summary = {
      path: frame.framePath,
      sha256: digestOfFile(frame.framePath),
      bytes: statSync(frame.framePath).size,
      width: frame.frameResolution?.width ?? null,
      height: frame.frameResolution?.height ?? null,
    };
    if (summary.sha256 !== frame.frameSha256) {
      throw new AcceptanceError(
        'FrameBytesChanged',
        `the frame ${frame.conditionKey} hashes to ${summary.sha256} but the experiment recorded ${frame.frameSha256}`,
      );
    }
    frames.push({
      ...frame,
      layoutId: layout.layoutId,
      observedSha256: summary.sha256,
      observedBytes: summary.bytes,
    });
  }
  return frames;
}

function comparisonRequestFor(layouts, framesByRevision) {
  const revisions = [
    { revisionId: 'rev-before', label: 'baseline candidate', roleType: 'Before' },
    { revisionId: 'rev-after', label: 'repaired candidate', roleType: 'After' },
  ];
  const views = [];
  const frames = [];
  for (const layout of layouts) {
    for (const camera of layout.cameras) {
      views.push({
        viewId: `${layout.layoutId.toLowerCase()}-${camera.cameraId}`,
        cameraId: camera.name,
        label: `${layout.layoutId} ${camera.cameraId}`,
      });
    }
  }
  for (const [revisionId, entries] of Object.entries(framesByRevision)) {
    for (const entry of entries) {
      const layout = findLayout(entry.layoutId);
      frames.push({
        frameId: `${entry.layoutId.toLowerCase()}-${entry.levelId}-${entry.cameraId}-${revisionId === 'rev-before' ? 'before' : 'after'}`,
        revisionId,
        viewId: `${entry.layoutId.toLowerCase()}-${entry.cameraId}`,
        cameraId: entry.cameraName,
        conditionKey: entry.levelId,
        assetPath: entry.assetPath,
        approvedForShare: true,
        sha256: entry.sha256,
        bytes: entry.bytes,
        mimeType: 'image/png',
        conditions: {
          revisionId,
          resolution: { width: entry.width, height: entry.height },
          samples: entry.samples,
          colorTransform: 'AgX',
          viewTransform: 'AgX',
          displayDevice: 'sRGB',
          exposure: 0,
          factors: { level: entry.levelId, layout: layout.layoutId },
        },
      });
    }
  }
  return {
    requestType: 'FrameComparisonRequest',
    title: 'C24 before / after comparison',
    revisions,
    views,
    frames,
  };
}

// -----------------------------------------------------------------------------------------------
// The runner
// -----------------------------------------------------------------------------------------------

// Resolve once. An explicit directory is a binding, so even a missing installation
// must not fall through to a different executable on the machine.
export function resolveAcceptanceBlender(options = {}) {
  if (options.blenderDir === undefined || options.blenderDir === null) {
    return detectBlenderBinary({ environment: options.environment, binaryPath: options.blenderPath });
  }
  const directory = typeof options.blenderDir === 'string' ? options.blenderDir.trim() : '';
  const result = detectBlenderBinary({
    environment: directory ? { MAHO_BLENDER_DIR: path.resolve(directory) } : {},
  });
  const found = result.statusType === 'Found';
  return {
    ...result,
    sourceType: found ? 'ExplicitDirectory' : null,
    searchedSourceTypes: ['ExplicitDirectory'],
    diagnostics: found ? [] : [{
      code: 'ToolMissing', severityType: 'Error', message: 'no Blender executable found in the requested installation directory',
    }],
  };
}

export async function runAcceptanceWorkflow(options = {}) {
  const startedAt = performance.now();
  const detection = resolveAcceptanceBlender(options);
  if (detection.statusType !== 'Found') {
    return blockedReport(
      {
        searchedSourceTypes: detection.searchedSourceTypes ?? [],
        sourceType: detection.sourceType ?? null,
        diagnostic: detection.diagnostics?.[0] ?? null,
      },
      startedAt,
    );
  }
  const blenderPath = path.resolve(detection.binaryPath);
  const environment = { ...(options.environment ?? process.env), MAHO_BLENDER_BIN: blenderPath };
  const timeoutMs = options.timeoutMs ?? 600000;
  const ownsWorkDirectory = typeof options.workDirectory !== 'string';
  const workRoot = ownsWorkDirectory ? mkdtempSync(path.join(os.tmpdir(), 'maho c24 acceptance ')) : options.workDirectory;
  const outDirectory = path.resolve(options.outDir ?? path.join(workRoot, 'out'));
  mkdirSync(outDirectory, { recursive: true });

  const stages = [];
  const startedClock = new Date().toISOString();
  const layouts = options.layoutIds === undefined
    ? [...LAYOUTS]
    : options.layoutIds.map((layoutId) => findLayout(layoutId));

  try {
    const result = await executeWorkflow({
      layouts,
      workRoot,
      outDirectory,
      blenderPath,
      environment,
      timeoutMs,
      stages,
      startedAt,
      startedClock,
      toolDetection: {
        sourceType: detection.sourceType ?? null,
        searchedSourceTypes: detection.searchedSourceTypes ?? [],
      },
    });
    return result;
  } catch (error) {
    return {
      reportType: 'C24WorkflowAcceptance',
      schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
      statusType: 'Failed',
      code: error instanceof AcceptanceError ? error.code : 'AcceptanceWorkflowFailed',
      approvalStatusType: APPROVAL_STATUS_TYPE,
      message: error instanceof Error ? error.message : String(error),
      details: error instanceof AcceptanceError ? error.details : {},
      generatedAt: new Date().toISOString(),
      startedAt: startedClock,
      tool: { logicalId: 'blender', found: true, sourceType: detection.sourceType ?? null },
      stages,
      timingsMs: Object.fromEntries(stages.map((stage) => [stage.stageId, stage.durationMs])),
      produced: { directories: [], frames: 0, assemblies: 0, receipts: 0 },
    };
  } finally {
    if (ownsWorkDirectory && options.keepWorkDirectory !== true && options.outDir !== undefined) {
      rmSync(workRoot, { recursive: true, force: true });
    }
  }
}

async function executeWorkflow(context) {
  const { layouts, workRoot, outDirectory, blenderPath, environment, timeoutMs, stages, startedAt, startedClock } =
    context;

  // ---- stage 1: read only discovery plus a non applied setup plan ----------------------------
  const discovery = await runStage(stages, 'EnvironmentDiscovery', async () => {
    // Probe the exact executable handed to the production plugins.
    const result = await discoverEnvironment({
      tools: [
        {
          logicalId: 'blender',
          toolType: 'GenericTool',
          displayName: 'Blender',
          searchNames: [path.basename(blenderPath)],
          versionArgs: ['--version'],
          versionRegex: 'Blender\\s+(\\d+\\.\\d+\\.\\d+)',
          smokeTest: {
            args: ['--background', '--factory-startup', '--python-exit-code', '3', '--python-expr', 'print("C24_DISCOVERY_SMOKE_OK")'],
            expectMarker: 'C24_DISCOVERY_SMOKE_OK',
            timeoutMs: 60000,
          },
          managementType: 'UserManaged',
        },
      ],
      searchPaths: [path.dirname(blenderPath)],
      usePathEnvironment: false,
      targetDirectory: workRoot,
      timeoutMs: 20000,
      smokeTimeoutMs: 120000,
      includeMeasurementSamples: false,
    });
    const record = result.tools[0]?.record ?? null;
    if (record === null || record.availabilityType !== 'Ready' || record.statusType !== 'Runnable') {
      throw new AcceptanceError(
        'DiscoveryNotReady',
        `the read only discovery did not find a runnable Blender: ${JSON.stringify(record?.diagnostics ?? []).slice(0, 1200)}`,
      );
    }
    if (result.tools[0].local.executablePath !== blenderPath || record.executableDigest !== await sha256File(blenderPath)) {
      throw new AcceptanceError('BlenderIdentityMismatch', 'the probed executable differs from the selected Blender');
    }
    return {
      summary: {
        executableDigest: record.executableDigest,
        environmentDigest: result.environmentDigest,
        availabilityType: result.availabilityType,
        blenderVersion: record.version ?? null,
        toolSourceType: record.sourceType ?? null,
      },
      discovery: result,
    };
  });

  const tool = {
    logicalId: 'blender',
    found: true,
    sourceType: context.toolDetection.sourceType,
    version: discovery.summary.blenderVersion,
    executableDigest: discovery.summary.executableDigest,
    searchedSourceTypes: context.toolDetection.searchedSourceTypes,
  };

  const setupPlan = await runStage(stages, 'SetupPlanPreview', async () => {
    const managedPrefix = path.join(workRoot, 'managed');
    const plan = createSetupPlan(
      discovery.discovery,
      {
        profileType: 'Authoring3D',
        managedPrefix,
        components: [
          { componentId: 'blender-binding', componentType: 'ToolBinding', bindingId: 'blender-binding', requiresToolId: 'blender' },
        ],
        approvedLicenses: [],
      },
      { now: new Date().toISOString() },
    );
    if (plan.networkTransferAllowed !== false) {
      throw new AcceptanceError('SetupPlanNetwork', 'the setup plan must never allow a network transfer');
    }
    if (existsSync(managedPrefix)) {
      throw new AcceptanceError('SetupPlanApplied', 'planning wrote into the managed prefix; planning must be read only');
    }
    return {
      summary: {
        statusType: plan.statusType,
        executable: plan.executable,
        planDigest: plan.planDigest,
        plannedActionCount: plan.plannedActions.length,
        managedPrefixUntouched: true,
      },
      planDigest: plan.planDigest,
      planStatusType: plan.statusType,
      requiredLicenses: plan.requiredLicenses,
    };
  });

  // ---- stage 2: content store, isolation and dispatch harness --------------------------------
  // One content store backs both the evidence journal and the artifacts, so a lineage traced from
  // a published digest re-reads the very bytes this run sealed.
  const evidence = await createEvidenceService({ root: path.join(workRoot, 'evidence-store') });
  const store = evidence.contentStore;
  expectOk(await evidence.openRun(ACCEPTANCE_RUN_ID), 'openRun');

  const materialized = new Map();
  for (const layout of layouts) materialized.set(layout.layoutId, materializeLayoutInputs(layout, workRoot));

  const isolation = createIsolationAuthority({ rootDir: path.join(workRoot, 'isolation') });
  const isolationSeals = new Map();
  const layoutManifests = new Map();
  const originalDigestsBefore = [];
  const provider = dispatchProvider(canonicalDigest({
    device: discovery.summary.environmentDigest, executable: tool.executableDigest,
  }));

  const isolationStage = await runStage(stages, 'IsolatedWriteSets', async () => {
    for (const layout of layouts) {
      const inputs = materialized.get(layout.layoutId);
      const layoutManifest = {
        manifestType: 'C24LayoutManifest',
        layoutId: layout.layoutId,
        routePoints: layout.routePoints,
        routeWidth: layout.routeWidth,
        clearanceHeight: layout.clearanceHeight,
        cameras: layout.cameras.map((camera) => ({ cameraId: camera.cameraId, name: camera.name })),
        parts: layout.parts.map((part) => ({
          partId: part.partId,
          roleType: part.roleType,
          recipeDigest: canonicalDigest(part.recipe ?? part.baselineRecipe),
        })),
        textures: inputs.textures.map((texture) => ({ imageName: texture.imageName, relativePath: texture.relativePath, sha256: texture.sha256 })),
      };
      layoutManifests.set(layout.layoutId, layoutManifest);
      const manifestBytes = Buffer.from(`${JSON.stringify(layoutManifest, null, 2)}\n`, 'utf8');
      const manifestRef = await store.sealArtifact(manifestBytes);
      layoutManifest.contentRef = manifestRef;
      originalDigestsBefore.push({
        layoutId: layout.layoutId,
        subjectType: 'LayoutManifest',
        subject: 'layout.json',
        sha256: manifestRef.content,
      });
      for (const texture of inputs.textures) {
        originalDigestsBefore.push({
          layoutId: layout.layoutId,
          subjectType: 'ExternalTexture',
          subject: texture.relativePath,
          sha256: texture.sha256,
        });
      }
      const baseline = [
        { relativePath: 'layout.json', content: manifestBytes },
        ...inputs.textures.map((texture) => ({
          relativePath: texture.relativePath,
          sourcePath: texture.absolutePath,
        })),
      ];
      const workspace = expectOk(
        isolation.createWorkspace({
          attemptId: `attempt.${layout.layoutId}`,
          allowedWritePaths: ['staging'],
          baseline,
        }),
        'createWorkspace',
      );
      expectOk(
        isolation.writeFile(
          workspace,
          'staging/order.json',
          `${JSON.stringify({ layoutId: layout.layoutId, partIds: layout.parts.map((part) => part.partId) }, null, 2)}\n`,
        ),
        'writeFile',
      );
      const written = expectOk(isolation.readFile(workspace, 'staging/order.json'), 'readFile');
      expectOk(isolation.verifyOriginals(workspace), 'verifyOriginals');
      const seal = expectOk(isolation.sealCandidate(workspace), 'sealCandidate');
      const verified = expectOk(isolation.verifySeal(seal), 'verifySeal');
      if (verified.changeSetDigest !== seal.changeSetDigest) {
        throw new AcceptanceError('SealMismatch', 'the isolation seal does not describe the candidate work tree');
      }
      isolationSeals.set(layout.layoutId, { seal, written, workspaceRoot: workspace.rootPath, workspace });
    }
    return {
      summary: {
        workspaceCount: layouts.length,
        sealedCandidates: isolationSeals.size,
        originalCount: originalDigestsBefore.length,
      },
    };
  });

  const dispatch = createDispatchHarness(blenderPath, timeoutMs, provider);
  const dispatchStage = await runStage(stages, 'DispatchedPartBuilds', async () => {
    const parts = new Map();
    for (const layout of layouts) {
      parts.set(layout.layoutId, new Map());
      for (const part of layout.parts) {
        const recipe = part.recipe ?? part.baselineRecipe;
        const outputDirectory = path.join(workRoot, 'builds', layout.layoutId, `${part.partId}-baseline`);
        const taskId = `task.${layout.layoutId}.${part.partId}`.replace(/[^A-Za-z0-9._-]/g, '_');
        const request = {
          dispatchId: `dispatch.${layout.layoutId}.${part.partId}.baseline`,
          runId: ACCEPTANCE_RUN_ID,
          taskId,
          attemptId: `attempt.${layout.layoutId}.${part.partId}.baseline`,
          plan: dispatchPlanFor(taskId),
          selection: { resolution: { statusType: 'Bound', provider: dispatch.provider }, policy: { policyType: 'DeterministicFirst' }, metadata: {} },
          requiredTools: ['blender'],
          permissions: ['ExecuteTool', 'ReadInput'],
          dataEgressType: 'LocalOnly',
          providerEgressType: 'Local',
          requestedWritePaths: ['staging'],
          assets: [],
          resource: { deviceId: 'cpu:0', reserved: { workerSlots: 1, ramMib: 1024 }, priority: 1 },
          estimatedLimit: { wallMs: timeoutMs, budgetUnits: 2 },
          execution: {
            layoutId: layout.layoutId,
            partId: part.partId,
            recipe,
            recipeDirectory: materialized.get(layout.layoutId).inputsDirectory,
            outputDirectory,
            outputFileName: `${part.partId}.blend`,
          },
        };
        const settled = expectOk(await dispatch.dispatcher.dispatchAndSettle(request), `dispatch ${taskId}`);
        if (settled.record.stateType !== 'Succeeded') {
          throw new AcceptanceError(
            'DispatchFailed',
            `the dispatched build of ${part.partId} is ${settled.record.stateType}: ` +
              JSON.stringify(settled.record.diagnostics ?? []).slice(0, 2000),
          );
        }
        const blendPath = path.join(outputDirectory, `${part.partId}.blend`);
        if (!existsSync(blendPath)) {
          throw new AcceptanceError('BuildMissing', `the dispatched build of ${part.partId} produced no project`);
        }
        const readback = await readbackBlenderProject({
          blendPath,
          readbackPath: path.join(outputDirectory, `${part.partId}.readback.json`),
          blenderPath,
          timeoutMs,
        });
        expectStatus(readback, 'Readable', `readback of ${part.partId}`);
        const meshObjects = readback.readback.objects
          .filter((entry) => entry.objectType === 'MESH')
          .map((entry) => entry.name)
          .sort();
        const shasum = await sha256File(blendPath);
        const bytes = statSync(blendPath).size;
        const ref = await sealFile(store, blendPath, [layoutManifests.get(layout.layoutId).contentRef.content]);
        if (ref.content !== shasum) {
          throw new AcceptanceError('BlendSealMismatch', `the sealed bytes of ${part.partId} do not hash to the file on disk`);
        }
        await recordReceipt(evidence, {
          attemptId: request.attemptId,
          taskId,
          operator: C24_OPERATOR_BLEND,
          provider,
          inputRef: layoutManifests.get(layout.layoutId).contentRef,
          outputRef: ref,
          outputType: TYPE_REF_BLEND,
        });
        parts.get(layout.layoutId).set(part.partId, {
          partId: part.partId,
          roleType: part.roleType,
          blendPath,
          sha256: shasum,
          bytes,
          meshObjects,
          readback: readback.readback,
          ref,
        });
        originalDigestsBefore.push({
          layoutId: layout.layoutId,
          subjectType: 'PartProject',
          subject: partKey(layout.layoutId, part.partId),
          sha256: shasum,
        });
      }
    }
    return {
      summary: {
        dispatchCount: dispatch.dispatcher.summary().dispatchCount,
        executorCallCount: dispatch.executor.calls.length,
        costRecordCount: dispatch.ledger.listRecords().length,
        parts: [...parts.values()].reduce((total, map) => total + map.size, 0),
      },
      parts,
    };
  });

  // ---- stage 3: multi part assembly and independent verification -----------------------------
  const assemblies = new Map();
  const assemblyStage = await runStage(stages, 'AssemblyAndMaterialRecovery', async () => {
    const counter = { assemblies: 0 };
    for (const layout of layouts) {
      const parts = dispatchStage.parts.get(layout.layoutId);
      const assembly = await assembleLayout({
        layout,
        parts,
        outputDirectory: path.join(workRoot, 'assemblies', layout.layoutId),
        blenderPath,
        timeoutMs,
        specDirectory: workRoot,
      });
      counter.assemblies += 1;
      const assemblyRef = await sealFile(store, assembly.assemblyPath, [
        ...[...parts.values()].map((part) => part.ref.content),
      ]);
      const operator = {
        id: 'c24.assemble',
        version: '1.0.0',
        semantics: sha256Utf8('c24:semantics:assemble'),
        inputs: {},
        outputs: { result: { type: computeRef(BLEND_TYPE), optional: false } },
        effectType: 'Compute',
      };
      const inputs = {};
      let index = 0;
      for (const part of [...parts.values()].sort((left, right) => (left.partId < right.partId ? -1 : 1))) {
        inputs[`part${index}`] = { type: TYPE_REF_BLEND, storageType: 'Artifact', artifact: part.ref };
        index += 1;
      }
      await recordReceipt(evidence, {
        attemptId: `attempt.${layout.layoutId}.assembly.baseline`,
        taskId: `task.${layout.layoutId}.assembly`,
        operator,
        provider,
        inputs,
        outputRef: assembly.ref ?? assemblyRef,
        outputType: TYPE_REF_BLEND,
      });
      assembly.ref = assemblyRef;
      assemblies.set(layout.layoutId, assembly);
    }

    // C16 + C17 material recovery on each layout's catalogued asset.
    const materialRecovery = [];
    for (const layout of layouts) {
      const inputs = materialized.get(layout.layoutId);
      const repository = createLocalFileRepository({ endpointId: `c24-${layout.layoutId.toLowerCase()}`, rootDir: inputs.assetRoot });
      expectOk(repository, 'createLocalFileRepository');
      const catalog = expectOk(await buildAssetCatalog([repository.value]), 'buildAssetCatalog');
      const hits = expectOk(
        queryAssetCatalog(catalog, { tags: ['panel'], formats: ['glb'], usabilityType: 'Ready' }),
        'queryAssetCatalog',
      );
      if (hits.length !== 1) throw new AcceptanceError('CatalogQuery', `expected one catalogued panel asset, received ${hits.length}`);
      const entry = hits[0];
      const verifiedEntry = expectOk(await verifyAssetEntry(entry, [repository.value]), 'verifyAssetEntry');
      const bindingTable = {
        tableVersion: 1,
        assetId: entry.assetId,
        slots: [
          {
            slotIndex: 0,
            materialName: 'PanelSlot',
            modeType: 'Textured',
            alphaModeType: 'Opaque',
            doubleSided: false,
            baseColorFactor: [1, 1, 1, 1],
            textures: Object.fromEntries(
              inputs.textures.map((texture) => [
                texture.channel,
                {
                  assetId: entry.assetId,
                  contentDigest: texture.sha256,
                  sourceOrigin: { endpointId: repository.value.endpointId, relativePath: `props/bundle/${path.basename(texture.relativePath)}` },
                  colorSpaceType: texture.channel === 'BaseColor' ? 'sRGB' : 'NonColor',
                  uvChannel: 0,
                  sampler: { magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 },
                  displayName: path.basename(texture.relativePath),
                  ...(texture.channel === 'Normal' ? { scale: 1 } : {}),
                },
              ]),
            ),
          },
        ],
      };
      const rebuild = await rebuildMaterialBindings({
        sourceGlbPath: inputs.glbPath,
        bindingTable,
        outputDirectory: path.join(workRoot, 'rebuilds', layout.layoutId),
        texturePort: repository.value,
        readback: { blenderPath, timeoutMs, environment },
      });
      expectStatus(rebuild, 'Rebuilt', `material rebuild for ${layout.layoutId}`);
      if (rebuild.semanticLossReport.counts.error !== 0 || rebuild.semanticLossReport.counts.warning !== 0) {
        throw new AcceptanceError(
          'MaterialLoss',
          `the material rebuild reported losses: ${JSON.stringify(rebuild.semanticLossReport.entries).slice(0, 2000)}`,
        );
      }
      materialRecovery.push({
        layoutId: layout.layoutId,
        assetId: entry.assetId,
        catalogDigest: catalog.catalogDigest,
        packedSha256: rebuild.packed.contentDigest,
        packedBytes: rebuild.packed.bytes,
        processRoles: rebuild.processes.map((process) => process.roleType),
        blenderReadback: rebuild.verification.blenderReadback !== null,
        verifiedArtifact: verifiedEntry.artifactRef.content,
      });
    }
    return {
      summary: {
        assemblies: counter.assemblies,
        materialRebuilds: materialRecovery.length,
        rebuildProcesses: materialRecovery.reduce((total, entry) => total + entry.processRoles.length, 0),
      },
      materialRecovery,
    };
  });

  // ---- stage 4: real renders at two resolutions and two directions -------------------------
  const renders = { before: [], after: [] };
  const renderStage = await runStage(stages, 'RenderedObservations', async () => {
    const renderFrames = [];
    for (const layout of layouts) {
      const assembly = assemblies.get(layout.layoutId);
      for (const resolution of RENDER_RESOLUTIONS) {
        const experiment = await renderLayout({
          layout,
          assembly,
          resolution,
          outputDirectory: path.join(workRoot, 'renders', layout.layoutId, 'before', resolution.levelId),
          blenderPath,
          timeoutMs,
        });
        for (const frame of experiment.frames) {
          const sealed = await sealFile(store, frame.framePath, [assembly.ref.content]);
          await recordReceipt(evidence, {
            attemptId: `attempt.${layout.layoutId}.${resolution.levelId}.${frame.cameraName}.before`,
            taskId: `task.${layout.layoutId}.render.${resolution.levelId}`,
            operator: {
              id: 'c24.render',
              version: '1.0.0',
              semantics: sha256Utf8('c24:semantics:render'),
              inputs: {},
              outputs: { result: { type: computeRef(FRAME_TYPE), optional: false } },
              effectType: 'Observe',
            },
            provider,
            inputRef: assembly.ref,
            outputRef: sealed,
            outputType: TYPE_REF_FRAME,
          });
          renders.before.push({
            layoutId: layout.layoutId,
            revisionId: 'rev-before',
            levelId: resolution.levelId,
            width: resolution.width,
            height: resolution.height,
            samples: resolution.samples,
            cameraId: layout.cameras.find((camera) => camera.name === frame.cameraName).cameraId,
            cameraName: frame.cameraName,
            conditionKey: frame.conditionKey,
            framePath: frame.framePath,
            assetPath: relativePathOf(path.join(workRoot, 'renders'), frame.framePath),
            sha256: sealed.content,
            bytes: sealed.bytes,
            contentRef: sealed,
          });
          renderFrames.push({ layoutId: layout.layoutId, levelId: resolution.levelId, cameraId: layout.cameras.find((camera) => camera.name === frame.cameraName).cameraId, sha256: sealed.content });
        }
      }
    }
    return {
      summary: {
        frameCount: renderFrames.length,
        distinctFrames: new Set(renderFrames.map((frame) => frame.sha256)).size,
        resolutions: RENDER_RESOLUTIONS.map((resolution) => `${resolution.width}x${resolution.height}`),
      },
      frames: renderFrames,
    };
  });

  // The baseline evidence package: byte verification of the frames themselves.
  const baselineEvidence = await runStage(stages, 'BaselineEvidencePackage', async () => {
    const request = comparisonRequestFor(layouts, { 'rev-before': renders.before });
    request.revisions = [{ revisionId: 'rev-before', label: 'baseline candidate', roleType: 'Before' }];
    const directory = path.join(outDirectory, 'evidence', 'baseline-review');
    const portable = path.join(outDirectory, 'evidence', 'baseline-review.html');
    const built = await buildComparisonReport({
      input: request,
      assetRoot: path.join(workRoot, 'renders'),
      outDir: directory,
      portableOut: portable,
      at: new Date().toISOString(),
    });
    expectStatus(built, 'Ok', 'baseline comparison report');
    const embedded = verifyEmbeddedFrames(portable, renders.before);
    return {
      summary: {
        portableBytes: statSync(portable).size,
        verifiedImages: embedded.length,
        localVerification: built.value.local?.verification?.statusType ?? null,
        portableVerification: built.value.portable?.verification?.statusType ?? null,
      },
      portable,
      embedded,
    };
  });

  // ---- stage 5: counterexamples, each measured in an isolated copy --------------------------
  const counterexamples = [];
  const counterexampleStage = await runStage(stages, 'Counterexamples', async () => {
    for (const layout of layouts) {
      const assembly = assemblies.get(layout.layoutId);
      const parts = dispatchStage.parts.get(layout.layoutId);
      const mutablePart = layout.parts.find((part) => part.roleType === 'Mutable');
      const protectedPart = layout.parts.find((part) => part.roleType === 'Protected');

      // A: the assembler exits zero while a declared required object was never produced.
      const missingSpec = buildAssemblySpec({
        layout,
        parts,
        protectedPartId: protectedPart.partId,
        overrides: {
          parts: [...parts.values()].map((part) => ({
            ...assemblyPartDeclaration(part),
            requiredObjects:
              part.partId === mutablePart.partId ? [...part.meshObjects, 'BoomGirder'] : part.meshObjects,
          })),
        },
      });
      const missing = await assembleAndVerify({
        spec: missingSpec,
        specDirectory: workRoot,
        outputDirectory: path.join(workRoot, 'counterexamples', layout.layoutId, 'missing-object'),
        outputFileName: 'assembly.blend',
        blenderPath,
        timeoutMs,
      });
      if (missing.assembly?.statusType !== 'Assembled') {
        throw new AcceptanceError('MissingObjectCounterexample', 'the missing object counterexample did not reach an assembled candidate');
      }
      if (missing.verification?.statusType !== 'Failed') {
        throw new AcceptanceError('MissingObjectNotDetected', 'a declared but unproduced object was accepted by the independent verification');
      }
      const missingCode = missing.verification.failedCodes.includes('MissingRequiredComponent')
        ? 'MissingRequiredComponent'
        : missing.verification.failedCodes[0];
      counterexamples.push({
        caseId: 'MissingRequiredObject',
        layoutId: layout.layoutId,
        statusType: 'Blocked',
        code: missingCode,
        detectedBy: 'C12 verifyAssembly (independent readback)',
        detail: {
          assembleExitCode: missing.assembly.processResults[0]?.exitCode ?? null,
          missingRequiredObjects: missing.verification.missingReport?.missingRequiredObjects ?? [],
        },
      });

      // B: one byte truncated, written by a wrapper process that reports exit code zero.
      const source = path.join(workRoot, 'counterexamples', layout.layoutId, 'truncated', `${mutablePart.partId}.blend`);
      mkdirSync(path.dirname(source), { recursive: true });
      copyFileSync(parts.get(mutablePart.partId).blendPath, source);
      truncateSync(source, statSync(source).size - 1);
      const wrapper = spawnSync(
        process.execPath,
        [
          '-e',
          'const fs=require("node:fs");const [from,to]=process.argv.slice(1);fs.copyFileSync(from,to);process.exit(0);',
          source,
          `${source}.wrapped.blend`,
        ],
        { encoding: 'utf8', timeout: 60000 },
      );
      if (wrapper.status !== 0) throw new AcceptanceError('WrapperFailed', 'the zero exit wrapper did not run');
      const truncatedPath = `${source}.wrapped.blend`;
      const authorized = parts.get(mutablePart.partId);
      const readback = await readbackBlenderProject({
        blendPath: truncatedPath,
        readbackPath: path.join(workRoot, 'counterexamples', layout.layoutId, 'truncated', 'readback.json'),
        blenderPath,
        timeoutMs,
      });
      // A blend container may still parse after one lost trailing byte, so the byte identity
      // recorded by the readback document is what decides. A readable-but-different candidate is
      // exactly the failure the outer zero exit code tries to hide.
      const readbackDetected =
        readback.statusType !== 'Readable' ||
        readback.readback?.fileSha256 !== authorized.sha256 ||
        readback.readback?.fileBytes !== authorized.bytes;
      if (!readbackDetected) {
        throw new AcceptanceError('TruncatedBlendAccepted', 'a one byte truncated candidate was accepted as the authorised project');
      }
      const truncatedState = { ...authorized, blendPath: truncatedPath };
      const truncatedSpec = buildAssemblySpec({
        layout,
        parts: new Map([
          [mutablePart.partId, truncatedState],
          [protectedPart.partId, parts.get(protectedPart.partId)],
        ]),
        protectedPartId: protectedPart.partId,
      });
      const truncatedAssembly = await assembleScene({
        spec: truncatedSpec,
        specDirectory: workRoot,
        outputDirectory: path.join(workRoot, 'counterexamples', layout.layoutId, 'truncated-assembly'),
        outputFileName: 'assembly.blend',
        blenderPath,
        timeoutMs,
      });
      if (truncatedAssembly.statusType !== 'Failed' || truncatedAssembly.commands.length !== 0) {
        throw new AcceptanceError(
          'TruncatedAssemblyAccepted',
          `the truncated candidate reached ${truncatedAssembly.statusType} with ${truncatedAssembly.commands.length} processes`,
        );
      }
      const sealed = await sealFile(store, truncatedPath);
      const storedPath = path.join(workRoot, 'evidence-store', 'sha256', sealed.content.slice('sha256:'.length));
      truncateSync(storedPath, statSync(storedPath).size - 1);
      let storeFailure = null;
      try {
        await store.readArtifact(sealed, { verify: true });
      } catch (error) {
        storeFailure = error;
      }
      if (storeFailure === null) throw new AcceptanceError('TruncatedArtifactAccepted', 'the content store served a truncated artifact');
      const tamperedWorkspace = expectOk(
        isolation.createWorkspace({
          attemptId: `attempt.${layout.layoutId}.truncated`,
          // The candidate itself is the only writable path: changing it after the seal is exactly
          // the tamper this case measures.
          allowedWritePaths: ['candidate.blend'],
          baseline: [{ relativePath: 'candidate.blend', sourcePath: truncatedPath }],
        }),
        'createWorkspace(truncated)',
      );
      const sealBefore = expectOk(isolation.sealCandidate(tamperedWorkspace), 'sealCandidate(before truncation)');
      const mounted = path.join(tamperedWorkspace.workPath, 'candidate.blend');
      truncateSync(mounted, statSync(mounted).size - 1);
      const sealAfter = isolation.verifySeal(sealBefore);
      if (sealAfter.statusType !== 'Rejected') {
        throw new AcceptanceError('IsolationTamperAccepted', 'the isolation authority accepted a candidate that changed after sealing');
      }
      counterexamples.push({
        caseId: 'TruncatedCandidateWithZeroExit',
        layoutId: layout.layoutId,
        statusType: 'Blocked',
        code: 'TruncatedCandidate',
        detectedBy: 'C05 readArtifact + C06 verifySeal + C11 readback',
        detail: {
          wrapperExitCode: wrapper.status,
          wrapperCopiedBytes: statSync(truncatedPath).size,
          authorizedBytes: authorized.bytes,
          readbackStatusType: readback.statusType,
          readbackCode: readback.code ?? null,
          readbackShaMatchesAuthorized: readback.readback?.fileSha256 === authorized.sha256,
          assemblyCode: truncatedAssembly.code,
          assemblyProcessCount: truncatedAssembly.commands.length,
          storeCode: storeFailure.code ?? null,
          isolationCode: sealAfter.diagnostics[0]?.code ?? null,
        },
      });

      // C: an interface position conflict and an unauthorised protected rewrite.
      const conflictSpec = buildAssemblySpec({
        layout,
        parts,
        protectedPartId: protectedPart.partId,
        overrides: { interfaceOffset: [0.4, 0, 0] },
      });
      const conflict = await assembleScene({
        spec: conflictSpec,
        specDirectory: workRoot,
        outputDirectory: path.join(workRoot, 'counterexamples', layout.layoutId, 'interface-conflict'),
        outputFileName: 'assembly.blend',
        blenderPath,
        timeoutMs,
      });
      if (conflict.statusType === 'Assembled') throw new AcceptanceError('InterfaceConflictAccepted', 'a 0.4 m port offset was assembled');
      const protectedSpec = buildAssemblySpec({
        layout,
        parts,
        protectedPartId: protectedPart.partId,
        overrides: { protectedSha256: sha256Utf8(`not-the-protected-baseline-${layout.layoutId}`) },
      });
      const protectedRewrite = await assembleScene({
        spec: protectedSpec,
        specDirectory: workRoot,
        outputDirectory: path.join(workRoot, 'counterexamples', layout.layoutId, 'protected-rewrite'),
        outputFileName: 'assembly.blend',
        blenderPath,
        timeoutMs,
      });
      if (protectedRewrite.statusType === 'Assembled') {
        throw new AcceptanceError('ProtectedRewriteAccepted', 'a protected part with a different baseline digest was assembled');
      }
      counterexamples.push({
        caseId: 'AssemblyInterfaceConflict',
        layoutId: layout.layoutId,
        statusType: 'Blocked',
        code: conflict.code ?? 'InterfaceConflict',
        detectedBy: 'C12 assembleScene gate',
        detail: {
          conflictType: conflict.conflicts?.[0]?.conflictType ?? null,
          commandCount: conflict.commands.length,
        },
      });
      counterexamples.push({
        caseId: 'UnauthorizedProtectedRewrite',
        layoutId: layout.layoutId,
        statusType: 'Blocked',
        code: protectedRewrite.code ?? 'UnauthorizedProtectedRewrite',
        detectedBy: 'C12 assembleScene gate',
        detail: { findings: protectedRewrite.findings?.map((finding) => finding.code) ?? [] },
      });

      // D: geometric intrusion and entrance occlusion, both measured in the real assembly.
      const assembledNames = assembly.readback.objects.filter((entry) => entry.objectType === 'MESH').map((entry) => entry.name);
      const inspectionDocument = buildInspectionDocument(layout, { objectNames: assembledNames });
      const unclassified = unclassifiedObjectNames(layout, assembledNames);
      if (unclassified.length > 0) {
        throw new AcceptanceError(
          'InspectionClassificationGap',
          `the inspection document left objects unclassified: ${unclassified.join(', ')}`,
        );
      }
      const inspection = await inspectBlenderAssembly({
        blenderPath,
        environment,
        blendPath: assembly.assemblyPath,
        inspection: inspectionDocument,
        timeoutMs,
      });
      expectStatus(inspection, 'Inspected', `geometry inspection for ${layout.layoutId}`);
      if (inspection.crossCheck.statusType !== 'Agreed') {
        throw new AcceptanceError(
          'InspectionDisagreed',
          `the Blender and Node geometry answers disagree for ${layout.layoutId}: ` +
            JSON.stringify(inspection.crossCheck.differences).slice(0, 3000),
        );
      }
      if (inspection.verdictType !== 'Fail' || inspection.verification.counts.volumeIntrusionHits === 0) {
        throw new AcceptanceError(
          'IntrusionNotDetected',
          `the injected brace was not measured as a full width intrusion (${JSON.stringify(inspection.verification.counts)})`,
        );
      }
      const intrusion = inspection.verification.findings.find((finding) => finding.codeType === 'ClearanceIntrusion' && finding.detailType === 'Volume');
      if (intrusion === undefined) throw new AcceptanceError('IntrusionFindingMissing', 'no volume intrusion finding was produced');
      counterexamples.push({
        caseId: 'GeometricIntrusion',
        layoutId: layout.layoutId,
        statusType: 'Blocked',
        code: 'ClearanceIntrusion',
        detectedBy: 'C15 inspectBlenderAssembly',
        detail: {
          verdictType: inspection.verdictType,
          volumeIntrusionHits: inspection.verification.counts.volumeIntrusionHits,
          centerlineHits: inspection.verification.counts.centerlineHits,
          objectId: intrusion.objectId,
          maximumPenetrationDepthMeters: inspection.verification.affectedObjects?.[0]?.maximumPenetrationDepth?.meters ?? null,
        },
      });

      const coverage = await measureLayoutCoverage({
        layout,
        assembly,
        mutableVersion: 'baseline',
        blenderPath,
        timeoutMs,
        resolution: RENDER_RESOLUTIONS[0],
        resolutionForProposal: RENDER_RESOLUTIONS[0],
      });
      if (coverage.measurement.targets[0].coverageStatusType !== 'Occluded') {
        const target = coverage.measurement.targets[0];
        throw new AcceptanceError(
          'OcclusionNotDetected',
          `the injected sight line screen did not occlude the entrance view: ${JSON.stringify({
            status: target.coverageStatusType,
            uncoveredRegionTypes: target.uncoveredRegionTypes,
            observations: target.observationCoverages.map((entry) => ({
              id: entry.observationId,
              visible: entry.visibleSampleCount,
              occluded: entry.occludedSampleCount,
              outside: entry.outsideFrustumSampleCount,
              self: entry.selfOccludedSampleCount,
              usable: entry.usableView,
            })),
            occlusions: target.occlusions,
          }).slice(0, 3000)}`,
        );
      }
      const firstHitObjects = new Set(
        coverage.measurement.targets[0].occlusions.map((occlusion) => occlusion.firstHitObject),
      );
      const screenName = layout.layoutId === 'LayoutAlpha' ? 'AlphaScreen' : 'BetaScreen';
      if (!firstHitObjects.has(screenName)) {
        throw new AcceptanceError(
          'OccluderNotNamed',
          `the first hit object list ${JSON.stringify([...firstHitObjects])} does not name ${screenName}`,
        );
      }
      if (coverage.proposals.statusType !== 'Proposed' || coverage.proposals.proposals.length === 0) {
        throw new AcceptanceError('NoCoverageProposal', 'no supplementary viewpoint was proposed for the occluded entrance');
      }
      counterexamples.push({
        caseId: 'EntranceOcclusion',
        layoutId: layout.layoutId,
        statusType: 'Blocked',
        code: 'Occluded',
        detectedBy: 'C18 measureBlenderCoverage',
        detail: {
          firstHitObjects: [...firstHitObjects].sort(),
          occludedSampleCount: coverage.measurement.targets[0].occlusions[0]?.occludedSampleCount ?? null,
          proposals: coverage.proposals.proposals.length,
          proposedViewpointVerified: coverage.proposalVerification.occludedSampleCount === 0,
          proposedVisibleSampleCount: coverage.proposalVerification.visibleSampleCount,
        },
      });
    }

    // E: an interrupted run, a closed store and a recovery that rebuilds only what depends on it.
    const recovery = await measureRecovery({ workRoot, provider });
    counterexamples.push(recovery);
    return {
      summary: {
        cases: counterexamples.length,
        blocked: counterexamples.filter((entry) => entry.statusType === 'Blocked').length,
      },
      counterexamples,
    };
  });

  // ---- stage 6: local repair, drift checks, revision planning and traceability --------------
  const repairStage = await runStage(stages, 'LocalRepairAndDriftCheck', async () => {
    const repairedParts = new Map();
    const protectedPartReopen = [];
    for (const layout of layouts) {
      const mutable = layout.parts.find((part) => part.roleType === 'Mutable');
      const protectedPart = layout.parts.find((part) => part.roleType === 'Protected');
      const baseline = dispatchStage.parts.get(layout.layoutId);
      const outputDirectory = path.join(workRoot, 'builds', layout.layoutId, `${mutable.partId}-repaired`);
      const built = await executeBlenderBuild({
        recipe: mutable.repairedRecipe,
        recipeDirectory: materialized.get(layout.layoutId).inputsDirectory,
        outputDirectory,
        outputFileName: `${mutable.partId}.blend`,
        blenderPath,
        timeoutMs,
      });
      expectStatus(built, 'Produced', `repaired build of ${mutable.partId}`);
      const readback = await readbackBlenderProject({
        blendPath: built.targetPath,
        readbackPath: path.join(outputDirectory, `${mutable.partId}.readback.json`),
        blenderPath,
        timeoutMs,
      });
      expectStatus(readback, 'Readable', `repaired readback of ${mutable.partId}`);
      const meshObjects = readback.readback.objects.filter((entry) => entry.objectType === 'MESH').map((entry) => entry.name).sort();
      const shasum = await sha256File(built.targetPath);
      const ref = await sealFile(store, built.targetPath, [layoutManifests.get(layout.layoutId).contentRef.content]);
      await recordReceipt(evidence, {
        attemptId: `attempt.${layout.layoutId}.${mutable.partId}.repaired`,
        taskId: `task.${layout.layoutId}.${mutable.partId}`,
        operator: C24_OPERATOR_BLEND,
        provider,
        inputRef: layoutManifests.get(layout.layoutId).contentRef,
        outputRef: ref,
        outputType: TYPE_REF_BLEND,
      });
      repairedParts.set(mutable.partId, {
        partId: mutable.partId,
        roleType: 'Mutable',
        blendPath: built.targetPath,
        sha256: shasum,
        bytes: statSync(built.targetPath).size,
        meshObjects,
        readback: readback.readback,
        ref,
      });
      baseline.set(`${mutable.partId}:repaired`, { ...repairedParts.get(mutable.partId), baselineSha256: baseline.get(mutable.partId).sha256 });

      // the protected part is read back again after the repair: bytes and semantics must not move
      const protectedPartState = baseline.get(protectedPart.partId);
      const protectedAfter = await sha256File(protectedPartState.blendPath);
      if (protectedAfter !== protectedPartState.sha256) {
        throw new AcceptanceError('ProtectedPartChanged', `the protected part ${protectedPart.partId} changed during the repair`);
      }
      const protectedReopen = await readbackBlenderProject({
        blendPath: protectedPartState.blendPath,
        readbackPath: path.join(path.dirname(protectedPartState.blendPath), `${protectedPart.partId}.reopen.json`),
        blenderPath,
        timeoutMs,
      });
      expectStatus(protectedReopen, 'Readable', `reopened readback of ${protectedPart.partId}`);
      const semanticBefore = semanticProjectionOfPart(protectedPartState.readback);
      const semanticAfter = semanticProjectionOfPart(protectedReopen.readback);
      if (semanticBefore !== semanticAfter) {
        throw new AcceptanceError(
          'ProtectedSemanticsChanged',
          `the protected part ${protectedPart.partId} changed its semantic projection during the repair`,
        );
      }
      protectedPartReopen.push({
        layoutId: layout.layoutId,
        partId: protectedPart.partId,
        sha256Before: protectedPartState.sha256,
        sha256After: protectedAfter,
        semanticDigestBefore: semanticBefore,
        semanticDigestAfter: semanticAfter,
        unchanged: true,
      });
    }

    const repairedAssemblies = new Map();
    for (const layout of layouts) {
      const mutable = layout.parts.find((part) => part.roleType === 'Mutable');
      const protectedPart = layout.parts.find((part) => part.roleType === 'Protected');
      const baseline = dispatchStage.parts.get(layout.layoutId);
      const parts = new Map([
        [protectedPart.partId, baseline.get(protectedPart.partId)],
        [mutable.partId, repairedParts.get(mutable.partId)],
      ]);
      const assembly = await assembleLayout({
        layout,
        parts,
        outputDirectory: path.join(workRoot, 'assemblies', `${layout.layoutId}-repaired`),
        blenderPath,
        timeoutMs,
        specDirectory: workRoot,
      });
      const assemblyRef = await sealFile(store, assembly.assemblyPath, [
        ...[...parts.values()].map((part) => part.ref.content),
      ]);
      assembly.ref = assemblyRef;
      repairedAssemblies.set(layout.layoutId, assembly);

      const assembledNames = assembly.readback.objects.filter((entry) => entry.objectType === 'MESH').map((entry) => entry.name);
      const inspection = await inspectBlenderAssembly({
        blenderPath,
        environment,
        blendPath: assembly.assemblyPath,
        inspection: buildInspectionDocument(layout, { objectNames: assembledNames }),
        timeoutMs,
      });
      expectStatus(inspection, 'Inspected', `repaired inspection for ${layout.layoutId}`);
      if (inspection.crossCheck.statusType !== 'Agreed') {
        throw new AcceptanceError(
          'RepairInspectionDisagreed',
          `the repaired geometry answers disagree for ${layout.layoutId}: ` +
            JSON.stringify(inspection.crossCheck.differences).slice(0, 3000),
        );
      }
      if (inspection.verdictType !== 'Pass') {
        throw new AcceptanceError(
          'RepairStillIntrudes',
          `the repaired ${layout.layoutId} still fails the clearance inspection: ${JSON.stringify(inspection.verification.findings).slice(0, 1500)}`,
        );
      }
      assembly.inspection = inspection;
    }

    // Render the repaired revision at the same pinned conditions.
    for (const layout of layouts) {
      const assembly = repairedAssemblies.get(layout.layoutId);
      for (const resolution of RENDER_RESOLUTIONS) {
        const experiment = await renderLayout({
          layout,
          assembly,
          resolution,
          outputDirectory: path.join(workRoot, 'renders', layout.layoutId, 'after', resolution.levelId),
          blenderPath,
          timeoutMs,
        });
        for (const frame of experiment.frames) {
          const sealed = await sealFile(store, frame.framePath, [assembly.ref.content]);
          await recordReceipt(evidence, {
            attemptId: `attempt.${layout.layoutId}.${resolution.levelId}.${frame.cameraName}.after`,
            taskId: `task.${layout.layoutId}.render.${resolution.levelId}`,
            operator: {
              id: 'c24.render',
              version: '1.0.0',
              semantics: sha256Utf8('c24:semantics:render'),
              inputs: {},
              outputs: { result: { type: computeRef(FRAME_TYPE), optional: false } },
              effectType: 'Observe',
            },
            provider,
            inputRef: assembly.ref,
            outputRef: sealed,
            outputType: TYPE_REF_FRAME,
          });
          renders.after.push({
            layoutId: layout.layoutId,
            revisionId: 'rev-after',
            levelId: resolution.levelId,
            width: resolution.width,
            height: resolution.height,
            samples: resolution.samples,
            cameraId: layout.cameras.find((camera) => camera.name === frame.cameraName).cameraId,
            cameraName: frame.cameraName,
            conditionKey: frame.conditionKey,
            framePath: frame.framePath,
            assetPath: relativePathOf(path.join(workRoot, 'renders'), frame.framePath),
            sha256: sealed.content,
            bytes: sealed.bytes,
            contentRef: sealed,
          });
        }
      }
    }

    // Coverage after the repair: the entrance is no longer occluded.
    const coverageAfter = new Map();
    for (const layout of layouts) {
      const measurement = await measureLayoutCoverage({
        layout,
        assembly: repairedAssemblies.get(layout.layoutId),
        mutableVersion: 'repaired',
        blenderPath,
        timeoutMs,
        resolution: RENDER_RESOLUTIONS[0],
        resolutionForProposal: RENDER_RESOLUTIONS[0],
      });
      const entrance = measurement.measurement.targets[0].observationCoverages.find((entry) =>
        entry.observationId.startsWith('obs-entry'),
      );
      if (entrance === undefined || entrance.occludedSampleCount !== 0 || entrance.visibleSampleCount === 0) {
        throw new AcceptanceError(
          'RepairStillOccluded',
          `the repaired entrance view still has ${String(entrance?.occludedSampleCount)} occluded samples: ` +
            JSON.stringify({
              visible: entrance?.visibleSampleCount,
              outside: entrance?.outsideFrustumSampleCount,
              self: entrance?.selfOccludedSampleCount,
              occlusions: measurement.measurement.targets[0].occlusions,
            }).slice(0, 2500),
        );
      }
      coverageAfter.set(layout.layoutId, measurement);
    }

    // C19: unrelated and protected regions keep every instance transform; the repaired region
    // gains its two declared instances without moving anything else.
    const randomStreams = [];
    for (const layout of layouts) {
      const before = summarizeRegionTransforms(scatterInstances(layout, 'baseline'));
      const after = summarizeRegionTransforms(scatterInstances(layout, 'repaired'));
      const diff = diffRegionSummaries(before, after);
      const mutableRegionId = layout.scatterRegions[layout.scatterRegions.length - 1].regionId;
      const untouchedRegions = layout.scatterRegions.filter((region) => region.regionId !== mutableRegionId).map((region) => region.regionId);
      for (const regionId of untouchedRegions) {
        if (!diff.unchangedRegionIds.includes(regionId)) {
          throw new AcceptanceError('RandomStreamDrift', `the unrelated region ${regionId} drifted after the local repair`);
        }
      }
      const mutableRegion = diff.regions.find((region) => region.regionId === mutableRegionId);
      if (mutableRegion === undefined || mutableRegion.statusType !== 'Changed') {
        throw new AcceptanceError('RandomStreamMissingChange', `the repaired region ${mutableRegionId} did not record its change`);
      }
      if (mutableRegion.addedInstanceIds.length !== 2 || mutableRegion.changedInstanceIds.length !== 0) {
        throw new AcceptanceError(
          'RandomStreamOverreach',
          `the repaired region changed more than the two added instances: ${JSON.stringify(mutableRegion.instanceDiffs).slice(0, 1000)}`,
        );
      }
      randomStreams.push({
        layoutId: layout.layoutId,
        summaryDigestBefore: before.summaryDigest,
        summaryDigestAfter: after.summaryDigest,
        unchangedRegionIds: diff.unchangedRegionIds,
        changedRegionIds: diff.changedRegionIds,
        unchangedInstanceCount: diff.unchangedInstanceCount,
        addedInstanceIds: mutableRegion.addedInstanceIds,
        changedInstanceCount: diff.changedInstanceCount,
      });
    }

    // C20: only the nodes that depend on the repaired insert are invalidated.
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const previousRevision = buildRevision({
      revisionId: 'rev.c24.before',
      layouts,
      partsByLayout: dispatchStage.parts,
      assemblies,
      rendersByRevision: renders.before,
      scatterVariant: 'baseline',
      now,
      expiresAt,
    });
    const candidateRevision = buildRevision({
      revisionId: 'rev.c24.after',
      layouts,
      partsByLayout: new Map(
        layouts.map((layout) => {
          const map = new Map(dispatchStage.parts.get(layout.layoutId));
          for (const part of layout.parts) {
            if (part.roleType !== 'Mutable') continue;
            const state = repairedParts.get(part.partId);
            map.set(part.partId, { ...state });
          }
          return [layout.layoutId, map];
        }),
      ),
      assemblies: repairedAssemblies,
      rendersByRevision: renders.after,
      scatterVariant: 'repaired',
      now,
      expiresAt,
    });
    const untouchedScatterNodeIds = layouts.flatMap((layout) =>
      layout.scatterRegions
        .slice(0, layout.scatterRegions.length - 1)
        .map((region) => `${layout.layoutId}.scatter.${region.regionId}`),
    );
    const { plan, verification } = planAndVerify(previousRevision, candidateRevision, {
      now,
      cacheEntries: [
        ...previousRevision.nodes
          .filter(
            (node) => node.nodeId.endsWith('.shell') || untouchedScatterNodeIds.includes(node.nodeId),
          )
          .map((node) => cacheEntryFor(node, now, expiresAt)),
      ],
    });
    if (plan.statusType !== 'Planned') {
      throw new AcceptanceError(
        'RebuildPlanBlocked',
        `the partial rebuild plan is ${plan.statusType}: ${JSON.stringify(plan.blockingFindings ?? plan.boundaryConfirmations).slice(0, 2000)}`,
      );
    }
    if (verification.statusType !== 'Verified') {
      throw new AcceptanceError(
        'ProtectedVerificationRejected',
        `the protected region verification rejected the repair: ${JSON.stringify(verification.blockingFindings).slice(0, 2000)}`,
      );
    }
    for (const layout of layouts) {
      const mutablePart = layout.parts.find((part) => part.roleType === 'Mutable');
      const invalidatedIds = plan.invalidatedNodes.map((entry) => entry.nodeId);
      if (!invalidatedIds.includes(`${layout.layoutId}.${mutablePart.partId}`)) {
        throw new AcceptanceError('RebuildSetIncomplete', `the repaired insert of ${layout.layoutId} is not in the invalidation set`);
      }
      if (invalidatedIds.includes(`${layout.layoutId}.shell`)) {
        throw new AcceptanceError('RebuildSetOverreach', `the untouched shell of ${layout.layoutId} was invalidated`);
      }
      if (!plan.reusableNodes.some((node) => node.nodeId === `${layout.layoutId}.shell`)) {
        throw new AcceptanceError('ReuseMissing', `the untouched shell of ${layout.layoutId} was not offered for reuse with a basis`);
      }
    }
    // The negative direction: a changed protected region must be rejected, never silently reused.
    const tamperedRevision = JSON.parse(JSON.stringify(candidateRevision));
    tamperedRevision.protectedRegions = tamperedRevision.protectedRegions.map((region) => ({
      ...region,
      semanticDigest: sha256Utf8(`tampered-protected-region-${region.regionId}`),
    }));
    const tampered = verifyProtectedRegionsAndApprovals(previousRevision, tamperedRevision, {
      now,
      plan,
      reusableNodes: plan.reusableNodes,
      invalidatedNodeIds: plan.invalidatedNodes.map((entry) => entry.nodeId),
      pausedNodeIds: [],
    });
    if (tampered.statusType !== 'Rejected') {
      throw new AcceptanceError('ProtectedTamperAccepted', 'a changed protected region was accepted');
    }

    // Original digests before and after: protected originals and external textures must not move.
    const originalDigestsAfter = [];
    for (const layout of layouts) {
      const manifest = layoutManifests.get(layout.layoutId);
      originalDigestsAfter.push({
        layoutId: layout.layoutId,
        subjectType: 'LayoutManifest',
        subject: 'layout.json',
        sha256: manifest.contentRef.content,
      });
      for (const texture of materialized.get(layout.layoutId).textures) {
        originalDigestsAfter.push({
          layoutId: layout.layoutId,
          subjectType: 'ExternalTexture',
          subject: texture.relativePath,
          sha256: digestOfFile(texture.absolutePath),
        });
      }
      const protectedPart = layout.parts.find((part) => part.roleType === 'Protected');
      const state = dispatchStage.parts.get(layout.layoutId).get(protectedPart.partId);
      originalDigestsAfter.push({
        layoutId: layout.layoutId,
        subjectType: 'PartProject',
        subject: partKey(layout.layoutId, protectedPart.partId),
        sha256: await sha256File(state.blendPath),
      });
    }
    const beforeMap = new Map(originalDigestsBefore.map((entry) => [`${entry.layoutId}|${entry.subjectType}|${entry.subject}`, entry.sha256]));
    const originalDigestsBeforeAfter = originalDigestsAfter.map((entry) => ({
      ...entry,
      beforeSha256: beforeMap.get(`${entry.layoutId}|${entry.subjectType}|${entry.subject}`) ?? null,
      unchanged: beforeMap.get(`${entry.layoutId}|${entry.subjectType}|${entry.subject}`) === entry.sha256,
    }));
    for (const entry of originalDigestsBeforeAfter) {
      if (!entry.unchanged) {
        throw new AcceptanceError('OriginalDigestDrift', `the original ${entry.subjectType} ${entry.subject} changed during the repair`);
      }
    }

    return {
      summary: {
        repairedAssemblies: repairedAssemblies.size,
        originalDigestRows: originalDigestsBeforeAfter.length,
        invalidatedNodes: plan.invalidatedNodes.length,
        reusableNodes: plan.reusableNodes.length,
        protectedVerification: verification.statusType,
        tamperedProtectedRejected: tampered.statusType,
      },
      repairedAssemblies,
      repairedParts,
      protectedPartReopen,
      coverageAfter,
      randomStreams,
      plan,
      verification,
      tampered,
      previousRevision,
      candidateRevision,
      originalDigestsBeforeAfter,
    };
  });

  // ---- stage 7: before/after portable evidence, traceability and the summary ----------------
  if (await sha256File(blenderPath) !== tool.executableDigest) {
    throw new AcceptanceError('BlenderIdentityMismatch', 'the Blender executable changed during production');
  }
  const evidenceStage = await runStage(stages, 'PortableEvidenceAndTraceability', async () => {
    const request = comparisonRequestFor(layouts, { 'rev-before': renders.before, 'rev-after': renders.after });
    const directory = path.join(outDirectory, 'evidence', 'before-after');
    const portable = path.join(outDirectory, 'evidence', 'before-after.html');
    const built = await buildComparisonReport({
      input: request,
      assetRoot: path.join(workRoot, 'renders'),
      outDir: directory,
      portableOut: portable,
      at: new Date().toISOString(),
    });
    expectStatus(built, 'Ok', 'before/after comparison report');
    if (built.value.summary.incomparableCellCount !== 0) {
      throw new AcceptanceError(
        'IncomparableCells',
        `the before/after package reports ${built.value.summary.incomparableCellCount} incomparable cells`,
      );
    }
    const embedded = verifyEmbeddedFrames(portable, [...renders.before, ...renders.after]);
    const verifiedLocal = await verifyComparisonReport(directory);
    expectStatus(verifiedLocal, 'Ok', 'local report verification');
    const verifiedPortable = await verifyComparisonReport(portable);
    expectStatus(verifiedPortable, 'Ok', 'portable report verification');

    const summaryPath = path.join(outDirectory, 'evidence', 'evidenceSummary.json');
    const summary = {
      reportType: 'C24EvidenceSummary',
      tool,
      schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      approvalStatusType: APPROVAL_STATUS_TYPE,
      layouts: layouts.map((layout) => {
        const assembly = assemblies.get(layout.layoutId);
        const repairedAssembly = repairStage.repairedAssemblies.get(layout.layoutId);
        const protectedPart = layout.parts.find((part) => part.roleType === 'Protected');
        const mutablePart = layout.parts.find((part) => part.roleType === 'Mutable');
        return {
          layoutId: layout.layoutId,
          cameras: layout.cameras.map((camera) => ({ cameraId: camera.cameraId, name: camera.name })),
          resolutions: RENDER_RESOLUTIONS.map((resolution) => ({
            levelId: resolution.levelId,
            width: resolution.width,
            height: resolution.height,
            samples: resolution.samples,
          })),
          parts: layout.parts.map((part) => ({ partId: part.partId, roleType: part.roleType })),
          baselineAssembly: {
            sha256: assembly.sha256,
            bytes: assembly.bytes,
            semanticAssemblyDigest: assembly.semanticAssemblyDigest,
          },
          repairedAssembly: {
            sha256: repairedAssembly.sha256,
            bytes: repairedAssembly.bytes,
            semanticAssemblyDigest: repairedAssembly.semanticAssemblyDigest,
          },
          protectedPart: {
            partId: protectedPart.partId,
            sha256: dispatchStage.parts.get(layout.layoutId).get(protectedPart.partId).sha256,
          },
          mutablePart: {
            partId: mutablePart.partId,
            baselineSha256: dispatchStage.parts.get(layout.layoutId).get(mutablePart.partId).sha256,
            repairedSha256: repairStage.repairedParts.get(mutablePart.partId).sha256,
          },
          frames: [...renders.before, ...renders.after]
            .filter((frame) => frame.layoutId === layout.layoutId)
            .map((frame) => ({
              revisionId: frame.revisionId,
              levelId: frame.levelId,
              cameraId: frame.cameraId,
              sha256: frame.sha256,
              bytes: frame.bytes,
            })),
        };
      }),
      counterexamples: counterexampleStage.counterexamples.map((entry) => ({
        caseId: entry.caseId,
        statusType: entry.statusType,
        code: entry.code,
        detectedBy: entry.detectedBy,
        detail: entry.detail,
      })),
      repair: {
        invalidatedNodes: repairStage.plan.invalidatedNodes.map((entry) => entry.nodeId),
        rebuildOrder: repairStage.plan.rebuildOrder,
        reusableNodes: repairStage.plan.reusableNodes.map((entry) => entry.nodeId),
        protectedVerification: repairStage.verification.statusType,
        tamperedProtectedVerification: repairStage.tampered.statusType,
        protectedPartReopen: repairStage.protectedPartReopen,
      },
      randomStreams: repairStage.randomStreams,
      originalDigestsBeforeAfter: repairStage.originalDigestsBeforeAfter,
      materialRecovery: assemblyStage.materialRecovery,
    };
    const summaryRef = await sealFile(store, (() => {
      writeJson(summaryPath, summary);
      return summaryPath;
    })(), [...renders.before, ...renders.after].map((frame) => frame.contentRef.content));
    const portableRef = await sealFile(store, portable, [...renders.before, ...renders.after].map((frame) => frame.contentRef.content));

    // Traceability: from a frame back to the attempt, the provider and the source revisions.
    const traceability = [];
    const sampleFrame = renders.after[0];
    for (const [label, contentDigest] of [
      ['render-frame', sampleFrame.contentRef.content],
      ['assembly', repairStage.repairedAssemblies.get(layouts[0].layoutId).ref.content],
      ['part', repairStage.repairedParts.values().next().value.ref.content],
      ['portable-evidence', portableRef.content],
    ]) {
      const traced = expectOk(await evidence.traceLineage(contentDigest), `traceLineage(${label})`);
      traceability.push({
        subject: label,
        rootType: traced.rootType,
        attemptCount: traced.attempts.length,
        providerOfferIds: [...new Set(traced.attempts.map((attempt) => attempt.provider?.offerId).filter(Boolean))].sort(),
        inputContents: traced.inputs.map((entry) => entry.content).slice(0, 8),
        contentCount: traced.contents.length,
        integrityType: traced.integrity?.binaryIntegrityType ?? null,
      });
    }
    for (const entry of traceability) {
      if (entry.attemptCount === 0 || entry.providerOfferIds.length === 0) {
        throw new AcceptanceError('TraceabilityBroken', `the ${entry.subject} artifact cannot be traced back to an attempt and provider`);
      }
    }
    const events = expectOk(await evidence.read(ACCEPTANCE_RUN_ID, 0), 'evidence read');
    return {
      summary: {
        portablePath: 'evidence/before-after.html',
        summaryPath: 'evidence/evidenceSummary.json',
        embeddedImages: embedded.length,
        evidenceEvents: events.length,
        traceSubjects: traceability.map((entry) => entry.subject),
      },
      portable,
      embedded,
      summary,
      summaryRef,
      portableRef,
      traceability,
      evidenceEvents: events.length,
      verifiedLocal: verifiedLocal.statusType,
      verifiedPortable: verifiedPortable.statusType,
    };
  });

  const timingsMs = Object.fromEntries(stages.map((stage) => [stage.stageId, stage.durationMs]));
  timingsMs.total = roundMs(performance.now() - startedAt);

  return {
    reportType: 'C24WorkflowAcceptance',
    schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
    statusType: 'Completed',
    approvalStatusType: APPROVAL_STATUS_TYPE,
    generatedAt: new Date().toISOString(),
    startedAt: startedClock,
    tool,
    environment: {
      discoveryDigest: discovery.summary.environmentDigest,
      availabilityType: discovery.summary.availabilityType,
      planStatusType: setupPlan.planStatusType,
      planDigest: setupPlan.planDigest,
      managedPrefixUntouched: true,
      networkTransferAllowed: false,
    },
    layouts: layouts.map((layout) => ({
      layoutId: layout.layoutId,
      partIds: layout.parts.map((part) => part.partId),
      cameras: layout.cameras.map((camera) => camera.cameraId),
      resolutions: RENDER_RESOLUTIONS.map((resolution) => `${resolution.width}x${resolution.height}`),
      baselineAssemblySha256: assemblies.get(layout.layoutId).sha256,
      repairedAssemblySha256: repairStage.repairedAssemblies.get(layout.layoutId).sha256,
      baselineSemanticAssemblyDigest: assemblies.get(layout.layoutId).semanticAssemblyDigest,
      repairedSemanticAssemblyDigest: repairStage.repairedAssemblies.get(layout.layoutId).semanticAssemblyDigest,
      inspectionVerdictBefore: counterexampleStage.counterexamples.find(
        (entry) => entry.caseId === 'GeometricIntrusion' && entry.layoutId === layout.layoutId,
      )?.code,
      inspectionVerdictAfter: repairStage.repairedAssemblies.get(layout.layoutId).inspection.verdictType,
      coverageBefore: counterexampleStage.counterexamples.find(
        (entry) => entry.caseId === 'EntranceOcclusion' && entry.layoutId === layout.layoutId,
      )?.detail ?? null,
    })),
    counterexamples: counterexampleStage.counterexamples,
    repair: {
      invalidatedNodes: repairStage.plan.invalidatedNodes.map((entry) => entry.nodeId),
      rebuildOrder: repairStage.plan.rebuildOrder,
      reusableNodes: repairStage.plan.reusableNodes.map((entry) => entry.nodeId),
      protectedVerification: repairStage.verification.statusType,
      tamperedProtectedVerification: repairStage.tampered.statusType,
      protectedPartReopen: repairStage.protectedPartReopen,
      randomStreams: repairStage.randomStreams,
      originalDigestsBeforeAfter: repairStage.originalDigestsBeforeAfter,
    },
    evidence: {
      evidenceEvents: evidenceStage.evidenceEvents,
      embeddedImages: evidenceStage.embedded.length,
      localVerification: evidenceStage.verifiedLocal,
      portableVerification: evidenceStage.verifiedPortable,
      portablePath: 'evidence/before-after.html',
      summaryPath: 'evidence/evidenceSummary.json',
      baselinePortablePath: 'evidence/baseline-review.html',
      traceability: evidenceStage.traceability,
      summaryDigest: evidenceStage.summaryRef.content,
      portableDigest: evidenceStage.portableRef.content,
    },
    materialRecovery: assemblyStage.materialRecovery,
    dispatch: {
      executorCalls: dispatch.executor.calls.length,
      costRecords: dispatch.ledger.listRecords().length,
      quotaSummary: dispatch.dispatcher.summary().quota,
    },
    isolation: {
      workspaceCount: isolationStage.summary.workspaceCount,
      sealedCandidates: isolationStage.summary.sealedCandidates,
      originalCount: isolationStage.summary.originalCount,
    },
    renders: {
      before: renders.before.map(publicFrame),
      after: renders.after.map(publicFrame),
      distinctFrameCount: new Set([...renders.before, ...renders.after].map((frame) => frame.sha256)).size,
    },
    timingsMs,
    stages,
    outputs: {
      evidencePortable: relativePathOf(outDirectory, evidenceStage.portable),
      evidenceSummary: relativePathOf(outDirectory, path.join(outDirectory, 'evidence', 'evidenceSummary.json')),
      baselinePortable: relativePathOf(outDirectory, baselineEvidence.portable),
      portableEvidenceHtml: relativePathOf(outDirectory, evidenceStage.portable),
      evidenceSummaryJson: relativePathOf(outDirectory, path.join(outDirectory, 'evidence', 'evidenceSummary.json')),
    },
    produced: {
      parts: [...dispatchStage.parts.values()].reduce((total, map) => total + map.size, 0),
      assemblies: 2 * 2,
      frames: renders.before.length + renders.after.length,
      receipts: evidenceStage.evidenceEvents,
    },
  };
}

// -----------------------------------------------------------------------------------------------
// Assembly / render / coverage helpers
// -----------------------------------------------------------------------------------------------

function partKey(layoutId, partId) {
  return `${layoutId}::${partId}`;
}

function assemblyPartDeclaration(part, overrides = {}) {
  return {
    partId: part.partId,
    producerStatusType: 'Sealed',
    blendPath: part.blendPath,
    expectedSha256: part.sha256,
    sealDigest: part.sha256,
    expectedUnitSystem: 'METRIC',
    expectedScaleLength: 1,
    transform: { location: [0, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
    requiredObjects: part.meshObjects,
    interfacePorts: [],
    allowDuplicateNames: true,
    ...overrides,
  };
}

function buildAssemblySpec({ layout, parts, protectedPartId, overrides = {} }) {
  const offset = overrides.interfaceOffset ?? [0, 0, 0];
  const portPosition = [1, 0, 0];
  const portPositionOffset = [1 + offset[0], offset[1], offset[2]];
  const declarations = [];
  for (const part of [...parts.values()].sort((left, right) => (left.partId < right.partId ? -1 : 1))) {
    const isProtected = part.partId === protectedPartId;
    const portPositionForPart = isProtected ? portPosition : portPositionOffset;
    declarations.push(
      assemblyPartDeclaration(part, {
        ...(overrides.parts ?? []).find((entry) => entry.partId === part.partId),
        interfacePorts: [{ portId: 'join', position: portPositionForPart, direction: [1, 0, 0] }],
      }),
    );
  }
  const partIds = declarations.map((entry) => entry.partId).sort();
  const protectedPart = parts.get(protectedPartId);
  return {
    assemblyVersion: '1.0.0',
    assemblyId: `assembly-c24-${layout.layoutId.toLowerCase()}`,
    unitSystem: 'METRIC',
    scaleLength: 1,
    authorization: {
      grantId: `grant-c24-${layout.layoutId.toLowerCase()}`,
      allowedPartIds: partIds,
      protectedPartIds: [protectedPartId],
      allowOverwriteProtected: false,
    },
    parts: declarations,
    connections: [
      {
        fromPartId: partIds[0],
        fromPortId: 'join',
        toPartId: partIds[1],
        toPortId: 'join',
        positionTolerance: 1e-5,
        directionTolerance: 1e-5,
      },
    ],
    protectedParts: [
      {
        partId: protectedPartId,
        baselineRevisionDigest: sha256Utf8(`c24:protected:revision:${layout.layoutId}:${protectedPartId}`),
        baselineSha256: overrides.protectedSha256 ?? protectedPart.sha256,
      },
    ],
  };
}

async function assembleLayout({ layout, parts, outputDirectory, blenderPath, timeoutMs, specDirectory }) {
  const protectedPart = layout.parts.find((part) => part.roleType === 'Protected');
  const spec = buildAssemblySpec({ layout, parts, protectedPartId: protectedPart.partId });
  const result = await assembleAndVerify({
    spec,
    specDirectory,
    outputDirectory,
    outputFileName: 'assembly.blend',
    blenderPath,
    timeoutMs,
  });
  if (result.statusType !== 'Verified') {
    const detail =
      result.verification === null
        ? `${result.assembly.code}: ${JSON.stringify(result.assembly.findings ?? []).slice(0, 1500)}`
        : JSON.stringify(result.verification.findings ?? []).slice(0, 2500);
    throw new AcceptanceError('AssemblyRejected', `the assembly of ${layout.layoutId} was not verified: ${detail}`);
  }
  const assemblyPath = result.assembly.targetPath;
  const sha = await sha256File(assemblyPath);
  return {
    layoutId: layout.layoutId,
    spec,
    specDigest: result.assembly.specDigest,
    assemblyPath,
    sha256: sha,
    bytes: statSync(assemblyPath).size,
    semanticAssemblyDigest: result.semanticAssemblyDigest,
    verification: result.verification,
    readback: result.verification.readback,
    ref: null,
  };
}

async function renderLayout({ layout, assembly, resolution, outputDirectory, blenderPath, timeoutMs }) {
  const spec = {
    experimentName: `${layout.layoutId} ${resolution.levelId}`,
    sourceBlendPath: assembly.assemblyPath,
    expectedSourceSha256: await sha256File(assembly.assemblyPath),
    cameras: layout.cameras.map((camera) => ({ name: camera.name })),
    fixedConditions: {
      resolution: { width: resolution.width, height: resolution.height },
      samples: resolution.samples,
      engineType: 'CYCLES',
      deviceType: 'CPU',
      colorManagement: { displayDevice: 'sRGB', viewTransform: 'AgX', exposure: 0, gamma: 1 },
      fileFormat: 'PNG',
    },
    variables: [],
  };
  const result = await executeRenderExperiment({ spec, outputDirectory, blenderPath, timeoutMs });
  if (result.statusType !== 'Completed' || result.comparisonValidityType !== 'Valid') {
    throw new AcceptanceError(
      'RenderInvalid',
      `the ${layout.layoutId} ${resolution.levelId} experiment is ${result.statusType}/${result.comparisonValidityType}: ` +
        JSON.stringify(result.failures ?? []).slice(0, 2500),
    );
  }
  return { spec, result, frames: frameFactsOf(result, layout) };
}

async function measureLayoutCoverage({ layout, assembly, mutableVersion, blenderPath, timeoutMs, resolution, resolutionForProposal }) {
  const triangles = sceneTrianglesOf(layout, mutableVersion);
  const focus = layout.focusBounds;
  const targetTriangles = boxTriangles({
    objectName: layout.focusObjectName,
    center: focus.min.map((value, index) => (value + focus.max[index]) / 2),
    halfExtents: focus.min.map((value, index) => (focus.max[index] - value) / 2),
  });
  const surfaceSamples = sampleSurfacePoints(targetTriangles, 24);
  const inventory = await measureBlenderCoverage({
    request: coverageRequestFor(layout, null, [], surfaceSamples, resolutionForProposal),
    blendPath: assembly.assemblyPath,
    blenderPath,
    timeoutMs,
  });
  if (inventory.measurementStatusType !== 'Measured') {
    throw new AcceptanceError('CoverageInventoryFailed', JSON.stringify(inventory.failures).slice(0, 2000));
  }
  const digest = inventory.sceneRevisionDigest;
  const observations = layout.cameras.map((camera, index) =>
    observationOf(layout, `obs-${camera.cameraId}`, digest, camera.cameraId, resolution),
  );
  observations.push({
    observationId: 'obs-entry-arrival',
    cameraPose: null,
    cameraName: layout.cameras.find((camera) => camera.cameraId === layout.occlusionCameraId).name,
    frameSceneRevisionDigest: digest,
    arrivalEventSucceeded: true,
    resolution: { width: resolution.width, height: resolution.height },
  });
  const request = coverageRequestFor(layout, digest, observations, surfaceSamples, resolutionForProposal);
  const measurement = await measureBlenderCoverage({ request, blendPath: assembly.assemblyPath, blenderPath, timeoutMs });
  if (measurement.measurementStatusType !== 'Measured') {
    throw new AcceptanceError('CoverageMeasureFailed', JSON.stringify(measurement.failures).slice(0, 2000));
  }
  const proposals = proposeCoverageCandidates({ request, measurement, triangles });
  if (proposals.statusType !== 'Proposed') {
    throw new AcceptanceError('CoverageProposalFailed', JSON.stringify(proposals.warnings ?? []).slice(0, 1500));
  }
  const candidate =
    proposals.proposals.find((proposal) => proposal.predictedUnoccluded === true && proposal.predictedVisibleSampleCount > 0) ?? null;
  let proposalVerification = null;
  if (candidate !== null) {
    const verificationRequest = coverageRequestFor(
      layout,
      digest,
      [
        ...observations,
        {
          observationId: 'obs-candidate',
          cameraPose: candidate.cameraPose,
          cameraName: null,
          frameSceneRevisionDigest: digest,
          arrivalEventSucceeded: false,
          resolution: { width: resolution.width, height: resolution.height },
        },
      ],
      surfaceSamples,
      resolutionForProposal,
    );
    const verification = await measureBlenderCoverage({
      request: verificationRequest,
      blendPath: assembly.assemblyPath,
      blenderPath,
      timeoutMs,
    });
    if (verification.measurementStatusType !== 'Measured') {
      throw new AcceptanceError('CandidateMeasureFailed', JSON.stringify(verification.failures).slice(0, 1500));
    }
    const coverage = verification.targets[0].observationCoverages.find((entry) => entry.observationId === 'obs-candidate');
    proposalVerification = {
      candidate,
      occludedSampleCount: coverage?.occludedSampleCount ?? null,
      visibleSampleCount: coverage?.visibleSampleCount ?? 0,
      visibleRatio: coverage?.visibleRatio ?? 0,
    };
    if (proposalVerification.occludedSampleCount !== 0 || proposalVerification.visibleSampleCount === 0) {
      throw new AcceptanceError(
        'ProposedViewpointOccluded',
        `the proposed viewpoint is not unoccluded: ${JSON.stringify(proposalVerification).slice(0, 1500)}`,
      );
    }
  }
  return { inventory, measurement, proposals, proposalVerification };
}

// -----------------------------------------------------------------------------------------------
// Recovery: C05 store closed, C07 runtime restarted, C20 plan keeps the completed work
// -----------------------------------------------------------------------------------------------

async function measureRecovery({ workRoot, provider }) {
  const recoveryRoot = path.join(workRoot, 'recovery');
  const evidenceRoot = path.join(recoveryRoot, 'evidence');
  const fixture = runtimeFixture();
  let evidence = await createEvidenceService({ root: evidenceRoot });
  expectOk(await evidence.openRun(ACCEPTANCE_RUN_ID), 'openRun(recovery)');

  // C05: seal one artifact, then close the store and reopen it from the durable journal.
  const recoveryStore = evidence.contentStore;
  const sealedText = await recoveryStore.sealArtifact(Buffer.from('recovery probe', 'utf8'));
  await recordReceipt(evidence, {
    attemptId: 'attempt.c24.recovery.probe',
    taskId: 'task.c24.recovery.probe',
    operator: {
      id: 'c24.recovery.probe',
      version: '1.0.0',
      semantics: sha256Utf8('c24:semantics:recovery'),
      inputs: {},
      outputs: { result: { type: computeRef(REPORT_TYPE), optional: false } },
      effectType: 'Compute',
    },
    provider,
    inputRef: sealedText,
    inputType: TYPE_REF_REPORT,
    outputRef: sealedText,
    outputType: TYPE_REF_REPORT,
  });
  const eventsBefore = expectOk(await evidence.read(ACCEPTANCE_RUN_ID, 0), 'read(before)').length;

  const executors = runtimeExecutors();
  const policy = declarePolicy({
    mandatoryGates: [],
    gateSources: {},
    cost: {},
    checkpointTypes: [],
    independentReview: true,
    retryableFailures: true,
  });
  const runtimeEnvironment = sha256Utf8('c24:runtime:environment');
  const createRuntimeOverEvidence = (service) =>
    createRuntime({
      evidence: service,
      actorId: 'host_c24',
      policy,
      catalog: fixture.catalog,
      probes: [],
      clock: () => new Date(),
      environment: () => runtimeEnvironment,
      resolveExecutor: executors.resolveExecutor,
      publisher: null,
      maxRounds: 24,
    });
  let runtime = createRuntimeOverEvidence(evidence);
  const opened = expectOk(await runtime.open('cmd.c24.recovery.open', fixture.plan, policy.digest), 'runtime open');
  const view = await driveRuntime(runtime, opened.runId, 'cmd.c24.recovery');
  for (const task of fixture.plan.tasks) {
    if (view.tasks[task.taskId] !== 'Succeeded') {
      const inspection = expectOk(await runtime.inspectGap(opened.runId, task.taskId), 'inspectGap(recovery)');
      const events = expectOk(await evidence.read(opened.runId, 0), 'read(recovery run)');
      const payloads = [];
      for (const event of events.slice(-4)) {
        try {
          payloads.push({ eventType: event.eventType, payload: expectOk(await evidence.fetch(event.payload), 'fetch') });
        } catch {
          payloads.push({ eventType: event.eventType, payload: null });
        }
      }
      throw new AcceptanceError(
        'RecoveryRunIncomplete',
        `the task ${task.taskId} is ${view.tasks[task.taskId]} before the restart: ` +
          JSON.stringify({ gap: inspection.gap, attempts: inspection.attempts, payloads }).slice(0, 4000),
      );
    }
  }
  const callsBeforeRestart = executors.calls.length;
  if (callsBeforeRestart !== fixture.plan.tasks.length) {
    throw new AcceptanceError('RecoveryDoubleExecution', `expected ${fixture.plan.tasks.length} executions, observed ${callsBeforeRestart}`);
  }

  // Simulate the host being closed mid life: close both stores, then reassemble from disk.
  await evidence.close();
  evidence = await createEvidenceService({ root: evidenceRoot });
  runtime = createRuntimeOverEvidence(evidence);
  const recoveredState = await runtime.recoverRun(opened.runId);
  if (recoveredState === null) {
    throw new AcceptanceError('RecoveryReplayMissing', 'the runtime could not replay the interrupted run from the durable journal');
  }
  const recoveredView = expectOk(await runtime.inspect(opened.runId), 'inspect(recovered)');
  for (const task of fixture.plan.tasks) {
    if (recoveredView.tasks[task.taskId] !== 'Succeeded') {
      throw new AcceptanceError('RecoveryLostWork', `the task ${task.taskId} is ${recoveredView.tasks[task.taskId]} after the restart`);
    }
  }
  if (executors.calls.length !== callsBeforeRestart) {
    throw new AcceptanceError('RecoveryReExecuted', 'the recovery executed a task that had already finished');
  }
  const eventsAfter = expectOk(await evidence.read(ACCEPTANCE_RUN_ID, 0), 'read(after)').length;
  const traced = expectOk(await evidence.traceLineage(sealedText.content), 'traceLineage(recovery probe)');
  await evidence.close();

  // C20: the completed unrelated region stays reusable, the region that depends on the repair is
  // rebuilt in order, and the protected region is unchanged.
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const plan = (await import('../../host/revisions/index.mjs')).planPartialRebuild;
  const recoveryPlan = plan(
    {
      revisionId: 'rev.recovery.before',
      nodes: [
        recoveryNode('recovery', 'task', 'v1'),
        recoveryNode('recovery-span', 'task', 'v1', [{ dependencyId: 'DataInput:recovery', dependencyType: 'DataInput', targetNodeId: 'recovery', contentDigest: recoveryDigest('recovery', 'v1') }]),
        recoveryNode('recovery-far', 'task', 'v1'),
      ],
      protectedRegions: [{ regionId: 'protected:recovery', subjectType: 'Component', nodeId: 'recovery', semanticDigest: recoveryDigest('recovery', 'v1') }],
    },
    {
      revisionId: 'rev.recovery.after',
      nodes: [
        recoveryNode('recovery', 'task', 'v2'),
        recoveryNode('recovery-span', 'task', 'v2', [{ dependencyId: 'DataInput:recovery', dependencyType: 'DataInput', targetNodeId: 'recovery', contentDigest: recoveryDigest('recovery', 'v2') }]),
        recoveryNode('recovery-far', 'task', 'v1'),
        recoveryNode('recovery-unprotected', 'task', 'v1'),
      ],
      protectedRegions: [{ regionId: 'protected:recovery', subjectType: 'Component', nodeId: 'recovery', semanticDigest: recoveryDigest('recovery', 'v2') }],
    },
    {
      now,
      cacheEntries: [cacheEntryFor(recoveryNode('recovery-far', 'task', 'v1'), now, expiresAt)],
    },
  );
  if (recoveryPlan.statusType !== 'Planned') {
    throw new AcceptanceError('RecoveryPlanBlocked', `the recovery plan is ${recoveryPlan.statusType}`);
  }
  return {
    caseId: 'InterruptedRunRecovery',
    layoutId: null,
    statusType: 'Blocked',
    code: 'InterruptedButRecovered',
    detectedBy: 'C05 durable store + C07 recoverRun + C20 planPartialRebuild',
    detail: {
      evidenceEventsBefore: eventsBefore,
      evidenceEventsAfter: eventsAfter,
      executorCallsBeforeRestart: callsBeforeRestart,
      executorCallsAfterRestart: executors.calls.length,
      recoveredTaskStates: recoveredView.tasks,
      recoveredRootType: traced.rootType,
      recoveryInvalidatedNodes: recoveryPlan.invalidatedNodes.map((entry) => entry.nodeId),
      recoveryRebuildOrder: recoveryPlan.rebuildOrder,
      recoveryReusableNodes: recoveryPlan.reusableNodes.map((entry) => entry.nodeId),
      recoveryStatusType: recoveredState === null ? null : 'Replayed',
    },
  };
}

function recoveryDigest(nodeId, version) {
  return sha256Utf8(`c24:recovery:${nodeId}:${version}`);
}

function recoveryNode(nodeId, label, version, dependencies = []) {
  return {
    nodeId,
    operator: { operatorId: `operator.c24.${label}.${nodeId}`, version: '1.0.0' },
    provider: { providerId: 'provider.c24.recovery', packageDigest: sha256Utf8('c24:recovery:package') },
    inputs: {},
    toolBinding: null,
    dependencies,
    externalAssets: [],
    observedMaterials: [],
    spatialObservation: null,
    repeatabilityType: 'Deterministic',
    protectedRegionIds: nodeId === 'recovery' ? ['protected:recovery'] : [],
    semanticDigest: recoveryDigest(nodeId, version),
    contentDigest: recoveryDigest(nodeId, version),
  };
}

// -----------------------------------------------------------------------------------------------
// C20 revisions from the real artifacts
// -----------------------------------------------------------------------------------------------

function buildRevision({ revisionId, layouts, partsByLayout, assemblies, rendersByRevision, scatterVariant, now, expiresAt }) {
  const nodes = [];
  const protectedRegions = [];
  for (const layout of layouts) {
    const parts = partsByLayout.get(layout.layoutId);
    const protectedPart = layout.parts.find((part) => part.roleType === 'Protected');
    const mutablePart = layout.parts.find((part) => part.roleType === 'Mutable');
    const shell = parts.get(protectedPart.partId);
    const insert = parts.get(mutablePart.partId);
    const assembly = assemblies.get(layout.layoutId);
    const shellNode = revisionNode({
      nodeId: `${layout.layoutId}.shell`,
      contentDigest: shell.sha256,
      semanticDigest: shell.sha256,
      protectedRegionIds: [`protected:${layout.layoutId}.shell`],
    });
    const insertNode = revisionNode({
      nodeId: `${layout.layoutId}.${mutablePart.partId}`,
      contentDigest: insert.sha256,
      semanticDigest: insert.sha256,
    });
    const assemblyNode = revisionNode({
      nodeId: `${layout.layoutId}.assembly`,
      contentDigest: assembly.sha256,
      semanticDigest: assembly.semanticAssemblyDigest,
      dependencies: [
        dataInputDependency(shellNode.nodeId, shellNode.contentDigest),
        dataInputDependency(insertNode.nodeId, insertNode.contentDigest),
      ],
    });
    nodes.push(shellNode, insertNode, assemblyNode);
    protectedRegions.push({
      regionId: `protected:${layout.layoutId}.shell`,
      subjectType: 'Component',
      nodeId: shellNode.nodeId,
      semanticDigest: shellNode.semanticDigest,
    });
    const frames = rendersByRevision.filter((frame) => frame.layoutId === layout.layoutId);
    const renderDigest = canonicalDigest(
      frames.map((frame) => ({ revisionId: frame.revisionId, levelId: frame.levelId, cameraId: frame.cameraId, sha256: frame.sha256 })),
    );
    nodes.push(
      revisionNode({
        nodeId: `${layout.layoutId}.render`,
        contentDigest: renderDigest,
        semanticDigest: renderDigest,
        dependencies: [dataInputDependency(assemblyNode.nodeId, assemblyNode.contentDigest)],
      }),
    );
    const scatter = summarizeRegionTransforms(scatterInstances(layout, scatterVariant));
    for (const region of layout.scatterRegions) {
      const regionSummary = scatter.regions.find((entry) => entry.regionId === region.regionId);
      nodes.push(
        revisionNode({
          nodeId: `${layout.layoutId}.scatter.${region.regionId}`,
          contentDigest: regionSummary.regionDigest,
          semanticDigest: regionSummary.regionDigest,
          dependencies: [
            dataInputDependency(
              region.regionId === layout.scatterRegions[layout.scatterRegions.length - 1].regionId
                ? insertNode.nodeId
                : shellNode.nodeId,
              region.regionId === layout.scatterRegions[layout.scatterRegions.length - 1].regionId
                ? insertNode.contentDigest
                : shellNode.contentDigest,
            ),
          ],
        }),
      );
    }
  }
  return { revisionId, nodes, protectedRegions, approvals: [] };
}

// -----------------------------------------------------------------------------------------------
// Embedded image verification for the portable single file
// -----------------------------------------------------------------------------------------------

function verifyEmbeddedFrames(portablePath, frames) {
  const html = readFileSync(portablePath, 'utf8');
  const extracted = extractEmbeddedImages(html);
  const byId = new Map(frames.map((frame) => [frame.frameId ?? frameIdOf(frame), frame]));
  if (extracted.length !== frames.length) {
    throw new AcceptanceError(
      'EmbeddedImageCount',
      `the portable file embeds ${extracted.length} images but ${frames.length} frames were rendered`,
    );
  }
  const verified = [];
  for (const image of extracted) {
    const frame = byId.get(image.frameId);
    if (frame === undefined) throw new AcceptanceError('EmbeddedUnknownFrame', `the portable file embeds an unknown frame ${image.frameId}`);
    const original = readFileSync(frame.framePath);
    if (Buffer.compare(Buffer.from(image.bytes), original) !== 0) {
      throw new AcceptanceError('EmbeddedBytesDiffer', `the embedded bytes of ${image.frameId} are not the rendered bytes`);
    }
    if (image.sha256 !== digestOfBytes(original) || image.declaredSha256 !== frame.sha256) {
      throw new AcceptanceError('EmbeddedDigestDiffer', `the embedded digest of ${image.frameId} does not match the rendered frame`);
    }
    verified.push({ frameId: image.frameId, sha256: image.sha256, bytes: image.byteLength });
  }
  return verified;
}

function frameIdOf(frame) {
  return `${frame.layoutId.toLowerCase()}-${frame.levelId}-${frame.cameraId}-${frame.revisionId === 'rev-before' ? 'before' : 'after'}`;
}

function publicFrame(frame) {
  return {
    layoutId: frame.layoutId,
    revisionId: frame.revisionId,
    levelId: frame.levelId,
    cameraId: frame.cameraId,
    sha256: frame.sha256,
    bytes: frame.bytes,
  };
}

/**
 * A stable semantic projection of one part's readback document.
 *
 * The readback document carries volatile fields (the path it opened, the process timing); the
 * projection keeps only the facts a protected part promises: unit, world matrices, bounds, mesh
 * counts, material slots and the packed texture digests. Two readbacks of the same bytes must
 * produce the same digest.
 */
function semanticProjectionOfPart(document) {
  const objects = (document.objects ?? [])
    .filter((entry) => entry.objectType === 'MESH')
    .map((entry) => ({
      name: entry.name,
      objectType: entry.objectType,
      worldMatrix: entry.worldMatrix,
      boundBox: entry.boundBox,
      mesh: {
        vertexCount: entry.mesh.vertexCount,
        edgeCount: entry.mesh.edgeCount,
        polygonCount: entry.mesh.polygonCount,
        materialNames: entry.mesh.materialNames,
      },
    }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const materials = (document.materials ?? [])
    .map((entry) => ({
      name: entry.name,
      principled: entry.principled,
      textures: entry.textures.map((texture) => ({
        imageName: texture.imageName,
        packed: texture.packed,
        packedSha256: texture.packedSha256,
        colorSpaceType: texture.colorSpaceType,
        missing: texture.missing,
      })),
    }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return canonicalDigest({ unit: document.unit, objects, materials });
}
