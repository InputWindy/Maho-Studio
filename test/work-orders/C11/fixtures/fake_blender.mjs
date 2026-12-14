// A stand-in Blender process for the unit suite.
//
// It is started by the real C09 managed process runner (a private binding, an
// argument template, `shell: false`) in place of the Blender executable, so the
// plugin's command construction, two-process orchestration and declarative
// comparison are exercised through a real child process without claiming that a
// real Blender ran.
//
// It answers the same two command shapes the plugin builds:
//
//   <node> this.mjs --background --factory-startup --disable-autoexec \
//          --python-exit-code 3 --python <build_scene.py> -- <request> <summary>
//   <node> this.mjs --background --factory-startup --disable-autoexec \
//          --python-exit-code 3 <project.blend> --python <readback_scene.py> -- <readback>
//
// Behaviour is selected with MAHO_C11_FIXTURE_MODE:
//   produce        (default) write a project and a Built summary
//   fail-texture   write a Failed summary: MissingTextureDependency, exit 3
//   fail-device    write a Failed summary: UnavailableRenderDevice, exit 3
//   corrupt        (readback) exit 1 as if the project could not be opened

import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const argv = process.argv.slice(2);
const pythonIndex = argv.indexOf('--python');
if (pythonIndex === -1 || pythonIndex + 1 >= argv.length) {
  process.stderr.write('the fixture expects a --python <script> pair\n');
  process.exit(2);
}
const scriptPath = argv[pythonIndex + 1];
const separatorIndex = argv.indexOf('--');
const scriptArguments = separatorIndex === -1 ? [] : argv.slice(separatorIndex + 1);
const roleType = scriptPath.endsWith('build_scene.py') ? 'Build' : 'Readback';
const mode = process.env.MAHO_C11_FIXTURE_MODE ?? 'produce';
const logPath = process.env.MAHO_C11_FIXTURE_ARGV_LOG;
if (typeof logPath === 'string' && logPath.length > 0) {
  appendFileSync(logPath, `${JSON.stringify({ roleType, argv, scriptArguments })}\n`, 'utf8');
}

function sha256File(path) {
  return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

function writeJson(path, document) {
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
}

function fail(errorType, stage, exitCode) {
  const summaryPath = scriptArguments[1];
  if (typeof summaryPath === 'string') {
    writeJson(summaryPath, {
      summaryVersion: '1.0.0',
      statusType: 'Failed',
      errorType,
      stage,
      diagnostics: [{ code: errorType, severityType: 'Error', message: `${errorType} from the fixture` }],
    });
  }
  process.stdout.write(`MAHO_BUILD_FAILURE ${JSON.stringify({ errorType, stage })}\n`);
  process.exit(exitCode);
}

if (roleType === 'Build') {
  const requestPath = scriptArguments[0];
  const summaryPath = scriptArguments[1];
  if (mode === 'fail-texture') fail('MissingTextureDependency', 'Textures', 3);
  if (mode === 'fail-device') fail('UnavailableRenderDevice', 'Device', 3);
  const request = JSON.parse(readFileSync(requestPath, 'utf8'));
  const targetPath = request.targetPath;
  writeFileSync(targetPath, `BLENDER${'x'.repeat(4096)}`, 'latin1');
  const targetSha256 = sha256File(targetPath);
  const targetBytes = statSync(targetPath).size;
  const manifest = {
    manifestVersion: '1.0.0',
    buildId: request.buildId,
    recipeDigest: request.recipeDigest,
    recipeVersion: request.recipe.recipeVersion,
    sceneName: request.recipe.sceneName ?? 'FixtureScene',
    unitSystem: request.recipe.unit.unitSystem,
    scaleLength: request.recipe.unit.scaleLength,
    upAxis: 'Z',
    forwardAxis: '-Y',
    engineType: request.recipe.render.engineType,
    requiredDeviceType: request.recipe.render.deviceType,
    requiredDeviceVerified: true,
    deviceBindingType: 'RequirementOnly',
    availableDeviceTypes: ['CPU', 'CUDA'],
    blenderVersion: 'fixture',
    blenderVersionTuple: [4, 5, 13],
    builtAtUtc: new Date().toISOString(),
  };
  writeJson(summaryPath, {
    summaryVersion: '1.0.0',
    statusType: 'Built',
    startedAtUtc: new Date().toISOString(),
    completedAtUtc: new Date().toISOString(),
    durationMs: 1,
    targetPath,
    targetBytes,
    targetSha256,
    recipeDigest: request.recipeDigest,
    recipeVersion: request.recipe.recipeVersion,
    buildId: request.buildId,
    baseline: { baselineType: request.recipe.baseline.baselineType, openedFrom: null },
    sceneName: manifest.sceneName,
    unit: request.recipe.unit,
    render: { engineType: request.recipe.render.engineType, requiredDeviceType: request.recipe.render.deviceType, requiredDeviceVerified: true },
    counts: { collections: 2, objects: 4, cameras: 1, materials: 2, images: 1, packedImages: 1 },
    packedImages: [],
    nativeManifest: manifest,
    diagnostics: [],
  });
  process.stdout.write(`MAHO_BUILD_SUMMARY ${JSON.stringify({ statusType: 'Built', targetBytes })}\n`);
  process.exit(0);
}

const blendPath = pythonIndex > 0 ? argv[pythonIndex - 1] : null;
const readbackPath = scriptArguments[0];
if (mode === 'corrupt') {
  process.stderr.write(`Error: Failed to read blend file '${String(blendPath)}': Missing DNA block\n`);
  process.exit(1);
}
const templatePath = process.env.MAHO_C11_FIXTURE_READBACK;
if (typeof templatePath !== 'string' || !existsSync(templatePath)) {
  process.stderr.write('the fixture has no readback template\n');
  process.exit(2);
}
const document = JSON.parse(readFileSync(templatePath, 'utf8'));
if (typeof blendPath === 'string') {
  document.filePath = blendPath;
  document.fileBytes = statSync(blendPath).size;
  document.fileSha256 = sha256File(blendPath);
}
const recipeDigest = process.env.MAHO_C11_FIXTURE_RECIPE_DIGEST;
if (typeof recipeDigest === 'string' && document.nativeManifest !== null && document.nativeManifest !== undefined) {
  document.nativeManifest.recipeDigest = recipeDigest;
}
writeJson(readbackPath, document);
process.stdout.write(`MAHO_READBACK_DONE ${JSON.stringify({ statusType: 'Read', objects: document.objects.length })}\n`);
process.exit(0);
