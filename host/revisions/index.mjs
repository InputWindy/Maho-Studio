// Public surface of the revision layer.
//
// The layer has four entry points:
//
//   planPartialRebuild                     exact invalidation, rebuild order, reuse;
//   verifyProtectedRegionsAndApprovals     protected items, approvals, materials;
//   revisionFromRuntime                    C07 Task / RunView shaped input;
//   revisionFromAssembly                   C12 semantic assembly shaped input.
//
// `createRevisionService` binds injected defaults (clock, cache lookup, content
// verifier) once so a host can call the same functions with per-run overrides.

import { canonicalDigest } from '../../src/core/canonical.mjs';
import {
  DEPENDENCY_TYPE_TYPES,
  REVISION_FINDING_CODES,
  REPEATABILITY_TYPE_TYPES,
  RevisionError,
  buildDependencyGraph,
  compareNodes,
  computeNodeKeyDigest,
  declarationGapsOfNode,
  normalizeRevision,
  validateReuseBasis,
} from './dependency_graph.mjs';
import { planPartialRebuild, reusableNodeIdsOf } from './invalidation_planner.mjs';
import { approvalSubjectOf, verifyProtectedRegionsAndApprovals } from './protected_verifier.mjs';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function textOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function listTasks(input) {
  if (Array.isArray(input?.tasks)) {
    return input.tasks.map((value) =>
      isPlainObject(value) && isPlainObject(value.task) ? { ...value.task, taskId: value.task.taskId ?? value.taskId } : value,
    );
  }
  if (isPlainObject(input?.tasks)) {
    const result = [];
    for (const [taskId, value] of Object.entries(input.tasks)) {
      if (isPlainObject(value) && isPlainObject(value.task)) result.push({ ...value.task, taskId: value.task.taskId ?? taskId });
      else if (isPlainObject(value)) result.push({ ...value, taskId: value.taskId ?? taskId });
    }
    return result;
  }
  return [];
}

function outputBindingTargets(task) {
  const targets = [];
  if (!isPlainObject(task.inputs)) return targets;
  for (const binding of Object.values(task.inputs)) {
    if (isPlainObject(binding) && binding.sourceType === 'Output' && typeof binding.taskId === 'string') {
      targets.push(binding.taskId);
    }
  }
  return targets;
}

function toolBindingDependencyOf(toolBinding) {
  if (!isPlainObject(toolBinding)) return null;
  if (typeof toolBinding.executableDigest !== 'string' && typeof toolBinding.environmentDigest !== 'string') return null;
  return {
    dependencyId: `ToolBinding:${toolBinding.toolId ?? 'tool'}`,
    dependencyType: 'ToolBinding',
    toolId: toolBinding.toolId ?? 'tool',
    executableDigest: toolBinding.executableDigest,
    environmentDigest: toolBinding.environmentDigest,
  };
}

/**
 * Adapt C07 `Task` values into a revision document.
 *
 * `after` control edges are mapped to `DataInput` because a downstream rebuild
 * must wait for the upstream result even when the edge carries no port value.
 * `inputs[].sourceType === "Output"` bindings are mapped to the same class.
 */
export function revisionFromRuntime(input, options = {}) {
  const tasks = listTasks(input);
  const providerByTask = isPlainObject(options.providerByTask) ? options.providerByTask : {};
  const toolBindingByTask = isPlainObject(options.toolBindingByTask) ? options.toolBindingByTask : {};
  const externalAssetsByTask = isPlainObject(options.externalAssetsByTask) ? options.externalAssetsByTask : {};
  const outputDigests = isPlainObject(options.outputDigests) ? options.outputDigests : {};
  const semanticDigests = isPlainObject(options.semanticDigests) ? options.semanticDigests : {};
  const repeatabilityByTask = isPlainObject(options.repeatabilityByTask) ? options.repeatabilityByTask : {};
  const spatialByTask = isPlainObject(options.spatialObservationByTask) ? options.spatialObservationByTask : {};
  const materialsByTask = isPlainObject(options.observedMaterialsByTask) ? options.observedMaterialsByTask : {};
  const protectedByTask = isPlainObject(options.protectedRegionIdsByTask) ? options.protectedRegionIdsByTask : {};

  const baseById = new Map();
  for (const task of tasks) {
    if (!isPlainObject(task) || typeof task.taskId !== 'string') continue;
    const taskId = task.taskId;
    const operator = task.need?.operator ?? null;
    const provider = providerByTask[taskId] ?? null;
    const inputs = isPlainObject(task.inputs) ? task.inputs : {};
    const toolBinding = toolBindingByTask[taskId] ?? task.pin ?? null;
    const externalAssets = Array.isArray(externalAssetsByTask[taskId]) ? externalAssetsByTask[taskId] : [];
    const contentDigest =
      outputDigests[taskId] ??
      canonicalDigest({
        taskId,
        operator,
        provider,
        inputs,
        after: task.after ?? [],
      });
    baseById.set(taskId, {
      taskId,
      operator,
      provider,
      inputs,
      toolBinding,
      externalAssets,
      contentDigest,
      semanticDigest: semanticDigests[taskId] ?? contentDigest,
      repeatabilityType: repeatabilityByTask[taskId] ?? 'Variable',
      spatialObservation: spatialByTask[taskId] ?? null,
      observedMaterials: materialsByTask[taskId] ?? [],
      protectedRegionIds: protectedByTask[taskId] ?? [],
    });
  }

  const nodes = [];
  for (const task of tasks) {
    if (!isPlainObject(task) || typeof task.taskId !== 'string') continue;
    const base = baseById.get(task.taskId);
    const dependencies = [];
    const targets = new Set();
    for (const targetNodeId of [...(task.after ?? []), ...outputBindingTargets(task)]) {
      if (typeof targetNodeId !== 'string' || targetNodeId === task.taskId || targets.has(targetNodeId)) continue;
      const upstream = baseById.get(targetNodeId);
      if (upstream === undefined) continue;
      targets.add(targetNodeId);
      dependencies.push({
        dependencyId: `DataInput:${targetNodeId}`,
        dependencyType: 'DataInput',
        targetNodeId,
        contentDigest: upstream.contentDigest,
      });
    }
    const toolDependency = toolBindingDependencyOf(base.toolBinding);
    if (toolDependency !== null) dependencies.push(toolDependency);
    nodes.push({ ...base, nodeId: task.taskId, dependencies });
  }

  return {
    revisionId:
      textOrNull(options.revisionId) ??
      textOrNull(input?.revisionId) ??
      `run:${textOrNull(input?.runId) ?? 'unknown'}:${String(input?.revision ?? 1)}`,
    nodes,
    protectedRegions: Array.isArray(options.protectedRegions) ? options.protectedRegions : [],
    semanticAssemblyDigest: null,
  };
}

