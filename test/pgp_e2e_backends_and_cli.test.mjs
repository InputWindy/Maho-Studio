/**
 * PGP end-to-end, backend, CLI and repository-hygiene tests.
 *
 * Covers: the complete two-branch pipeline (Stage 3A in parallel with
 * Stage 3B -> Stage 4), both first-class engine backends projecting the same
 * neutral IR, byte-level determinism, the skill/operator 1:1 contract, every CLI
 * command, artifact persistence and the hard repository red lines
 * (zero dependencies, zero node_modules, zero banned classification suffix,
 * zero literal machine paths, UTF-8 without BOM, LF-only line endings).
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
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { canonicalJsonFile, containsMachinePath } from '../src/core/canonical.mjs';
import {
  PIPELINE_RUN_REPORT_SCHEMA,
  validateAssetLibrary,
  validatePipelineRunReport,
  validateSceneHierarchyIR,
} from '../src/core/ir_schemas.mjs';
import { runPgpPipeline } from '../src/core/pipeline_runner.mjs';
import {
  createSampleAssetSourcePackage,
  createSampleBlockoutGuideline,
  createStudioRuntime,
  correlateSkillsIndex,
} from '../src/operators/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli.mjs');
const CACHE_ROOT = path.join(REPO_ROOT, '.cache');
const TEST_RUN_DIR = path.join(CACHE_ROOT, `test-${randomUUID().slice(0, 8)}`);
const BANNED_SUFFIX = ['K', 'ind'].join('');

const DELIVERED_TEXT_ROOTS = ['src', 'test', 'skills', 'docs', 'plugins'];
const DELIVERED_ROOT_FILES = ['package.json', 'README.md'];
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', '.cache']);

function runCli(args) {
  // File-descriptor stdio keeps the smoke tests working even under a confined
  // sandbox that forbids named pipes.
  const captureDir = path.join(TEST_RUN_DIR, `cli-${randomUUID().slice(0, 8)}`);
  mkdirSync(captureDir, { recursive: true });
  const stdoutPath = path.join(captureDir, 'stdout.txt');
  const stderrPath = path.join(captureDir, 'stderr.txt');
  const stdoutFd = openSync(stdoutPath, 'w');
  const stderrFd = openSync(stderrPath, 'w');
  let spawnResult;
  try {
    spawnResult = spawnSync(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      stdio: ['ignore', stdoutFd, stderrFd],
      timeout: 180000,
    });
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
  return {
    status: spawnResult.status,
    signal: spawnResult.signal,
    error: spawnResult.error ?? null,
    stdout: readFileSync(stdoutPath, 'utf8'),
    stderr: readFileSync(stderrPath, 'utf8'),
  };
}

function parseCliJson(result, label) {
  assert.equal(result.status, 0, `${label} exited ${result.status}: ${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`${label} did not emit valid JSON: ${error.message}\nstdout head: ${result.stdout.slice(0, 400)}`);
  }
}

function walkFiles(rootDirectory, accumulator = []) {
  for (const entry of readdirSync(rootDirectory, { withFileTypes: true })) {
    if (SKIP_DIR_NAMES.has(entry.name)) {
      continue;
    }
    const absolutePath = path.join(rootDirectory, entry.name);
    if (entry.isDirectory()) {
      walkFiles(absolutePath, accumulator);
      continue;
    }
    accumulator.push(absolutePath);
  }
  return accumulator;
}

function hasBom(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
}

function repositoryTextFiles() {
  const files = [];
  for (const name of DELIVERED_ROOT_FILES) {
    files.push(path.join(REPO_ROOT, name));
  }
  for (const directory of DELIVERED_TEXT_ROOTS) {
    files.push(...walkFiles(path.join(REPO_ROOT, directory)));
  }
  return files;
}

async function runPipelineWith(backendId, options = {}) {
  const studio = createStudioRuntime();
  const backend = studio.backendRegistry.get(backendId);
  const result = await runPgpPipeline({
    kernel: studio.kernel,
    backend,
    assetSourcePackage: createSampleAssetSourcePackage(),
    blockoutGuideline: createSampleBlockoutGuideline(),
    maxDepth: options.maxDepth ?? 3,
    outDir: options.outDir ?? null,
  });
  return { studio, backend, result };
}

test.after(() => {
  rmSync(TEST_RUN_DIR, { recursive: true, force: true });
  if (existsSync(CACHE_ROOT) && readdirSync(CACHE_ROOT).length === 0) {
    rmSync(CACHE_ROOT, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------- */
