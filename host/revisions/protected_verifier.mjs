// Protected-region and acceptance-decision verification.
//
// Three independent refusals live here:
//
//   1. protected regions: every declared geometry, component, material or
//      interface digest is compared with the previous revision and any deviation
//      is reported item by item, never as a generic "changed" flag;
//   2. cross-revision approvals: an old Approve decision may speak only for the
//      revision it was made on, or for a scope whose reuse basis proves every
//      node and protected region unchanged;
//   3. undeclared materials: the material and texture set read back from the
//      actual components must be a subset of the declared graph, and an undeclared
//      reference whose content changed blocks the candidate.
//
// This module is pure and returns structured findings. It does not rewrite the
// candidate, does not soften a verdict and does not consult a clock.

import { canonicalDigest } from '../../src/core/canonical.mjs';
import {
  REVISION_FINDING_CODES,
  buildDependencyGraph,
  compareNodes,
  declarationGapsOfNode,
  isDigest,
  isPlainObject,
  nodeOutputDigestOf,
  normalizeProtectedRegion,
  normalizeRevision,
  observedMaterialMap,
  sortedUnique,
  validateReuseBasis,
} from './dependency_graph.mjs';

const APPROVE_VERDICT = 'Approve';
const APPROVAL_TYPE = 'ProtectedRegionsAndApprovals';

function textOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function sortedDigests(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter((entry) => isDigest(entry)))].sort();
}

function normalizeDecision(raw, index) {
  if (!isPlainObject(raw)) {
    return {
      malformed: true,
      decisionId: `decision-${index}`,
      message: `approval[${index}] is not a plain object`,
    };
  }
  const decisionId = textOrNull(raw.decisionId ?? raw.id);
  if (decisionId === null) {
    return { malformed: true, decisionId: `decision-${index}`, message: `approval[${index}] has no decisionId` };
  }
  if (raw.verdictType !== 'Approve' && raw.verdictType !== 'Reject' && raw.verdictType !== 'MoreEvidence') {
    return { malformed: true, decisionId, message: `the decision ${decisionId} has no known verdictType` };
  }
  const revisionId = textOrNull(raw.revisionId);
  if (revisionId === null) {
    return { malformed: true, decisionId, message: `the decision ${decisionId} is not bound to a revisionId` };
  }
  const scope = isPlainObject(raw.scope) ? raw.scope : {};
  const rawSubjects = Array.isArray(raw.subjects) ? raw.subjects : [];
  return {
    malformed: false,
    decisionId,
    verdictType: raw.verdictType,
    revisionId,
    taskId: textOrNull(raw.taskId),
    gateId: textOrNull(raw.gateId),
    policy: raw.policy ?? null,
    subject: textOrNull(raw.subject),
    subjects: rawSubjects,
    subjectDigests: sortedDigests(rawSubjects),
    evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
    scope: {
      nodeIds: sortedUnique((Array.isArray(scope.nodeIds) ? scope.nodeIds : []).filter((entry) => typeof entry === 'string')),
      protectedRegionIds: sortedUnique(
        (Array.isArray(scope.protectedRegionIds) ? scope.protectedRegionIds : []).filter(
          (entry) => typeof entry === 'string',
        ),
      ),
      revisionLevel: scope.revisionLevel === true,
    },
  };
}

/**
 * The exact subject a decision is bound to. It extends the C05 shape with the
 * revision id, so editing `revisionId` without re-approving invalidates the
 * decision's own subject instead of silently moving the approval.
 */
export function approvalBindingOf(decision) {
  return {
    revisionId: decision.revisionId ?? null,
    taskId: decision.taskId ?? null,
    gateId: decision.gateId ?? null,
    policy: decision.policy ?? null,
    subjects: Array.isArray(decision.subjects) ? decision.subjects : [],
    evidence: Array.isArray(decision.evidence) ? decision.evidence : [],
  };
}

