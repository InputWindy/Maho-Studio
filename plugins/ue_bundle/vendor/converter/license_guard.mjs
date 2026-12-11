/**
 * Dual-pool licence audit.
 *
 * Every converted project carries an explicit `licensePoolType`:
 *
 *   `LocalBenchmarkOnly` (the default, the safe value) — restricted engine-bundled or vendor sample
 *       assets may be converted for local reference/benchmarking only; the report carries a hard
 *       isolation banner and `--strict-commercial` is a no-op (the pool is already non-commercial).
 *   `CommercialSafe` — original work, CC0, or verified cross-engine-licensable third-party content.
 *       Under `--strict-commercial`, any asset that looks like an engine-exclusive sample is blocked
 *       and the CLI exits non-zero.
 *
 * The audit never deletes assets: it produces `license_ledger.json` and a verdict. Blocking is the
 * caller's decision (the pipeline surfaces it, `cli.mjs` turns it into an exit code).
 */

import { deterministicGuid32 } from './canonical_json.mjs';

/** The two licence pools. */
export const LICENSE_POOL_TYPES = Object.freeze({
  LocalBenchmarkOnly: 'LocalBenchmarkOnly',
  CommercialSafe: 'CommercialSafe',
});

/**
 * Path / label tokens that mark engine-exclusive sample content which must not ship commercially.
 * Matching is case-insensitive over the *asset path as authored inside the project*, never a disk path.
 */
export const RESTRICTED_ASSET_TOKENS = Object.freeze([
  'Megascans_UEOnly',
  'StarterContent',
  'EngineContent',
  'EngineMeshes',
  'TemplateAssets',
  'Mannequin',
  '/Engine/',
  '/EngineContent/',
  'UEOnly',
]);

/** Finding severities. */
export const LICENSE_SEVERITIES = Object.freeze({
  Block: 'Block',
  Warn: 'Warn',
  Info: 'Info',
});

/**
 * Inspect one asset path for restricted tokens.
 *
 * @param {string} sourceAssetPath
 * @returns {{ restricted: boolean, matchedToken: string | null }}
 */
export function classifyAssetPath(sourceAssetPath) {
  const text = String(sourceAssetPath ?? '');
  if (text.length === 0) {
    return { restricted: false, matchedToken: null };
  }
  const lower = text.toLowerCase();
  for (const token of RESTRICTED_ASSET_TOKENS) {
    if (lower.includes(token.toLowerCase())) {
      return { restricted: true, matchedToken: token };
    }
  }
  return { restricted: false, matchedToken: null };
}

/**
 * Collect every asset record the Bundle carries into one auditable list.
 *
 * @param {object} request
 * @param {object} [request.materials] parsed `materials.json`
 * @param {object} [request.meshIndexDocument] parsed `meshes/index.json`
 * @param {object} [request.world] parsed `world.json`
 * @returns {object[]}
 */
export function collectAssets(request = {}) {
  const assets = [];
  for (const master of request.materials?.masterMaterials ?? []) {
    assets.push({
      assetType: 'Material',
      assetId: master.materialId,
      assetName: master.materialName ?? master.materialId,
      sourceAssetPath: master.sourceAssetPath ?? '',
      commercialSafe: master.commercialSafe,
    });
  }
  for (const instance of request.materials?.materialInstances ?? []) {
    assets.push({
      assetType: 'MaterialInstance',
      assetId: instance.materialInstanceId,
      assetName: instance.materialInstanceName ?? instance.materialInstanceId,
      sourceAssetPath: instance.sourceAssetPath ?? '',
      commercialSafe: instance.commercialSafe,
    });
  }
  for (const texture of request.materials?.textures ?? []) {
    assets.push({
      assetType: 'Texture',
      assetId: texture.textureId,
      assetName: texture.textureName ?? texture.textureId,
      sourceAssetPath: texture.sourceAssetPath ?? '',
      commercialSafe: texture.commercialSafe,
    });
  }
  for (const mesh of request.meshIndexDocument?.meshes ?? []) {
    assets.push({
      assetType: 'StaticMesh',
      assetId: mesh.meshId,
      assetName: mesh.meshName ?? mesh.meshId,
      sourceAssetPath: mesh.sourceAssetPath ?? '',
      commercialSafe: mesh.commercialSafe,
    });
  }
  for (const landscape of [request.world?.landscape].filter(Boolean)) {
    assets.push({
      assetType: 'Landscape',
      assetId: landscape.landscapeName ?? 'Landscape',
      assetName: landscape.landscapeName ?? 'Landscape',
      sourceAssetPath: landscape.sourceAssetPath ?? '',
      commercialSafe: landscape.commercialSafe,
    });
  }
  assets.sort((left, right) => {
    if (left.assetType !== right.assetType) {
      return left.assetType < right.assetType ? -1 : 1;
    }
    return left.assetId < right.assetId ? -1 : left.assetId > right.assetId ? 1 : 0;
  });
  return assets;
}