/* End-to-end pipeline                                                        */
/* ------------------------------------------------------------------------- */

test('the full pipeline produces a consistent report and a dry-run bundle', async () => {
  const { result } = await runPipelineWith('dryrun-reference');
  const { report, engineBundle } = result;

  assert.equal(report.schemaType, PIPELINE_RUN_REPORT_SCHEMA);
  assert.equal(validatePipelineRunReport(report).ok, true);
  assert.equal(report.stageReports.length, 6);
  assert.deepEqual(
    report.stageReports.map((stage) => stage.stageId),
    [
      'stage0_asset_ingest',
      'stage1_blockout_synthesize',
      'stage2_sculpt_geometry_vcycle',
      'stage3a_calibrate_3c',
      'stage3b_declare_material_vcycle',
      'stage4_compile_dcc_lookdev',
    ],
  );
  assert.equal(report.concurrencyPlan.stage3aParallelWithMaterialChain, true);
  assert.equal(report.totals.assetCount, 4);
  assert.ok(report.totals.regionCount > 20);
  assert.equal(report.totals.geometryEntityCount, report.totals.materialDeclarationCount);
  assert.ok(report.totals.compileCacheHits > 0);
  assert.equal(
    report.totals.compileCacheHits + report.totals.uniqueCompilationCount,
    report.totals.materialDeclarationCount,
  );

  assert.equal(engineBundle.schemaType, 'maho.pgp.dryrun_bundle/v1');
  assert.equal(engineBundle.backendId, 'dryrun-reference');
  assert.equal(engineBundle.scene.stageType, 'CompiledLookDevScene');
  assert.equal(engineBundle.compileCache.uniqueCompilationCount, report.totals.uniqueCompilationCount);
  assert.equal(engineBundle.materialInstances.length, report.totals.uniqueCompilationCount);
  assert.equal(engineBundle.validationChecklist.length >= 4, true);
  assert.equal(validateSceneHierarchyIR(result.compiledLookDevScene).ok, true);
  assert.equal(validateAssetLibrary(result.assetLibrary).ok, true);

  // The 3C truth is anchored to the frozen sculpted scene, not to the compiled one.
  assert.equal(result.grounded3CSpec.sculptedSceneContentHash, report.sculptedSceneHash);
  assert.equal(result.grounded3CSpec.sceneId, result.compiledLookDevScene.sceneId);
});

test('the Maho Engine backend projects the same neutral IR onto its own contracts', async () => {
  const { backend, result } = await runPipelineWith('maho-engine');
  const { report, engineBundle } = result;

  assert.equal(typeof backend.exportMahoWorldPackage, 'function', 'the backend must own the project-side export');
  assert.equal(backend.capabilities.supportsWorldExport, true);

  assert.equal(report.backendId, 'maho-engine');
  assert.equal(report.engineFamilyType, 'MahoEngine');
  assert.equal(engineBundle.schemaType, 'maho.engine.world_bundle/v1');
  assert.equal(engineBundle.protocolVersion, 'MASP/1');
  assert.equal(engineBundle.sessionContract.protocolType, 'MASP/1');
  assert.equal(engineBundle.sessionContract.capabilityRequest.requestMaterialCook, true);

  const manifest = engineBundle.worldSceneManifest;
  assert.equal(manifest.manifestType, 'maho.world_scene_manifest/v1');
  assert.equal(manifest.manifestVersion, 'MahoWorldSceneManifest/1');
  assert.equal(manifest.worldId, result.compiledLookDevScene.sceneId);
  assert.equal(manifest.stageType, 'CompiledLookDevScene');
  assert.ok(manifest.regionNodes.length > 20);
  assert.equal(manifest.geometryInstanceCount, report.totals.geometryEntityCount);

  assert.ok(engineBundle.masterMaterials.length > 0);
  for (const master of engineBundle.masterMaterials) {
    // A DESCRIPTOR describes the material the export WOULD write; the `.mmat.json` document itself
    // is emitted by the material emitter during a project export, so the two never share a name.
    assert.equal(master.assetClassType, 'FMaterialDescriptor');
    assert.match(master.materialPath, /^content\/materials\/masters\/[a-z0-9_]+\.mmat$/);
  }
  for (const instance of engineBundle.materialInstances) {
    assert.equal(instance.assetClassType, 'FMaterialInstanceDescriptor');
    assert.match(instance.materialPath, /^content\/materials\/instances\/[a-z0-9_]+\.minst$/);
  }
  assert.equal(
    new Set(engineBundle.materialInstances.map((instance) => instance.masterMaterialId)).size,
    engineBundle.masterMaterials.length,
  );

  const groundedConfig = engineBundle.grounded3CConfig;
  assert.equal(groundedConfig.configType, 'maho.grounded_3c_config/v1');
  assert.equal(groundedConfig.sculptedSceneContentHash, report.sculptedSceneHash);
  assert.equal(groundedConfig.locomotion.runSpeed, result.grounded3CSpec.locomotion.runSpeedMetersPerSecond);
  assert.equal(engineBundle.assetSpecs.length, 4);
  assert.equal(engineBundle.cookPlan.uniqueCompilationCount, report.totals.uniqueCompilationCount);
});

