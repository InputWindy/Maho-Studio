/**
 * Maho Studio - top-level PGP orchestrator.
 *
 * Fixed stage order:
 *
 *   Op.0 asset ingest
 *     -> Stage 1 blockout
 *       -> Stage 2 V-Cycle geometry sculpt (frozen)
 *         -> Promise.all([
 *              Stage 3A gameplay 3C calibration,
 *              Stage 3B material declaration -> Stage 4 DCC look-dev compilation
 *            ])
 *              -> EngineBackend.compileSceneBundle(...)
 *
 * The Stage 3A / material-chain split is the architectural parallelism: gameplay
 * calibration and look-dev compilation only read the frozen sculpted scene, so
 * they run concurrently on two branches and join before backend export.
 *
 * The orchestrator is dependency-injected (`kernel`, `backend`) and never imports
 * a concrete engine backend or a concrete operator, which keeps the core layer
 * engine-agnostic and independently testable.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PgpError,
  canonicalJsonFile,
  contentHash,
  isPlainObject,
  toSafeRelativePosixPath,
} from './canonical.mjs';
import {
  PIPELINE_RUN_REPORT_SCHEMA,
  PGP_SCHEMA_VERSION,
  assertValidForSchema,
} from './ir_schemas.mjs';
import { PGP_CORE_OPERATOR_IDS, PgpExecutorError } from './operator_kernel.mjs';

export const PGP_STAGE_IDS = Object.freeze({
  assetIngest: 'stage0_asset_ingest',
  blockout: 'stage1_blockout_synthesize',
  sculpt: 'stage2_sculpt_geometry_vcycle',
  calibrate3c: 'stage3a_calibrate_3c',
  declareMaterials: 'stage3b_declare_material_vcycle',
  compileDcc: 'stage4_compile_dcc_lookdev',
});

export const PGP_STAGE_ORDER = Object.freeze([
  PGP_STAGE_IDS.assetIngest,
  PGP_STAGE_IDS.blockout,
  PGP_STAGE_IDS.sculpt,
  PGP_STAGE_IDS.calibrate3c,
  PGP_STAGE_IDS.declareMaterials,
  PGP_STAGE_IDS.compileDcc,
]);

export const PIPELINE_ARTIFACT_FILE_NAMES = Object.freeze({
  report: 'pipeline_run_report.json',
  assetLibrary: 'asset_library.json',
  blockoutScene: 'blockout_scene.json',
  sculptedScene: 'sculpted_geometry_scene.json',
  declaredMaterialScene: 'declared_material_scene.json',
  compiledLookDevScene: 'compiled_lookdev_scene.json',
  gameplayCalibration: 'gameplay_calibration.json',
  grounded3CSpec: 'grounded_3c_spec.json',
  engineBundle: 'engine_bundle.json',
});

function stageReport(stageId, invocation) {
  return {
    stageId,
    operatorId: invocation.operatorId,
    executorModeType: invocation.executorModeType,
    backendType: invocation.backendType,
    inputHash: invocation.lineageRecord.inputHash,
    outputHash: invocation.lineageRecord.outputHash,
    invariantGateIds: [...invocation.lineageRecord.invariantGateIds],
    diagnosticKeys: Object.keys(invocation.diagnostics).sort(),
  };
}

function sumEntityCount(sceneIR) {
  return sceneIR.regions.reduce((sum, region) => sum + region.geometryEntities.length, 0);
}

function sumDeclarationCount(sceneIR) {
  return sceneIR.regions.reduce((sum, region) => sum + region.materialDeclarations.length, 0);
}

function engineBundleSummary(engineBundle) {
  const materialInstances = Array.isArray(engineBundle.materialInstances)
    ? engineBundle.materialInstances
    : [];
  const masterMaterials = Array.isArray(engineBundle.masterMaterials)
    ? engineBundle.masterMaterials
    : [];
  let compiledTextureCount = 0;
  if (Array.isArray(engineBundle.compiledTextures)) {
    compiledTextureCount = engineBundle.compiledTextures.length;
  } else if (isPlainObject(engineBundle.cookPlan)) {
    compiledTextureCount = engineBundle.cookPlan.compiledTextureCount ?? 0;
  } else if (isPlainObject(engineBundle.compileCache)) {
    compiledTextureCount = engineBundle.compileCache.entries.reduce(
      (sum, entry) => sum + entry.textureOutputPaths.length,
      0,
    );
  }
  return {
    bundleSchemaType: engineBundle.schemaType,
    bundleHash: engineBundle.bundleHash,
    materialInstanceCount: materialInstances.length,
    masterMaterialCount: masterMaterials.length,
    compiledTextureCount,
  };
}

/**
 * Run the complete PGP.
 *
 * @param {object} options
 * @param {object} options.kernel                OperatorKernel instance (required)
 * @param {object} options.backend               EngineBackend instance (required)
 * @param {object} options.assetSourcePackage    Op.0 input
 * @param {object} options.blockoutGuideline     Stage 1 input
 * @param {number} [options.maxDepth=3]          V-Cycle depth (1..3)
 * @param {object} [options.params]              extra per-stage params
 * @param {string|null} [options.outDir]         optional relative POSIX artifact directory
 * @param {string} [options.rootDir]             base directory for outDir (defaults to cwd)
 */