export function approvalSubjectOf(decision) {
  return canonicalDigest(approvalBindingOf(decision));
}

function protectedRegionChanges(previous, candidate) {
  const previousById = new Map(previous.protectedRegions.map((region) => [region.regionId, region]));
  const candidateById = new Map(candidate.protectedRegions.map((region) => [region.regionId, region]));
  const entries = [];
  const checks = [];
  for (const regionId of sortedUnique([...previousById.keys(), ...candidateById.keys()])) {
    const before = previousById.get(regionId);
    const after = candidateById.get(regionId);
    if (after === undefined) {
      const entry = {
        regionId,
        changeType: 'RegionMissing',
        subjectType: before.subjectType,
        nodeId: before.nodeId,
        expectedDigest: before.effectiveDigest,
        observedDigest: null,
        changedFields: ['region'],
      };
      entries.push(entry);
      checks.push({ regionId, statusType: 'Missing', ...entry });
      continue;
    }
    if (before === undefined) {
      const entry = {
        regionId,
        changeType: 'BaselineMissing',
        subjectType: after.subjectType,
        nodeId: after.nodeId,
        expectedDigest: null,
        observedDigest: after.effectiveDigest,
        changedFields: ['baseline'],
      };
      entries.push(entry);
      checks.push({ regionId, statusType: 'Unbaselined', ...entry });
      continue;
    }
    if (before.effectiveDigest !== after.effectiveDigest) {
      const changedFields = ['semanticDigest', 'geometryDigest', 'transformDigest', 'materialDigest', 'interfaceDigest', 'semanticAssemblyDigest'].filter(
        (field) => before[field] !== after[field],
      );
      const entry = {
        regionId,
        changeType: 'DigestChanged',
        subjectType: after.subjectType,
        nodeId: after.nodeId,
        expectedDigest: before.effectiveDigest,
        observedDigest: after.effectiveDigest,
        changedFields: changedFields.length > 0 ? changedFields : ['effectiveDigest'],
      };
      entries.push(entry);
      checks.push({ regionId, statusType: 'Changed', ...entry });
      continue;
    }
    checks.push({
      regionId,
      statusType: 'Unchanged',
      subjectType: after.subjectType,
      nodeId: after.nodeId,
      effectiveDigest: after.effectiveDigest,
    });
  }
  return { entries, checks };
}

function declaredMaterialKeySet(node) {
  const keys = new Set();
  for (const dependency of node.dependencies) {
    if (dependency.dependencyType !== 'ExternalAsset' || dependency.roleType !== 'Material') continue;
    keys.add(dependency.assetPath ?? dependency.assetId ?? dependency.name ?? dependency.dependencyId);
  }
  return keys;
}