test('both backends agree on the neutral artefacts and differ only in projection', async () => {
  const dryRun = (await runPipelineWith('dryrun-reference')).result;
  const maho = (await runPipelineWith('maho-engine')).result;

  assert.equal(dryRun.report.compiledLookDevSceneHash, maho.report.compiledLookDevSceneHash);
  assert.equal(dryRun.report.sculptedSceneHash, maho.report.sculptedSceneHash);
  assert.equal(dryRun.report.grounded3CSpecHash, maho.report.grounded3CSpecHash);
  assert.equal(dryRun.report.assetLibraryHash, maho.report.assetLibraryHash);
  assert.equal(dryRun.report.totals.geometryEntityCount, maho.report.totals.geometryEntityCount);
  assert.notEqual(dryRun.report.compiledBundleHash, maho.report.compiledBundleHash);
  assert.notEqual(dryRun.report.runId, maho.report.runId);
  assert.equal(dryRun.engineBundle.schemaType !== maho.engineBundle.schemaType, true);
});

test('the pipeline is byte-for-byte deterministic across reruns', async () => {
  const first = (await runPipelineWith('dryrun-reference')).result;
  const second = (await runPipelineWith('dryrun-reference')).result;
  assert.equal(first.report.runId, second.report.runId);
  assert.equal(first.report.compiledBundleHash, second.report.compiledBundleHash);
  assert.equal(first.report.compiledLookDevSceneHash, second.report.compiledLookDevSceneHash);
  assert.deepEqual(first.report.stageReports, second.report.stageReports);
  assert.equal(canonicalJsonFile(first.compiledLookDevScene), canonicalJsonFile(second.compiledLookDevScene));
  assert.equal(first.engineBundle.bundleHash, second.engineBundle.bundleHash);
});

test('Stage 3A truly runs in parallel with the Stage 3B -> Stage 4 chain', async () => {
  const studio = createStudioRuntime();
  let active = 0;
  let maxActive = 0;
  const observedOperatorIds = [];
  const probeKernel = {
    async invoke(operatorId, inputIR, options) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      observedOperatorIds.push(operatorId);
      try {
        // Yield long enough that the two parallel branches must overlap.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await studio.kernel.invoke(operatorId, inputIR, options);
      } finally {
        active -= 1;
      }
    },
  };

  const result = await runPgpPipeline({
    kernel: probeKernel,
    backend: studio.backendRegistry.get('dryrun-reference'),
    assetSourcePackage: createSampleAssetSourcePackage(),
    blockoutGuideline: createSampleBlockoutGuideline(),
    maxDepth: 3,
  });

  assert.equal(maxActive, 2, 'exactly the two designed branches must overlap');
  assert.deepEqual([...new Set(observedOperatorIds)].sort(), [
    'pgp.gameplay.calibrate_3c',
    'pgp.ingest.decompose_asset',
    'pgp.stage1.blockout_synthesize',
    'pgp.stage2.sculpt_geometry_vcycle',
    'pgp.stage3.declare_material_vcycle',
    'pgp.stage4.compile_dcc_lookdev',
  ]);

  const lineage = studio.lineageTree.list();
  const byOperator = new Map(lineage.map((record) => [record.operatorId, record]));
  assert.deepEqual(byOperator.get('pgp.stage2.sculpt_geometry_vcycle').parentLineageIds, [
    byOperator.get('pgp.stage1.blockout_synthesize').lineId,
  ]);
  assert.deepEqual(byOperator.get('pgp.gameplay.calibrate_3c').parentLineageIds, [
    byOperator.get('pgp.stage2.sculpt_geometry_vcycle').lineId,
  ]);
  assert.deepEqual(byOperator.get('pgp.stage3.declare_material_vcycle').parentLineageIds, [
    byOperator.get('pgp.stage2.sculpt_geometry_vcycle').lineId,
  ]);
  assert.deepEqual(byOperator.get('pgp.stage4.compile_dcc_lookdev').parentLineageIds, [
    byOperator.get('pgp.stage3.declare_material_vcycle').lineId,
  ]);
  assert.equal(result.report.concurrencyPlan.maxParallelBranches, 2);
});

