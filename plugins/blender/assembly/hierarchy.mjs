// Cross-check independent source observations with C11's saved world matrices.
// A float32 dot product has four products and three additions. Allow two such
// roundoff budgets for differently grouped matrix products, per component.
const WORLD_TOLERANCE = 16 * 2 ** -23;

function sameMatrix(expected, actual, tolerance = 0) {
  const square = (m) => Array.isArray(m) && m.length === 4 &&
    m.every((row) => Array.isArray(row) && row.length === 4 && row.every(Number.isFinite));
  return square(expected) && square(actual) && expected.every((row, r) =>
    row.every((v, c) => Math.abs(actual[r][c] - v) <= tolerance * Math.max(1, Math.abs(v))));
}

const IDENTITY = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];

export function hierarchyFindings(spec, identity, readback, sourcesDigest) {
  const findings = [];
  function report(code, subjectType, subject, message) {
    findings.push({ code, severityType: 'Error', subjectType, subject, message });
  }
  if (identity.sourcesDigest !== sourcesDigest || !Array.isArray(identity.sources) ||
      identity.sources.length !== spec.parts.length) {
    report('SourceEvidenceMismatch', 'Assembly', spec.assemblyId, 'missing or mismatched independent source inventory');
    return findings;
  }

  const readObjects = new Map(readback.objects.map((obj) => [obj.name, obj]));
  function checkWorld(obj, expected, subject) {
    const actual = readObjects.get(obj.name)?.worldMatrix;
    if (!sameMatrix(expected, actual, WORLD_TOLERANCE) || !sameMatrix(actual, obj.worldMatrix)) {
      report('SourceTransformMismatch', 'Object', subject, 'saved world matrix differs from the declared transform applied to the source');
    }
  }
  const byPart = new Map(spec.parts.map(({ partId }) => [partId, { containers: [], imported: new Map() }]));
  for (const obj of identity.objects) {
    const part = byPart.get(obj.partId);
    if (obj.partContainer) {
      if (part) part.containers.push(obj);
      else report('PartContainerMismatch', 'Object', obj.name, 'container has no declared part');
    }
    if (part && obj.stableId !== null) part.imported.set(obj.sourceObjectName, obj);
  }

  for (const [index, part] of spec.parts.entries()) {
    const id = part.partId;
    const source = identity.sources[index];
    if (source?.partId !== id || source.sha256 !== part.expectedSha256 || !Array.isArray(source.objects)) {
      report('SourceEvidenceMismatch', 'Part', id, 'source identity or sealed bytes differ from the manifest');
      continue;
    }
    const { containers, imported } = byPart.get(id);
    const root = containers[0];
    if (containers.length !== 1 || root.objectType !== 'EMPTY' || root.parentName !== null ||
        root.stableId !== null || root.portId !== null) {
      report('PartContainerMismatch', 'Part', id, 'expected one independent root container');
    } else {
      checkWorld(root, source.containerWorldMatrix, id);
    }
    const names = new Set(source.objects.map((obj) => obj.name));
    if (names.size !== source.objects.length) {
      report('SourceEvidenceMismatch', 'Part', id, 'ambiguous source object names within a part');
    }
    for (const obj of imported.values()) {
      if (!names.has(obj.sourceObjectName)) {
        report('UnexpectedSourceObject', 'Object', obj.stableId, 'object absent from the sealed source');
      }
    }
    for (const original of source.objects) {
      const obj = imported.get(original.name);
      if (!obj) {
        report('MissingSourceObject', 'Object', id + '::' + original.name, 'source object missing from assembly');
        continue;
      }
      if (obj.objectType !== original.objectType || readObjects.get(obj.name)?.objectType !== original.objectType) {
        report('SourceObjectTypeMismatch', 'Object', obj.stableId, 'source and saved object types differ');
      }
      // Resolve the expected parent inside this part, then use the real Blender
      // parent pointer's display name. Same-named sources in other parts cannot match.
      const top = original.parentName === null;
      const parent = top ? root : imported.get(original.parentName);
      if (!parent || obj.parentName !== parent.name || obj.parentType !== (top ? 'OBJECT' : original.parentType) ||
          (!top && obj.parentBone !== original.parentBone)) {
        report('SourceParentMismatch', 'Object', obj.stableId, 'saved parent differs from the source hierarchy');
      }
      if (!sameMatrix(top ? IDENTITY : original.parentInverse, obj.parentInverse)) {
        report('SourceParentInverseMismatch', 'Object', obj.stableId, 'parent inverse changed during assembly');
      }
      checkWorld(obj, original.expectedWorldMatrix, obj.stableId);
    }
  }
  return findings;
}