function materialChecksOf(previousGraph, candidateGraph) {
  const checks = [];
  const findings = [];
  for (const node of candidateGraph.nodes) {
    const declared = declaredMaterialKeySet(node);
    const observed = observedMaterialMap(node);
    if (observed.size === 0) continue;
    const before = previousGraph.nodeById.get(node.nodeId);
    const beforeObserved = before === undefined ? new Map() : observedMaterialMap(before);
    for (const [key, reference] of [...observed.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
      if (declared.has(key)) {
        checks.push({
          nodeId: node.nodeId,
          materialId: key,
          statusType: 'Declared',
          declaredDigest: null,
          observedDigest: reference.effectiveDigest,
        });
        continue;
      }
      const previousReference = beforeObserved.get(key);
      const contentChanged =
        reference.effectiveDigest === null ||
        previousReference === undefined ||
        previousReference.effectiveDigest !== reference.effectiveDigest;
      checks.push({
        nodeId: node.nodeId,
        materialId: key,
        statusType: contentChanged ? 'UndeclaredChanged' : 'UndeclaredUnchanged',
        declaredDigest: null,
        observedDigest: reference.effectiveDigest,
      });
      if (!contentChanged) continue;
      findings.push({
        code: REVISION_FINDING_CODES.UNDECLARED_MATERIAL_DEPENDENCY,
        severityType: 'Error',
        nodeId: node.nodeId,
        materialId: key,
        reasonType: previousReference === undefined ? 'MaterialAddedWithoutDeclaration' : 'MaterialContentChangedWithoutDeclaration',
        message:
          `the node ${node.nodeId} reads the material ${key}, which the dependency graph does not declare, ` +
          'and its content differs from the previous revision',
      });
    }
  }
  return { checks, findings };
}

function directChangedNodeIds(previousGraph, candidateGraph) {
  const changed = new Set();
  for (const node of candidateGraph.nodes) {
    const reasons = compareNodes(previousGraph.nodeById.get(node.nodeId), node);
    if (reasons.length > 0 || declarationGapsOfNode(node, candidateGraph).length > 0) changed.add(node.nodeId);
  }
  for (const node of previousGraph.nodes) {
    if (!candidateGraph.nodeById.has(node.nodeId)) changed.add(node.nodeId);
  }
  return sortedUnique([...changed]);
}

function reuseBasisMap(options) {
  const map = new Map();
  const entries = options.reusableNodes ?? options.reuseBases ?? options.plan?.reusableNodes;
  if (!Array.isArray(entries)) return map;
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const nodeId = textOrNull(entry.nodeId);
    if (nodeId === null) continue;
    map.set(nodeId, isPlainObject(entry.reuseBasis) ? entry.reuseBasis : entry);
  }
  return map;
}

function pausedNodeIdSet(options) {
  const result = new Set();
  if (Array.isArray(options.pausedNodeIds)) {
    for (const nodeId of options.pausedNodeIds) if (typeof nodeId === 'string') result.add(nodeId);
  }
  if (isPlainObject(options.plan) && Array.isArray(options.plan.pausedNodes)) {
    for (const entry of options.plan.pausedNodes) {
      if (isPlainObject(entry) && typeof entry.nodeId === 'string') result.add(entry.nodeId);
    }
  }
  return result;
}

function invalidatedNodeIdSet(options, previousGraph, candidateGraph) {
  const result = new Set(directChangedNodeIds(previousGraph, candidateGraph));
  if (Array.isArray(options.invalidatedNodeIds)) {
    for (const nodeId of options.invalidatedNodeIds) if (typeof nodeId === 'string') result.add(nodeId);
  }
  if (isPlainObject(options.plan) && Array.isArray(options.plan.invalidatedNodes)) {
    for (const entry of options.plan.invalidatedNodes) {
      if (isPlainObject(entry) && typeof entry.nodeId === 'string') result.add(entry.nodeId);
    }
  }
  return result;
}

function regionStatusMap(protectedChecks) {
  return new Map(protectedChecks.map((entry) => [entry.regionId, entry.statusType]));
}

