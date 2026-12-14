// Trusted local files only. Build and inspect use the two fixed session scripts.
// A successful check describes the candidate. It grants no approval or publication.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  detectBlenderBinary, executeBlenderBuild, readbackBlenderProject, resolveRecipePaths, sha256File, validateRecipe,
} from './index.mjs';

const help = `node plugins/blender/session/cli.mjs inspect --project <existing.blend> --out <new-directory>
node plugins/blender/session/cli.mjs build --recipe <recipe.json> --out <new-directory>

Use trusted local projects and recipes only. Set MAHO_BLENDER_DIR to the Blender installation.
The output directory must be new. Its parent must exist. Inspect writes readback.json.
Build writes scene.blend and independent readback.json. Recipe paths are relative to the recipe.
See docs/acceptance/PRODUCTION.md for a sample. Neither command approves or publishes results.`;

function parse(args) {
  const [action, ...flags] = args;
  if (!['build', 'inspect'].includes(action) || flags.length !== 4) throw new Error(help);
  const inputFlag = action === 'build' ? '--recipe' : '--project';
  const paths = new Map();
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i];
    const path = flags[i + 1];
    if (![inputFlag, '--out'].includes(flag) || paths.has(flag) || !path || path.startsWith('-')) {
      throw new Error(help);
    }
    paths.set(flag, resolve(path));
  }
  return { action, input: paths.get(inputFlag), outputDirectory: paths.get('--out') };
}

async function readSources(input, build) {
  if (!build) return { inputDigest: await sha256File(input), resources: [] };
  const bytes = readFileSync(input);
  const inputDigest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const recipe = JSON.parse(bytes.toString('utf8'));
  const normalized = resolveRecipePaths(validateRecipe(recipe), {
    baseDirectory: dirname(input), resolve: (file, directory) => resolve(directory, file),
  });
  const resources = [];
  const baseline = normalized.baseline.absolutePath;
  if (baseline) resources.push({ resourceType: 'Baseline', path: baseline, digest: await sha256File(baseline) });
  for (const { textures } of normalized.materials) {
    for (const { imageName, absolutePath, packImages } of textures) {
      resources.push({ resourceType: 'Texture', imageName, packed: packImages,
        path: absolutePath, digest: await sha256File(absolutePath) });
    }
  }
  return { inputDigest, recipe, resources };
}

async function matchResources(result, resources) {
  for (const source of resources) {
    if (await sha256File(source.path) !== source.digest) return false;
    if (source.resourceType === 'Baseline') {
      if (result.baseline.sourceSha256 !== source.digest) return false;
    } else {
      const image = result.readback.images.find((item) => item.name === source.imageName);
      if (!image || image.missing || image.packed !== source.packed) return false;
      if (source.packed ? image.packedSha256 !== source.digest : resolve(image.absolutePath) !== source.path) return false;
    }
  }
  return true;
}

async function run({ action, input, outputDirectory }) {
  if (!statSync(input).isFile()) throw new Error('Input must be a regular file');
  const build = action === 'build';
  const tool = detectBlenderBinary({ binaryPath: process.env.MAHO_BLENDER_BIN });
  if (tool.statusType !== 'Found') return { statusType: 'Unavailable', code: tool.code, diagnostics: tool.diagnostics };
  const { inputDigest, recipe, resources } = await readSources(input, build);
  // Exclusive creation also rejects a pre-existing symlink or an empty output directory.
  mkdirSync(outputDirectory);
  const blenderPath = tool.binaryPath;
  const readbackPath = join(outputDirectory, 'readback.json');
  const result = build
    ? await executeBlenderBuild({ recipe, recipeDirectory: dirname(input), blenderPath, outputDirectory })
    : await readbackBlenderProject({ blendPath: input, blenderPath, readbackPath, workingDirectory: outputDirectory });
  if (result.statusType !== (build ? 'Produced' : 'Readable')) {
    return { statusType: 'Failed', code: result.code, diagnostics: result.diagnostics, lossReport: result.lossReport };
  }
  const projectPath = build ? result.targetPath : input;
  const projectDigest = build ? result.targetSha256 : inputDigest;
  if (result.readback.fileSha256 !== projectDigest || await sha256File(projectPath) !== projectDigest ||
      await sha256File(readbackPath) !== result.readbackSha256 || (build && await sha256File(input) !== inputDigest) ||
      !await matchResources(result, resources)) {
    return { statusType: 'Failed', code: 'RevisionChanged' };
  }
  const errors = result.lossReport.entries.filter((entry) => entry.severityType === 'Error');
  if (errors.length) return { statusType: 'Failed', code: 'ReadbackLoss', diagnostics: errors, readbackPath };
  return {
    statusType: result.statusType, code: result.code, blenderVersion: result.readback.blenderVersion,
    projectPath, projectDigest, inputDigest, recipeDigest: result.recipeDigest, resources,
    readbackPath, readbackDigest: result.readbackSha256,
    objects: result.readback.objects.length, warnings: result.lossReport.entries,
  };
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(help);
    return 0;
  }
  let options;
  try {
    options = parse(args);
    const report = await run(options);
    console.log(JSON.stringify(report));
    return ['Produced', 'Readable'].includes(report.statusType) ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({ statusType: 'Failed', code: error.code ?? (options ? 'ExecutionFailed' : 'Usage'), message: error.message }));
    return options ? 1 : 2;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