test('maxDepth 1 and 2 keep the whole pipeline consistent', async () => {
  for (const maxDepth of [1, 2]) {
    const { result } = await runPipelineWith('dryrun-reference', { maxDepth });
    assert.equal(validatePipelineRunReport(result.report).ok, true);
    assert.equal(validateSceneHierarchyIR(result.compiledLookDevScene).ok, true);
    assert.equal(
      Math.max(...result.compiledLookDevScene.regions.map((region) => region.depth)),
      maxDepth,
      `scene depth must be pruned to maxDepth ${maxDepth}`,
    );
    assert.equal(result.report.totals.geometryEntityCount, result.report.totals.materialDeclarationCount);
    assert.equal(
      result.report.totals.compileCacheHits + result.report.totals.uniqueCompilationCount,
      result.report.totals.materialDeclarationCount,
    );
  }
});

/* ------------------------------------------------------------------------- */
/* Skills contract                                                            */
/* ------------------------------------------------------------------------- */

test('skills/index.json is 1:1 with the operator registry and every SKILL.md exists', () => {
  const studio = createStudioRuntime();
  const skillsIndex = JSON.parse(readFileSync(path.join(REPO_ROOT, 'skills', 'index.json'), 'utf8'));
  const correlation = correlateSkillsIndex(skillsIndex, studio.operatorRegistry);
  assert.equal(correlation.ok, true, JSON.stringify(correlation.errors));
  assert.equal(correlation.entries.length, 6);
  assert.equal(skillsIndex.skillCount, studio.operatorRegistry.list().length);

  for (const entry of skillsIndex.skills) {
    const skillFile = path.join(REPO_ROOT, 'skills', entry.skillPath);
    assert.equal(existsSync(skillFile), true, `missing ${entry.skillPath}`);
    const content = readFileSync(skillFile, 'utf8');
    assert.ok(content.includes(entry.skillId), `${entry.skillPath} must name its skillId`);
    assert.ok(content.includes(entry.operatorId), `${entry.skillPath} must name its operatorId`);
    assert.ok(content.includes('## Purpose'), `${entry.skillPath} must document its purpose`);
    assert.ok(content.includes('## Invariant Gates'), `${entry.skillPath} must list its invariant gates`);
    assert.ok(content.includes('## Failure Modes'), `${entry.skillPath} must list failure modes`);
  }

  const skillDirectories = readdirSync(path.join(REPO_ROOT, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.equal(skillDirectories.length, 6);
  assert.deepEqual(
    skillDirectories,
    skillsIndex.skills.map((entry) => entry.skillId).sort(),
  );

  // A corrupted index must be rejected, not silently tolerated.
  const broken = structuredClone(skillsIndex);
  broken.skills.pop();
  assert.equal(correlateSkillsIndex(broken, studio.operatorRegistry).ok, false);
});

/* ------------------------------------------------------------------------- */
/* CLI                                                                        */
/* ------------------------------------------------------------------------- */

test('CLI reports operators, skills and backends as valid JSON', () => {
  const operators = parseCliJson(runCli(['operators', '--json']), 'operators --json');
  assert.equal(operators.operatorCount, 6);
  assert.equal(operators.operators[0].operatorId, 'pgp.ingest.decompose_asset');

  const skills = parseCliJson(runCli(['skills', '--json']), 'skills --json');
  assert.equal(skills.ok, true);
  assert.equal(skills.skillCount, 6);
  assert.equal(skills.errors.length, 0);

  const backends = parseCliJson(runCli(['backends', '--json']), 'backends --json');
  assert.equal(backends.backendCount, 2);
  assert.deepEqual(
    backends.backends.map((backend) => backend.backendId).sort(),
    ['dryrun-reference', 'maho-engine'],
  );
});

test('CLI run commands succeed for both backends with valid JSON', () => {
  const dryRun = parseCliJson(runCli(['run', '--backend=dryrun-reference', '--json']), 'run dryrun');
  assert.equal(dryRun.backendId, 'dryrun-reference');
  assert.equal(dryRun.report.schemaType, PIPELINE_RUN_REPORT_SCHEMA);
  assert.equal(validatePipelineRunReport(dryRun.report).ok, true);
  assert.equal(dryRun.report.totals.compileCacheHits > 0, true);

  const maho = parseCliJson(runCli(['run', '--backend=maho-engine', '--json']), 'run maho');
  assert.equal(maho.backendId, 'maho-engine');
  assert.equal(maho.report.engineFamilyType, 'MahoEngine');
  assert.equal(maho.lineageRecordCount, 6);
  assert.match(maho.lineageHash, /^[0-9a-f]{64}$/);
  assert.notEqual(dryRun.report.compiledBundleHash, maho.report.compiledBundleHash);
});

test('CLI run persists a complete artifact directory for a relative POSIX path', () => {
  const relativeOutDir = `.cache/test-${randomUUID().slice(0, 8)}`;
  const absoluteOutDir = path.join(REPO_ROOT, ...relativeOutDir.split('/'));
  try {
    const payload = parseCliJson(
      runCli(['run', '--backend=dryrun-reference', '--max-depth=2', `--out-dir=${relativeOutDir}`, '--json']),
      'run with out-dir',
    );
    assert.equal(payload.writtenArtifacts.length, 9);
    assert.equal(payload.report.totals.assetCount, 4);

    const writtenReport = JSON.parse(readFileSync(path.join(absoluteOutDir, 'pipeline_run_report.json'), 'utf8'));
    assert.equal(validatePipelineRunReport(writtenReport).ok, true);
    assert.equal(writtenReport.runId, payload.report.runId);
    const fileContents = readFileSync(path.join(absoluteOutDir, 'asset_library.json'), 'utf8');
    assert.equal(fileContents.endsWith('\n'), true);
    assert.equal(hasBom(Buffer.from(fileContents, 'utf8')), false);

    const escaped = runCli(['run', `--out-dir=../escape-${randomUUID().slice(0, 6)}`, '--json']);
    assert.equal(escaped.status === 0, false);
  } finally {
    rmSync(absoluteOutDir, { recursive: true, force: true });
  }
});

test('CLI decompose and validate behave correctly, including usage errors', () => {
  const decomposed = parseCliJson(runCli(['decompose', '--sample', '--json']), 'decompose --sample');
  assert.equal(decomposed.assetLibrary.assets.length, 4);
  assert.equal(validateAssetLibrary(decomposed.assetLibrary).ok, true);

  const validFile = path.join(TEST_RUN_DIR, 'asset_library.json');
  mkdirSync(TEST_RUN_DIR, { recursive: true });
  writeFileSync(validFile, canonicalJsonFile(decomposed.assetLibrary), 'utf8');
  const validRelative = path.relative(REPO_ROOT, validFile).split(path.sep).join('/');
  const valid = parseCliJson(
    runCli(['validate', '--schema=asset_library', `--file=${validRelative}`, '--json']),
    'validate valid',
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.errorCount, 0);

  const invalidFile = path.join(TEST_RUN_DIR, 'invalid_asset_library.json');
  writeFileSync(invalidFile, JSON.stringify({ schemaType: 'maho.pgp.asset_library/v1', schemaVersion: 1, assets: [] }), 'utf8');
  const invalidRelative = path.relative(REPO_ROOT, invalidFile).split(path.sep).join('/');
  const invalid = runCli(['validate', '--schema=asset_library', `--file=${invalidRelative}`, '--json']);
  assert.equal(invalid.status, 1);
  const invalidPayload = JSON.parse(invalid.stdout);
  assert.equal(invalidPayload.ok, false);
  assert.ok(invalidPayload.errorCount > 0);

  assert.equal(runCli(['validate', '--schema=unknown_schema', `--file=${validRelative}`, '--json']).status, 2);
  assert.equal(runCli(['unknown-command']).status, 2);
});

/* ------------------------------------------------------------------------- */
/* Repository hygiene (hard red lines)                                        */
/* ------------------------------------------------------------------------- */

test('the delivered repository contains no node_modules and no third-party dependencies', () => {
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.git') {
        continue;
      }
      const absolutePath = path.join(directory, entry.name);
      assert.notEqual(entry.name, 'node_modules', `node_modules found at ${absolutePath}`);
      if (entry.isDirectory()) {
        walk(absolutePath);
      }
    }
  };
  walk(REPO_ROOT);

  const packageJson = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(packageJson.type, 'module');
  assert.equal(packageJson.private, true);
  assert.equal(packageJson.dependencies, undefined);
  assert.equal(packageJson.devDependencies, undefined);
  assert.equal(packageJson.peerDependencies, undefined);
  assert.equal(packageJson.optionalDependencies, undefined);
});