function checkApproval(options, decision, context) {
  if (decision.malformed) {
    return {
      decisionId: decision.decisionId,
      verdictType: null,
      revisionId: null,
      statusType: 'Rejected',
      reasonType: 'MalformedDecision',
      message: decision.message,
      accepted: false,
    };
  }
  const expectedSubject = approvalSubjectOf(decision);
  if (decision.subject === null || decision.subject !== expectedSubject) {
    return {
      decisionId: decision.decisionId,
      verdictType: decision.verdictType,
      revisionId: decision.revisionId,
      statusType: 'Rejected',
      reasonType: 'ApprovalSubjectMismatch',
      message:
        `the decision ${decision.decisionId} does not hash to its declared binding; ` +
        'the approval was moved, edited or is not the one that was recorded',
      accepted: false,
      expectedSubject,
      declaredSubject: decision.subject,
    };
  }
  const scopeNodeIds = decision.scope.nodeIds;
  const scopeRegionIds = decision.scope.protectedRegionIds;
  const scopeEmpty = scopeNodeIds.length === 0 && scopeRegionIds.length === 0;

  if (decision.revisionId === context.candidateRevisionId) {
    if (scopeEmpty && decision.scope.revisionLevel !== true) {
      return {
        decisionId: decision.decisionId,
        verdictType: decision.verdictType,
        revisionId: decision.revisionId,
        statusType: 'Rejected',
        reasonType: 'UnboundApprovalScope',
        message: `the decision ${decision.decisionId} has no node and no protected-region scope`,
        accepted: false,
      };
    }
    for (const nodeId of scopeNodeIds) {
      const node = context.candidateGraph.nodeById.get(nodeId);
      if (node === undefined) {
        return {
          decisionId: decision.decisionId,
          verdictType: decision.verdictType,
          revisionId: decision.revisionId,
          statusType: 'Rejected',
          reasonType: 'ApprovalScopeNodeMissing',
          message: `the decision ${decision.decisionId} approves the absent node ${nodeId}`,
          accepted: false,
        };
      }
      if (decision.subjectDigests.length > 0 && !decision.subjectDigests.includes(nodeOutputDigestOf(node))) {
        return {
          decisionId: decision.decisionId,
          verdictType: decision.verdictType,
          revisionId: decision.revisionId,
          statusType: 'Rejected',
          reasonType: 'ApprovalScopeDigestNotBound',
          message: `the decision ${decision.decisionId} does not include the current digest of the node ${nodeId}`,
          accepted: false,
        };
      }
    }
    for (const regionId of scopeRegionIds) {
      if (context.regionStatuses.get(regionId) !== 'Unchanged') {
        return {
          decisionId: decision.decisionId,
          verdictType: decision.verdictType,
          revisionId: decision.revisionId,
          statusType: 'Rejected',
          reasonType: 'ApprovalScopeRegionChanged',
          message: `the decision ${decision.decisionId} approves the protected region ${regionId}, which is not unchanged`,
          accepted: false,
        };
      }
    }
    return {
      decisionId: decision.decisionId,
      verdictType: decision.verdictType,
      revisionId: decision.revisionId,
      statusType: 'Accepted',
      reasonType: 'CurrentRevisionBinding',
      message: `the decision ${decision.decisionId} is bound to the candidate revision`,
      accepted: true,
    };
  }

  if (decision.revisionId !== context.previousRevisionId) {
    return {
      decisionId: decision.decisionId,
      verdictType: decision.verdictType,
      revisionId: decision.revisionId,
      statusType: 'Rejected',
      reasonType: 'UnknownRevisionBinding',
      message: `the decision ${decision.decisionId} is bound to a revision that is neither the previous nor the candidate revision`,
      accepted: false,
    };
  }

  if (scopeEmpty) {
    return {
      decisionId: decision.decisionId,
      verdictType: decision.verdictType,
      revisionId: decision.revisionId,
      statusType: 'Rejected',
      reasonType: 'UnboundRevisionScope',
      message:
        `the decision ${decision.decisionId} was made on the previous revision and declares no scope; ` +
        'an empty scope cannot prove that any part of the candidate is unchanged',
      accepted: false,
    };
  }

  for (const nodeId of scopeNodeIds) {
    const before = context.previousGraph.nodeById.get(nodeId);
    const after = context.candidateGraph.nodeById.get(nodeId);
    if (before === undefined || after === undefined) {
      return {
        decisionId: decision.decisionId,
        verdictType: decision.verdictType,
        revisionId: decision.revisionId,
        statusType: 'Rejected',
        reasonType: 'ApprovalScopeNodeMissing',
        message: `the decision ${decision.decisionId} approves the node ${nodeId}, which is not present in both revisions`,
        accepted: false,
      };
    }
    if (decision.subjectDigests.length > 0 && !decision.subjectDigests.includes(nodeOutputDigestOf(before))) {
      return {
        decisionId: decision.decisionId,
        verdictType: decision.verdictType,
        revisionId: decision.revisionId,
        statusType: 'Rejected',
        reasonType: 'ApprovedDigestNotBound',
        message: `the decision ${decision.decisionId} does not include the previous digest of the node ${nodeId}`,
        accepted: false,
      };
    }
    if (context.invalidated.has(nodeId)) {
      return {
        decisionId: decision.decisionId,
        verdictType: decision.verdictType,
        revisionId: decision.revisionId,
        statusType: 'Rejected',
        reasonType: 'ScopeInvalidated',
        message: `the node ${nodeId} was invalidated, so the previous approval cannot cover it`,
        accepted: false,
      };
    }
    if (context.paused.has(nodeId)) {
      return {
        decisionId: decision.decisionId,
        verdictType: decision.verdictType,
        revisionId: decision.revisionId,
        statusType: 'Rejected',
        reasonType: 'ScopePaused',
        message: `the node ${nodeId} is paused for boundary confirmation, so the previous approval cannot cover it`,
        accepted: false,
      };
    }
    const basis = context.reuseBases.get(nodeId);
    const basisCheck = validateReuseBasis(basis, after, { now: options.now });
    if (!basisCheck.valid) {
      return {
        decisionId: decision.decisionId,
        verdictType: decision.verdictType,
        revisionId: decision.revisionId,
        statusType: 'Rejected',
        reasonType: 'ScopeWithoutReuseBasis',
        message:
          `the decision ${decision.decisionId} was made on the previous revision and the node ${nodeId} ` +
          `has no valid reuse basis (${basisCheck.reasons.join(', ') || 'missing'})`,
        accepted: false,
        reuseReasons: basisCheck.reasons,
      };
    }
  }
  for (const regionId of scopeRegionIds) {
    if (context.regionStatuses.get(regionId) !== 'Unchanged') {
      return {
        decisionId: decision.decisionId,
        verdictType: decision.verdictType,
        revisionId: decision.revisionId,
        statusType: 'Rejected',
        reasonType: 'ApprovalScopeRegionChanged',
        message: `the decision ${decision.decisionId} approves the protected region ${regionId}, which is not unchanged`,
        accepted: false,
      };
    }
  }
  if (decision.verdictType !== APPROVE_VERDICT) {
    return {
      decisionId: decision.decisionId,
      verdictType: decision.verdictType,
      revisionId: decision.revisionId,
      statusType: 'Historical',
      reasonType: 'HistoricalNonApproval',
      message:
        `the decision ${decision.decisionId} is a historical ${decision.verdictType}; ` +
        'its scope is unchanged but it does not approve the candidate',
      accepted: false,
    };
  }
  return {
    decisionId: decision.decisionId,
    verdictType: decision.verdictType,
    revisionId: decision.revisionId,
    statusType: 'Accepted',
    reasonType: 'ReuseBasisProven',
    message: `the decision ${decision.decisionId} is reused only for scope proven unchanged by verifiable reuse bases`,
    accepted: true,
  };
}

