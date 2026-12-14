// The semantic assembly digest: what the merged project *means*, independent of the
// order the parts were handed over in.
//
// The digest is computed from two independently produced documents and never from the
// assembling process's own word:
//
//   readback  C11's `readbackBlenderProject` enumeration of the saved bytes
//             (world matrices, bounding boxes, mesh counts, materials, collections);
//   identity  `read_identity.py`, a second read only process that reports the stable
//             identity every object and material carries (`maho_part_id`,
//             `maho_source_object`, `maho_stable_id`, `maho_port_id`).
//
// The join is by **display name**, which Blender guarantees to be unique inside one
// project. That is what lets the digest ignore display names entirely: two objects
// called `Pillar` from two different parts become `.001`-suffixed copies of each other,
// but the pair `(partId, sourceObjectName)` they are joined to is stable, so the same
// assembly declared as `[A, B]` and as `[B, A]` hashes to the same value.
//
// Order independence is therefore a property of the *key set*, not of a sorting trick
// applied at the end: every collection in the document is keyed by a declared stable
// identity, every list is sorted by that key, and every volatile value (display names,
// data block names, collection paths, timestamps, file paths) is excluded.
//
// Pure module: no file system, no process, no environment.

import { canonicalDigest } from '../../../sdk/index.mjs';

import { ASSEMBLY_COLLECTION_NAME, stableIdOf } from './manifest_schema.mjs';

export const SEMANTIC_ASSEMBLY_VERSION = '1.0.0';

/** Matrices and world positions are compared at micrometre scale; Blender stores float32. */
const GEOMETRY_DIGITS = 6;

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

function roundNumber(value, digits = GEOMETRY_DIGITS) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  const result = Math.round(value * factor) / factor;
  return result === 0 ? 0 : result;
}

function roundVector(vector, digits = GEOMETRY_DIGITS) {
  if (!Array.isArray(vector)) return null;
  return vector.map((entry) => roundNumber(entry, digits));
}

function roundMatrix(matrix, digits = GEOMETRY_DIGITS) {
  if (!Array.isArray(matrix)) return null;
  return matrix.map((row) => (Array.isArray(row) ? roundVector(row, digits) : null));
}

function columnOf(matrix, columnIndex) {
  if (!Array.isArray(matrix) || matrix.length < 3) return null;
  const column = [matrix[0][columnIndex], matrix[1][columnIndex], matrix[2][columnIndex]];
  return column.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry)) ? null : column;
}