export async function runPgpPipeline(options = {}) {
  const {
    kernel,
    backend,
    assetSourcePackage = null,
    ingestSource = null,
    pluginRegistry = null,
    blockoutGuideline,
    maxDepth = 3,
    params = {},
    outDir = null,
    rootDir = process.cwd(),
  } = options;

  if (kernel === null || typeof kernel !== 'object' || typeof kernel.invoke !== 'function') {
    throw new PgpExecutorError('runPgpPipeline requires an OperatorKernel-like object with invoke()', {
      code: 'INVALID_KERNEL',
    });
  }
  if (backend === null || typeof backend !== 'object' || typeof backend.compileSceneBundle !== 'function') {
    throw new PgpExecutorError('runPgpPipeline requires an EngineBackend with compileSceneBundle()', {
      code: 'INVALID_BACKEND',
    });
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 3) {
    throw new PgpError('maxDepth must be an integer in [1, 3]', {
      code: 'INVALID_MAX_DEPTH',
      details: { maxDepth },
    });
  }
  if (!isPlainObject(params)) {
    throw new PgpError('params must be a plain object', { code: 'INVALID_PARAMS' });
  }

  const invocations = new Map();

  // The ingest seam: a caller may hand over a finished frozen package, or an external source that a
  // plugin turns into one. Resolving it HERE - before `Op.0` runs - is what keeps the operator
  // contract independent of every export format: `Op.0` never learns where a package came from.
  if ((assetSourcePackage === null) === (ingestSource === null)) {
    throw new PgpError('runPgpPipeline requires exactly one of `assetSourcePackage` or `ingestSource`', {
      code: 'AMBIGUOUS_INGEST_SOURCE',
    });
  }
  let resolvedSourcePackage = assetSourcePackage;
  let ingestResolution = null;
  if (ingestSource !== null) {
    if (pluginRegistry === null || typeof pluginRegistry.resolveIngestSource !== 'function') {
      throw new PgpError('an `ingestSource` requires a `pluginRegistry` that can resolve it', {
        code: 'PLUGIN_REGISTRY_REQUIRED',
      });
    }
    ingestResolution = await pluginRegistry.resolveIngestSource(ingestSource);
    resolvedSourcePackage = ingestResolution.assetSourcePackage;
  }

  const ingest = await kernel.invoke(PGP_CORE_OPERATOR_IDS.decomposeAsset, resolvedSourcePackage, {
    params: params.decompose ?? {},
  });
  invocations.set(PGP_STAGE_IDS.assetIngest, ingest);

  const blockout = await kernel.invoke(PGP_CORE_OPERATOR_IDS.stage1Blockout, blockoutGuideline, {
    parentLineageIds: [ingest.lineageRecord.lineId],
    params: params.blockout ?? {},
  });
  invocations.set(PGP_STAGE_IDS.blockout, blockout);

  const sculpt = await kernel.invoke(PGP_CORE_OPERATOR_IDS.stage2Sculpt, blockout.outputIR, {
    parentLineageIds: [blockout.lineageRecord.lineId],
    params: {
      maxDepth,
      microAreaFanoutRange: blockoutGuideline?.microAreaFanoutRange,
      ...(params.sculpt ?? {}),
    },
    context: { assets: ingest.outputIR.assets, backendId: backend.backendId },
  });
  invocations.set(PGP_STAGE_IDS.sculpt, sculpt);

  const sculptureInput = sculpt.outputIR;

  // ---------------------------------------------------------------------
  // Stage 3A runs concurrently with the Stage 3B -> Stage 4 material chain.
  // ---------------------------------------------------------------------
  const gameplay3cPromise = kernel.invoke(PGP_CORE_OPERATOR_IDS.stage3aCalibrate3c, sculptureInput, {
    parentLineageIds: [sculpt.lineageRecord.lineId],
    params: params.calibrate3c ?? {},
    context: { assets: ingest.outputIR.assets, backendId: backend.backendId },
  });

  const materialChainPromise = (async () => {
    const declared = await kernel.invoke(
      PGP_CORE_OPERATOR_IDS.stage3bDeclareMaterials,
      sculptureInput,
      {
        parentLineageIds: [sculpt.lineageRecord.lineId],
        params: params.declareMaterials ?? {},
        context: { assets: ingest.outputIR.assets, backendId: backend.backendId },
      },
    );
    const compiled = await kernel.invoke(PGP_CORE_OPERATOR_IDS.stage4CompileDcc, declared.outputIR, {
      parentLineageIds: [declared.lineageRecord.lineId],
      params: params.compileDcc ?? {},
      context: { assets: ingest.outputIR.assets, backendId: backend.backendId },
    });
    return { declared, compiled };
  })();

  const [gameplay3c, materialChain] = await Promise.all([gameplay3cPromise, materialChainPromise]);
  const { declared, compiled } = materialChain;
  invocations.set(PGP_STAGE_IDS.calibrate3c, gameplay3c);
  invocations.set(PGP_STAGE_IDS.declareMaterials, declared);
  invocations.set(PGP_STAGE_IDS.compileDcc, compiled);

  const grounded3CSpec = gameplay3c.outputIR.grounded3CSpec;
  const engineBundle = backend.compileSceneBundle({
    compiledSceneIR: compiled.outputIR,
    grounded3CSpec,
    assets: ingest.outputIR.assets,
  });

  const compiledSummary = compiled.outputIR.compileSummary;
  const materialDeclarationCount = sumDeclarationCount(compiled.outputIR);

  const report = {
    schemaType: PIPELINE_RUN_REPORT_SCHEMA,
    schemaVersion: PGP_SCHEMA_VERSION,
    runId: `run_${contentHash({
      backendId: backend.backendId,
      compiledSceneHash: compiled.outputIR.contentHash,
      grounded3CSpecHash: contentHash(grounded3CSpec),
    }).slice(0, 20)}`,
    backendId: backend.backendId,
    engineFamilyType: backend.engineFamilyType,
    assetLibraryHash: contentHash(ingest.outputIR),
    blockoutSceneHash: blockout.outputIR.contentHash,
    sculptedSceneHash: sculpt.outputIR.contentHash,
    declaredMaterialSceneHash: declared.outputIR.contentHash,
    compiledLookDevSceneHash: compiled.outputIR.contentHash,
    grounded3CSpecHash: contentHash(grounded3CSpec),
    compiledBundleHash: engineBundle.bundleHash,
    stageReports: PGP_STAGE_ORDER.map((stageId) => stageReport(stageId, invocations.get(stageId))),
    concurrencyPlan: {
      stage3aParallelWithMaterialChain: true,
      stage3bPrecedesStage4: true,
      maxParallelBranches: 2,
    },
    totals: {
      assetCount: ingest.outputIR.assets.length,
      regionCount: compiled.outputIR.regions.length,
      geometryEntityCount: sumEntityCount(compiled.outputIR),
      materialDeclarationCount,
      compileCacheHits: compiledSummary.compileCacheHits,
      uniqueCompilationCount: compiledSummary.uniqueCompilationCount,
    },
    engineBundleSummary: engineBundleSummary(engineBundle),
  };

  assertValidForSchema(PIPELINE_RUN_REPORT_SCHEMA, report, 'PipelineRunReport');

  const result = {
    report,
    ingestResolution,
    assetLibrary: ingest.outputIR,
    blockoutScene: blockout.outputIR,
    sculptedScene: sculpt.outputIR,
    declaredMaterialScene: declared.outputIR,
    compiledLookDevScene: compiled.outputIR,
    gameplayCalibration: gameplay3c.outputIR,
    grounded3CSpec,
    engineBundle,
    invocations,
  };

  if (outDir !== null && outDir !== undefined) {
    result.writtenArtifacts = await persistRunArtifacts({ ...result, rootDir, outDir });
  }

  return result;
}

