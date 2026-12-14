// Multi-source dependency graph for partial rebuild and conservative reuse.
//
// A revision is a set of nodes (operator invocations, assembled parts, or any
// produced unit) plus the dependencies each node declares. The graph keeps five
// dependency classes apart because they fail for different reasons:
//
//   DataInput           upstream node or produced input revision digest
//   ExternalAsset       texture, material or mesh bytes, tracked by content digest
//   ToolBinding         executable revision plus environment digest
//   SpatialBoundary     seam, interface, support or bounding-box relation
//   UnknownDependency   a declaration that is missing or not understood
//
// The module is pure: no file system, no process, no environment. Callers inject
// timestamps and cache entries. Every digest is RFC 8785 canonical JSON through
// the C01 core so the same helper can be used by the host, the runtime and the
// assembly plugin.
//
// The rule that makes the layer safe is asymmetric: a missing declaration is
// never read as "no dependency". It expands the review, and an observed spatial
// coupling that the graph did not declare pauses reuse for the creative lead.

import { canonicalDigest } from '../../src/core/canonical.mjs';

export const DEPENDENCY_TYPE_TYPES = Object.freeze([
  'DataInput',
  'ExternalAsset',
  'ToolBinding',
  'SpatialBoundary',
  'UnknownDependency',
]);

export const REPEATABILITY_TYPE_TYPES = Object.freeze(['Deterministic', 'Variable']);

export const REVISION_FINDING_CODES = Object.freeze({
  CONTENT_DIGEST_CHANGED: 'ContentDigestChanged',
  SAME_NAME_DIFFERENT_CONTENT: 'SameNameDifferentContent',
  MATERIAL_DEPENDENCY_CHANGED: 'MaterialDependencyChanged',
  TOOL_BINDING_CHANGED: 'ToolBindingChanged',
  SPATIAL_BOUNDARY_CHANGED: 'SpatialBoundaryChanged',
  UNKNOWN_DEPENDENCY_CONSERVATIVE_EXPANSION: 'UnknownDependencyConservativeExpansion',
  STALE_CACHE_ENTRY: 'StaleCacheEntry',
  UNDECLARED_MATERIAL_DEPENDENCY: 'UndeclaredMaterialDependency',
  PROTECTED_GEOMETRY_CHANGED: 'ProtectedGeometryChanged',
  CROSS_REVISION_APPROVAL_MISUSE: 'CrossRevisionApprovalMisuse',
  DEPENDENCY_CYCLE: 'DependencyCycle',
  DEPENDENCY_DECLARATION_CONFLICT: 'DependencyDeclarationConflict',
  APPROVAL_SUBJECT_MISMATCH: 'ApprovalSubjectMismatch',
});

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export class RevisionError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'RevisionError';
    this.code = code;
  }
}

const hasOwn = Object.prototype.hasOwnProperty;

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sortedUnique(values) {
  return [...new Set(values)].sort(compareText);
}

