// Work order C12 - the half of the assembly layer that does not need Blender.
//
// This suite runs on every machine, including one with no Blender installed. It proves
// four things without pretending a DCC ran:
//
//   * the manifest is closed and canonical: unknown fields, unresolvable references,
//     an unsealed part and a protected-part overwrite are all refused with a named code,
//     and the same declaration written in a different order hashes to one value;
//   * the pre-flight gates run in order and *before* any process: a refused assembly
//     assembles nothing, creates no directory and calls no runner;
//   * an unsatisfiable interface is reported as `InterfaceConflict` with the declared
//     tolerances, and the manifest is not touched (nothing is nudged into place);
//   * the semantic assembly digest is invariant under the order the parts were handed
//     over in, and sensitive to a real change in a transform, a mesh or a port.
//
// The fixtures below are documents, not projects: `blender-real.test.mjs` is where a
// real Blender 4.5 runs. No machine path is written into this file; every location is
// created at run time under the platform temporary directory.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ASSEMBLY_COLLECTION_NAME,
  MAX_DIRECTION_TOLERANCE_RADIANS,
  SEALED_PRODUCER_STATUS_TYPES,
  assembleScene,
  assemblySpecDigestOf,
  buildAssemblyCommand,
  buildAssemblyEvidence,
  connectionKeyOf,
  detectWriteInProgressMarkers,
  evaluateInterfaceConnections,
  portWorldPose,
  semanticAssemblyDigestOf,
  stableIdOf,
  validateAssemblySpec,
  writeMarkerCandidates,
} from '../../../plugins/blender/assembly/index.mjs';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function temporaryContainer(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c12 unit ${label} `));
}

function removeContainer(container) {
  if (typeof container !== 'string' || !container.startsWith(os.tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(container, { recursive: true, force: true });
}

function digestOfBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function digestOfText(label) {
  return digestOfBytes(Buffer.from(`placeholder digest for ${label}`, 'utf8'));
}

/** A part project on disk that is only bytes: the gates hash it and never open it. */
function writePart(directory, name) {
  mkdirSync(directory, { recursive: true });
  const blendPath = path.join(directory, `${name}.blend`);
  const bytes = Buffer.from(`MAHO-PART-PLACEHOLDER ${name}\n`, 'utf8');
  writeFileSync(blendPath, bytes);
  return { blendPath, bytes, sha256: digestOfBytes(bytes) };
}

function sealedPart(partId, project, overrides = {}) {
  return {
    partId,
    producerStatusType: 'Sealed',
    blendPath: project.blendPath,
    expectedSha256: project.sha256,
    sealDigest: project.sha256,
    expectedUnitSystem: 'METRIC',
    expectedScaleLength: 1.0,
    transform: { location: [0, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
    requiredObjects: ['Pillar'],
    interfacePorts: [],
    allowDuplicateNames: true,
    ...overrides,
  };
}

function baseSpec(parts, overrides = {}) {
  return {
    assemblyVersion: '1.0.0',
    assemblyId: 'assembly-unit-probe',
    unitSystem: 'METRIC',
    scaleLength: 1.0,
    authorization: {
      grantId: 'grant-unit-probe',
      allowedPartIds: parts.map((part) => part.partId),
      protectedPartIds: [],
      allowOverwriteProtected: false,
    },
    parts,
    connections: [],
    protectedParts: [],
    ...overrides,
  };
}

function refusalRunner(calls) {
  return (request) => {
    calls.push(request);
    throw new Error('the assembly must not start a process for a refused manifest');
  };
}

// ---------------------------------------------------------------------------------------------
// Manifest schema
// ---------------------------------------------------------------------------------------------

test('schema: a valid manifest is normalised into a canonical document', () => {
  const container = temporaryContainer('schema');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const projectB = writePart(path.join(container, 'parts'), 'B');
    const partA = sealedPart('A', projectA, {
      interfacePorts: [
        { portId: 'two', position: [0, 0, 1], direction: [0, 0, 1] },
        { portId: 'one', position: [1, 0, 0], direction: [1, 0, 0] },
      ],
    });
    const partB = sealedPart('B', projectB, {
      transform: { location: [2, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
      interfacePorts: [{ portId: 'in', position: [0, 0, 0], direction: [1, 0, 0] }],
    });
    const spec = baseSpec([partB, partA], {
      connections: [
        { fromPartId: 'A', fromPortId: 'one', toPartId: 'B', toPortId: 'in', positionTolerance: 0.01, directionTolerance: 0.01 },
      ],
    });

    const normalized = validateAssemblySpec(spec);
    assert.deepEqual(normalized.parts.map((part) => part.partId), ['A', 'B']);
    assert.deepEqual(normalized.parts[0].interfacePorts.map((port) => port.portId), ['one', 'two']);
    assert.deepEqual(normalized.authorization.allowedPartIds, ['A', 'B']);
    assert.equal(normalized.assemblyVersion, '1.0.0');
    // Validation is idempotent: a normalised document validates to itself.
    assert.deepEqual(validateAssemblySpec(normalized), normalized);
  } finally {
    removeContainer(container);
  }
});

test('schema: an unknown field, a duplicate part id and a shared project are refused', () => {
  const container = temporaryContainer('schema-bad');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const withUnknown = baseSpec([{ ...sealedPart('A', projectA), scriptPath: 'x.py' }]);
    assert.throws(() => validateAssemblySpec(withUnknown), (error) => error.code === 'AssemblySchema');

    const duplicated = baseSpec([sealedPart('A', projectA), sealedPart('A', projectA, { blendPath: projectA.blendPath })], {
      authorization: { grantId: 'grant-unit-probe', allowedPartIds: ['A'], protectedPartIds: [], allowOverwriteProtected: false },
    });
    assert.throws(() => validateAssemblySpec(duplicated), (error) => error.code === 'AssemblyPartId');

    const sharedProject = baseSpec([sealedPart('A', projectA), sealedPart('B', projectA)]);
    assert.throws(() => validateAssemblySpec(sharedProject), (error) => error.code === 'AssemblyPartPath');
  } finally {
    removeContainer(container);
  }
});

test('schema: only a sealed or confirmed part is accepted', () => {
  const container = temporaryContainer('schema-status');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    for (const statusType of SEALED_PRODUCER_STATUS_TYPES) {
      const spec = baseSpec([sealedPart('A', projectA, { producerStatusType: statusType })]);
      assert.equal(validateAssemblySpec(spec).parts[0].producerStatusType, statusType);
    }
    for (const statusType of ['InProgress', 'Draft', 'Unsealed']) {
      const spec = baseSpec([sealedPart('A', projectA, { producerStatusType: statusType })]);
      assert.throws(
        () => validateAssemblySpec(spec),
        (error) => error.code === 'UnsealedOrInProgressPart',
        `${statusType} must be refused by the schema`,
      );
    }
    const unknown = baseSpec([sealedPart('A', projectA, { producerStatusType: 'Finished' })]);
    assert.throws(() => validateAssemblySpec(unknown), (error) => error.code === 'AssemblySchema');
  } finally {
    removeContainer(container);
  }
});

test('schema: an assembly may not grant itself permission to overwrite a protected part', () => {
  const container = temporaryContainer('schema-protected');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const spec = baseSpec([sealedPart('A', projectA)], {
      authorization: {
        grantId: 'grant-unit-probe',
        allowedPartIds: ['A'],
        protectedPartIds: [],
        allowOverwriteProtected: true,
      },
    });
    assert.throws(() => validateAssemblySpec(spec), (error) => error.code === 'AssemblyAuthorization');
    const missing = baseSpec([sealedPart('A', projectA)], {
      authorization: { grantId: 'grant-unit-probe', allowedPartIds: ['A'], protectedPartIds: [] },
    });
    assert.throws(() => validateAssemblySpec(missing), (error) => error.code === 'AssemblyAuthorization');
  } finally {
    removeContainer(container);
  }
});

test('schema: ports and connections are cross checked, not trusted', () => {
  const container = temporaryContainer('schema-ports');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const projectB = writePart(path.join(container, 'parts'), 'B');
    const zeroDirection = baseSpec([
      sealedPart('A', projectA, { interfacePorts: [{ portId: 'out', position: [0, 0, 0], direction: [0, 0, 0] }] }),
      sealedPart('B', projectB),
    ]);
    assert.throws(() => validateAssemblySpec(zeroDirection), (error) => error.code === 'AssemblyPortDirection');

    const wideTolerance = baseSpec(
      [
        sealedPart('A', projectA, { interfacePorts: [{ portId: 'out', position: [0, 0, 0], direction: [0, 0, 1] }] }),
        sealedPart('B', projectB, { interfacePorts: [{ portId: 'in', position: [0, 0, 0], direction: [0, 0, 1] }] }),
      ],
      {
        connections: [
          {
            fromPartId: 'A',
            fromPortId: 'out',
            toPartId: 'B',
            toPortId: 'in',
            positionTolerance: 0,
            directionTolerance: MAX_DIRECTION_TOLERANCE_RADIANS + 0.01,
          },
        ],
      },
    );
    assert.throws(() => validateAssemblySpec(wideTolerance), (error) => error.code === 'AssemblyConnection');

    const undeclaredPort = baseSpec(
      [
        sealedPart('A', projectA, { interfacePorts: [{ portId: 'out', position: [0, 0, 0], direction: [0, 0, 1] }] }),
        sealedPart('B', projectB),
      ],
      {
        connections: [
          { fromPartId: 'A', fromPortId: 'out', toPartId: 'B', toPortId: 'never', positionTolerance: 0.01, directionTolerance: 0.01 },
        ],
      },
    );
    assert.throws(() => validateAssemblySpec(undeclaredPort), (error) => error.code === 'AssemblyConnection');

    const selfConnection = baseSpec(
      [sealedPart('A', projectA, { interfacePorts: [{ portId: 'out', position: [0, 0, 0], direction: [0, 0, 1] }] })],
      {
        connections: [
          { fromPartId: 'A', fromPortId: 'out', toPartId: 'A', toPortId: 'out', positionTolerance: 0.01, directionTolerance: 0.01 },
        ],
      },
    );
    assert.throws(() => validateAssemblySpec(selfConnection), (error) => error.code === 'AssemblyConnection');
  } finally {
    removeContainer(container);
  }
});

test('schema: the manifest digest does not depend on the order the parts were written in', () => {
  const container = temporaryContainer('schema-order');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const projectB = writePart(path.join(container, 'parts'), 'B');
    const projectC = writePart(path.join(container, 'parts'), 'C');
    const parts = [sealedPart('A', projectA), sealedPart('B', projectB), sealedPart('C', projectC)];
    const forward = baseSpec([...parts]);
    const backward = baseSpec([...parts].reverse());
    const shuffled = baseSpec([parts[1], parts[2], parts[0]]);
    const forwardDigest = assemblySpecDigestOf(forward);
    assert.match(forwardDigest, DIGEST_PATTERN);
    assert.equal(assemblySpecDigestOf(backward), forwardDigest);
    assert.equal(assemblySpecDigestOf(shuffled), forwardDigest);
    // A real change still moves the digest.
    const moved = baseSpec([...parts.map((part) => ({ ...part }))]);
    moved.parts[0].transform = { location: [1, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] };
    assert.notEqual(assemblySpecDigestOf(moved), forwardDigest);
  } finally {
    removeContainer(container);
  }
});

test('declared interfaces: a satisfied mating, a position conflict, an opposite direction and an occupied port', () => {
  const container = temporaryContainer('interfaces');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const projectB = writePart(path.join(container, 'parts'), 'B');
    const partA = sealedPart('A', projectA, {
      interfacePorts: [{ portId: 'out', position: [1, 0, 0], direction: [1, 0, 0] }],
    });
    const partB = sealedPart('B', projectB, {
      transform: { location: [1, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
      interfacePorts: [{ portId: 'in', position: [0, 0, 0], direction: [1, 0, 0] }],
    });
    const connection = {
      fromPartId: 'A',
      fromPortId: 'out',
      toPartId: 'B',
      toPortId: 'in',
      positionTolerance: 1e-6,
      directionTolerance: 1e-6,
    };
    const satisfied = validateAssemblySpec(baseSpec([partA, partB], { connections: [connection] }));
    const satisfiedResult = evaluateInterfaceConnections(satisfied);
    assert.equal(satisfiedResult.statusType, 'Satisfied');
    assert.equal(satisfiedResult.conflicts.length, 0);
    assert.equal(satisfiedResult.resolved[0].positionDelta, 0);
    assert.equal(satisfiedResult.resolved[0].directionDot, 1);
    assert.equal(connectionKeyOf(connection), 'A:out->B:in');

    // The same connection, with the second part 5 cm away: a position conflict.
    const far = validateAssemblySpec(
      baseSpec([partA, { ...partB, transform: { location: [1.05, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] } }], {
        connections: [connection],
      }),
    );
    const farResult = evaluateInterfaceConnections(far);
    assert.equal(farResult.statusType, 'Conflicted');
    assert.equal(farResult.conflicts[0].conflictType, 'PositionMismatch');
    assert.ok(farResult.conflicts[0].measured.positionDelta > 0.04);

    // The ports meet, but the second one faces the other way.
    const opposite = validateAssemblySpec(
      baseSpec(
        [partA, { ...partB, interfacePorts: [{ portId: 'in', position: [0, 0, 0], direction: [-1, 0, 0] }] }],
        { connections: [connection] },
      ),
    );
    const oppositeResult = evaluateInterfaceConnections(opposite);
    assert.equal(oppositeResult.conflicts[0].conflictType, 'DirectionMismatch');
    assert.ok(Math.abs(oppositeResult.conflicts[0].measured.directionAngle - Math.PI) < 1e-6);

    // One port, two connections: an interface port mates with one counterpart.
    const undeclaredCounterpart = baseSpec([partA, partB, sealedPart('C', writePart(path.join(container, 'parts'), 'C'))], {
      authorization: { grantId: 'grant-unit-probe', allowedPartIds: ['A', 'B', 'C'], protectedPartIds: [], allowOverwriteProtected: false },
      connections: [connection, { ...connection, toPartId: 'C' }],
    });
    assert.throws(
      () => validateAssemblySpec(undeclaredCounterpart),
      (error) => error.code === 'AssemblyConnection',
      'a connection that names an undeclared port is a schema error first',
    );
    const occupiedSpec = validateAssemblySpec(
      baseSpec(
        [
          partA,
          partB,
          sealedPart('C', writePart(path.join(container, 'parts'), 'C'), {
            transform: { location: [1, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
            interfacePorts: [{ portId: 'in', position: [0, 0, 0], direction: [1, 0, 0] }],
          }),
        ],
        { connections: [connection, { ...connection, toPartId: 'C' }] },
      ),
    );
    const occupiedResult = evaluateInterfaceConnections(occupiedSpec);
    assert.ok(occupiedResult.conflicts.some((entry) => entry.conflictType === 'OccupiedPortConflict'));
  } finally {
    removeContainer(container);
  }
});

test('declared interfaces: a port pose composes the declared transform with the local port', () => {
  // A quarter turn about Z maps +X to +Y; the container sits at (1, 2, 3).
  const transform = { location: [1, 2, 3], rotationEuler: [0, 0, Math.PI / 2], scale: [1, 1, 1] };
  const pose = portWorldPose(transform, { position: [2, 0, 0], direction: [1, 0, 0] });
  assert.ok(Math.abs(pose.position[0] - 1) < 1e-9, `x ${pose.position[0]}`);
  assert.ok(Math.abs(pose.position[1] - 4) < 1e-9, `y ${pose.position[1]}`);
  assert.ok(Math.abs(pose.position[2] - 3) < 1e-9, `z ${pose.position[2]}`);
  assert.ok(Math.abs(pose.direction[0]) < 1e-9);
  assert.ok(Math.abs(pose.direction[1] - 1) < 1e-9);
});

// ---------------------------------------------------------------------------------------------
// Pre-flight gates
// ---------------------------------------------------------------------------------------------

test('gate 1: an unsealed part assembles nothing', async () => {
  const container = temporaryContainer('gate-unsealed');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const spec = baseSpec([sealedPart('A', projectA, { producerStatusType: 'InProgress' })]);
    const calls = [];
    const result = await assembleScene({
      spec,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(result.statusType, 'Failed');
    assert.equal(result.code, 'UnsealedOrInProgressPart');
    assert.equal(result.blockingGateType, 'Sealing');
    assert.ok(result.findings.some((entry) => entry.subject === 'A' && entry.detailType === 'ProducerStatusNotSealed'));
    assert.equal(result.commands.length, 0);
    assert.equal(calls.length, 0, 'no process may be started for a refused manifest');
    assert.equal(existsSync(path.join(container, '输出')), false, 'a refused assembly creates no output directory');
  } finally {
    removeContainer(container);
  }
});

test('gate 1: a part with no seal digest, or a stale seal, is refused', async () => {
  const container = temporaryContainer('gate-seal');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const noSeal = baseSpec([sealedPart('A', projectA, { sealDigest: null })]);
    const calls = [];
    const missing = await assembleScene({
      spec: noSeal,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(missing.code, 'UnsealedOrInProgressPart');
    assert.ok(missing.findings.some((entry) => entry.detailType === 'SealDigestMissing'));

    const stale = baseSpec([sealedPart('A', projectA, { sealDigest: digestOfText('another revision') })]);
    const staleResult = await assembleScene({
      spec: stale,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(staleResult.code, 'UnsealedOrInProgressPart');
    assert.ok(staleResult.findings.some((entry) => entry.detailType === 'SealDigestMismatch'));
    assert.equal(calls.length, 0);
  } finally {
    removeContainer(container);
  }
});

test('gate 1: a lock or a half-finished write next to a project is refused', async () => {
  const container = temporaryContainer('gate-marker');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const candidates = writeMarkerCandidates(projectA.blendPath);
    assert.ok(candidates.some((entry) => entry.markerName === 'A.blend@' && entry.sourceType === 'BlenderSaveTemp'));
    assert.ok(candidates.some((entry) => entry.markerName === 'A.blend.lock' && entry.sourceType === 'LockFile'));
    assert.ok(!candidates.some((entry) => entry.markerName === 'A.blend1'), '.blend1 is a backup, not a write marker');

    // Blender writes `<project>@` while it saves and renames it when the save ends.
    writeFileSync(path.join(container, 'parts', 'A.blend@'), Buffer.from('in flight', 'utf8'));
    const report = detectWriteInProgressMarkers(projectA.blendPath);
    assert.equal(report.statusType, 'Marked');
    assert.equal(report.markers[0].markerName, 'A.blend@');

    const calls = [];
    const result = await assembleScene({
      spec: baseSpec([sealedPart('A', projectA)]),
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(result.code, 'UnsealedOrInProgressPart');
    assert.ok(result.findings.some((entry) => entry.detailType === 'WriteInProgressMarker'));
    assert.equal(calls.length, 0);
  } finally {
    removeContainer(container);
  }
});

test('gate 2: a replaced part project is refused before anything is assembled', async () => {
  const container = temporaryContainer('gate-digest');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const projectB = writePart(path.join(container, 'parts'), 'B');
    const spec = baseSpec([sealedPart('A', projectA), sealedPart('B', projectB)]);
    // The project on disk is replaced after the manifest was written.
    writeFileSync(projectB.blendPath, Buffer.from('a different project altogether\n', 'utf8'));
    const calls = [];
    const result = await assembleScene({
      spec,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(result.code, 'PartDigestMismatch');
    assert.equal(result.blockingGateType, 'PartDigest');
    assert.ok(result.findings.some((entry) => entry.subject === 'B'));
    assert.equal(calls.length, 0);
    assert.equal(existsSync(path.join(container, '输出')), false);

    const missingSpec = baseSpec([sealedPart('A', writePart(path.join(container, 'parts'), 'C'), { blendPath: path.join(container, 'parts', 'gone.blend'), expectedSha256: digestOfText('gone'), sealDigest: digestOfText('gone') })]);
    const missing = await assembleScene({
      spec: missingSpec,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(missing.code, 'PartMissing');
  } finally {
    removeContainer(container);
  }
});

test('gate 2: two part ids over one resolved project are refused', async () => {
  const container = temporaryContainer('gate-alias');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    // A different string, the same file once resolved: the schema cannot see this.
    const aliased = `${path.dirname(projectA.blendPath)}${path.sep}.${path.sep}${path.basename(projectA.blendPath)}`;
    assert.notEqual(aliased, projectA.blendPath);
    const spec = baseSpec([sealedPart('A', projectA), sealedPart('B', { ...projectA, blendPath: aliased })]);
    const calls = [];
    const result = await assembleScene({
      spec,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(result.code, 'AssemblyPartPath');
    assert.ok(result.findings.some((entry) => entry.detailType === 'DuplicateSourceProject'));
    assert.equal(calls.length, 0);
    assert.equal(existsSync(path.join(container, '输出')), false);
  } finally {
    removeContainer(container);
  }
});

test('gate 3: a part outside the grant is refused', async () => {
  const container = temporaryContainer('gate-grant');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const projectB = writePart(path.join(container, 'parts'), 'B');
    const spec = baseSpec([sealedPart('A', projectA), sealedPart('B', projectB)], {
      authorization: { grantId: 'grant-unit-probe', allowedPartIds: ['A'], protectedPartIds: [], allowOverwriteProtected: false },
    });
    const calls = [];
    const result = await assembleScene({
      spec,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(result.code, 'PartNotAuthorized');
    assert.equal(result.blockingGateType, 'Authorization');
    assert.ok(result.findings.some((entry) => entry.subject === 'B' && entry.detailType === 'PartOutsideAllowedSet'));
    assert.equal(calls.length, 0);
  } finally {
    removeContainer(container);
  }
});

test('gate 3: a protected part may not be replaced, in the manifest or on disk', async () => {
  const container = temporaryContainer('gate-protected');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const projectB = writePart(path.join(container, 'parts'), 'B');
    const baselineRevision = digestOfText('baseline revision of B');
    const declared = baseSpec([sealedPart('A', projectA), sealedPart('B', projectB)], {
      authorization: {
        grantId: 'grant-unit-probe',
        allowedPartIds: ['A', 'B'],
        protectedPartIds: ['B'],
        allowOverwriteProtected: false,
      },
      protectedParts: [{ partId: 'B', baselineRevisionDigest: baselineRevision, baselineSha256: projectB.sha256 }],
    });
    // Declared as a new revision of a protected retention item: the bytes on disk are
    // the new revision, so the digest gate passes and only the protection gate can see it.
    const rewrittenBytes = Buffer.from('a rewritten protected project\n', 'utf8');
    writeFileSync(projectB.blendPath, rewrittenBytes);
    const rewrittenSha256 = digestOfBytes(rewrittenBytes);
    const rewritten = {
      ...declared,
      parts: [declared.parts[0], { ...declared.parts[1], expectedSha256: rewrittenSha256, sealDigest: rewrittenSha256 }],
    };
    const calls = [];
    const declaredResult = await assembleScene({
      spec: rewritten,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(declaredResult.code, 'UnauthorizedProtectedRewrite');
    assert.ok(declaredResult.failedCodes.includes('UnauthorizedProtectedRewrite'));
    assert.ok(declaredResult.findings.some((entry) => entry.detailType === 'ProtectedDigestDeviation'));
    assert.equal(calls.length, 0);
    assert.equal(existsSync(path.join(container, '输出')), false);

    // The protected bytes on disk were replaced while the manifest still declares the
    // baseline: both the digest gate and the protection gate name it.
    writeFileSync(projectB.blendPath, Buffer.from('a second rewrite of the protected project\n', 'utf8'));
    const diskResult = await assembleScene({
      spec: declared,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(diskResult.statusType, 'Failed');
    assert.ok(diskResult.failedCodes.includes('PartDigestMismatch'));
    assert.ok(diskResult.failedCodes.includes('UnauthorizedProtectedRewrite'));
    assert.equal(calls.length, 0);
  } finally {
    removeContainer(container);
  }
});

test('gate 4: a part in another unit system or scale is refused instead of rescaled', async () => {
  const container = temporaryContainer('gate-units');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const imperial = baseSpec([sealedPart('A', projectA, { expectedUnitSystem: 'IMPERIAL' })]);
    const calls = [];
    const unitResult = await assembleScene({
      spec: imperial,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(unitResult.code, 'UnitMismatch');
    assert.equal(unitResult.blockingGateType, 'UnitAndInterface');
    assert.ok(unitResult.findings.some((entry) => entry.detailType === 'UnitSystemDiffers'));

    const wrongScale = baseSpec([sealedPart('A', projectA, { expectedScaleLength: 0.01 })]);
    const scaleResult = await assembleScene({
      spec: wrongScale,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(scaleResult.code, 'UnitMismatch');
    assert.ok(scaleResult.findings.some((entry) => entry.detailType === 'ScaleLengthDiffers'));
    assert.equal(calls.length, 0);
  } finally {
    removeContainer(container);
  }
});

test('gate 4: an unsatisfiable interface is reported and the declared poses are left alone', async () => {
  const container = temporaryContainer('gate-interface');
  try {
    const projectA = writePart(path.join(container, 'parts'), 'A');
    const projectB = writePart(path.join(container, 'parts'), 'B');
    const spec = baseSpec(
      [
        sealedPart('A', projectA, { interfacePorts: [{ portId: 'out', position: [1, 0, 0], direction: [1, 0, 0] }] }),
        sealedPart('B', projectB, {
          transform: { location: [1.4, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
          interfacePorts: [{ portId: 'in', position: [0, 0, 0], direction: [1, 0, 0] }],
        }),
      ],
      {
        connections: [
          { fromPartId: 'A', fromPortId: 'out', toPartId: 'B', toPortId: 'in', positionTolerance: 0.01, directionTolerance: 0.01 },
        ],
      },
    );
    const snapshot = JSON.parse(JSON.stringify(spec));
    const calls = [];
    const result = await assembleScene({
      spec,
      specDirectory: container,
      outputDirectory: path.join(container, '输出'),
      runner: refusalRunner(calls),
      environment: {},
    });
    assert.equal(result.code, 'InterfaceConflict');
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0].conflictType, 'PositionMismatch');
    assert.ok(result.conflicts[0].measured.positionDelta > 0.39);
    assert.deepEqual(spec, snapshot, 'the manifest must not be moved to make the interface fit');
    assert.equal(calls.length, 0);
    assert.equal(existsSync(path.join(container, '输出')), false);
  } finally {
    removeContainer(container);
  }
});

// ---------------------------------------------------------------------------------------------
// Command shape
// ---------------------------------------------------------------------------------------------

test('command: the isolation flags are the frozen ones, the vector stays an array and no shell is used', () => {
  const command = buildAssemblyCommand({
    roleType: 'Assemble',
    blenderPath: '/placeholder/blender.exe',
    scriptPath: '/placeholder/assemble_scene.py',
    arguments: ['/placeholder 目录/请求.json', '/placeholder 目录/摘要.json'],
  });
  assert.equal(command.shell, false);
  assert.deepEqual(command.argv.slice(0, 5), ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3']);
  assert.equal(command.argv.filter((entry) => entry === '--disable-autoexec').length, 1);
  assert.equal(command.argv.filter((entry) => entry === '--').length, 1);
  assert.ok(command.argv.includes('/placeholder 目录/请求.json'));
  assert.throws(
    () => buildAssemblyCommand({ roleType: 'Assemble', blenderPath: 'relative/blender', scriptPath: '/placeholder/a.py' }),
    (error) => error.code === 'CommandExecutable',
  );
  assert.throws(
    () => buildAssemblyCommand({ roleType: 'Assemble', blenderPath: '/placeholder/blender.exe', scriptPath: '/placeholder/a.txt' }),
    (error) => error.code === 'CommandScript',
  );
  assert.throws(
    () => buildAssemblyCommand({ roleType: 'Publish', blenderPath: '/placeholder/blender.exe', scriptPath: '/placeholder/a.py' }),
    (error) => error.code === 'CommandRole',
  );
});

// ---------------------------------------------------------------------------------------------
// Semantic assembly digest
// ---------------------------------------------------------------------------------------------

const IDENTITY_MATRIX = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
];

const MATRIX_AT = (x, y, z) => [
  [1, 0, 0, x],
  [0, 1, 0, y],
  [0, 0, 1, z],
  [0, 0, 0, 1],
];

/**
 * Two parts that both contribute an object called `Pillar`, with a shared material name
 * and a satisfied interface. `order` decides which part is imported first, which is what
 * decides which display name carries the `.001` suffix — exactly the condition the digest
 * has to be blind to.
 */
function syntheticAssembly(order) {
  const parts = {
    X: {
      sources: [
        { sourceObjectName: 'Pillar', vertexCount: 32, polygonCount: 14, materialNames: ['Stone', 'XTrim'], localMatrix: MATRIX_AT(0, 0, 2) },
        { sourceObjectName: 'XBase', vertexCount: 8, polygonCount: 6, materialNames: ['Stone'], localMatrix: IDENTITY_MATRIX },
      ],
      materials: [
        { sourceMaterialName: 'Stone', baseColor: [0.2, 0.5, 0.4], metallic: 0, roughness: 0.6 },
        { sourceMaterialName: 'XTrim', baseColor: [0.9, 0.2, 0.1], metallic: 0.2, roughness: 0.3 },
      ],
      transform: { location: [0, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
      ports: [{ portId: 'out', localPosition: [1, 0, 0.5], direction: [0, 0, 1] }],
    },
    Y: {
      sources: [
        { sourceObjectName: 'Pillar', vertexCount: 64, polygonCount: 30, materialNames: ['Stone'], localMatrix: MATRIX_AT(0, 0, 1) },
        { sourceObjectName: 'YBase', vertexCount: 8, polygonCount: 6, materialNames: ['Stone'], localMatrix: IDENTITY_MATRIX },
      ],
      materials: [{ sourceMaterialName: 'Stone', baseColor: [0.8, 0.5, 0.4], metallic: 0.1, roughness: 0.4 }],
      transform: { location: [1, 0, 0.5], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
      ports: [{ portId: 'in', localPosition: [0, 0, 0], direction: [0, 0, 1] }],
    },
  };

  const used = new Set();
  const displayOf = new Map();
  const assign = (key, base) => {
    let name = base;
    let counter = 1;
    while (used.has(name)) {
      name = `${base}.${String(counter).padStart(3, '0')}`;
      counter += 1;
    }
    used.add(name);
    displayOf.set(key, name);
    return name;
  };

  for (const partId of order) {
    assign(`part:${partId}`, partId);
    for (const source of parts[partId].sources) assign(`object:${partId}:${source.sourceObjectName}`, source.sourceObjectName);
    for (const material of parts[partId].materials) assign(`material:${partId}:${material.sourceMaterialName}`, material.sourceMaterialName);
    for (const port of parts[partId].ports) assign(`port:${partId}:${port.portId}`, `${partId}::Port::${port.portId}`);
  }

  const readbackObjects = [];
  const identityObjects = [];
  const identityMaterials = [];
  for (const partId of order) {
    const part = parts[partId];
    const containerName = displayOf.get(`part:${partId}`);
    const containerPath = `Scene Collection/${ASSEMBLY_COLLECTION_NAME}/${containerName}`;
    readbackObjects.push({
      name: containerName,
      objectType: 'EMPTY',
      collectionPaths: [containerPath],
      worldMatrix: MATRIX_AT(...part.transform.location),
      boundBox: null,
      mesh: null,
      materialNames: [],
    });
    identityObjects.push({
      name: containerName,
      objectType: 'EMPTY',
      partId,
      sourceObjectName: null,
      stableId: null,
      portId: null,
      partContainer: true,
      collectionPaths: [containerPath],
      worldMatrix: MATRIX_AT(...part.transform.location),
    });
    for (const source of part.sources) {
      const displayName = displayOf.get(`object:${partId}:${source.sourceObjectName}`);
      const worldMatrix = MATRIX_AT(
        part.transform.location[0] + source.localMatrix[0][3],
        part.transform.location[1] + source.localMatrix[1][3],
        part.transform.location[2] + source.localMatrix[2][3],
      );
      const materialNames = source.materialNames.map((name) => displayOf.get(`material:${partId}:${name}`));
      readbackObjects.push({
        name: displayName,
        objectType: 'MESH',
        collectionPaths: [containerPath],
        worldMatrix,
        boundBox: { min: [worldMatrix[0][3] - 0.5, worldMatrix[1][3] - 0.5, worldMatrix[2][3]], max: [worldMatrix[0][3] + 0.5, worldMatrix[1][3] + 0.5, worldMatrix[2][3] + 2] },
        mesh: { vertexCount: source.vertexCount, edgeCount: source.vertexCount * 2, polygonCount: source.polygonCount, materialNames },
        materialNames,
      });
      identityObjects.push({
        name: displayName,
        objectType: 'MESH',
        partId,
        sourceObjectName: source.sourceObjectName,
        stableId: stableIdOf(partId, source.sourceObjectName),
        portId: null,
        partContainer: false,
        collectionPaths: [containerPath],
        worldMatrix,
      });
    }
    for (const material of part.materials) {
      const displayName = displayOf.get(`material:${partId}:${material.sourceMaterialName}`);
      identityMaterials.push({
        name: displayName,
        partId,
        sourceMaterialName: material.sourceMaterialName,
        stableId: stableIdOf(partId, material.sourceMaterialName),
      });
    }
    for (const port of part.ports) {
      const displayName = displayOf.get(`port:${partId}:${port.portId}`);
      const position = [
        part.transform.location[0] + port.localPosition[0],
        part.transform.location[1] + port.localPosition[1],
        part.transform.location[2] + port.localPosition[2],
      ];
      readbackObjects.push({
        name: displayName,
        objectType: 'EMPTY',
        collectionPaths: [containerPath],
        worldMatrix: [
          [1, 0, port.direction[0], position[0]],
          [0, 1, port.direction[1], position[1]],
          [0, 0, port.direction[2], position[2]],
          [0, 0, 0, 1],
        ],
        boundBox: null,
        mesh: null,
        materialNames: [],
      });
      identityObjects.push({
        name: displayName,
        objectType: 'EMPTY',
        partId,
        sourceObjectName: null,
        stableId: null,
        portId: port.portId,
        partContainer: false,
        collectionPaths: [containerPath],
        worldMatrix: MATRIX_AT(...position),
      });
    }
  }

  readbackObjects.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  identityObjects.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  const readback = {
    statusType: 'Read',
    unit: { unitSystem: 'METRIC', scaleLength: 1 },
    collections: [
      { relativePath: '' },
      { relativePath: ASSEMBLY_COLLECTION_NAME },
      ...[...order].map((partId) => ({ relativePath: `${ASSEMBLY_COLLECTION_NAME}/${displayOf.get(`part:${partId}`)}` })),
    ],
    objects: readbackObjects,
    materials: identityMaterials.map((material) => ({
      name: material.name,
      useNodes: true,
      principled: { ...parts[material.partId].materials.find((entry) => entry.sourceMaterialName === material.sourceMaterialName) },
    })),
    lossReport: { entries: [] },
  };
  const identity = {
    statusType: 'Read',
    unit: { unitSystem: 'METRIC', scaleLength: 1 },
    objects: identityObjects,
    materials: identityMaterials,
    collections: [],
    lossReport: { entries: [] },
  };

  const partDeclarations = order
    .slice()
    .sort()
    .map((partId) => ({
      partId,
      producerStatusType: 'Sealed',
      blendPath: `${partId}.blend`,
      expectedSha256: digestOfText(partId),
      sealDigest: digestOfText(partId),
      expectedUnitSystem: 'METRIC',
      expectedScaleLength: 1.0,
      transform: parts[partId].transform,
      requiredObjects: parts[partId].sources.map((source) => source.sourceObjectName).sort(),
      interfacePorts: parts[partId].ports.map((port) => ({
        portId: port.portId,
        position: port.localPosition,
        direction: port.direction,
      })),
      allowDuplicateNames: true,
    }));
  const spec = validateAssemblySpec(
    baseSpec(partDeclarations, {
      authorization: {
        grantId: 'grant-unit-probe',
        allowedPartIds: order.slice().sort(),
        protectedPartIds: [],
        allowOverwriteProtected: false,
      },
      connections: [
        { fromPartId: 'X', fromPortId: 'out', toPartId: 'Y', toPortId: 'in', positionTolerance: 1e-3, directionTolerance: 1e-3 },
      ],
    }),
  );
  return { spec, readback, identity };
}

test('digest: the semantic assembly digest does not depend on the delivery order', () => {
  const forward = syntheticAssembly(['X', 'Y']);
  const backward = syntheticAssembly(['Y', 'X']);

  const forwardEvidence = buildAssemblyEvidence(forward);
  const backwardEvidence = buildAssemblyEvidence(backward);
  assert.equal(forwardEvidence.statusType, 'Consistent', JSON.stringify(forwardEvidence.findings, null, 2));
  assert.equal(backwardEvidence.statusType, 'Consistent', JSON.stringify(backwardEvidence.findings, null, 2));

  const forwardDigest = semanticAssemblyDigestOf(forwardEvidence.semanticDocument);
  const backwardDigest = semanticAssemblyDigestOf(backwardEvidence.semanticDocument);
  assert.match(forwardDigest, DIGEST_PATTERN);
  assert.equal(backwardDigest, forwardDigest);

  // The two `Pillar` objects are told apart by identity, not by display name.
  const pillars = forwardEvidence.correspondenceTable.filter((row) => row.sourceObjectName === 'Pillar');
  assert.equal(pillars.length, 2);
  assert.deepEqual(pillars.map((row) => row.partId), ['X', 'Y']);
  assert.equal(new Set(pillars.map((row) => row.displayName)).size, 2);
  assert.notEqual(pillars[0].displayName, pillars[1].displayName);
  assert.deepEqual(forwardEvidence.missingReport.duplicateNameGroups, [{ sourceObjectName: 'Pillar', partIds: ['X', 'Y'] }]);
  assert.equal(forwardEvidence.conflicts.length, 0);
});

test('digest: a moved part, a different mesh or a different port changes the digest', () => {
  const baseline = syntheticAssembly(['X', 'Y']);
  const baselineEvidence = buildAssemblyEvidence(baseline);
  const baselineDigest = semanticAssemblyDigestOf(baselineEvidence.semanticDocument);

  const moved = syntheticAssembly(['X', 'Y']);
  moved.readback.objects = moved.readback.objects.map((entry) =>
    entry.name === 'Pillar' || entry.name === 'XBase'
      ? { ...entry, worldMatrix: MATRIX_AT(entry.worldMatrix[0][3] + 0.25, entry.worldMatrix[1][3], entry.worldMatrix[2][3]) }
      : entry,
  );
  assert.notEqual(semanticAssemblyDigestOf(buildAssemblyEvidence(moved).semanticDocument), baselineDigest);

  const fewerVertices = syntheticAssembly(['X', 'Y']);
  fewerVertices.readback.objects = fewerVertices.readback.objects.map((entry) =>
    entry.objectType === 'MESH' ? { ...entry, mesh: { ...entry.mesh, vertexCount: entry.mesh.vertexCount + 1 } } : entry,
  );
  assert.notEqual(semanticAssemblyDigestOf(buildAssemblyEvidence(fewerVertices).semanticDocument), baselineDigest);

  const movedPort = syntheticAssembly(['X', 'Y']);
  movedPort.readback.objects = movedPort.readback.objects.map((entry) =>
    entry.name === 'X::Port::out'
      ? { ...entry, worldMatrix: MATRIX_AT(entry.worldMatrix[0][3], entry.worldMatrix[1][3] + 0.5, entry.worldMatrix[2][3]) }
      : entry,
  );
  const movedPortEvidence = buildAssemblyEvidence(movedPort);
  assert.notEqual(semanticAssemblyDigestOf(movedPortEvidence.semanticDocument), baselineDigest);
  assert.ok(movedPortEvidence.conflicts.some((entry) => entry.conflictType === 'PositionMismatch'));
});

test('evidence: a missing required component is reported, never assumed', () => {
  const fixture = syntheticAssembly(['X', 'Y']);
  fixture.spec = validateAssemblySpec({
    ...fixture.spec,
    parts: fixture.spec.parts.map((part) =>
      part.partId === 'Y' ? { ...part, requiredObjects: ['Pillar', 'YBase', 'Beam'] } : part,
    ),
  });
  const evidence = buildAssemblyEvidence(fixture);
  assert.equal(evidence.statusType, 'Inconsistent');
  assert.deepEqual(evidence.missingReport.missingRequiredObjects, [
    { partId: 'Y', sourceObjectName: 'Beam', stableId: 'Y::Beam' },
  ]);
  assert.ok(evidence.findings.some((entry) => entry.code === 'MissingRequiredComponent' && entry.subject === 'Y::Beam'));
  assert.deepEqual(evidence.correspondenceTable.map((row) => row.stableId), [
    'X::Pillar',
    'X::XBase',
    'Y::Pillar',
    'Y::YBase',
  ]);
});

test('evidence: an object without a stable identity, an undeclared part and a unit drift are reported', () => {
  const fixture = syntheticAssembly(['X', 'Y']);
  const partCollectionPath = `Scene Collection/${ASSEMBLY_COLLECTION_NAME}/X`;
  fixture.readback.objects = [
    ...fixture.readback.objects,
    {
      name: '走私物件',
      objectType: 'MESH',
      collectionPaths: [partCollectionPath],
      worldMatrix: IDENTITY_MATRIX,
      boundBox: { min: [0, 0, 0], max: [1, 1, 1] },
      mesh: { vertexCount: 4, edgeCount: 4, polygonCount: 1, materialNames: [] },
    },
    {
      name: '无身份物件',
      objectType: 'MESH',
      collectionPaths: [partCollectionPath],
      worldMatrix: IDENTITY_MATRIX,
      boundBox: { min: [0, 0, 0], max: [1, 1, 1] },
      mesh: { vertexCount: 4, edgeCount: 4, polygonCount: 1, materialNames: [] },
    },
  ];
  fixture.identity.objects = [
    ...fixture.identity.objects,
    {
      name: '走私物件',
      objectType: 'MESH',
      partId: 'Z',
      sourceObjectName: 'smuggled',
      stableId: 'Z::smuggled',
      portId: null,
      partContainer: false,
      collectionPaths: [partCollectionPath],
      worldMatrix: IDENTITY_MATRIX,
    },
  ];
  fixture.readback.unit = { unitSystem: 'IMPERIAL', scaleLength: 1 };
  fixture.identity.unit = { unitSystem: 'IMPERIAL', scaleLength: 1 };
  const evidence = buildAssemblyEvidence(fixture);
  const codes = evidence.findings.map((entry) => entry.code);
  assert.ok(codes.includes('UndeclaredPart'), codes.join(','));
  assert.ok(codes.includes('UnstableObjectInAssembly'), codes.join(','));
  assert.ok(codes.includes('UnitMismatch'), codes.join(','));
  assert.deepEqual(evidence.missingReport.unboundObjects, [{ displayName: '无身份物件', partIds: ['X'] }]);
});

test('evidence: a material without a stable identity is reported instead of silently entering the digest', () => {
  const fixture = syntheticAssembly(['X', 'Y']);
  // Drop the identity of every `Stone` material, as an ancient project would look.
  fixture.identity.materials = fixture.identity.materials.filter((entry) => entry.sourceMaterialName !== 'Stone');
  const evidence = buildAssemblyEvidence(fixture);
  const codes = evidence.findings.map((entry) => entry.code);
  assert.ok(codes.includes('MaterialIdentityMissing'), codes.join(','));
  const materialRows = evidence.semanticDocument.parts
    .flatMap((part) => part.objects)
    .flatMap((object) => object.materials)
    .filter((material) => material.sourceMaterialName === null);
  assert.ok(materialRows.length > 0, 'the unidentified material must still appear in the document');
  assert.equal(semanticAssemblyDigestOf(evidence.semanticDocument).startsWith('sha256:'), true);
});

test('evidence: same-named objects require every part to have allowed duplicates', () => {
  const fixture = syntheticAssembly(['X', 'Y']);
  fixture.spec = validateAssemblySpec({
    ...fixture.spec,
    parts: fixture.spec.parts.map((part) => (part.partId === 'Y' ? { ...part, allowDuplicateNames: false } : part)),
  });
  const evidence = buildAssemblyEvidence(fixture);
  assert.deepEqual(evidence.missingReport.duplicateNameGroups, [{ sourceObjectName: 'Pillar', partIds: ['X', 'Y'] }]);
  const finding = evidence.findings.find((entry) => entry.code === 'DuplicateObjectNameNotAllowed');
  assert.ok(finding !== undefined);
  assert.equal(finding.subject, 'Pillar');
});