function unionBox(boxes) {
  const present = boxes.filter((box) => isPlainObject(box) && Array.isArray(box.min) && Array.isArray(box.max));
  if (present.length === 0) return null;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const box of present) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], box.min[axis]);
      max[axis] = Math.max(max[axis], box.max[axis]);
    }
  }
  return { min, max };
}

function assemblyMaterials(part, partId, materialDigests) {
  const materials = [];
  for (const object of part.objects ?? []) {
    for (const material of object.materials ?? []) {
      const materialName = material.sourceMaterialName ?? material.materialName ?? null;
      const materialId = `${partId}::${materialName ?? 'material'}`;
      const descriptorDigest = canonicalDigest({
        baseColor: material.baseColor ?? null,
        metallic: material.metallic ?? null,
        roughness: material.roughness ?? null,
      });
      materials.push({
        materialId,
        materialPath: textOrNull(material.materialPath) ?? materialId,
        materialName,
        contentDigest: materialDigests[materialId] ?? material.contentDigest ?? descriptorDigest,
        descriptorDigest,
      });
    }
  }
  return materials;
}

/**
 * Adapt a C12 semantic assembly document into a revision document.
 *
 * Each declared part becomes a node. Its materials become declared
 * `ExternalAsset` dependencies with content digests, every connection becomes a
 * `SpatialBoundary` edge from the source part to the connected part, and each
 * protected part becomes a protected region over the part's semantic digest.
 */
