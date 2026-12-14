// Partial rebuild planning.
//
// `planPartialRebuild` answers four questions with one deterministic pass:
//
//   1. which nodes are invalidated, and why (per-node root causes, not one flag);
//   2. in which order the invalidated subgraph must be rebuilt;
//   3. which nodes may be reused, and on which verifiable basis;
//   4. which reuse decisions must stop and wait for a human boundary decision.
//
// Reuse is intentionally narrower than "the digest did not change". A node is
// reusable only when it is deterministic, its cache key recomputes to the exact
// C01/C05 condition H({operator, provider, inputs, toolBinding, externalAssets}),
// its cache entry has not expired, and its content digest was verified. A stale
// cache entry blocks the plan instead of silently rebuilding or silently reusing.

import {
  REVISION_FINDING_CODES,
  buildDependencyGraph,
  compareNodes,
  computeNodeKeyDigest,
  conservativeGaps,
  findUndeclaredSpatialCouplings,
  isDigest,
  isPlainObject,
  nodeOutputDigestOf,
  normalizeRevision,
  sortedUnique,
  topologicalOrderOf,
} from './dependency_graph.mjs';

function textOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalizeNow(value) {
  if (value === undefined || value === null) return Date.now();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Number.NaN;
}

function normalizeCacheEntries(input) {
  const map = new Map();
  if (input === undefined || input === null) return map;
  const entries = Array.isArray(input)
    ? input
    : isPlainObject(input)
      ? Object.entries(input).map(([nodeId, entry]) => ({ nodeId, ...entry }))
      : [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const nodeId = textOrNull(entry.nodeId);
    if (nodeId === null) continue;
    map.set(nodeId, { ...entry, nodeId });
  }
  return map;
}

function cacheBasisOf(entry, node) {
  return {
    repeatabilityType: 'Deterministic',
    computeKeyDigest: computeNodeKeyDigest(node),
    contentDigest: nodeOutputDigestOf(node),
    verifiedContentDigest: entry.verifiedContentDigest ?? null,
    verificationType: 'ContentDigestVerified',
    cacheEntryId: textOrNull(entry.cacheEntryId) ?? `cache:${node.nodeId}`,
    expiresAt: textOrNull(entry.expiresAt),
    staleCacheEntry: false,
    toolBindingDigest: node.toolBindingDigest,
    externalAssetDigests: node.dependencies
      .filter((dependency) => dependency.dependencyType === 'ExternalAsset')
      .map((dependency) => ({
        assetPath: dependency.assetPath ?? dependency.assetId ?? dependency.name,
        contentDigest: dependency.contentDigest,
      }))
      .sort((left, right) => {
        const leftKey = left.assetPath ?? '';
        const rightKey = right.assetPath ?? '';
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      }),
  };
}

function checkCacheEntry(entry, node, options, nowMs) {
  const expectedKey = computeNodeKeyDigest(node);
  const expectedContent = nodeOutputDigestOf(node);
  if (entry.computeKeyDigest !== expectedKey) {
    return {
      valid: false,
      reasonType: 'ComputeKeyDigestChanged',
      message:
        `the cache entry ${entry.cacheEntryId ?? entry.nodeId} is bound to another tool, input or asset condition; ` +
        'it cannot speak for this revision',
    };
  }
  if (entry.contentDigest !== expectedContent) {
    return {
      valid: false,
      reasonType: 'ContentDigestChanged',
      message: `the cache entry ${entry.cacheEntryId ?? entry.nodeId} holds another content digest than the node's current output`,
    };
  }
  if (typeof entry.expiresAt === 'string') {
    const expiresAt = Date.parse(entry.expiresAt);
    if (Number.isNaN(expiresAt)) {
      return {
        valid: false,
        reasonType: 'CacheExpiryInvalid',
        message: `the cache entry ${entry.cacheEntryId ?? entry.nodeId} has an unparseable expiry`,
      };
    }
    if (Number.isFinite(nowMs) && expiresAt <= nowMs) {
      return {
        valid: false,
        reasonType: 'CacheExpired',
        message: `the cache entry ${entry.cacheEntryId ?? entry.nodeId} expired at ${entry.expiresAt}`,
      };
    }
  }
  if (entry.integrityType !== 'Verified' || entry.verifiedContentDigest !== entry.contentDigest) {
    return {
      valid: false,
      reasonType: 'ContentDigestUnverified',
      message: `the cache entry ${entry.cacheEntryId ?? entry.nodeId} does not carry a verified content digest`,
    };
  }
  if (typeof options.verifyContentDigest === 'function') {
    let result;
    try {
      result = options.verifyContentDigest(entry, node);
    } catch (error) {
      return {
        valid: false,
        reasonType: 'ContentDigestVerificationFailed',
        message: `content verification for ${entry.cacheEntryId ?? entry.nodeId} threw: ${error.message}`,
      };
    }
    if (result !== true && !(isPlainObject(result) && result.statusType === 'Verified')) {
      return {
        valid: false,
        reasonType: 'ContentDigestVerificationFailed',
        message: `content verification for ${entry.cacheEntryId ?? entry.nodeId} did not confirm integrity`,
      };
    }
  }
  return { valid: true, reasonType: null, message: null };
}