/**
 * Audit the Bundle's licence posture and build `license_ledger.json`.
 *
 * @param {object} request
 * @param {object} [request.manifest] parsed `bundle_manifest.json`
 * @param {object} [request.materials] parsed `materials.json`
 * @param {object} [request.meshIndexDocument] parsed `meshes/index.json`
 * @param {object} [request.world] parsed `world.json`
 * @param {boolean} [request.strictCommercial]
 * @returns {{ document: object, blocked: boolean, findings: object[], stats: object }}
 */
export function auditLicenses(request = {}) {
  const declaredPoolType = request.manifest?.licensePoolType ?? LICENSE_POOL_TYPES.LocalBenchmarkOnly;
  const strictCommercial = request.strictCommercial === true;
  const poolType =
    declaredPoolType === LICENSE_POOL_TYPES.CommercialSafe
      ? LICENSE_POOL_TYPES.CommercialSafe
      : LICENSE_POOL_TYPES.LocalBenchmarkOnly;
  const assets = collectAssets(request);
  const findings = [];
  const audited = assets.map((asset) => {
    const classification = classifyAssetPath(asset.sourceAssetPath);
    const commercialSafe = asset.commercialSafe === true;
    const restricted = classification.restricted || asset.commercialSafe === false;
    const severity = restricted
      ? poolType === LICENSE_POOL_TYPES.CommercialSafe && strictCommercial
        ? LICENSE_SEVERITIES.Block
        : LICENSE_SEVERITIES.Warn
      : LICENSE_SEVERITIES.Info;
    if (severity !== LICENSE_SEVERITIES.Info) {
      findings.push({
        severityType: severity,
        assetType: asset.assetType,
        assetId: asset.assetId,
        matchedToken: classification.matchedToken ?? (asset.commercialSafe === false ? 'commercialSafe:false' : ''),
        message: restricted
          ? `"${asset.assetName}" derives from engine-exclusive sample content and cannot ship commercially`
          : `"${asset.assetName}" is clear for commercial use`,
      });
    }
    return {
      assetType: asset.assetType,
      assetId: asset.assetId,
      assetName: asset.assetName,
      assetGuid: deterministicGuid32('license-asset', `${asset.assetType}:${asset.assetId}`),
      sourceAssetPath: asset.sourceAssetPath,
      commercialSafe,
      restricted,
      matchedToken: classification.matchedToken,
      licensePoolType: restricted ? LICENSE_POOL_TYPES.LocalBenchmarkOnly : poolType,
    };
  });

  const blocked =
    poolType === LICENSE_POOL_TYPES.CommercialSafe &&
    strictCommercial &&
    findings.some((finding) => finding.severityType === LICENSE_SEVERITIES.Block);

  if (blocked) {
    findings.unshift({
      severityType: LICENSE_SEVERITIES.Block,
      assetType: 'Project',
      assetId: request.manifest?.projectName ?? 'Project',
      matchedToken: '',
      message:
        'strict-commercial conversion refused: the Bundle contains restricted assets, mark it LocalBenchmarkOnly or replace them',
    });
  }

  const restrictedCount = audited.filter((asset) => asset.restricted).length;
  const document = {
    $type: 'FLicenseLedger',
    $version: 1,
    licensePoolType: poolType,
    declaredLicensePoolType: declaredPoolType,
    strictCommercial,
    sourceEngine: request.manifest?.sourceEngine ?? 'UE5.6',
    projectName: request.manifest?.projectName ?? 'Project',
    mapName: request.manifest?.mapName ?? 'Map',
    summary: {
      assetCount: audited.length,
      restrictedAssetCount: restrictedCount,
      commercialSafeAssetCount: audited.filter((asset) => asset.commercialSafe).length,
      findingCount: findings.length,
      blocked,
      commercialReleaseAllowed: poolType === LICENSE_POOL_TYPES.CommercialSafe && restrictedCount === 0,
    },
    assets: audited,
    findings,
    notes: [
      poolType === LICENSE_POOL_TYPES.LocalBenchmarkOnly
        ? 'LOCAL BENCHMARK ONLY: this project must not be shipped or distributed.'
        : 'Commercial pool: every listed asset must be re-verified against its upstream licence before release.',
      'The ledger is generated deterministically from the Bundle metadata; it records no timestamps.',
    ],
  };

  return {
    document,
    blocked,
    findings,
    stats: {
      assetCount: audited.length,
      restrictedAssetCount: restrictedCount,
      blocked,
      licensePoolType: poolType,
    },
  };
}