export function revisionFromAssembly(input, options = {}) {
  const document = input?.semanticDocument;
  if (!isPlainObject(document) || !Array.isArray(document.parts)) {
    throw new RevisionError('revision.assembly', 'revisionFromAssembly needs a semanticDocument with a parts array');
  }
  const materialDigests = isPlainObject(options.materialDigests) ? options.materialDigests : {};
  const partDigests = isPlainObject(options.partDigests) ? options.partDigests : {};
  const providerByPart = isPlainObject(options.providerByPart) ? options.providerByPart : {};
  const repeatabilityByPart = isPlainObject(options.repeatabilityByPart) ? options.repeatabilityByPart : {};
  const connections = Array.isArray(input?.connections)
    ? input.connections
    : Array.isArray(input?.assemblySpec?.connections)
      ? input.assemblySpec.connections
      : [];
  const protectedParts = Array.isArray(input?.protectedParts)
    ? input.protectedParts
    : Array.isArray(input?.assemblySpec?.protectedParts)
      ? input.assemblySpec.protectedParts
      : [];

  const nodeByPartId = new Map();
  for (const part of document.parts) {
    if (!isPlainObject(part) || typeof part.partId !== 'string') continue;
    const materials = assemblyMaterials(part, part.partId, materialDigests);
    const partDigest =
      partDigests[part.partId] ??
      canonicalDigest({
        part,
        materialDigests: materials
          .map((material) => ({ materialId: material.materialId, contentDigest: material.contentDigest }))
          .sort((left, right) => (left.materialId < right.materialId ? -1 : left.materialId > right.materialId ? 1 : 0)),
      });
    nodeByPartId.set(part.partId, {
      nodeId: `part:${part.partId}`,
      operator: 'blender.assembly.part',
      provider: providerByPart[part.partId] ?? { pluginId: 'blender.assembly' },
      inputs: {
        unitSystem: document.unitSystem ?? null,
        objectCount: Array.isArray(part.objects) ? part.objects.length : 0,
        portCount: Array.isArray(part.ports) ? part.ports.length : 0,
      },
      toolBinding: options.toolBinding ?? null,
      dependencies: [],
      externalAssets: materials.map((material) => ({
        dependencyId: `ExternalAsset:${material.materialId}`,
        assetId: material.materialId,
        assetPath: material.materialPath,
        materialName: material.materialName,
        roleType: 'Material',
        contentDigest: material.contentDigest,
      })),
      observedMaterials: materials,
      contentDigest: partDigest,
      semanticDigest: partDigest,
      repeatabilityType: repeatabilityByPart[part.partId] ?? 'Deterministic',
      spatialObservation: {
        boundBox: unionBox((part.objects ?? []).map((object) => object.boundBox)),
        interfaceNodeIds: [],
        boundaries: [],
      },
      protectedRegionIds: [],
    });
  }

  for (const connection of connections) {
    if (!isPlainObject(connection)) continue;
    const fromPartId = connection.fromPartId;
    const toPartId = connection.toPartId;
    const target = nodeByPartId.get(toPartId);
    const source = nodeByPartId.get(fromPartId);
    if (target === undefined || source === undefined) continue;
    const connectionKey = `${fromPartId}:${connection.fromPortId}->${toPartId}:${connection.toPortId}`;
    target.dependencies.push({
      dependencyId: `SpatialBoundary:${connectionKey}`,
      dependencyType: 'SpatialBoundary',
      targetNodeId: source.nodeId,
      boundaryId: connectionKey,
      boundaryDigest: canonicalDigest(connection),
    });
    target.spatialObservation.interfaceNodeIds.push(source.nodeId);
    target.spatialObservation.boundaries.push({
      boundaryId: connectionKey,
      adjacentNodeId: source.nodeId,
      nodeIds: [source.nodeId],
      boundaryDigest: canonicalDigest(connection),
    });
  }

  const protectedRegions = [];
  for (const protectedPart of protectedParts) {
    if (!isPlainObject(protectedPart) || typeof protectedPart.partId !== 'string') continue;
    const node = nodeByPartId.get(protectedPart.partId);
    if (node === undefined) continue;
    const regionId = `protected:${protectedPart.partId}`;
    node.protectedRegionIds.push(regionId);
    protectedRegions.push({
      regionId,
      subjectType: 'Component',
      nodeId: node.nodeId,
      semanticAssemblyDigest: node.semanticDigest,
    });
  }

  return {
    revisionId:
      textOrNull(options.revisionId) ??
      textOrNull(input?.revisionId) ??
      textOrNull(input?.assemblyId) ??
      `assembly:${canonicalDigest(document).slice(7, 19)}`,
    nodes: [...nodeByPartId.values()],
    protectedRegions,
    semanticAssemblyDigest:
      textOrNull(input?.semanticAssemblyDigest) ?? canonicalDigest(document),
  };
}

export function planAndVerify(previousRevision, nextRevision, options = {}) {
  const plan = planPartialRebuild(previousRevision, nextRevision, options);
  const verification = verifyProtectedRegionsAndApprovals(previousRevision, nextRevision, {
    ...options,
    plan,
    reusableNodes: plan.reusableNodes,
    invalidatedNodeIds: plan.invalidatedNodes.map((entry) => entry.nodeId),
    pausedNodeIds: plan.pausedNodes.map((entry) => entry.nodeId),
  });
  return { plan, verification };
}

export function createRevisionService(defaults = {}) {
  return Object.freeze({
    planPartialRebuild: (previous, next, options = {}) =>
      planPartialRebuild(previous, next, { ...defaults, ...options }),
    verifyProtectedRegionsAndApprovals: (previous, candidate, options = {}) =>
      verifyProtectedRegionsAndApprovals(previous, candidate, { ...defaults, ...options }),
    planAndVerify: (previous, next, options = {}) => planAndVerify(previous, next, { ...defaults, ...options }),
    revisionFromRuntime: (input, options = {}) => revisionFromRuntime(input, { ...defaults, ...options }),
    revisionFromAssembly: (input, options = {}) => revisionFromAssembly(input, { ...defaults, ...options }),
    reusableNodeIdsOf,
    buildDependencyGraph,
    normalizeRevision,
    computeNodeKeyDigest,
    compareNodes,
    declarationGapsOfNode,
    approvalSubjectOf,
    validateReuseBasis,
  });
}

export {
  DEPENDENCY_TYPE_TYPES,
  REVISION_FINDING_CODES,
  REPEATABILITY_TYPE_TYPES,
  RevisionError,
  approvalSubjectOf,
  buildDependencyGraph,
  compareNodes,
  computeNodeKeyDigest,
  declarationGapsOfNode,
  normalizeRevision,
  planPartialRebuild,
  reusableNodeIdsOf,
  validateReuseBasis,
  verifyProtectedRegionsAndApprovals,
};