/* ------------------------------------------------------------------------- */
/* Artifact persistence (repository-relative POSIX paths only)                */
/* ------------------------------------------------------------------------- */

/**
 * Write the neutral PGP artifacts below `rootDir/outDir`. `outDir` must be a
 * repository-relative POSIX path; every file is Canonical JSON with a trailing
 * LF so artifact trees diff cleanly between runs.
 */
export async function persistRunArtifacts(artifacts) {
  const { rootDir = process.cwd(), outDir, report } = artifacts;
  if (typeof outDir !== 'string' || outDir.length === 0) {
    throw new PgpError('outDir must be a non-empty relative POSIX path', { code: 'INVALID_OUT_DIR' });
  }
  const safeOutDir = toSafeRelativePosixPath(outDir);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedOutDir = path.resolve(resolvedRoot, ...safeOutDir.split('/'));
  const relativeToRoot = path.relative(resolvedRoot, resolvedOutDir);
  if (relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
    throw new PgpError('outDir must stay inside the repository root', {
      code: 'OUT_DIR_ESCAPE',
      details: { outDir, safeOutDir },
    });
  }

  await mkdir(resolvedOutDir, { recursive: true });
  const files = [
    [PIPELINE_ARTIFACT_FILE_NAMES.report, report],
    [PIPELINE_ARTIFACT_FILE_NAMES.assetLibrary, artifacts.assetLibrary],
    [PIPELINE_ARTIFACT_FILE_NAMES.blockoutScene, artifacts.blockoutScene],
    [PIPELINE_ARTIFACT_FILE_NAMES.sculptedScene, artifacts.sculptedScene],
    [PIPELINE_ARTIFACT_FILE_NAMES.declaredMaterialScene, artifacts.declaredMaterialScene],
    [PIPELINE_ARTIFACT_FILE_NAMES.compiledLookDevScene, artifacts.compiledLookDevScene],
    [PIPELINE_ARTIFACT_FILE_NAMES.gameplayCalibration, artifacts.gameplayCalibration],
    [PIPELINE_ARTIFACT_FILE_NAMES.grounded3CSpec, artifacts.grounded3CSpec],
    [PIPELINE_ARTIFACT_FILE_NAMES.engineBundle, artifacts.engineBundle],
  ];
  const written = [];
  for (const [fileName, payload] of files) {
    if (payload === undefined || payload === null) {
      continue;
    }
    await writeFile(path.join(resolvedOutDir, fileName), canonicalJsonFile(payload), 'utf8');
    written.push(`${safeOutDir}/${fileName}`);
  }
  return written.sort();
}

/**
 * Compact human-readable summary of a run report (used by the CLI without
 * `--json`).
 */
export function formatRunSummary(report) {
  const lines = [];
  lines.push(`run: ${report.runId}`);
  lines.push(`backend: ${report.backendId} (${report.engineFamilyType})`);
  lines.push(
    `assets=${report.totals.assetCount} regions=${report.totals.regionCount} entities=${report.totals.geometryEntityCount} declarations=${report.totals.materialDeclarationCount}`,
  );
  lines.push(
    `compile cache: hits=${report.totals.compileCacheHits} unique=${report.totals.uniqueCompilationCount}`,
  );
  lines.push(
    `bundle: ${report.engineBundleSummary.bundleSchemaType} materials=${report.engineBundleSummary.materialInstanceCount} textures=${report.engineBundleSummary.compiledTextureCount}`,
  );
  lines.push(`sculpted scene hash: ${report.sculptedSceneHash}`);
  lines.push(`compiled bundle hash: ${report.compiledBundleHash}`);
  for (const stage of report.stageReports) {
    lines.push(`  - ${stage.stageId} -> ${stage.operatorId} [${stage.executorModeType}]`);
  }
  return lines.join('\n');
}