function propagatedReason(edge, upstreamNodeId) {
  if (edge.dependencyType === 'SpatialBoundary') {
    return {
      code: REVISION_FINDING_CODES.SPATIAL_BOUNDARY_CHANGED,
      detailType: 'UpstreamSpatialBoundaryInvalidated',
      dependencyType: edge.dependencyType,
      dependencyId: edge.dependencyId,
      upstreamNodeId,
      message: `the upstream spatial boundary ${upstreamNodeId} was invalidated, so the dependent node must be rebuilt`,
    };
  }
  if (edge.dependencyType === 'UnknownDependency') {
    return {
      code: REVISION_FINDING_CODES.UNKNOWN_DEPENDENCY_CONSERVATIVE_EXPANSION,
      detailType: 'UpstreamUnknownDependencyInvalidated',
      dependencyType: edge.dependencyType,
      dependencyId: edge.dependencyId,
      upstreamNodeId,
      message: `the upstream unknown dependency ${upstreamNodeId} was invalidated; the boundary cannot be scoped`,
    };
  }
  return {
    code: REVISION_FINDING_CODES.CONTENT_DIGEST_CHANGED,
    detailType: 'UpstreamNodeInvalidated',
    dependencyType: edge.dependencyType,
    dependencyId: edge.dependencyId,
    upstreamNodeId,
    message: `the upstream node ${upstreamNodeId} was invalidated, so this dependent node must be rebuilt`,
  };
}

