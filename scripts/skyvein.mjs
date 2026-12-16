// The host joins two independent plugins. No catalog or executable is supplied by the CLI.
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildAssetCatalog, createLocalFileRepository, verifyAssetEntry,
} from '../plugins/asset-library/catalog/index.mjs';
import { produceFamily } from '../plugins/blender/skyvein/index.mjs';

const standards = join(import.meta.dirname, '../art/standards');
const usage = 'Usage: node scripts/skyvein.mjs --seed UINT32 --count 1..32 --out NEW_DIRECTORY';

function requireOk(result) {
  if (result.statusType !== 'Ok') throw new Error(result.diagnostics[0].message);
  return result.value;
}

export async function resolveParent() {
  const repository = requireOk(createLocalFileRepository({
    endpointId: 'standards', rootDir: join(standards, 'native'),
  }));
  const catalog = requireOk(await buildAssetCatalog([repository]));
  const entries = catalog.assets.filter(entry => entry.displayName === 'local.skyvein');
  const [entry] = entries;
  if (entries.length !== 1 || entry.usabilityType !== 'Ready' || entry.formatType !== 'blend' ||
      entry.origins.length !== 1 || entry.origins[0].relativePath !== 'Skyvein.blend' ||
      !entry.tags.includes('revision.A4') || !entry.tags.includes('collection.Skyvein') ||
      entry.licenseDeclarations.length !== 1 || !entry.licenseDeclarations[0].grantedUses.includes('LocalPrototype') ||
      entry.licenseEvidence.length !== 1 || entry.licenseEvidence[0].relativePath !== 'Skyvein.license.json') {
    throw new Error('Missing or ambiguous LocalPrototype authority for Skyvein A4');
  }
  const verified = requireOk(await verifyAssetEntry(entry, [repository]));
  const { assets } = JSON.parse(readFileSync(join(standards, 'catalog.json'), 'utf8'));
  const matches = assets.filter(asset => asset.assetId === entry.displayName && asset.revision === 'A4');
  const [asset] = matches;
  const license = requireOk(await repository.readFile(entry.licenseEvidence[0].relativePath));
  const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(license.bytes));
  const native = requireOk(await repository.readFile(entry.origins[0].relativePath));
  if (matches.length !== 1 || asset.collection !== 'Skyvein' || asset.path !== 'native/Skyvein.blend' ||
      asset.digest !== verified.artifactRef.content || native.contentDigest !== asset.digest ||
      license.contentDigest !== entry.licenseEvidence[0].contentDigest ||
      !['assetId', 'revision', 'collection', 'digest', 'origin', 'sourceDigest'].every(key => record[key] === asset[key])) {
    throw new Error('Skyvein A4, catalog and license do not agree');
  }
  const { assetId, revision, collection, path, digest } = asset;
  return {
    source: {
      assetId, revision, collection, path: 'art/standards/' + path, digest,
      catalogId: entry.assetId, useType: 'LocalPrototype', licenseDigest: license.contentDigest,
    },
    bytes: native.bytes,
  };
}

export function parseArguments(args) {
  const fields = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!['--seed', '--count', '--out'].includes(flag) || fields.has(flag) ||
        !value?.trim() || value.startsWith('--') ||
        (flag !== '--out' && !/^(0|[1-9][0-9]*)$/.test(value))) throw new TypeError(usage);
    fields.set(flag, value);
  }
  if (fields.size !== 3) throw new TypeError(usage);
  return { seed: Number(fields.get('--seed')), count: Number(fields.get('--count')), outputDirectory: fields.get('--out') };
}

export async function executeFamily(input) {
  if (!input || Object.keys(input).sort().join('|') !== 'count|outputDirectory|seed' ||
      typeof input.outputDirectory !== 'string' || !input.outputDirectory.trim() ||
      !input.outputDirectory.isWellFormed() || input.outputDirectory.includes('\0')) {
    throw new TypeError(usage);
  }
  if (lstatSync(resolve(input.outputDirectory), { throwIfNoEntry: false })) throw new Error('Output already exists');
  const start = performance.now();
  return produceFamily(input, await resolveParent(), start);
}

if (import.meta.main) {
  try {
    const { statusType, count, seed, planDigest, frames, durationMs } = await executeFamily(parseArguments(process.argv.slice(2)));
    console.log(JSON.stringify({ statusType, count, seed, planDigest, frames, durationMs, receipt: 'receipt.json' }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