function normalizeVector(vector) {
  if (vector === null) return null;
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  if (!(length > 0)) return null;
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function finding(code, subjectType, subject, message, detailType = null) {
  return { code, severityType: 'Error', subjectType, subject, message, detailType };
}

function collectionPathOfPart(partId) {
  return `${ASSEMBLY_COLLECTION_NAME}/${partId}`;
}

function inPartCollection(collectionPaths, partId) {
  const wanted = collectionPathOfPart(partId).toLowerCase();
  return collectionPaths.some((path) => {
    const lower = String(path).toLowerCase();
    return lower.endsWith(`/${wanted}`) || lower === wanted;
  });
}

function partIdOfCollectionPath(path) {
  const segments = String(path).split('/');
  const index = segments.lastIndexOf(ASSEMBLY_COLLECTION_NAME);
  if (index === -1 || index + 1 >= segments.length) return null;
  return segments[index + 1];
}

function emptyMissingReport() {
  return {
    missingRequiredObjects: [],
    missingDeclaredParts: [],
    missingInterfacePorts: [],
    undeclaredObjects: [],
    duplicateNameGroups: [],
    unboundObjects: [],
  };
}

function materialDescriptor(materialName, identityMaterials, readbackMaterials) {
  const identity = identityMaterials.get(materialName) ?? null;
  const material = readbackMaterials.get(materialName) ?? null;
  const principled = material?.principled ?? null;
  return {
    partId: identity?.partId ?? null,
    sourceMaterialName: identity?.sourceMaterialName ?? null,
    baseColor: principled === null || principled === undefined ? null : roundVector(principled.baseColor, 6),
    metallic: principled === null || principled === undefined ? null : roundNumber(principled.metallic, 6),
    roughness: principled === null || principled === undefined ? null : roundNumber(principled.roughness, 6),
  };
}

/**
 * Join the two independent documents against the manifest.
 *
 * Returns the findings (each one a reason the assembly is not what was declared), the
 * correspondence table, the missing report, the recomputed interface conflicts and the
 * semantic document the digest hashes. Nothing here trusts the assembling process.
 */
export function buildAssemblyEvidence(options = {}) {
  const spec = options.spec;
  const readback = options.readback;
  const identity = options.identity;
  const findings = [];
  const missingReport = emptyMissingReport();

  const readbackObjects = new Map((readback?.objects ?? []).map((entry) => [entry.name, entry]));
  const identityObjects = new Map((identity?.objects ?? []).map((entry) => [entry.name, entry]));
  const readbackMaterials = new Map((readback?.materials ?? []).map((entry) => [entry.name, entry]));
  const identityMaterials = new Map((identity?.materials ?? []).map((entry) => [entry.name, entry]));
  const collectionsByPath = new Map((readback?.collections ?? []).map((entry) => [entry.relativePath, entry]));
  const declaredPartIds = new Set(spec.parts.map((part) => part.partId));

  // --- the two processes must have read the same project -------------------------------
  const readbackNames = [...readbackObjects.keys()].sort(compareText);
  const identityNames = [...identityObjects.keys()].sort(compareText);
  if (readbackNames.length !== identityNames.length || readbackNames.some((name, index) => name !== identityNames[index])) {
    const onlyReadback = readbackNames.filter((name) => !identityObjects.has(name));
    const onlyIdentity = identityNames.filter((name) => !readbackObjects.has(name));
    findings.push(
      finding(
        'IdentityCoverage',
        'Assembly',
        'objects',
        `the two independent processes disagree about the object set (readback only: ${onlyReadback.join(', ') || 'none'}; identity only: ${onlyIdentity.join(', ') || 'none'})`,
      ),
    );
  }

  // --- every identity-bearing object is declared, located and identifiable ------------
  const correspondenceTable = [];
  const sourceObjectNamesByPart = new Map();
  for (const part of spec.parts) sourceObjectNamesByPart.set(part.partId, new Set());
  for (const name of identityNames) {
    const entry = identityObjects.get(name);
    const stableId = entry.stableId ?? null;
    if (stableId === null) continue;
    const partId = entry.partId ?? null;
    const sourceObjectName = entry.sourceObjectName ?? null;
    if (partId === null || sourceObjectName === null || stableId !== stableIdOf(partId, sourceObjectName)) {
      findings.push(
        finding('StableIdentityMismatch', 'Object', name, `the object ${name} carries an inconsistent stable identity`),
      );
      continue;
    }
    if (!declaredPartIds.has(partId)) {
      findings.push(
        finding('UndeclaredPart', 'Object', name, `the object ${name} claims part "${partId}", which the manifest does not declare`),
      );
      continue;
    }
    if (!inPartCollection(entry.collectionPaths ?? [], partId)) {
      findings.push(
        finding(
          'UnstableObjectInAssembly',
          'Object',
          name,
          `the object ${name} is not linked into ${collectionPathOfPart(partId)}, so its part membership cannot be proven`,
        ),
      );
    }
    sourceObjectNamesByPart.get(partId)?.add(sourceObjectName);
    correspondenceTable.push({
      partId,
      sourceObjectName,
      stableId,
      displayName: name,
      objectType: readbackObjects.get(name)?.objectType ?? entry.objectType ?? null,
      collectionPath: collectionPathOfPart(partId),
    });
  }
  correspondenceTable.sort(
    (left, right) => compareText(left.partId, right.partId) || compareText(left.sourceObjectName, right.sourceObjectName),
  );

  // --- nothing may sit in a part collection without a stable identity -----------------
  for (const [name, entry] of readbackObjects) {
    const identityEntry = identityObjects.get(name);
    const collectionPartIds = new Set();
    for (const path of entry.collectionPaths ?? []) {
      const partId = partIdOfCollectionPath(path);
      if (partId !== null) collectionPartIds.add(partId);
    }
    if (collectionPartIds.size === 0) continue;
    const classifiedAsPartContainer = identityEntry?.partContainer === true;
    const classifiedAsPort = (identityEntry?.portId ?? null) !== null;
    const classifiedAsSource = (identityEntry?.stableId ?? null) !== null;
    if (classifiedAsPartContainer || classifiedAsPort || classifiedAsSource) continue;
    findings.push(
      finding(
        'UnstableObjectInAssembly',
        'Object',
        name,
        `the object ${name} sits in ${[...collectionPartIds].map(collectionPathOfPart).join(', ')} but carries no maho_stable_id, no port id and no part container marker`,
      ),
    );
    missingReport.unboundObjects.push({ displayName: name, partIds: [...collectionPartIds].sort(compareText) });
  }

  // --- the completeness the manifest demanded ----------------------------------------
  for (const part of spec.parts) {
    const present = sourceObjectNamesByPart.get(part.partId) ?? new Set();
    for (const requiredName of part.requiredObjects) {
      if (present.has(requiredName)) continue;
      const stableId = stableIdOf(part.partId, requiredName);
      missingReport.missingRequiredObjects.push({ partId: part.partId, sourceObjectName: requiredName, stableId });
      findings.push(
        finding(
          'MissingRequiredComponent',
          'Object',
          stableId,
          `the part ${part.partId} was required to contribute the object ${requiredName} and the assembly does not contain it`,
        ),
      );
    }
    if (!collectionsByPath.has(collectionPathOfPart(part.partId))) {
      missingReport.missingDeclaredParts.push({ partId: part.partId });
      findings.push(
        finding(
          'MissingDeclaredPart',
          'Part',
          part.partId,
          `the declared part ${part.partId} has no ${collectionPathOfPart(part.partId)} collection in the assembly`,
        ),
      );
    }
  }

  // --- same-named objects from different parts are only legal when declared -----------
  const bySourceName = new Map();
  for (const row of correspondenceTable) {
    const holders = bySourceName.get(row.sourceObjectName) ?? [];
    holders.push(row.partId);
    bySourceName.set(row.sourceObjectName, holders);
  }
  for (const sourceObjectName of [...bySourceName.keys()].sort(compareText)) {
    const partIds = [...new Set(bySourceName.get(sourceObjectName))].sort(compareText);
    if (partIds.length < 2) continue;
    missingReport.duplicateNameGroups.push({ sourceObjectName, partIds });
    for (const partId of partIds) {
      const part = spec.parts.find((entry) => entry.partId === partId);
      if (part?.allowDuplicateNames === true) continue;
      findings.push(
        finding(
          'DuplicateObjectNameNotAllowed',
          'Object',
          sourceObjectName,
          `the parts ${partIds.join(', ')} all contribute an object named ${sourceObjectName}, but part ${partId} does not declare allowDuplicateNames`,
        ),
      );
    }
  }

  // --- units --------------------------------------------------------------------------
  const unit = identity?.unit ?? readback?.unit ?? null;
  if (unit === null) {
    findings.push(finding('UnitMismatch', 'Assembly', 'unit', 'neither independent process reported the assembly unit settings'));
  } else {
    if (unit.unitSystem !== spec.unitSystem) {
      findings.push(
        finding(
          'UnitMismatch',
          'Assembly',
          'unitSystem',
          `the assembly declares ${spec.unitSystem} and the saved project is ${String(unit.unitSystem)}`,
        ),
      );
    }
    const scale = typeof unit.scaleLength === 'number' ? unit.scaleLength : null;
    const sameScale = scale !== null && Math.abs(scale - spec.scaleLength) <= 1e-9 * Math.max(1, Math.abs(spec.scaleLength));
    if (!sameScale) {
      findings.push(
        finding(
          'UnitMismatch',
          'Assembly',
          'scaleLength',
          `the assembly declares a scale of ${spec.scaleLength} and the saved project reports ${String(scale)}`,
        ),
      );
    }
  }

  // --- interface ports and the connections they must satisfy --------------------------
  const observedPorts = new Map();
  for (const entry of identity.objects ?? []) {
    if ((entry.portId ?? null) === null || (entry.partId ?? null) === null) continue;
    const readbackObject = readbackObjects.get(entry.name) ?? null;
    if (readbackObject === null) {
      // The port exists as a datablock but the readback did not enumerate it, which the
      // coverage check above has already failed the assembly for.
      continue;
    }
    const position = columnOf(readbackObject.worldMatrix, 3);
    const direction = normalizeVector(columnOf(readbackObject.worldMatrix, 2));
    observedPorts.set(`${entry.partId}:${entry.portId}`, {
      partId: entry.partId,
      portId: entry.portId,
      displayName: entry.name,
      position,
      direction,
    });
  }
  for (const part of spec.parts) {
    for (const port of part.interfacePorts) {
      if (observedPorts.has(`${part.partId}:${port.portId}`)) continue;
      missingReport.missingInterfacePorts.push({ partId: part.partId, portId: port.portId });
      findings.push(
        finding(
          'MissingInterfacePort',
          'InterfacePort',
          `${part.partId}:${port.portId}`,
          `the declared interface port ${part.partId}:${port.portId} has no anchor in the assembly`,
        ),
      );
    }
  }
  const declaredPortKeys = new Set();
  for (const part of spec.parts) for (const port of part.interfacePorts) declaredPortKeys.add(`${part.partId}:${port.portId}`);
  for (const portKey of [...observedPorts.keys()].sort(compareText)) {
    if (declaredPortKeys.has(portKey)) continue;
    findings.push(
      finding('UndeclaredInterfacePort', 'InterfacePort', portKey, `the assembly carries the undeclared interface port ${portKey}`),
    );
  }

  const resolvedConnections = [];
  const conflicts = [];
  for (const connection of spec.connections) {
    const key = `${connection.fromPartId}:${connection.fromPortId}->${connection.toPartId}:${connection.toPortId}`;
    const from = observedPorts.get(`${connection.fromPartId}:${connection.fromPortId}`);
    const to = observedPorts.get(`${connection.toPartId}:${connection.toPortId}`);
    if (from === undefined || to === undefined || from.position === null || to.position === null) continue;
    const delta = [from.position[0] - to.position[0], from.position[1] - to.position[1], from.position[2] - to.position[2]];
    const positionDelta = Math.hypot(delta[0], delta[1], delta[2]);
    const dot =
      from.direction === null || to.direction === null
        ? null
        : Math.max(-1, Math.min(1, from.direction[0] * to.direction[0] + from.direction[1] * to.direction[1] + from.direction[2] * to.direction[2]));
    const directionAngle = dot === null ? null : Math.acos(dot);
    resolvedConnections.push({
      connectionKey: key,
      fromPartId: connection.fromPartId,
      fromPortId: connection.fromPortId,
      toPartId: connection.toPartId,
      toPortId: connection.toPortId,
      fromWorldPosition: roundVector(from.position),
      toWorldPosition: roundVector(to.position),
      positionDelta: roundNumber(positionDelta),
      directionDot: dot === null ? null : roundNumber(dot),
      directionAngle: directionAngle === null ? null : roundNumber(directionAngle),
      positionTolerance: connection.positionTolerance,
      directionTolerance: connection.directionTolerance,
    });
    if (positionDelta > connection.positionTolerance) {
      conflicts.push({
        code: 'InterfaceConflict',
        conflictType: 'PositionMismatch',
        severityType: 'Error',
        subjectType: 'AssemblyConnection',
        subject: key,
        connectionKey: key,
        partIds: [connection.fromPartId, connection.toPartId],
        message: `the observed interface ${key} is ${roundNumber(positionDelta, 6)} apart, beyond the declared position tolerance ${connection.positionTolerance}`,
        measured: { positionDelta: roundNumber(positionDelta, 6) },
        tolerance: { positionTolerance: connection.positionTolerance },
      });
    }
    if (directionAngle !== null && directionAngle > connection.directionTolerance) {
      conflicts.push({
        code: 'InterfaceConflict',
        conflictType: 'DirectionMismatch',
        severityType: 'Error',
        subjectType: 'AssemblyConnection',
        subject: key,
        connectionKey: key,
        partIds: [connection.fromPartId, connection.toPartId],
        message: `the observed interface ${key} differs by ${roundNumber(directionAngle, 6)} rad, beyond the declared direction tolerance ${connection.directionTolerance}`,
        measured: { directionAngle: roundNumber(directionAngle, 6), directionDot: roundNumber(dot, 6) },
        tolerance: { directionTolerance: connection.directionTolerance },
      });
    }
  }
  for (const conflict of conflicts) findings.push(conflict);
  const occupied = new Map();
  for (const connection of spec.connections) {
    const key = `${connection.fromPartId}:${connection.fromPortId}->${connection.toPartId}:${connection.toPortId}`;
    for (const portKey of [`${connection.fromPartId}:${connection.fromPortId}`, `${connection.toPartId}:${connection.toPortId}`]) {
      const holders = occupied.get(portKey) ?? [];
      holders.push(key);
      occupied.set(portKey, holders);
    }
  }
  for (const portKey of [...occupied.keys()].sort(compareText)) {
    const holders = occupied.get(portKey);
    if (holders.length < 2) continue;
    const [partId, portId] = portKey.split(':');
    const conflict = {
      code: 'InterfaceConflict',
      conflictType: 'OccupiedPortConflict',
      severityType: 'Error',
      subjectType: 'InterfacePort',
      subject: portKey,
      partId,
      portId,
      connectionKeys: holders,
      message: `the port ${portKey} is claimed by ${holders.length} connections (${holders.join(', ')})`,
      measured: { connectionCount: holders.length },
      tolerance: null,
    };
    conflicts.push(conflict);
    findings.push(conflict);
  }

  // --- the semantic document ----------------------------------------------------------
  const parts = spec.parts.map((part) => ({ partId: part.partId, objects: [], ports: [] }));
  const partById = new Map(parts.map((entry) => [entry.partId, entry]));
  for (const row of correspondenceTable) {
    const readbackObject = readbackObjects.get(row.displayName) ?? null;
    const target = partById.get(row.partId);
    if (readbackObject === null || target === undefined) continue;
    const slotMaterialNames = readbackObject.mesh?.materialNames ?? [];
    const descriptors = slotMaterialNames.map((materialName) => ({
      materialName,
      descriptor: materialDescriptor(materialName, identityMaterials, readbackMaterials),
    }));
    for (const entry of descriptors) {
      if (entry.descriptor.partId !== null) continue;
      // An unidentified material has no stable identity, so it cannot be tracked across
      // runs; that is a finding, not a null in the digest.
      findings.push(
        finding(
          'MaterialIdentityMissing',
          'Material',
          entry.materialName,
          `the material ${entry.materialName} on ${row.stableId} carries no stable identity, so its provenance cannot be proven`,
        ),
      );
    }
    const materials = descriptors
      .map((entry) => entry.descriptor)
      .sort((left, right) => compareText(`${left.partId}\u0000${left.sourceMaterialName}`, `${right.partId}\u0000${right.sourceMaterialName}`));
    target.objects.push({
      sourceObjectName: row.sourceObjectName,
      objectType: row.objectType,
      worldMatrix: roundMatrix(readbackObject.worldMatrix),
      boundBox:
        readbackObject.boundBox === null || readbackObject.boundBox === undefined
          ? null
          : { min: roundVector(readbackObject.boundBox.min), max: roundVector(readbackObject.boundBox.max) },
      mesh:
        readbackObject.mesh === null || readbackObject.mesh === undefined
          ? null
          : {
              vertexCount: readbackObject.mesh.vertexCount,
              edgeCount: readbackObject.mesh.edgeCount,
              polygonCount: readbackObject.mesh.polygonCount,
            },
      materials,
    });
  }
  for (const port of [...observedPorts.values()]) {
    const target = partById.get(port.partId);
    if (target === undefined) continue;
    target.ports.push({
      portId: port.portId,
      worldPosition: roundVector(port.position),
      worldDirection: roundVector(port.direction),
    });
  }
  for (const part of parts) {
    part.objects.sort((left, right) => compareText(left.sourceObjectName, right.sourceObjectName));
    part.ports.sort((left, right) => compareText(left.portId, right.portId));
  }
  parts.sort((left, right) => compareText(left.partId, right.partId));
  const semanticDocument = {
    semanticAssemblyVersion: SEMANTIC_ASSEMBLY_VERSION,
    unitSystem: spec.unitSystem,
    scaleLength: roundNumber(spec.scaleLength, 9),
    parts,
  };

  return {
    statusType: findings.length === 0 ? 'Consistent' : 'Inconsistent',
    findings,
    correspondenceTable,
    missingReport,
    conflicts,
    resolvedConnections,
    semanticDocument,
  };
}

/** Canonical digest of a semantic assembly document. */
export function semanticAssemblyDigestOf(semanticDocument) {
  return canonicalDigest(semanticDocument);
}