/**
 * Verify protected regions, approvals and observed materials for a candidate.
 *
 * `options.reusableNodes` is the planner's `reusableNodes` array (or a plain
 * `{ nodeId, reuseBasis }[]`). `options.invalidatedNodeIds` and
 * `options.pausedNodeIds` narrow the acceptable approval scope further.
 */
export function verifyProtectedRegionsAndApprovals(previousRevision, candidateRevision, options = {}) {
  options = options ?? {};
  const previous = normalizeRevision(previousRevision, 'previousRevision');
  const candidate = normalizeRevision(candidateRevision, 'candidateRevision');
  const previousGraph = buildDependencyGraph(previous);
  const candidateGraph = buildDependencyGraph(candidate);
  const declaredRegions = Array.isArray(options.protectedRegions)
    ? options.protectedRegions.map(normalizeProtectedRegion)
    : candidate.protectedRegions;
  const protectedResult = protectedRegionChanges(
    { ...previous, protectedRegions: previous.protectedRegions },
    { ...candidate, protectedRegions: declaredRegions },
  );
  const regionStatuses = regionStatusMap(protectedResult.checks);
  const materialResult = materialChecksOf(previousGraph, candidateGraph);
  const invalidated = invalidatedNodeIdSet(options, previousGraph, candidateGraph);
  const paused = pausedNodeIdSet(options);
  const reuseBases = reuseBasisMap(options);

  const blockingFindings = [];
  for (const entry of protectedResult.entries) {
    blockingFindings.push({
      code: REVISION_FINDING_CODES.PROTECTED_GEOMETRY_CHANGED,
      severityType: 'Error',
      regionId: entry.regionId,
      subjectType: entry.subjectType,
      nodeId: entry.nodeId ?? null,
      reasonType: entry.changeType,
      expectedDigest: entry.expectedDigest,
      observedDigest: entry.observedDigest,
      changedFields: entry.changedFields,
      message:
        `the protected region ${entry.regionId} (${entry.subjectType}) changed unexpectedly ` +
        `(${entry.changeType}: ${entry.changedFields.join(', ')})`,
    });
  }
  for (const finding of materialResult.findings) blockingFindings.push(finding);

  const approvals = Array.isArray(options.decisions)
    ? options.decisions
    : Array.isArray(candidate.approvals)
      ? candidate.approvals
      : [];
  const approvalChecks = [];
  const context = {
    previousRevisionId: previous.revisionId,
    candidateRevisionId: candidate.revisionId,
    previousGraph,
    candidateGraph,
    invalidated,
    paused,
    reuseBases,
    regionStatuses,
  };
  for (let index = 0; index < approvals.length; index += 1) {
    const check = checkApproval(options, normalizeDecision(approvals[index], index), context);
    approvalChecks.push(check);
    if (!check.accepted && check.reasonType !== 'HistoricalNonApproval') {
      blockingFindings.push({
        code: REVISION_FINDING_CODES.CROSS_REVISION_APPROVAL_MISUSE,
        severityType: 'Error',
        decisionId: check.decisionId,
        reasonType: check.reasonType,
        message: check.message,
      });
    }
  }

  blockingFindings.sort(
    (left, right) =>
      ((left.code ?? '') < (right.code ?? '') ? -1 : (left.code ?? '') > (right.code ?? '') ? 1 : 0) ||
      ((left.regionId ?? left.decisionId ?? left.nodeId ?? '') < (right.regionId ?? right.decisionId ?? right.nodeId ?? '')
        ? -1
        : (left.regionId ?? left.decisionId ?? left.nodeId ?? '') > (right.regionId ?? right.decisionId ?? right.nodeId ?? '')
          ? 1
          : 0),
  );

  const reportEntries = protectedResult.entries;
  return {
    statusType: blockingFindings.length === 0 ? 'Verified' : 'Rejected',
    verificationType: APPROVAL_TYPE,
    previousRevisionId: previous.revisionId,
    candidateRevisionId: candidate.revisionId,
    protectedRegions: protectedResult.checks,
    approvalChecks,
    materialChecks: materialResult.checks,
    unexpectedChangesReport: {
      reportType: 'UnexpectedProtectedChanges',
      previousRevisionId: previous.revisionId,
      candidateRevisionId: candidate.revisionId,
      entries: reportEntries,
      summary: {
        checked: protectedResult.checks.length,
        changed: reportEntries.length,
      },
    },
    blockingFindings,
    counts: {
      protectedRegions: protectedResult.checks.length,
      unexpectedChanges: reportEntries.length,
      approvals: approvalChecks.length,
      acceptedApprovals: approvalChecks.filter((entry) => entry.accepted).length,
      materialChecks: materialResult.checks.length,
    },
  };
}
