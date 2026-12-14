import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildDependencyGraph,
  createRevisionService,
  planAndVerify,
  planPartialRebuild,
  revisionFromAssembly,
  revisionFromRuntime,
} from '../../../host/revisions/index.mjs';
import { box, digest, revisionOf, nodeOf } from './fixtures.mjs';

function taskOf(taskId, after, inputs = {}) {
  return {
    taskId,
    need: {
      operator: {
        id: `operator.${taskId}`,
        version: '1.0.0',
        semantics: digest(`operator.${taskId}.semantics`),
      },
    },
    inputs,
    after,
    reads: [],
    requires: [],
    maxAttempts: 1,
    timeoutMs: 1000,
  };
}

function partOf(partId, max) {
  return {
    partId,
    objects: [
      {
        sourceObjectName: 'Base',
        objectType: 'MESH',
        worldMatrix: [
          [1, 0, 0, 0],
          [0, 1, 0, 0],
          [0, 0, 1, 0],
          [0, 0, 0, 1],
        ],
        boundBox: box([0, 0, 0], max),
        mesh: { vertexCount: 8, edgeCount: 12, polygonCount: 6 },
        materials: [
          {
            partId,
            sourceMaterialName: 'Stone',
            baseColor: [1, 1, 1],
            metallic: 0,
            roughness: 0.5,
          },
        ],
      },
    ],
    ports: [{ portId: 'top', worldPosition: [0, 0, max[2]], worldDirection: [0, 0, 1] }],
  };
}

function assemblyDocument(maxA, maxB) {
  return {
    semanticAssemblyVersion: '1.0.0',
    unitSystem: 'METRIC',
    scaleLength: 1,
    parts: [partOf('A', maxA), partOf('B', maxB)],
  };
}

test('integration: C07 tasks become a DataInput graph without inventing edges', () => {
  const tasks = [
    taskOf('compile', []),
    taskOf('finish', ['compile'], {
      candidate: { sourceType: 'Output', taskId: 'compile', port: 'candidate' },
    }),
  ];
  const revision = revisionFromRuntime(
    { runId: 'run-1', revision: 1, tasks },
    { revisionId: 'rev-1', repeatabilityByTask: { compile: 'Deterministic', finish: 'Deterministic' } },
  );
  const graph = buildDependencyGraph(revision);

  assert.deepEqual(graph.nodes.map((node) => node.nodeId), ['compile', 'finish']);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.edges[0].fromNodeId, 'compile');
  assert.equal(graph.edges[0].toNodeId, 'finish');
  assert.equal(graph.edges[0].dependencyType, 'DataInput');
});

test('integration: a changed assembled part rebuilds its connected part through SpatialBoundary', () => {
  const materialDigests = {
    'A::Stone': digest('material.stone.bytes'),
    'B::Stone': digest('material.stone.bytes'),
  };
  const previous = revisionFromAssembly(
    {
      revisionId: 'assembly-rev-1',
      semanticDocument: assemblyDocument([1, 1, 1], [1, 1, 1]),
      connections: [
        {
          fromPartId: 'A',
          fromPortId: 'top',
          toPartId: 'B',
          toPortId: 'top',
          positionTolerance: 0.001,
          directionTolerance: 0.001,
        },
      ],
      protectedParts: [{ partId: 'A' }],
    },
    { materialDigests },
  );
  const candidate = revisionFromAssembly(
    {
      revisionId: 'assembly-rev-2',
      semanticDocument: assemblyDocument([2, 2, 2], [1, 1, 1]),
      connections: [
        {
          fromPartId: 'A',
          fromPortId: 'top',
          toPartId: 'B',
          toPortId: 'top',
          positionTolerance: 0.001,
          directionTolerance: 0.001,
        },
      ],
      protectedParts: [{ partId: 'A' }],
    },
    { materialDigests },
  );

  const plan = planPartialRebuild(previous, candidate);
  assert.deepEqual(
    plan.invalidatedNodes.map((entry) => entry.nodeId),
    ['part:A', 'part:B'],
  );
  const partB = plan.invalidatedNodes.find((entry) => entry.nodeId === 'part:B');
  assert.ok(partB.invalidationReasons.some((reason) => reason.code === 'SpatialBoundaryChanged'));

  const combined = planAndVerify(previous, candidate);
  assert.equal(combined.plan.statusType, 'Planned');
  assert.equal(combined.verification.statusType, 'Rejected');
  assert.ok(
    combined.verification.blockingFindings.some(
      (finding) => finding.code === 'ProtectedGeometryChanged' && finding.regionId === 'protected:A',
    ),
  );
});

test('integration: the revision service binds defaults and exposes the same decisions', () => {
  const building = nodeOf({ nodeId: 'building', version: 'v1' });
  const previous = revisionOf('rev-1', [building]);
  const candidate = revisionOf('rev-2', [building]);
  const service = createRevisionService({ now: '2026-01-01T00:00:00.000Z' });

  assert.equal(typeof service.planPartialRebuild, 'function');
  const plan = service.planPartialRebuild(previous, candidate, { cacheEntries: [] });
  assert.equal(plan.statusType, 'Planned');
  assert.equal(plan.reusableNodes.length, 0);
  assert.equal(service.reusableNodeIdsOf(plan).length, 0);
});