export function isDigest(value) {
  return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

function fail(code, message) {
  throw new RevisionError(code, message);
}

function assertPlainObject(value, path) {
  if (!isPlainObject(value)) fail('revision.object', `${path} must be a plain object`);
  return value;
}

function assertText(value, path) {
  if (typeof value !== 'string' || value.length === 0) fail('revision.text', `${path} must be a non-empty string`);
  return value;
}

function textOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function digestOrNull(value) {
  return isDigest(value) ? value : null;
}

function compact(record) {
  const result = {};
  for (const key of Object.keys(record)) {
    if (record[key] !== undefined && record[key] !== null) result[key] = record[key];
  }
  return result;
}

function cleanArray(values) {
  return Array.isArray(values) ? values : [];
}

function finiteNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeVector3(value) {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const vector = value.map(finiteNumberOrNull);
  return vector.every((entry) => entry !== null) ? vector : null;
}

function normalizeBoundBox(value) {
  if (!isPlainObject(value)) return null;
  const min = normalizeVector3(value.min);
  const max = normalizeVector3(value.max);
  if (min === null || max === null) return null;
  return { min, max };
}

export function overlapsBoundBox(left, right) {
  if (left === null || right === null || left === undefined || right === undefined) return false;
  for (let axis = 0; axis < 3; axis += 1) {
    if (left.max[axis] < right.min[axis]) return false;
    if (right.max[axis] < left.min[axis]) return false;
  }
  return true;
}

function dependencyTypeOf(value) {
  return DEPENDENCY_TYPE_TYPES.includes(value) ? value : 'UnknownDependency';
}

function toolBindingPayload(raw) {
  if (!isPlainObject(raw)) return null;
  const payload = compact({
    toolId: textOrNull(raw.toolId ?? raw.id),
    executableDigest: digestOrNull(raw.executableDigest ?? raw.toolDigest),
    environmentDigest: digestOrNull(raw.environmentDigest ?? raw.envDigest),
  });
  return Object.keys(payload).length === 0 ? null : payload;
}

function toolBindingDigestOf(toolBinding) {
  return toolBinding === null ? null : canonicalDigest(toolBinding);
}

/**
 * One declared dependency, normalised to a closed shape. Every optional field is
 * present as null so comparisons never depend on which key happened to be omitted.
 */
function normalizeDependency(raw, index) {
  assertPlainObject(raw, `dependency[${index}]`);
  const declaredType = raw.dependencyType;
  const dependencyType = dependencyTypeOf(declaredType);
  const rawContentDigest = raw.contentDigest ?? raw.digest ?? raw.inputDigest;
  const contentDigest = digestOrNull(rawContentDigest);
  const executableDigest = digestOrNull(raw.executableDigest ?? raw.toolDigest);
  const environmentDigest = digestOrNull(raw.environmentDigest ?? raw.envDigest);
  const boundaryDigest = digestOrNull(raw.boundaryDigest);
  const hasRawContentDigest = typeof rawContentDigest === 'string';
  const hasRawBoundaryDigest = typeof raw.boundaryDigest === 'string';
  const explicitTool = toolBindingPayload(raw.toolBinding);
  const targetNodeId = textOrNull(
    raw.targetNodeId ?? raw.upstreamNodeId ?? raw.sourceNodeId ?? raw.adjacentNodeId,
  );
  const nodeIds = sortedUnique(cleanArray(raw.nodeIds).filter((entry) => typeof entry === 'string'));
  const assetPath = textOrNull(raw.assetPath ?? raw.path ?? raw.resourcePath);
  const assetId = textOrNull(raw.assetId ?? raw.resourceId);
  const roleType = textOrNull(raw.roleType ?? raw.assetRoleType ?? raw.assetType ?? raw.materialRoleType);
  const boundaryId = textOrNull(raw.boundaryId);
  const name = textOrNull(raw.name ?? raw.assetName ?? raw.label);
  const dependencyId = textOrNull(raw.dependencyId) ?? deriveDependencyId({
    dependencyType,
    targetNodeId,
    assetPath,
    assetId,
    name,
    boundaryId,
    contentDigest,
    index,
  });
  const toolBinding = explicitTool ?? compact({
    toolId: textOrNull(raw.toolId),
    executableDigest,
    environmentDigest,
  });
  const normalizedToolBinding = Object.keys(toolBinding).length === 0 ? null : toolBinding;
  const effectiveDigest = effectiveDependencyDigest({
    dependencyType,
    contentDigest,
    boundaryDigest,
    toolBinding: normalizedToolBinding,
  });
  const digestDeclared =
    hasRawContentDigest || hasRawBoundaryDigest ||
    executableDigest !== null || environmentDigest !== null;
  return {
    dependencyId,
    dependencyType,
    declaredType: typeof declaredType === 'string' ? declaredType : null,
    targetNodeId,
    nodeIds,
    assetId,
    assetPath,
    roleType,
    name,
    boundaryId,
    contentDigest,
    boundaryDigest,
    executableDigest,
    environmentDigest,
    toolBinding: normalizedToolBinding,
    effectiveDigest,
    declared: raw.declared !== false,
    digestDeclared,
    digestInvalid:
      (hasRawContentDigest && contentDigest === null) ||
      (hasRawBoundaryDigest && boundaryDigest === null),
    complete:
      dependencyType !== 'UnknownDependency' &&
      effectiveDigest !== null,
  };
}

function deriveDependencyId(input) {
  if (input.dependencyType === 'DataInput') {
    return `DataInput:${input.targetNodeId ?? input.contentDigest ?? `index-${input.index}`}`;
  }
  if (input.dependencyType === 'ExternalAsset') {
    return `ExternalAsset:${input.assetPath ?? input.assetId ?? input.name ?? input.contentDigest ?? `index-${input.index}`}`;
  }
  if (input.dependencyType === 'ToolBinding') {
    return `ToolBinding:${input.name ?? input.assetId ?? input.contentDigest ?? `index-${input.index}`}`;
  }
  if (input.dependencyType === 'SpatialBoundary') {
    return `SpatialBoundary:${input.boundaryId ?? input.targetNodeId ?? input.contentDigest ?? `index-${input.index}`}`;
  }
  return `UnknownDependency:${input.targetNodeId ?? input.name ?? input.assetPath ?? `index-${input.index}`}`;
}

function effectiveDependencyDigest(input) {
  if (input.dependencyType === 'ToolBinding') {
    if (input.toolBinding !== null) return canonicalDigest(input.toolBinding);
    return input.contentDigest;
  }
  if (input.dependencyType === 'SpatialBoundary') {
    return input.boundaryDigest ?? input.contentDigest;
  }
  if (input.dependencyType === 'UnknownDependency') return null;
  return input.contentDigest;
}

/**
 * The identity used for same-name comparisons. Two external assets with the same
 * path but different bytes are the same asset name and a different asset content,
 * which is exactly the case a name-only cache would silently reuse.
 */
export function dependencyIdentityOf(dependency) {
  if (dependency.dependencyType === 'ExternalAsset') {
    return (
      dependency.assetPath ??
      dependency.assetId ??
      dependency.name ??
      dependency.dependencyId
    );
  }
  return dependency.dependencyId;
}

export function isMaterialDependency(dependency) {
  return dependency.dependencyType === 'ExternalAsset' && dependency.roleType === 'Material';
}

function normalizeMaterialReference(raw, index) {
  assertPlainObject(raw, `material[${index}]`);
  const materialId = textOrNull(raw.materialId ?? raw.id);
  const materialPath = textOrNull(raw.materialPath ?? raw.path ?? raw.resourcePath);
  const materialName = textOrNull(raw.materialName ?? raw.name ?? raw.sourceMaterialName);
  const contentDigest = digestOrNull(raw.contentDigest ?? raw.materialDigest);
  const rawDescriptorDigest = raw.descriptorDigest;
  const descriptorDigest =
    digestOrNull(rawDescriptorDigest) ??
    (contentDigest === null
      ? canonicalDigest(
          compact({
            materialId,
            materialPath,
            materialName,
            baseColor: raw.baseColor ?? null,
            metallic: finiteNumberOrNull(raw.metallic),
            roughness: finiteNumberOrNull(raw.roughness),
          }),
        )
      : null);
  const identity = materialId ?? materialPath ?? materialName;
  if (identity === null) fail('revision.material', `material[${index}] needs an id, a path or a name`);
  return {
    materialId,
    materialPath,
    materialName,
    contentDigest,
    descriptorDigest,
    effectiveDigest: contentDigest ?? descriptorDigest,
  };
}

export function materialIdentityOf(reference) {
  return reference.materialId ?? reference.materialPath ?? reference.materialName;
}

function normalizeSpatialBoundary(raw, index) {
  assertPlainObject(raw, `spatialBoundary[${index}]`);
  const nodeIds = sortedUnique(cleanArray(raw.nodeIds).filter((entry) => typeof entry === 'string'));
  const adjacentNodeId = textOrNull(raw.adjacentNodeId ?? raw.targetNodeId);
  return {
    boundaryId:
      textOrNull(raw.boundaryId) ?? `boundary-${adjacentNodeId ?? (nodeIds.join('+') || index)}`,
    adjacentNodeId,
    nodeIds,
    boundaryDigest:
      digestOrNull(raw.boundaryDigest) ??
      (raw.boundaryDigest === undefined
        ? canonicalDigest(compact({ plane: raw.plane ?? null, boundaryType: raw.boundaryType ?? null, nodeIds }))
        : null),
    boundaryType: textOrNull(raw.boundaryType) ?? null,
  };
}

function normalizeSpatialObservation(raw) {
  if (!isPlainObject(raw)) return null;
  const boundBox = normalizeBoundBox(raw.boundBox ?? raw.boundingBox ?? raw.bounds);
  const supportNodeIds = sortedUnique(cleanArray(raw.supportNodeIds).filter((entry) => typeof entry === 'string'));
  const interfaceNodeIds = sortedUnique(cleanArray(raw.interfaceNodeIds).filter((entry) => typeof entry === 'string'));
  const references = sortedUnique(cleanArray(raw.references ?? raw.referencedNodeIds).filter((entry) => typeof entry === 'string'));
  const boundaries = cleanArray(raw.boundaries).map(normalizeSpatialBoundary);
  const hasContent =
    boundBox !== null ||
    supportNodeIds.length > 0 ||
    interfaceNodeIds.length > 0 ||
    references.length > 0 ||
    boundaries.length > 0;
  if (!hasContent) return null;
  const payload = {
    boundBox,
    supportNodeIds,
    interfaceNodeIds,
    references,
    boundaries,
  };
  return {
    ...payload,
    digest: digestOrNull(raw.spatialDigest) ?? canonicalDigest(payload),
  };
}

function dependencyFromExternalAsset(raw, index) {
  assertPlainObject(raw, `externalAsset[${index}]`);
  return normalizeDependency(
    {
      ...raw,
      dependencyType: 'ExternalAsset',
      dependencyId: raw.dependencyId ?? raw.assetId ?? raw.assetPath ?? raw.name ?? raw.path,
    },
    index,
  );
}

function mergeDependencies(dependencies) {
  const byId = new Map();
  const conflicts = [];
  for (const dependency of dependencies) {
    const current = byId.get(dependency.dependencyId);
    if (current === undefined) {
      byId.set(dependency.dependencyId, dependency);
      continue;
    }
    const same =
      current.effectiveDigest === dependency.effectiveDigest &&
      current.dependencyType === dependency.dependencyType &&
      current.targetNodeId === dependency.targetNodeId &&
      current.nodeIds.join('\u0000') === dependency.nodeIds.join('\u0000') &&
      current.assetPath === dependency.assetPath &&
      current.assetId === dependency.assetId;
    if (!same) {
      conflicts.push({
        dependencyId: dependency.dependencyId,
        dependencyType: dependency.dependencyType,
        message: `the dependency ${dependency.dependencyId} is declared twice with different identities or digests`,
      });
    }
  }
  return { dependencies: [...byId.values()], conflicts };
}

function normalizeNode(raw, index) {  assertPlainObject(raw, `node[${index}]`);
  const nodeId = assertText(raw.nodeId ?? raw.id, `node[${index}].nodeId`);
  const dependencies = cleanArray(raw.dependencies).map(normalizeDependency);
  const externalAssets = cleanArray(raw.externalAssets).map(dependencyFromExternalAsset);
  const merged = mergeDependencies([...dependencies, ...externalAssets]);
  const spatialObservation = normalizeSpatialObservation(raw.spatialObservation ?? raw.spatial ?? null);
  const observedMaterials = cleanArray(raw.observedMaterials ?? raw.materials).map(normalizeMaterialReference);
  const explicitTool = toolBindingPayload(raw.toolBinding);
  const toolDependency = merged.dependencies.find((entry) => entry.dependencyType === 'ToolBinding');
  const toolBinding =
    explicitTool ??
    (toolDependency === undefined ? null : toolDependency.toolBinding);
  const repeatabilityType = REPEATABILITY_TYPE_TYPES.includes(raw.repeatabilityType)
    ? raw.repeatabilityType
    : 'Variable';
  const operator = raw.operator ?? raw.need?.operator ?? null;
  const provider = raw.provider ?? null;
  const inputs = isPlainObject(raw.inputs) ? raw.inputs : {};
  const fallbackPayload = {
    operator,
    provider,
    inputs,
    toolBinding,
    externalAssets: merged.dependencies
      .filter((entry) => entry.dependencyType === 'ExternalAsset')
      .map((entry) => dependencySummary(entry))
      .sort((left, right) => compareText(canonicalDigest(left), canonicalDigest(right))),
    dependencies: merged.dependencies
      .map((entry) => dependencySummary(entry))
      .sort((left, right) => compareText(canonicalDigest(left), canonicalDigest(right))),
    spatialObservation: spatialObservation === null ? null : spatialObservation.digest,
    observedMaterials: observedMaterials
      .map((entry) => ({
        materialId: entry.materialId,
        materialPath: entry.materialPath,
        materialName: entry.materialName,
        effectiveDigest: entry.effectiveDigest,
      }))
      .sort((left, right) => compareText(canonicalDigest(left), canonicalDigest(right))),
    repeatabilityType,
  };
  const semanticDigest =
    digestOrNull(raw.semanticDigest) ??
    digestOrNull(raw.revisionDigest) ??
    digestOrNull(raw.contentDigest) ??
    digestOrNull(raw.outputDigest) ??
    canonicalDigest(fallbackPayload);
  const contentDigest = digestOrNull(raw.contentDigest ?? raw.outputDigest) ?? semanticDigest;
  return {
    nodeId,
    operator,
    provider,
    inputs,
    dependencies: merged.dependencies,
    conflicts: merged.conflicts,
    toolBinding,
    toolBindingDigest: toolBindingDigestOf(toolBinding),
    spatialObservation,
    observedMaterials,
    repeatabilityType,
    semanticDigest,
    contentDigest,
    protectedRegionIds: sortedUnique(cleanArray(raw.protectedRegionIds).filter((entry) => typeof entry === 'string')),
  };
}

function isNormalizedNode(node) {
  return (
    isPlainObject(node) &&
    typeof node.nodeId === 'string' &&
    Array.isArray(node.dependencies) &&
    node.dependencies.every(
      (dependency) =>
        isPlainObject(dependency) &&
        typeof dependency.dependencyType === 'string' &&
        typeof dependency.dependencyId === 'string' &&
        hasOwn.call(dependency, 'effectiveDigest') &&
        hasOwn.call(dependency, 'complete'),
    ) &&
    Array.isArray(node.conflicts) &&
    Array.isArray(node.observedMaterials) &&
    hasOwn.call(node, 'toolBindingDigest') &&
    hasOwn.call(node, 'spatialObservation') &&
    (node.spatialObservation === null || typeof node.spatialObservation?.digest === 'string') &&
    typeof node.repeatabilityType === 'string' &&
    typeof node.semanticDigest === 'string' &&
    typeof node.contentDigest === 'string'
  );
}

export function isNormalizedRevision(revision) {
  return (
    isPlainObject(revision) &&
    typeof revision.revisionId === 'string' &&
    Array.isArray(revision.nodes) &&
    Array.isArray(revision.protectedRegions) &&
    revision.nodes.every((node) => isNormalizedNode(node))
  );
}

function dependencySummary(dependency) {
  return compact({
    dependencyId: dependency.dependencyId,
    dependencyType: dependency.dependencyType,
    targetNodeId: dependency.targetNodeId,
    nodeIds: dependency.nodeIds,
    assetId: dependency.assetId,
    assetPath: dependency.assetPath,
    roleType: dependency.roleType,
    name: dependency.name,
    boundaryId: dependency.boundaryId,
    effectiveDigest: dependency.effectiveDigest,
    declared: dependency.declared,
    complete: dependency.complete,
  });
}

export function normalizeProtectedRegion(raw, index) {  assertPlainObject(raw, `protectedRegion[${index}]`);
  const regionId = assertText(raw.regionId ?? raw.id, `protectedRegion[${index}].regionId`);
  const subjectType = textOrNull(raw.subjectType) ?? 'Geometry';
  const semanticDigest = digestOrNull(raw.semanticDigest);
  const geometryDigest = digestOrNull(raw.geometryDigest);
  const transformDigest = digestOrNull(raw.transformDigest);
  const materialDigest = digestOrNull(raw.materialDigest);
  const interfaceDigest = digestOrNull(raw.interfaceDigest);
  const semanticAssemblyDigest = digestOrNull(raw.semanticAssemblyDigest);
  const payload = compact({
    subjectType,
    nodeId: textOrNull(raw.nodeId),
    semanticDigest,
    geometryDigest,
    transformDigest,
    materialDigest,
    interfaceDigest,
    semanticAssemblyDigest,
  });
  const effectiveDigest = canonicalDigest(payload);
  return {
    regionId,
    subjectType,
    nodeId: textOrNull(raw.nodeId),
    semanticDigest,
    geometryDigest,
    transformDigest,
    materialDigest,
    interfaceDigest,
    semanticAssemblyDigest,
    effectiveDigest,
  };
}

/**
 * Normalise a revision document. The function is intentionally permissive about
 * extra fields (a project may keep presentation metadata) but strict about the
 * fields this layer reasons over: node ids, dependency classes and digests.
 */
function normalizeNodeList(rawNodes, label) {
  if (Array.isArray(rawNodes)) return rawNodes;
  if (isPlainObject(rawNodes)) {
    return Object.entries(rawNodes).map(([nodeId, value]) => {
      if (!isPlainObject(value)) fail('revision.node', `${label}.nodes.${nodeId} must be a plain object`);
      return { ...value, nodeId: value.nodeId ?? nodeId };
    });
  }
  fail('revision.nodes', `${label}.nodes must be an array or a node map`);
  return [];
}

function normalizeRegionList(rawRegions) {
  if (Array.isArray(rawRegions)) return rawRegions;
  if (isPlainObject(rawRegions)) {
    return Object.entries(rawRegions).map(([regionId, value]) => {
      if (!isPlainObject(value)) fail('revision.protected-region', `protectedRegions.${regionId} must be a plain object`);
      return { ...value, regionId: value.regionId ?? regionId };
    });
  }
  return [];
}

export function normalizeRevision(raw, label = 'revision') {
  if (isNormalizedRevision(raw)) return raw;
  assertPlainObject(raw, label);
  const rawNodes = normalizeNodeList(raw.nodes, label);
  const revisionId = assertText(raw.revisionId ?? raw.id, `${label}.revisionId`);
  const nodes = rawNodes.map(normalizeNode);
  const seen = new Set();
  for (const node of nodes) {
    if (seen.has(node.nodeId)) fail('revision.node-duplicate', `${label} declares the node ${node.nodeId} twice`);
    seen.add(node.nodeId);
  }
  nodes.sort((left, right) => compareText(left.nodeId, right.nodeId));
  return {
    revisionId,
    nodes,
    protectedRegions: normalizeRegionList(raw.protectedRegions ?? raw.protected).map(normalizeProtectedRegion),
    approvals: cleanArray(raw.approvals ?? raw.decisions),
    semanticAssemblyDigest: digestOrNull(raw.semanticAssemblyDigest),
  };
}

export function nodeOutputDigestOf(node) {
  return node.contentDigest ?? node.semanticDigest;
}

/**
 * The computational cache key frozen by C01/C05:
 * H({operator, provider, inputs, toolBinding, externalAssets}).
 */
export function computeNodeKeyDigest(node) {
  const normalizedNode = isNormalizedNode(node) ? node : normalizeNode(node, 0);
  const externalAssets = normalizedNode.dependencies
    .filter((dependency) => dependency.dependencyType === 'ExternalAsset')
    .map((dependency) =>
      compact({
        assetId: dependency.assetId,
        assetPath: dependency.assetPath,
        roleType: dependency.roleType,
        name: dependency.name,
        contentDigest: dependency.contentDigest,
      }),
    )
    .sort((left, right) => compareText(canonicalDigest(left), canonicalDigest(right)));
  return canonicalDigest({
    operator: normalizedNode.operator ?? null,
    provider: normalizedNode.provider ?? null,
    inputs: normalizedNode.inputs ?? {},
    toolBinding: normalizedNode.toolBinding ?? null,
    externalAssets,
  });
}

export function buildDependencyGraph(rawRevision) {
  const revision = isNormalizedRevision(rawRevision) ? rawRevision : normalizeRevision(rawRevision);
  const nodeById = new Map(revision.nodes.map((node) => [node.nodeId, node]));
  const edges = [];
  const diagnostics = [];
  for (const node of revision.nodes) {
    const seenEdges = new Set();
    for (const dependency of node.dependencies) {
      const targets = sortedUnique([
        ...(dependency.targetNodeId === null ? [] : [dependency.targetNodeId]),
        ...dependency.nodeIds,
      ]).filter((targetNodeId) => targetNodeId !== node.nodeId);
      for (const targetNodeId of targets) {
        const edgeKey = `${targetNodeId}->${node.nodeId}/${dependency.dependencyId}`;
        if (seenEdges.has(edgeKey)) continue;
        seenEdges.add(edgeKey);
        if (!nodeById.has(targetNodeId)) {
          diagnostics.push({
            code: 'DependencyTargetMissing',
            severityType: 'Error',
            nodeId: node.nodeId,
            dependencyId: dependency.dependencyId,
            targetNodeId,
            message: `the node ${node.nodeId} depends on ${targetNodeId}, which the revision does not declare`,
          });
          continue;
        }
        edges.push({
          fromNodeId: targetNodeId,
          toNodeId: node.nodeId,
          dependencyId: dependency.dependencyId,
          dependencyType: dependency.dependencyType,
          effectiveDigest: dependency.effectiveDigest,
        });
      }
    }
  }
  edges.sort(
    (left, right) =>
      compareText(left.fromNodeId, right.fromNodeId) ||
      compareText(left.toNodeId, right.toNodeId) ||
      compareText(left.dependencyId, right.dependencyId),
  );
  const outgoing = new Map();
  const incoming = new Map();
  for (const node of revision.nodes) {
    outgoing.set(node.nodeId, []);
    incoming.set(node.nodeId, []);
  }
  for (const edge of edges) {
    outgoing.get(edge.fromNodeId).push(edge);
    incoming.get(edge.toNodeId).push(edge);
  }
  return {
    revisionId: revision.revisionId,
    revision,
    nodes: revision.nodes,
    nodeById,
    edges,
    outgoing,
    incoming,
    diagnostics,
  };
}

function declaredMaterialKeySet(node) {
  const keys = new Set();
  for (const dependency of node.dependencies) {
    if (!isMaterialDependency(dependency)) continue;
    keys.add(dependency.assetPath ?? dependency.assetId ?? dependency.name ?? dependency.dependencyId);
  }
  return keys;
}

export function declaredMaterialDependencies(node) {
  return node.dependencies.filter((dependency) => isMaterialDependency(dependency));
}

export function observedMaterialMap(node) {
  const map = new Map();
  for (const reference of node.observedMaterials) {
    map.set(materialIdentityOf(reference), reference);
  }
  return map;
}

function dependencyMaterialKey(dependency) {
  return dependency.assetPath ?? dependency.assetId ?? dependency.name ?? dependency.dependencyId;
}

/**
 * Every reason the graph cannot prove a node's boundary is complete. These are
 * not warnings: the planner turns each one into an expanded review and a rebuild.
 */
export function declarationGapsOfNode(node, graph = null) {
  const gaps = [];
  for (const dependency of node.dependencies) {
    if (dependency.dependencyType === 'UnknownDependency') {
      gaps.push({
        code: 'UnknownDependency',
        dependencyId: dependency.dependencyId,
        dependencyType: dependency.dependencyType,
        message: `the node ${node.nodeId} carries an unknown dependency ${dependency.dependencyId}`,
      });
      continue;
    }
    if (dependency.digestInvalid || dependency.digestDeclared === false) {
      gaps.push({
        code: 'DependencyDigestUnknown',
        dependencyId: dependency.dependencyId,
        dependencyType: dependency.dependencyType,
        message: `the dependency ${dependency.dependencyId} of ${node.nodeId} has no valid content or tool digest`,
      });
    } else if (!dependency.complete) {
      gaps.push({
        code: 'DependencyDigestUnknown',
        dependencyId: dependency.dependencyId,
        dependencyType: dependency.dependencyType,
        message: `the dependency ${dependency.dependencyId} of ${node.nodeId} is incomplete`,
      });
    }
    if (!dependency.declared) {
      gaps.push({
        code: 'DependencyUndeclared',
        dependencyId: dependency.dependencyId,
        dependencyType: dependency.dependencyType,
        message: `the dependency ${dependency.dependencyId} of ${node.nodeId} is marked undeclared`,
      });
    }
    if (graph !== null && dependency.targetNodeId !== null && !graph.nodeById.has(dependency.targetNodeId)) {
      gaps.push({
        code: 'DependencyTargetMissing',
        dependencyId: dependency.dependencyId,
        dependencyType: dependency.dependencyType,
        message: `the node ${node.nodeId} declares a dependency on the absent node ${dependency.targetNodeId}`,
      });
    }
    if (graph !== null) {
      for (const nodeId of dependency.nodeIds) {
        if (graph.nodeById.has(nodeId)) continue;
        gaps.push({
          code: 'DependencyTargetMissing',
          dependencyId: dependency.dependencyId,
          dependencyType: dependency.dependencyType,
          message: `the node ${node.nodeId} declares a spatial relation to the absent node ${nodeId}`,
        });
      }
    }
  }
  if (node.toolBinding !== null) {
    const payload = node.toolBinding;
    if (payload.executableDigest === undefined || payload.environmentDigest === undefined) {
      gaps.push({
        code: 'ToolBindingDigestUnknown',
        dependencyId: null,
        dependencyType: 'ToolBinding',
        message: `the tool binding of ${node.nodeId} does not declare both an executable and an environment digest`,
      });
    }
  }
  const declared = declaredMaterialKeySet(node);
  for (const [key, reference] of observedMaterialMap(node)) {
    if (!declared.has(key)) {
      gaps.push({
        code: 'UndeclaredMaterialDependency',
        dependencyId: key,
        dependencyType: 'ExternalAsset',
        materialId: key,
        observedDigest: reference.effectiveDigest,
        message: `the node ${node.nodeId} reads the material ${key}, but the dependency graph does not declare it`,
      });
    }
  }
  return gaps;
}

function dependencyChangeReason(dependency) {
  if (dependency.dependencyType === 'ExternalAsset') {
    return {
      code: REVISION_FINDING_CODES.SAME_NAME_DIFFERENT_CONTENT,
      detailType: 'ExternalAssetContentChanged',
      dependencyType: dependency.dependencyType,
      dependencyId: dependency.dependencyId,
      message: `the external asset ${dependencyIdentityOf(dependency)} keeps its name but changes its content digest`,
    };
  }
  if (dependency.dependencyType === 'ToolBinding') {
    return {
      code: REVISION_FINDING_CODES.TOOL_BINDING_CHANGED,
      detailType: 'ToolRevisionChanged',
      dependencyType: dependency.dependencyType,
      dependencyId: dependency.dependencyId,
      message: `the tool binding ${dependency.dependencyId} changes its executable or environment digest`,
    };
  }
  if (dependency.dependencyType === 'SpatialBoundary') {
    return {
      code: REVISION_FINDING_CODES.SPATIAL_BOUNDARY_CHANGED,
      detailType: 'BoundaryDigestChanged',
      dependencyType: dependency.dependencyType,
      dependencyId: dependency.dependencyId,
      message: `the spatial boundary ${dependency.dependencyId} changes`,
    };
  }
  if (dependency.dependencyType === 'UnknownDependency') {
    return {
      code: REVISION_FINDING_CODES.UNKNOWN_DEPENDENCY_CONSERVATIVE_EXPANSION,
      detailType: 'UnknownDependencyChanged',
      dependencyType: dependency.dependencyType,
      dependencyId: dependency.dependencyId,
      message: `the unknown dependency ${dependency.dependencyId} changes and cannot be scoped`,
    };
  }
  return {
    code: REVISION_FINDING_CODES.CONTENT_DIGEST_CHANGED,
    detailType: 'UpstreamContentChanged',
    dependencyType: dependency.dependencyType,
    dependencyId: dependency.dependencyId,
    message: `the data input ${dependency.dependencyId} changes its revision digest`,
  };
}

function sameMaterialReason(dependency, message) {
  return {
    code: REVISION_FINDING_CODES.MATERIAL_DEPENDENCY_CHANGED,
    detailType: 'MaterialContentChanged',
    dependencyType: 'ExternalAsset',
    dependencyId: dependency?.dependencyId ?? null,
    message,
  };
}

export function compareNodes(previous, next) {
  const reasons = [];
  if (previous === undefined) {
    reasons.push({
      code: REVISION_FINDING_CODES.CONTENT_DIGEST_CHANGED,
      detailType: 'NodeAdded',
      dependencyType: null,
      dependencyId: null,
      message: `the node ${next.nodeId} is new in this revision and has no reusable result`,
    });
    return dedupeReasons(reasons);
  }

  const previousAssets = new Map(
    previous.dependencies
      .filter((dependency) => dependency.dependencyType === 'ExternalAsset')
      .map((dependency) => [dependencyMaterialKey(dependency), dependency]),
  );
  const nextAssets = new Map(
    next.dependencies
      .filter((dependency) => dependency.dependencyType === 'ExternalAsset')
      .map((dependency) => [dependencyMaterialKey(dependency), dependency]),
  );
  for (const key of sortedUnique([...previousAssets.keys(), ...nextAssets.keys()])) {
    const before = previousAssets.get(key);
    const after = nextAssets.get(key);
    if (before !== undefined && after !== undefined && before.effectiveDigest === after.effectiveDigest) {
      continue;
    }
    const subject = after ?? before;
    reasons.push(
      dependencyChangeReason({
        dependencyType: 'ExternalAsset',
        dependencyId: subject.dependencyId,
        assetPath: subject.assetPath,
        assetId: subject.assetId,
        name: subject.name,
      }),
    );
    if (isMaterialDependency(subject)) {
      reasons.push(
        sameMaterialReason(
          subject,
          `the material ${key} used by ${next.nodeId} keeps its name but changes its content digest`,
        ),
      );
    }
  }

  const previousByDependency = new Map(previous.dependencies.map((dependency) => [dependency.dependencyId, dependency]));
  const nextByDependency = new Map(next.dependencies.map((dependency) => [dependency.dependencyId, dependency]));
  for (const key of sortedUnique([...previousByDependency.keys(), ...nextByDependency.keys()])) {
    const before = previousByDependency.get(key);
    const after = nextByDependency.get(key);
    if (before !== undefined && after !== undefined && before.effectiveDigest === after.effectiveDigest) {
      continue;
    }
    if (before === undefined && after?.dependencyType === 'ExternalAsset') continue;
    if (after === undefined && before?.dependencyType === 'ExternalAsset') continue;
    reasons.push(dependencyChangeReason(after ?? before));
  }

  if (previous.toolBindingDigest !== next.toolBindingDigest) {
    reasons.push({
      code: REVISION_FINDING_CODES.TOOL_BINDING_CHANGED,
      detailType: 'ToolBindingChanged',
      dependencyType: 'ToolBinding',
      dependencyId: null,
      message: `the tool binding of ${next.nodeId} changes between revisions`,
    });
  }

  if (canonicalDigest(previous.operator ?? null) !== canonicalDigest(next.operator ?? null)) {
    reasons.push({
      code: REVISION_FINDING_CODES.CONTENT_DIGEST_CHANGED,
      detailType: 'OperatorChanged',
      dependencyType: null,
      dependencyId: null,
      message: `the operator of ${next.nodeId} changes between revisions`,
    });
  }
  if (canonicalDigest(previous.provider ?? null) !== canonicalDigest(next.provider ?? null)) {
    reasons.push({
      code: REVISION_FINDING_CODES.TOOL_BINDING_CHANGED,
      detailType: 'ProviderChanged',
      dependencyType: 'ToolBinding',
      dependencyId: null,
      message: `the provider of ${next.nodeId} changes between revisions`,
    });
  }
  if (canonicalDigest(previous.inputs ?? {}) !== canonicalDigest(next.inputs ?? {})) {
    reasons.push({
      code: REVISION_FINDING_CODES.CONTENT_DIGEST_CHANGED,
      detailType: 'InputsChanged',
      dependencyType: 'DataInput',
      dependencyId: null,
      message: `the resolved inputs of ${next.nodeId} change between revisions`,
    });
  }
  if (previous.repeatabilityType !== next.repeatabilityType) {
    reasons.push({
      code: REVISION_FINDING_CODES.CONTENT_DIGEST_CHANGED,
      detailType: 'RepeatabilityChanged',
      dependencyType: null,
      dependencyId: null,
      message: `the repeatability declaration of ${next.nodeId} changes between revisions`,
    });
  }

  const previousSpatial = previous.spatialObservation?.digest ?? null;
  const nextSpatial = next.spatialObservation?.digest ?? null;
  const declaresSpatial = (candidate) =>
    candidate.dependencies.some((dependency) => dependency.dependencyType === 'SpatialBoundary');
  if (previousSpatial !== nextSpatial && (declaresSpatial(previous) || declaresSpatial(next))) {
    reasons.push({
      code: REVISION_FINDING_CODES.SPATIAL_BOUNDARY_CHANGED,
      detailType: 'SpatialObservationChanged',
      dependencyType: 'SpatialBoundary',
      dependencyId: null,
      message: `the observed spatial boundary of ${next.nodeId} changes between revisions`,
    });
  }

  const previousMaterials = observedMaterialMap(previous);
  const nextMaterials = observedMaterialMap(next);
  for (const key of sortedUnique([...previousMaterials.keys(), ...nextMaterials.keys()])) {
    const before = previousMaterials.get(key);
    const after = nextMaterials.get(key);
    if (before !== undefined && after !== undefined && before.effectiveDigest === after.effectiveDigest) {
      continue;
    }
    reasons.push(
      sameMaterialReason(
        declaredMaterialDependencies(next).find((dependency) => dependencyMaterialKey(dependency) === key),
        `the observed material ${key} of ${next.nodeId} changes its content digest`,
      ),
    );
  }

  if (
    reasons.length === 0 &&
    (previous.semanticDigest !== next.semanticDigest || previous.contentDigest !== next.contentDigest)
  ) {
    reasons.push({
      code: REVISION_FINDING_CODES.CONTENT_DIGEST_CHANGED,
      detailType: 'NodeContentDigestChanged',
      dependencyType: null,
      dependencyId: null,
      message: `the node ${next.nodeId} changes its semantic or content digest`,
    });
  }
  return dedupeReasons(reasons);
}

function dedupeReasons(reasons) {
  const seen = new Set();
  const result = [];
  for (const reason of reasons) {
    const key = `${reason.code}\u0000${reason.detailType ?? ''}\u0000${reason.dependencyId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(reason);
  }
  result.sort(
    (left, right) =>
      compareText(left.code, right.code) ||
      compareText(left.detailType ?? '', right.detailType ?? '') ||
      compareText(left.dependencyId ?? '', right.dependencyId ?? ''),
  );
  return result;
}

export function conservativeGaps(previous, next) {
  const reasons = [];
  for (const gap of declarationGapsOfNode(next)) {
    reasons.push({
      code: REVISION_FINDING_CODES.UNKNOWN_DEPENDENCY_CONSERVATIVE_EXPANSION,
      detailType: gap.code,
      dependencyType: gap.dependencyType ?? null,
      dependencyId: gap.dependencyId ?? null,
      message: gap.message,
    });
  }
  if (previous !== undefined) {
    const currentCodes = new Set(declarationGapsOfNode(next).map((gap) => `${gap.code}:${gap.dependencyId ?? ''}`));
    for (const gap of declarationGapsOfNode(previous)) {
      if (currentCodes.has(`${gap.code}:${gap.dependencyId ?? ''}`)) continue;
      reasons.push({
        code: REVISION_FINDING_CODES.UNKNOWN_DEPENDENCY_CONSERVATIVE_EXPANSION,
        detailType: 'PriorDeclarationGap',
        dependencyType: gap.dependencyType ?? null,
        dependencyId: gap.dependencyId ?? null,
        message: `the previous revision could not prove the dependency boundary of ${next.nodeId}; old results stay untrusted until a complete declaration exists`,
      });
    }
  }
  return dedupeReasons(reasons);
}

export function topologicalOrderOf(nodeIds, graph) {
  const selected = new Set(nodeIds);
  const indegree = new Map();
  for (const nodeId of selected) indegree.set(nodeId, 0);
  for (const edge of graph.edges) {
    if (!selected.has(edge.fromNodeId) || !selected.has(edge.toNodeId)) continue;
    indegree.set(edge.toNodeId, (indegree.get(edge.toNodeId) ?? 0) + 1);
  }
  const ready = [...selected].filter((nodeId) => (indegree.get(nodeId) ?? 0) === 0).sort(compareText);
  const order = [];
  while (ready.length > 0) {
    const nodeId = ready.shift();
    order.push(nodeId);
    for (const edge of graph.outgoing.get(nodeId) ?? []) {
      if (!selected.has(edge.toNodeId)) continue;
      const remaining = (indegree.get(edge.toNodeId) ?? 0) - 1;
      indegree.set(edge.toNodeId, remaining);
      if (remaining === 0) {
        ready.push(edge.toNodeId);
        ready.sort(compareText);
      }
    }
  }
  const cycleNodeIds = [...selected].filter((nodeId) => !order.includes(nodeId)).sort(compareText);
  return { order, cycleNodeIds };
}

export function declarationRelationNodeIds(node) {
  const result = new Set();
  for (const dependency of node.dependencies) {
    if (dependency.targetNodeId !== null) result.add(dependency.targetNodeId);
    if (dependency.dependencyType === 'SpatialBoundary') {
      for (const nodeId of dependency.nodeIds ?? []) result.add(nodeId);
      if (dependency.adjacentNodeId !== null) result.add(dependency.adjacentNodeId);
    }
  }
  return result;
}

function observationReferences(observation, nodeId) {
  if (observation === null) return [];
  const reasons = [];
  if (observation.supportNodeIds.includes(nodeId)) reasons.push('SupportRelation');
  if (observation.interfaceNodeIds.includes(nodeId)) reasons.push('InterfaceRelation');
  if (observation.references.includes(nodeId)) reasons.push('ExplicitReference');
  for (const boundary of observation.boundaries) {
    if (boundary.adjacentNodeId === nodeId || boundary.nodeIds.includes(nodeId)) {
      reasons.push('BoundaryRelation');
      break;
    }
  }
  return reasons;
}

function observationSnapshot(observation) {
  if (observation === null) return null;
  return {
    boundBox: observation.boundBox,
    supportNodeIds: observation.supportNodeIds,
    interfaceNodeIds: observation.interfaceNodeIds,
    references: observation.references,
    boundaryNodeIds: sortedUnique(
      observation.boundaries.flatMap((boundary) => [
        ...(boundary.adjacentNodeId === null ? [] : [boundary.adjacentNodeId]),
        ...boundary.nodeIds,
      ]),
    ),
    digest: observation.digest,
  };
}

function pauseReasonType(beforeReferences, afterReferences, beforeOverlap, afterOverlap) {
  const all = [...beforeReferences, ...afterReferences];
  if (all.includes('SupportRelation')) return 'SupportRelationChanged';
  if (all.includes('InterfaceRelation')) return 'InterfaceRelationChanged';
  if (all.includes('BoundaryRelation')) return 'BoundaryRelationChanged';
  if (beforeOverlap !== afterOverlap) return 'BoundingBoxRelationChanged';
  if (all.includes('ExplicitReference')) return 'SpatialReferenceChanged';
  return 'SpatialObservationChanged';
}

/**
 * Detect spatial couplings the revision did not declare. The check is deliberately
 * one-sided: a declared relation is the planner's business, while an observed
 * relation that appears only in geometry pauses reuse and goes to the creative lead.
 */
export function findUndeclaredSpatialCouplings(previous, next, changedNodeIds) {
  const changed = new Set(changedNodeIds);
  const confirmations = [];
  for (const node of next.nodes) {
    if (changed.has(node.nodeId)) continue;
    const before = previous.nodeById.get(node.nodeId);
    if (before === undefined) continue;
    const declared = declarationRelationNodeIds(node);
    for (const changedNodeId of sortedUnique([...changed])) {
      if (changedNodeId === node.nodeId || declared.has(changedNodeId)) continue;
      const changedBefore = previous.nodeById.get(changedNodeId);
      const changedAfter = next.nodeById.get(changedNodeId);
      const beforeReferences = observationReferences(before.spatialObservation, changedNodeId);
      const afterReferences = observationReferences(node.spatialObservation, changedNodeId);
      const beforeOverlap = overlapsBoundBox(
        before.spatialObservation?.boundBox ?? null,
        changedBefore?.spatialObservation?.boundBox ?? null,
      );
      const afterOverlap = overlapsBoundBox(
        node.spatialObservation?.boundBox ?? null,
        changedAfter?.spatialObservation?.boundBox ?? null,
      );
      const involves = beforeReferences.length > 0 || afterReferences.length > 0 || beforeOverlap || afterOverlap;
      if (!involves) continue;
      const observationChanged = before.spatialObservation?.digest !== node.spatialObservation?.digest;
      const referencesChanged = beforeReferences.join('|') !== afterReferences.join('|');
      const overlapChanged = beforeOverlap !== afterOverlap;
      if (!observationChanged && !referencesChanged && !overlapChanged) continue;
      const reasonType = pauseReasonType(beforeReferences, afterReferences, beforeOverlap, afterOverlap);
      const beforeSnapshot = {
        observation: observationSnapshot(before.spatialObservation),
        overlapsChangedNode: beforeOverlap,
      };
      const afterSnapshot = {
        observation: observationSnapshot(node.spatialObservation),
        overlapsChangedNode: afterOverlap,
      };
      const confirmationKey = canonicalDigest({
        nodeId: node.nodeId,
        changedNodeId,
        reasonType,
        before: beforeSnapshot,
        after: afterSnapshot,
      });
      confirmations.push({
        confirmationId: confirmationKey,
        nodeId: node.nodeId,
        changedNodeId,
        reasonType,
        statusType: 'PausedForBoundaryConfirmation',
        requiresRoleType: 'CreativeLead',
        before: beforeSnapshot,
        after: afterSnapshot,
        message:
          `the node ${node.nodeId} did not declare a dependency on ${changedNodeId}, but its observed spatial relation changed; ` +
          'reuse is paused until the creative lead confirms the boundary',
      });
    }
  }
  confirmations.sort(
    (left, right) =>
      compareText(left.nodeId, right.nodeId) ||
      compareText(left.changedNodeId, right.changedNodeId) ||
      compareText(left.reasonType, right.reasonType),
  );
  return confirmations;
}

export function validateReuseBasis(basis, node, options = {}) {
  const reasons = [];
  if (!isPlainObject(basis)) {
    return { valid: false, reasons: ['ReuseBasisMissing'] };
  }
  if (basis.repeatabilityType !== 'Deterministic') reasons.push('RepeatabilityNotDeterministic');
  if (!isDigest(basis.computeKeyDigest)) {
    reasons.push('ComputeKeyDigestMissing');
  } else if (basis.computeKeyDigest !== computeNodeKeyDigest(node)) {
    reasons.push('ComputeKeyDigestMismatch');
  }
  if (!isDigest(basis.contentDigest)) {
    reasons.push('ContentDigestMissing');
  } else if (basis.contentDigest !== nodeOutputDigestOf(node)) {
    reasons.push('ContentDigestMismatch');
  }
  if (basis.verificationType !== 'ContentDigestVerified') reasons.push('ContentDigestUnverified');
  if (!isDigest(basis.verifiedContentDigest) || basis.verifiedContentDigest !== basis.contentDigest) {
    reasons.push('VerifiedContentDigestMismatch');
  }
  if (basis.staleCacheEntry === true) reasons.push('StaleCacheEntry');
  if (typeof basis.expiresAt === 'string' && options.now !== undefined) {
    const nowMs = typeof options.now === 'number' ? options.now : Date.parse(options.now);
    const expiresAt = Date.parse(basis.expiresAt);
    if (Number.isNaN(expiresAt) || (!Number.isNaN(nowMs) && expiresAt <= nowMs)) {
      reasons.push('ReuseBasisExpired');
    }
  }
  return { valid: reasons.length === 0, reasons };
}

export function toolBindingSummaryOf(node) {
  return {
    toolBindingDigest: node.toolBindingDigest,
    toolBinding: node.toolBinding,
  };
}