function dedupeInvalidationReasons(reasons) {
  const seen = new Set();
  const result = [];
  for (const reason of reasons) {
    const key = `${reason.code}\u0000${reason.detailType ?? ''}\u0000${reason.dependencyId ?? ''}\u0000${reason.upstreamNodeId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(reason);
  }
  result.sort(
    (left, right) =>
      (left.code < right.code ? -1 : left.code > right.code ? 1 : 0) ||
      ((left.detailType ?? '') < (right.detailType ?? '') ? -1 : (left.detailType ?? '') > (right.detailType ?? '') ? 1 : 0) ||
      ((left.dependencyId ?? '') < (right.dependencyId ?? '') ? -1 : (left.dependencyId ?? '') > (right.dependencyId ?? '') ? 1 : 0),
  );
  return result;
}

function mergeReason(map, nodeId, reason) {
  const list = map.get(nodeId) ?? [];
  list.push(reason);
  map.set(nodeId, list);
}

/**
 * Plan a partial rebuild between two revisions.
 *
 * Domain refusals are returned as data. A malformed revision document throws a
 * `RevisionError`; a stale cache, a cycle or a declared conflict becomes a
 * blocking finding with a stable code.
 */
export function planPartialRebuild(previousRevision, nextRevision, options = {}) {
  options = options ?? {};
  const previous = normalizeRevision(previousRevision, 'previousRevision');
  const next = normalizeRevision(nextRevision, 'nextRevision');
  const previousGraph = buildDependencyGraph(previous);
  const nextGraph = buildDependencyGraph(next);
  const nowMs = normalizeNow(options.now);
  const caches = normalizeCacheEntries(options.cacheEntries);

  const invalidatedReasons = new Map();
  const expandedReviewReasons = [];
  const blockingFindings = [];
  const directReasons = new Map();

  for (const node of next.nodes) {
    const before = previousGraph.nodeById.get(node.nodeId);
    const reasons = compareNodes(before, node);
    const gapReasons = conservativeGaps(before, node);
    for (const reason of [...reasons, ...gapReasons]) {
      mergeReason(invalidatedReasons, node.nodeId, reason);
      mergeReason(directReasons, node.nodeId, reason);
      if (reason.code === REVISION_FINDING_CODES.UNKNOWN_DEPENDENCY_CONSERVATIVE_EXPANSION) {
        expandedReviewReasons.push({
          code: reason.code,
          reasonType: reason.detailType ?? 'DeclarationGap',
          nodeId: node.nodeId,
          dependencyId: reason.dependencyId ?? null,
          message: reason.message,
        });
      }
    }
    for (const conflict of node.conflicts) {
      blockingFindings.push({
        code: REVISION_FINDING_CODES.DEPENDENCY_DECLARATION_CONFLICT,
        severityType: 'Error',
        nodeId: node.nodeId,
        dependencyId: conflict.dependencyId,
        message: conflict.message,
      });
      mergeReason(invalidatedReasons, node.nodeId, {
        code: REVISION_FINDING_CODES.DEPENDENCY_DECLARATION_CONFLICT,
        detailType: 'DuplicateDependencyDeclaration',
        dependencyType: conflict.dependencyType,
        dependencyId: conflict.dependencyId,
        message: conflict.message,
      });
    }
  }

  for (const diagnostic of nextGraph.diagnostics) {
    if (diagnostic.nodeId === undefined) continue;
    const reason = {
      code: REVISION_FINDING_CODES.UNKNOWN_DEPENDENCY_CONSERVATIVE_EXPANSION,
      detailType: diagnostic.code,
      dependencyType: null,
      dependencyId: diagnostic.dependencyId ?? null,
      message: diagnostic.message,
    };
    mergeReason(invalidatedReasons, diagnostic.nodeId, reason);
    mergeReason(directReasons, diagnostic.nodeId, reason);
    expandedReviewReasons.push({
      code: reason.code,
      reasonType: reason.detailType,
      nodeId: diagnostic.nodeId,
      dependencyId: diagnostic.dependencyId ?? null,
      message: diagnostic.message,
    });
  }

  const revisionTopology = topologicalOrderOf(
    next.nodes.map((node) => node.nodeId),
    nextGraph,
  );
  const revisionCycleNodeIds = revisionTopology.cycleNodeIds;
  if (revisionCycleNodeIds.length > 0) {
    blockingFindings.push({
      code: REVISION_FINDING_CODES.DEPENDENCY_CYCLE,
      severityType: 'Error',
      nodeIds: revisionCycleNodeIds,
      message: `the revision dependency graph contains a cycle: ${revisionCycleNodeIds.join(', ')}`,
    });
    for (const nodeId of revisionCycleNodeIds) {
      mergeReason(invalidatedReasons, nodeId, {
        code: REVISION_FINDING_CODES.DEPENDENCY_CYCLE,
        detailType: 'RevisionGraphCycle',
        dependencyType: null,
        dependencyId: null,
        message: `the node ${nodeId} participates in a dependency cycle and cannot be ordered`,
      });
    }
  }

  // Direct changes start the spatial audit. The audit runs after propagation so a
  // node that must already be rebuilt is not reported as a paused reuse.
  const directChangedNodeIds = sortedUnique([...directReasons.keys()]);

  const queue = sortedUnique([...invalidatedReasons.keys()]);
  while (queue.length > 0) {
    const current = queue.shift();
    for (const edge of nextGraph.outgoing.get(current) ?? []) {
      const downstream = edge.toNodeId;
      const reason = propagatedReason(edge, current);
      const before = invalidatedReasons.get(downstream);
      if (before === undefined) {
        invalidatedReasons.set(downstream, [reason]);
        queue.push(downstream);
        queue.sort();
      } else {
        before.push(reason);
      }
    }
  }

  const confirmations = findUndeclaredSpatialCouplings(previousGraph, nextGraph, directChangedNodeIds).filter(
    (entry) => !invalidatedReasons.has(entry.nodeId),
  );
  const pausedNodeIds = new Set(confirmations.map((entry) => entry.nodeId));
  for (const confirmation of confirmations) {
    expandedReviewReasons.push({
      code: 'UndeclaredSpatialDependency',
      reasonType: confirmation.reasonType,
      nodeId: confirmation.nodeId,
      dependencyId: confirmation.changedNodeId,
      message: confirmation.message,
    });
  }

  const invalidatedNodeIds = sortedUnique([...invalidatedReasons.keys()]);
  const { order, cycleNodeIds } = topologicalOrderOf(invalidatedNodeIds, nextGraph);
  if (cycleNodeIds.length > 0 && revisionCycleNodeIds.length === 0) {
    blockingFindings.push({
      code: REVISION_FINDING_CODES.DEPENDENCY_CYCLE,
      severityType: 'Error',
      nodeIds: cycleNodeIds,
      message: `the invalidated subgraph contains a dependency cycle: ${cycleNodeIds.join(', ')}`,
    });
  }

  const invalidatedNodes = invalidatedNodeIds.map((nodeId) => ({
    nodeId,
    invalidationReasons: dedupeInvalidationReasons(invalidatedReasons.get(nodeId) ?? []),
  }));

  const reusableNodes = [];
  const nonReusableNodes = [];
  for (const node of next.nodes) {
    if (invalidatedReasons.has(node.nodeId)) continue;
    if (pausedNodeIds.has(node.nodeId)) {
      nonReusableNodes.push({
        nodeId: node.nodeId,
        reasonType: 'PausedForBoundaryConfirmation',
        message: `reuse of ${node.nodeId} is paused until the creative lead confirms its boundary`,
      });
      continue;
    }
    if (node.repeatabilityType !== 'Deterministic') {
      nonReusableNodes.push({
        nodeId: node.nodeId,
        reasonType: 'VariableRepeatability',
        message: `the node ${node.nodeId} is not deterministic and can never be reused`,
      });
      continue;
    }
    const cacheEntry = caches.get(node.nodeId);
    if (cacheEntry === undefined) {
      nonReusableNodes.push({
        nodeId: node.nodeId,
        reasonType: 'MissingCacheEntry',
        message: `the node ${node.nodeId} has no cache entry to verify`,
      });
      continue;
    }
    const check = checkCacheEntry(cacheEntry, node, options, nowMs);
    if (!check.valid) {
      blockingFindings.push({
        code: REVISION_FINDING_CODES.STALE_CACHE_ENTRY,
        severityType: 'Error',
        nodeId: node.nodeId,
        reasonType: check.reasonType,
        cacheEntryId: textOrNull(cacheEntry.cacheEntryId) ?? `cache:${node.nodeId}`,
        message: check.message,
      });
      nonReusableNodes.push({
        nodeId: node.nodeId,
        reasonType: REVISION_FINDING_CODES.STALE_CACHE_ENTRY,
        message: check.message,
      });
      continue;
    }
    reusableNodes.push({
      nodeId: node.nodeId,
      reuseBasis: cacheBasisOf(cacheEntry, node),
    });
  }

  const removedNodeIds = sortedUnique(
    previous.nodes
      .map((node) => node.nodeId)
      .filter((nodeId) => !nextGraph.nodeById.has(nodeId)),
  );

  blockingFindings.sort(
    (left, right) =>
      ((left.code ?? '') < (right.code ?? '') ? -1 : (left.code ?? '') > (right.code ?? '') ? 1 : 0) ||
      ((left.nodeId ?? '') < (right.nodeId ?? '') ? -1 : (left.nodeId ?? '') > (right.nodeId ?? '') ? 1 : 0),
  );
  expandedReviewReasons.sort(
    (left, right) =>
      ((left.nodeId ?? '') < (right.nodeId ?? '') ? -1 : (left.nodeId ?? '') > (right.nodeId ?? '') ? 1 : 0) ||
      ((left.reasonType ?? '') < (right.reasonType ?? '') ? -1 : (left.reasonType ?? '') > (right.reasonType ?? '') ? 1 : 0) ||
      ((left.code ?? '') < (right.code ?? '') ? -1 : (left.code ?? '') > (right.code ?? '') ? 1 : 0),
  );

  const statusType =
    blockingFindings.length > 0
      ? 'Blocked'
      : confirmations.length > 0
        ? 'PausedForBoundaryConfirmation'
        : 'Planned';

  return {
    statusType,
    planType: 'PartialRebuildPlan',
    previousRevisionId: previous.revisionId,
    nextRevisionId: next.revisionId,
    changedNodeIds: directChangedNodeIds,
    removedNodeIds,
    invalidatedNodes,
    rebuildOrder: order,
    reusableNodes,
    nonReusableNodes,
    expandedReviewReasons,
    pausedNodes: sortedUnique([...pausedNodeIds]).map((nodeId) => ({
      nodeId,
      statusType: 'PausedForBoundaryConfirmation',
    })),
    boundaryConfirmations: confirmations,
    blockingFindings,
    counts: {
      invalidated: invalidatedNodes.length,
      rebuild: order.length,
      reusable: reusableNodes.length,
      paused: pausedNodeIds.size,
      expandedReview: expandedReviewReasons.length,
    },
  };
}

/**
 * Convenience wrapper for hosts that already hold the plan and need only its
 * reuse map. It validates the entries instead of trusting their labels.
 */
export function reusableNodeIdsOf(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.reusableNodes)) return [];
  return plan.reusableNodes
    .filter((entry) => isPlainObject(entry) && isPlainObject(entry.reuseBasis) && isDigest(entry.reuseBasis.computeKeyDigest))
    .map((entry) => entry.nodeId)
    .sort();
}