test('no delivered file uses the banned classification suffix', () => {
  const bannedPattern = new RegExp(`[A-Za-z0-9_]*${BANNED_SUFFIX}\\b`, 'i');
  const offenders = [];
  for (const filePath of repositoryTextFiles()) {
    const content = readFileSync(filePath, 'utf8');
    const lines = content.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (bannedPattern.test(lines[index])) {
        offenders.push(`${path.relative(REPO_ROOT, filePath).split(path.sep).join('/')}:${index + 1}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `banned classification suffix found at: ${offenders.join(', ')}`);
});

test('no delivered file stores a literal machine path', () => {
  const concretePathPatterns = [
    /[A-Za-z]:\\(?:Users|Program Files|Windows|ProgramData)\b/,
    /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\//,
    /\\\\[A-Za-z0-9._$-]+\\[A-Za-z0-9._$-]+/,
  ];
  const identityTokens = [process.env.USERNAME, process.env.USER, process.env.COMPUTERNAME]
    .filter((token) => typeof token === 'string' && token.length >= 5)
    .map((token) => token.toLowerCase());
  const offenders = [];
  for (const filePath of repositoryTextFiles()) {
    const relativePath = path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
    const content = readFileSync(filePath, 'utf8');
    for (const pattern of concretePathPatterns) {
      if (pattern.test(content)) {
        offenders.push(`${relativePath} matches ${pattern}`);
      }
    }
    const lowered = content.toLowerCase();
    for (const token of identityTokens) {
      if (lowered.includes(token)) {
        offenders.push(`${relativePath} contains a machine identity token`);
      }
    }
  }
  assert.deepEqual(offenders, [], `literal machine paths found: ${offenders.join(', ')}`);
  assert.equal(containsMachinePath('assets/props/env_prop_sm_crate04/mesh.glb'), false);
});

test('every delivered file is UTF-8 without BOM and uses LF line endings only', () => {
  const offenders = [];
  const files = repositoryTextFiles();
  assert.ok(files.length > 20);
  for (const filePath of files) {
    const relativePath = path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
    const buffer = readFileSync(filePath);
    if (hasBom(buffer)) {
      offenders.push(`${relativePath}: UTF-8 BOM`);
    }
    if (buffer.includes(0x0d)) {
      offenders.push(`${relativePath}: CR byte (expected LF only)`);
    }
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      offenders.push(`${relativePath}: not valid UTF-8`);
    }
  }
  assert.deepEqual(offenders, [], `encoding violations: ${offenders.join(', ')}`);
});

test('the exact delivery inventory exists', () => {
  const expected = [
    '.gitattributes',
    '.gitmodules',
    'AGENTS.md',
    'package.json',
    'README.md',
    'src/cli.mjs',
    'src/core/canonical.mjs',
    'src/core/ir_schemas.mjs',
    'src/core/operator_kernel.mjs',
    'src/core/vcycle_runner.mjs',
    'src/core/pipeline_runner.mjs',
    'src/operators/index.mjs',
    'src/operators/op_asset_decompose.mjs',
    'src/operators/op_stage1_blockout.mjs',
    'src/operators/op_stage2_sculpt_geometry.mjs',
    'src/operators/op_stage3a_calibrate_3c.mjs',
    'src/operators/op_stage3b_declare_materials.mjs',
    'src/operators/op_stage4_compile_dcc.mjs',
    'src/backends/backend_contract.mjs',
    'src/backends/dryrun_backend.mjs',
    'src/backends/maho_engine_backend.mjs',
    'src/backends/maho_material_emitter.mjs',
    'src/executors/deterministic/index.mjs',
    'src/executors/deterministic/dcc/operator_ir.mjs',
    'src/executors/deterministic/dcc/vertex_stream.mjs',
    'src/executors/deterministic/dcc/shape_deformer.mjs',
    'src/executors/deterministic/dcc/decimate_lod.mjs',
    'src/executors/deterministic/dcc/uv_unwrapper.mjs',
    'src/executors/deterministic/dcc/procedural_texture.mjs',
    'src/executors/deterministic/dcc/stylized_ramp.mjs',
    'src/executors/deterministic/support/canonical_json.mjs',
    'src/executors/deterministic/support/glb_codec.mjs',
    'src/executors/deterministic/support/png_codec.mjs',
    'src/executors/deterministic/support/pbr_auditor.mjs',
    'src/core/plugin_contract.mjs',
    'plugins/ue_bridge/plugin.json',
    'plugins/ue_bridge/plugin.mjs',
    'plugins/ue_bridge/bridge_reader.mjs',
    'plugins/ue_bridge/README.md',
    'plugins/asset_library/plugin.json',
    'plugins/asset_library/plugin.mjs',
    'plugins/asset_library/core/taxonomy.mjs',
    'plugins/asset_library/core/passport.mjs',
    'plugins/asset_library/core/catalog.mjs',
    'plugins/asset_library/core/semantic_card.mjs',
    'plugins/asset_library/core/reader.mjs',
    'plugins/asset_library/core/publisher.mjs',
    'plugins/asset_library_viewer/plugin.json',
    'plugins/asset_library_viewer/plugin.mjs',
    'plugins/asset_library_viewer/server.mjs',
    'plugins/asset_library_viewer/view_model.mjs',
    'plugins/asset_library_viewer/README.md',
    'plugins/asset_library_viewer/web/index.html',
    'plugins/asset_library_viewer/web/app.mjs',
    'plugins/asset_library_viewer/web/viewer.mjs',
    'plugins/asset_library_viewer/web/styles.css',    'plugins/asset_library/README.md',
    'plugins/ue_bundle/plugin.json',
    'plugins/ue_bundle/plugin.mjs',
    'plugins/ue_bundle/bundle_ingest.mjs',
    'plugins/ue_bundle/README.md',
    'plugins/ue_bundle/vendor/converter/bridge_pipeline.mjs',
    'plugins/ue_bundle/vendor/converter/bundle_validator.mjs',
    'plugins/ue_bundle/vendor/converter/canonical_json.mjs',
    'plugins/ue_bundle/vendor/converter/completeness_audit.mjs',
    'plugins/ue_bundle/vendor/converter/coord_math.mjs',
    'plugins/ue_bundle/vendor/converter/glb_converter.mjs',
    'plugins/ue_bundle/vendor/converter/license_guard.mjs',
    'plugins/ue_bundle/vendor/converter/material_translator.mjs',
    'plugins/ue_bundle/vendor/converter/png_flip.mjs',
    'plugins/ue_bundle/vendor/converter/world_emitter.mjs',
    'plugins/ue_bundle/vendor/converter/worldfx_mapper.mjs',
    'src/support/glb_probe.mjs',
    'src/support/ue_export_manifest.mjs',
    'src/support/ue_name_taxonomy.mjs',
    'plugins/asset_library/vendor/legacy_semantic/semantic_card.mjs',
    'plugins/asset_library/vendor/legacy_semantic/taxonomy.mjs',
    'plugins/asset_library/vendor/legacy_semantic/canonical_json.mjs',
    'plugins/asset_library/vendor/legacy_semantic/scene_cooccurrence.mjs',
    'plugins/asset_library/core/catalog_view.mjs',
    'src/executors/lookdev_compiler.mjs',
    'skills/index.json',
    'test/pgp_kernel_and_ir.test.mjs',
    'test/pgp_vcycle_and_operators.test.mjs',
    'test/pgp_e2e_backends_and_cli.test.mjs',
    'test/dcc_d1_geometry.test.mjs',
    'test/dcc_d2_textures.test.mjs',
    'test/dcc_d3_executor_backend.test.mjs',
    'test/plugin_ue_bridge.test.mjs',
    'test/plugin_asset_library.test.mjs',
    'test/plugin_asset_library_publish.test.mjs',
    'test/plugin_ue_bundle.test.mjs',
    'test/fixtures/mock_ue_bundle.mjs',
    'test/lookdev_compile_contract.test.mjs',
    'test/maho_material_emitter.test.mjs',
    'test/maho_world_export.test.mjs',
    'test/plugin_asset_library_viewer.test.mjs',
    'plugins/preproduction_desk/plugin.json',
    'plugins/preproduction_desk/plugin.mjs',
    'plugins/preproduction_desk/desk_vocabulary.mjs',
    'plugins/preproduction_desk/desk_document.mjs',
    'plugins/preproduction_desk/desk_session.mjs',
    'plugins/preproduction_desk/desk_store.mjs',
    'plugins/preproduction_desk/contract_derivation.mjs',
    'plugins/preproduction_desk/blockout_derivation.mjs',
    'plugins/preproduction_desk/README.md',
    'test/plugin_preproduction_desk.test.mjs',
    'docs/PREPRODUCTION_DESK_PLUGIN_SPEC.md',
  ];
  for (const relativePath of expected) {
    const absolutePath = path.join(REPO_ROOT, ...relativePath.split('/'));
    assert.equal(existsSync(absolutePath), true, `missing deliverable ${relativePath}`);
    assert.equal(statSync(absolutePath).isFile(), true, `${relativePath} must be a file`);
  }
  for (const skillId of [
    'pgp-asset-decompose',
    'pgp-stage1-blockout',
    'pgp-stage2-sculpt-geometry',
    'pgp-stage3a-calibrate-3c',
    'pgp-stage3b-declare-materials',
    'pgp-stage4-compile-dcc',
  ]) {
    assert.equal(
      existsSync(path.join(REPO_ROOT, 'skills', skillId, 'SKILL.md')),
      true,
      `missing skills/${skillId}/SKILL.md`,
    );
  }
});

/* ------------------------------------------------------------------------- */
/* The engine submodule                                                       */
/* ------------------------------------------------------------------------- */

/**
 * `engine/` is the ONE place in this repository whose contents are not authored here.
 *
 * The convention is "change the engine in its own checkout, then move the gitlink", and a convention
 * that nothing checks is a convention that decays. These assertions are the check: the submodule may
 * only ever be READ from in this repository, and the pointer must describe what is actually on disk.
 *
 * A clone that has not initialised the submodule is a supported state - this repository is
 * zero-dependency, so the absence is asserted rather than skipped over.
 */
test('the engine is a read-only submodule whose pointer matches what is checked out', () => {
  const gitModulesPath = path.join(REPO_ROOT, '.gitmodules');
  assert.equal(existsSync(gitModulesPath), true, 'the repository must declare its engine submodule');
  const gitModules = readFileSync(gitModulesPath, 'utf8');
  assert.match(gitModules, /^\[submodule "engine"\]$/m, 'the submodule must be named "engine"');
  assert.match(
    gitModules,
    /^\s*url = https:\/\/github\.com\/InputWindy\/Maho\.git$/m,
    'the submodule must point at the engine repository',
  );
  assert.match(
    gitModules,
    /^\s*branch = release$/m,
    'the submodule must track the release branch, so `update --remote` only pulls published engine milestones',
  );

  const engineDirectory = path.join(REPO_ROOT, 'engine');
  const initialised = existsSync(path.join(engineDirectory, '.git'));

  if (!initialised) {
    // A clone without `--recursive` is supported on purpose: nothing in src/ reads this directory.
    const entries = existsSync(engineDirectory) ? readdirSync(engineDirectory) : [];
    assert.deepEqual(entries, [], 'an uninitialised submodule must leave engine/ empty');
    return;
  }

  const git = (args) =>
    spawnSync('git', args, { cwd: engineDirectory, encoding: 'utf8' }).stdout.trim();

  // The pointer this repository commits to...
  const pointer = spawnSync('git', ['ls-files', '-s', 'engine'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .stdout.trim()
    .split(/\s+/)[1];
  // ...and what is really checked out.
  const checkedOut = git(['rev-parse', 'HEAD']);
  assert.equal(
    pointer,
    checkedOut,
    'the gitlink must equal the engine commit on disk; run `git submodule update --remote engine` and commit the pointer',
  );

  // The whole point: nobody edits inside the submodule, because a change there ships with no engine
  // build and no MahoSandbox run behind it.
  const dirty = git(['status', '--porcelain']);
  assert.equal(
    dirty,
    '',
    `engine/ is read-only in this repository; change the engine in its own checkout instead. Dirty:\n${dirty}`,
  );
});

/**
 * The engine is reached through the backend contract, never through a filesystem path.
 *
 * This is what makes "a clone without the submodule still works" true rather than aspirational: if any
 * module under `src/` or `plugins/` opened `engine/...`, the absence of the submodule would break the
 * pipeline, and the zero-dependency claim would be false.
 */
test('no module reads the engine submodule by path', () => {
  const offenders = [];
  for (const root of ['src', 'plugins']) {
    for (const file of walkFiles(path.join(REPO_ROOT, root))) {
      const text = readFileSync(file, 'utf8');
      for (const needle of ["'engine/", '"engine/', '../engine/', "'./engine/"]) {
        if (text.includes(needle)) {
          offenders.push(`${path.relative(REPO_ROOT, file).split(path.sep).join('/')} -> ${needle}`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [], 'the engine must only be reached through the backend contract');
});