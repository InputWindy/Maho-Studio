import { canonicalDigest } from '../../../src/core/canonical.mjs';
import { computeNodeKeyDigest } from '../../../host/revisions/index.mjs';

export const NOW = '2026-01-01T00:00:00.000Z';
export const FUTURE = '2030-01-01T00:00:00.000Z';
export const PAST = '2020-01-01T00:00:00.000Z';

export function digest(label) {
  return canonicalDigest({ label });
}

export function nodeOf(options = {}) {
  const nodeId = options.nodeId;
  const version = options.version ?? 'v1';
  return {
    nodeId,
    operator: { operatorId: `operator.${nodeId}`, version: '1.0.0' },
    provider: { providerId: `provider.${nodeId}`, packageDigest: digest(`package.${nodeId}`) },
    inputs: options.inputs ?? {},
    toolBinding: options.toolBinding ?? null,
    dependencies: options.dependencies ?? [],
    externalAssets: options.externalAssets ?? [],
    observedMaterials: options.observedMaterials ?? [],
    spatialObservation: options.spatialObservation ?? null,
    repeatabilityType: options.repeatabilityType ?? 'Deterministic',
    protectedRegionIds: options.protectedRegionIds ?? [],
    semanticDigest: options.semanticDigest ?? digest(`${nodeId}.${version}.semantic`),
    contentDigest: options.contentDigest ?? digest(`${nodeId}.${version}.content`),
  };
}

export function bounded(box, extra = {}) {
  return { boundBox: box, ...extra };
}

export function box(min, max) {
  return { min, max };
}

export function spatialBoundary(options) {
  return {
    dependencyId: `SpatialBoundary:${options.id}`,
    dependencyType: 'SpatialBoundary',
    targetNodeId: options.targetNodeId,
    boundaryId: options.id,
    boundaryDigest: options.boundaryDigest,
  };
}

export function dataInput(targetNodeId, contentDigest) {
  return {
    dependencyId: `DataInput:${targetNodeId}`,
    dependencyType: 'DataInput',
    targetNodeId,
    contentDigest,
  };
}

export function materialAsset(options) {
  return {
    dependencyId: `ExternalAsset:${options.assetPath}`,
    dependencyType: 'ExternalAsset',
    assetPath: options.assetPath,
    roleType: 'Material',
    contentDigest: options.contentDigest,
  };
}

export function observedMaterial(assetPath, contentDigest) {
  return { materialPath: assetPath, contentDigest };
}

export function cacheFor(node, overrides = {}) {
  return {
    nodeId: node.nodeId,
    cacheEntryId: `cache.${node.nodeId}`,
    computeKeyDigest: computeNodeKeyDigest(node),
    contentDigest: node.contentDigest,
    verifiedContentDigest: node.contentDigest,
    integrityType: 'Verified',
    expiresAt: FUTURE,
    ...overrides,
  };
}

export function revisionOf(revisionId, nodes, extras = {}) {
  return { revisionId, nodes, ...extras };
}
