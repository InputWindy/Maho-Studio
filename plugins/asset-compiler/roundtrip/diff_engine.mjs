// C21 — the difference engine and the attribution rules.
//
// Two jobs, and the second is the reason this work order exists.
//
//   compare   two *adjacent, executed* delivery stages, field by field, and say
//             what was lost: unit scale and axis orientation, hierarchy, geometry
//             (through C17's decoded triangle streams), material and presentation
//             semantics, and what a runtime actually drew.
//
//   attribute the loss to one stage boundary, using nothing but the order in which
//             the observations exist. A readback that already disagrees with the
//             source is a compiler problem; a readback that agrees while the loaded
//             state does not is a loader problem; only when the state agrees too may
//             live rendering be investigated. A stage that was never executed can
//             never be blamed — `rendererBlameForbidden` is a property of the answer,
//             not a note in a report.
//
// The engine compares *values*, never opinions: a bbox, a triangle count, a decoded
// corner stream, a digest, a sampler triple. Every finding therefore carries the two
// values it compared, so a reader can re-derive the verdict without re-running it.

import { CHANNEL_COLOR_SPACES, TEXTURE_CHANNEL_TYPES } from '../bindings/binding_schema.mjs';
import { DEFAULT_GEOMETRY_EPSILON, compareDecodedGeometry } from '../bindings/glb_codec.mjs';
import {
  ATTRIBUTION_BY_PAIR,
  DIFF_CODE_TYPES,
  STAGE_TYPES,
  UNIT_DRIFT_TYPES,
  deriveEffectTypes,
} from './stage_snapshot.mjs';
import { expressInDeliveredBasis, quaternionAngle } from './transform_math.mjs';

export const DIFF_OPTION_DEFAULTS = Object.freeze({
  epsilon: DEFAULT_GEOMETRY_EPSILON,
  transformEpsilon: 1e-5,
  factorEpsilon: 1e-5,
  rotationToleranceRadians: 1e-4,
  scaleTolerance: 1e-3,
  maximumReportedDifferences: 32,
});

export const HIERARCHY_MISMATCH_TYPES = Object.freeze([
  'MissingNode',
  'UnexpectedNode',
  'Flattened',
  'Reparented',
  'TransformDrift',
  'ObjectTypeMismatch',
  'NotRendered',
]);

export const MATERIAL_LOSS_TYPES = Object.freeze([
  'MaterialSlotMissing',
  'MaterialSlotRemapped',
  'MaterialNameChanged',
  'AlphaMaskRegressed',
  'TranslucencyLost',
  'AlphaModeRegressed',
  'AlphaCutoffDrifted',
  'DoubleSidedLost',
  'EmissiveLost',
  'EmissiveFactorDrift',
  'BaseColorChannelLost',
  'MetallicRoughnessChannelLost',
  'NormalChannelLost',
  'OcclusionChannelLost',
  'EmissiveChannelLost',
  'TextureContentDrift',
  'ColorSpaceDrift',
  'UvChannelDrift',
  'SamplerDrift',
  'NormalScaleDrift',
  'OcclusionStrengthDrift',
  'BaseColorFactorDrift',
  'MetallicRoughnessFactorDrift',
  'UnexpectedChannel',
  'EffectNotObserved',
]);

export const GEOMETRY_LOSS_TYPES = Object.freeze([
  'PrimitiveCountMismatch',
  'TriangleCountMismatch',
  'VertexCountMismatch',
  'VertexPositionMismatch',
  'TriangleTopologyMismatch',
  'VertexNormalDrift',
  'UvValueDrift',
  'UvChannelLost',
  'NormalsLost',
  'DrawnTriangleCountMismatch',
]);

export const UNIT_DRIFT_BASIS_TYPES = Object.freeze(['DecodedGeometry', 'NodeTransform', 'DeclaredUnit']);

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function finding(codeType, severityType, message, detail) {
  return { codeType, severityType, message, detail };
}

function near(left, right, epsilon) {
  return typeof left === 'number' && typeof right === 'number' && Math.abs(left - right) <= epsilon;
}

function relativeTolerance(value, epsilon) {
  return epsilon * Math.max(1, Math.abs(value));
}

function vectorsNear(expected, actual, length, epsilon) {
  if (!Array.isArray(expected) || !Array.isArray(actual)) return false;
  for (let index = 0; index < length; index += 1) {
    if (!near(expected[index], actual[index], relativeTolerance(expected[index] ?? 0, epsilon))) return false;
  }
  return true;
}

/**
 * Merge caller options over the defaults, ignoring absent values.
 *
 * A caller that forwards `{ epsilon: options.epsilon }` from an outer object must not
 * be able to *unset* the tolerance by passing `undefined`; a comparison run with
 * `NaN` tolerances would report every value as different.
 */
function optionSet(options = {}) {
  const set = { ...DIFF_OPTION_DEFAULTS };
  for (const [key, value] of Object.entries(options ?? {})) {
    if (value === undefined || value === null) continue;
    if (!(key in DIFF_OPTION_DEFAULTS)) continue;
    set[key] = value;
  }
  return set;
}

// ---------------------------------------------------------------------------------------------
// Unit scale and axis orientation
// ---------------------------------------------------------------------------------------------

function extentOf(bounds) {
  if (bounds === null) return null;
  return [bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]];
}

/**
 * The uniform ratio between two bounding boxes.
 *
 * The ratio is measured per axis and only trusted when every axis agrees: a
 * non-uniform difference is a modelling problem, not a unit problem, and must be
 * reported as geometry loss instead of being excused as `100x`.
 */
export function estimateUniformScaleRatio(expectedBounds, actualBounds) {
  const expectedExtent = extentOf(expectedBounds);
  const actualExtent = extentOf(actualBounds);
  if (expectedExtent === null || actualExtent === null) return null;
  const candidates = [];
  for (let axis = 0; axis < 3; axis += 1) {
    if (expectedExtent[axis] <= 1e-9) continue;
    candidates.push({ axis, ratio: actualExtent[axis] / expectedExtent[axis] });
  }
  if (candidates.length === 0) {
    const expectedMagnitude = Math.max(...expectedBounds.max.map(Math.abs), ...expectedBounds.min.map(Math.abs));
    const actualMagnitude = Math.max(...actualBounds.max.map(Math.abs), ...actualBounds.min.map(Math.abs));
    if (expectedMagnitude <= 1e-9) return null;
    return { ratio: actualMagnitude / expectedMagnitude, uniform: true, axisRatios: [actualMagnitude / expectedMagnitude] };
  }
  const ratio = candidates[0].ratio;
  const uniform = candidates.every((entry) => Math.abs(entry.ratio - ratio) <= Math.abs(ratio) * 1e-3);
  return { ratio, uniform, axisRatios: candidates.map((entry) => entry.ratio) };
}

/**
 * Compare the length unit and the axis convention, and say where the factor came
 * from. The three sources are ranked: decoded coordinates are the most direct
 * evidence, a node transform the next, and a declaration the weakest.
 */
export function compareUnitAndAxes(from, to, options = {}) {
  const settings = optionSet(options);
  const findings = [];
  const sourceUnit = from.unit;
  const targetUnit = to.unit;
  const authority = { basisType: null, geometryRatio: null, nodeScaleFactor: null, declaredMetersRatio: null };

  const declaredMetersRatio = sourceUnit !== null && targetUnit !== null
    ? targetUnit.metersPerUnit / sourceUnit.metersPerUnit
    : null;
  authority.declaredMetersRatio = declaredMetersRatio;

  let geometryRatio = null;
  if (from.geometry.compareModeType === 'DecodedStreams' && to.geometry.compareModeType === 'DecodedStreams') {
    const estimate = estimateUniformScaleRatio(from.geometry.bounds, to.geometry.bounds);
    if (estimate !== null && estimate.uniform) geometryRatio = estimate.ratio;
    authority.axisRatios = estimate === null ? null : estimate.axisRatios;
    authority.geometryUniform = estimate === null ? null : estimate.uniform;
  }
  authority.geometryRatio = geometryRatio;

  // The node scale is a *relative* fact between the two stages: a loader that reports the
  // same 100x root scale it received has not drifted, it has agreed.
  const nodeScaleFactor = targetUnit === null
    ? null
    : targetUnit.effectiveScaleFactor / (sourceUnit === null ? 1 : sourceUnit.effectiveScaleFactor);
  authority.nodeScaleFactor = nodeScaleFactor;
  authority.targetEffectiveScaleFactor = targetUnit === null ? null : targetUnit.effectiveScaleFactor;
  authority.sourceEffectiveScaleFactor = sourceUnit === null ? null : sourceUnit.effectiveScaleFactor;

  const basisType = geometryRatio !== null && !near(geometryRatio, 1, settings.scaleTolerance)
    ? 'DecodedGeometry'
    : nodeScaleFactor !== null && !near(nodeScaleFactor, 1, 1e-9)
      ? 'NodeTransform'
      : declaredMetersRatio !== null && !near(declaredMetersRatio, 1, settings.scaleTolerance)
        ? 'DeclaredUnit'
        : geometryRatio !== null
          ? 'DecodedGeometry'
          : 'DeclaredUnit';
  if (!UNIT_DRIFT_BASIS_TYPES.includes(basisType)) {
    throw new TypeError(`the unit authority ${basisType} is not part of the reported vocabulary`);
  }
  authority.basisType = basisType;

  const numberRatio = geometryRatio ?? 1;
  const scaleFactor = numberRatio * (nodeScaleFactor ?? 1) * (declaredMetersRatio ?? 1);
  authority.scaleFactor = scaleFactor;

  if (!near(scaleFactor, 1, settings.scaleTolerance)) {
    const directionType = scaleFactor > 1 ? 'SourceToTargetMagnification' : 'SourceToTargetMinification';
    findings.push(
      finding(
        DIFF_CODE_TYPES.unitScaleDrift,
        'Error',
        `the delivered asset measures ${scaleFactor}x the authored size ` +
          `(${directionType === 'SourceToTargetMagnification' ? 'magnified' : 'shrunk'} by ${scaleFactor}x); ` +
          'the coordinates, the unit declaration or both were rescaled',
        {
          driftType: UNIT_DRIFT_TYPES.scaleFactor,
          scaleFactor,
          driftFactor: scaleFactor,
          directionType,
          basisType: authority.basisType,
          geometryRatio,
          nodeScaleFactor,
          declaredMetersRatio,
          sourceMetersPerUnit: sourceUnit === null ? null : sourceUnit.metersPerUnit,
          sourceLengthUnitType: sourceUnit === null ? null : sourceUnit.lengthUnitType,
          targetMetersPerUnit: targetUnit === null ? null : targetUnit.metersPerUnit,
          targetLengthUnitType: targetUnit === null ? null : targetUnit.lengthUnitType,
          targetScaleAuthorityType: targetUnit === null ? null : targetUnit.scaleAuthorityType,
          axisRatios: authority.axisRatios ?? null,
          relativeTolerance: settings.scaleTolerance,
        },
      ),
    );
  }

  const axisFindings = compareAxisConvention(from, to, settings);
  findings.push(...axisFindings);

  return { findings, unitAuthority: authority, scaleFactor };
}

function compareAxisConvention(from, to, settings) {
  const findings = [];
  const sourceAxes = from.axes;
  const targetAxes = to.axes;
  if (sourceAxes === null || targetAxes === null) return findings;
  const conversion = targetAxes.conversionFromAuthoringType;
  const expectedUp = conversion === 'ZUpToYUp' ? 'Y' : sourceAxes.upAxisType;
  const expectedForward = conversion === 'ZUpToYUp' ? '+Z' : sourceAxes.forwardAxisType;
  const upDrifted = targetAxes.upAxisType !== expectedUp;
  const forwardDrifted = targetAxes.forwardAxisType !== expectedForward;
  if (upDrifted || forwardDrifted) {
    const detailType = conversion === 'ZUpToYUp' ? 'DeclaredConversionNotApplied' : 'UndeclaredAxisChange';
    findings.push(
      finding(
        DIFF_CODE_TYPES.unitScaleDrift,
        'Error',
        `the delivered asset is oriented up=${targetAxes.upAxisType} forward=${targetAxes.forwardAxisType}, ` +
          `expected up=${expectedUp} forward=${expectedForward} ` +
          `(authored up=${sourceAxes.upAxisType} forward=${sourceAxes.forwardAxisType}, ` +
          `declared conversion ${conversion})`,
        {
          driftType: UNIT_DRIFT_TYPES.axisOrientation,
          detailType,
          conversionFromAuthoringType: conversion,
          sourceAxes: {
            upAxisType: sourceAxes.upAxisType,
            forwardAxisType: sourceAxes.forwardAxisType,
            handednessType: sourceAxes.handednessType,
          },
          targetAxes: {
            upAxisType: targetAxes.upAxisType,
            forwardAxisType: targetAxes.forwardAxisType,
            handednessType: targetAxes.handednessType,
          },
          expectedAxes: { upAxisType: expectedUp, forwardAxisType: expectedForward },
          axisAuthorityType: targetAxes.authorityType,
          transformEpsilon: settings.transformEpsilon,
        },
      ),
    );
  }
  if (sourceAxes.handednessType !== targetAxes.handednessType) {
    findings.push(
      finding(
        DIFF_CODE_TYPES.unitScaleDrift,
        'Error',
        `the authored basis is ${sourceAxes.handednessType}-handed and the delivered basis is ${targetAxes.handednessType}-handed; ` +
          'a mirror cannot be repaired by rotating the asset and reverses triangle winding',
        {
          driftType: UNIT_DRIFT_TYPES.axisOrientation,
          detailType: 'HandednessFlipped',
          sourceHandednessType: sourceAxes.handednessType,
          targetHandednessType: targetAxes.handednessType,
        },
      ),
    );
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

function toComparablePrimitive(primitive) {
  return {
    primitiveIndex: primitive.primitiveIndex ?? 0,
    meshIndex: primitive.meshIndex ?? 0,
    meshName: primitive.meshName ?? null,
    modeType: primitive.modeType,
    materialIndex: primitive.materialIndex,
    triangleCount: primitive.triangleCount,
    cornerCount: primitive.cornerCount,
    sharedVertexCount: primitive.sharedVertexCount,
    hasNormals: primitive.hasNormals,
    positions: primitive.positions,
    normals: primitive.normals,
    uvChannels: primitive.uvChannelValues.map((entry) => ({ channel: entry.channel, values: entry.values })),
  };
}

function toComparableGeometry(geometry) {
  return {
    meshCount: geometry.meshCount,
    primitiveCount: geometry.primitiveCount,
    triangleCount: geometry.triangleCount,
    uvChannels: geometry.uvChannels,
    materialSlots: geometry.materialSlots,
    primitives: geometry.primitives.map(toComparablePrimitive),
  };
}

function scaleGeometryPositions(geometry, factor) {
  const primitives = geometry.primitives.map((primitive) => {
    if (primitive.positions === null) return primitive;
    return { ...primitive, positions: primitive.positions.map((value) => value * factor) };
  });
  const bounds = geometry.bounds === null
    ? null
    : {
        min: geometry.bounds.min.map((value) => value * factor),
        max: geometry.bounds.max.map((value) => value * factor),
      };
  return { ...geometry, primitives, bounds };
}

const DIFFERENCE_CODE_MAP = Object.freeze({
  PrimitiveCountMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'PrimitiveCountMismatch', severityType: 'Error' },
  TriangleCountMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'TriangleCountMismatch', severityType: 'Error' },
  VertexPositionMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'VertexPositionMismatch', severityType: 'Error' },
  TriangleMultisetMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'TriangleTopologyMismatch', severityType: 'Error' },
  NormalPresenceMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'NormalsLost', severityType: 'Error' },
  VertexNormalMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'VertexNormalDrift', severityType: 'Warning' },
  UvChannelCountMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'UvChannelLost', severityType: 'Error' },
  UvChannelMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'UvChannelLost', severityType: 'Error' },
  VertexUvMismatch: { codeType: DIFF_CODE_TYPES.geometryLoss, lossType: 'UvValueDrift', severityType: 'Warning' },
  MaterialSlotMismatch: {
    codeType: DIFF_CODE_TYPES.materialSemanticLoss,
    lossType: 'MaterialSlotRemapped',
    severityType: 'Error',
  },
});

function findingsFromGeometryComparison(comparison, options) {
  const findings = [];
  const grouped = new Map();
  for (const difference of comparison.differences) {
    const mapped = DIFFERENCE_CODE_MAP[difference.code] ?? {
      codeType: DIFF_CODE_TYPES.geometryLoss,
      lossType: difference.code,
      severityType: 'Warning',
    };
    const bucket = grouped.get(mapped.lossType) ?? { mapped, entries: [] };
    bucket.entries.push(difference);
    grouped.set(mapped.lossType, bucket);
  }
  for (const [lossType, bucket] of grouped.entries()) {
    findings.push(
      finding(
        bucket.mapped.codeType,
        bucket.mapped.severityType,
        `the decoded triangle streams differ: ${lossType} (${bucket.entries.length} differences)` +
          (lossType === 'UvChannelLost' ? '; a UV set present in the source is absent downstream' : '') +
          (lossType === 'NormalsLost' ? '; the source carried normals and the delivered mesh does not' : ''),
        {
          lossType,
          epsilon: comparison.epsilon,
          differenceCount: comparison.differenceCount,
          differenceCodeTypes: [...new Set(bucket.entries.map((entry) => entry.code))],
          reportedDifferences: bucket.entries.slice(0, options.maximumReportedDifferences),
          comparisonStatusType: comparison.statusType,
          triangleOrderType: comparison.triangleOrderType,
          truncated: comparison.truncated,
        },
      ),
    );
  }
  return findings;
}

function compareGeometryCounts(from, to) {
  const findings = [];
  const expected = from.geometry;
  const actual = to.geometry;
  if (expected.triangleCount !== actual.triangleCount) {
    findings.push(
      finding(
        DIFF_CODE_TYPES.geometryLoss,
        'Error',
        `the source declares ${expected.triangleCount} triangles, the delivered asset carries ${actual.triangleCount}`,
        {
          lossType: 'TriangleCountMismatch',
          compareModeType: 'SummaryOnly',
          expectedTriangleCount: expected.triangleCount,
          actualTriangleCount: actual.triangleCount,
        },
      ),
    );
  }
  if (expected.primitiveCount !== actual.primitiveCount) {
    findings.push(
      finding(
        DIFF_CODE_TYPES.geometryLoss,
        'Error',
        `the source declares ${expected.primitiveCount} primitives, the delivered asset carries ${actual.primitiveCount}`,
        {
          lossType: 'PrimitiveCountMismatch',
          compareModeType: 'SummaryOnly',
          expectedPrimitiveCount: expected.primitiveCount,
          actualPrimitiveCount: actual.primitiveCount,
        },
      ),
    );
  }
  if (expected.sharedVertexCount !== null && actual.sharedVertexCount !== null && expected.sharedVertexCount !== actual.sharedVertexCount) {
    findings.push(
      finding(
        DIFF_CODE_TYPES.geometryLoss,
        'Warning',
        `the shared vertex count moved from ${expected.sharedVertexCount} to ${actual.sharedVertexCount}; ` +
          'a differing split is a re-import artefact only when the corner streams still agree',
        {
          lossType: 'VertexCountMismatch',
          compareModeType: 'SummaryOnly',
          expectedSharedVertexCount: expected.sharedVertexCount,
          actualSharedVertexCount: actual.sharedVertexCount,
        },
      ),
    );
  }
  const lostChannels = expected.uvChannels.filter((channel) => !actual.uvChannels.includes(channel));
  if (lostChannels.length > 0) {
    findings.push(
      finding(
        DIFF_CODE_TYPES.geometryLoss,
        'Error',
        `UV channels ${lostChannels.join(', ')} are present in the source and absent downstream`,
        {
          lossType: 'UvChannelLost',
          compareModeType: 'SummaryOnly',
          expectedUvChannels: expected.uvChannels,
          actualUvChannels: actual.uvChannels,
          lostUvChannels: lostChannels,
        },
      ),
    );
  }
  if (expected.hasNormals === true && actual.hasNormals === false) {
    findings.push(
      finding(DIFF_CODE_TYPES.geometryLoss, 'Error', 'the source mesh carries normals and the delivered mesh does not', {
        lossType: 'NormalsLost',
        compareModeType: 'SummaryOnly',
        expectedHasNormals: true,
        actualHasNormals: false,
      }),
    );
  }
  return findings;
}

/**
 * Compare geometry, letting a uniform unit drift explain a uniform coordinate
 * difference.
 *
 * Order matters. A baked `100x` scale is a unit drift, not a modelling loss; if the
 * engine reported `VertexPositionMismatch` as well, a reader would be told to fix
 * geometry that is in fact correct. So the geometry streams are compared once, and
 * when that fails and a unit drift was already established, they are compared again
 * with the drift divided out. Only a difference that survives that retry is geometry
 * loss.
 */
export function compareGeometry(from, to, options = {}, unitContext = null) {
  const settings = optionSet(options);
  const bothDecoded = from.geometry.compareModeType === 'DecodedStreams' && to.geometry.compareModeType === 'DecodedStreams';
  if (!bothDecoded) {
    return { findings: compareGeometryCounts(from, to), comparison: null, normalizationAppliedType: 'NotApplicable' };
  }
  const expected = toComparableGeometry(from.geometry);
  const actual = toComparableGeometry(to.geometry);
  let comparison = compareDecodedGeometry(expected, actual, { epsilon: settings.epsilon });
  let normalizationAppliedType = 'None';
  let normalizationFactor = null;
  if (!comparison.geometryEquivalent && unitContext !== null && !near(unitContext.scaleFactor, 1, settings.scaleTolerance)) {
    normalizationFactor = 1 / unitContext.scaleFactor;
    const scaledActual = toComparableGeometry(scaleGeometryPositions(to.geometry, normalizationFactor));
    const retry = compareDecodedGeometry(expected, scaledActual, { epsilon: settings.epsilon });
    if (retry.geometryEquivalent) {
      comparison = retry;
      normalizationAppliedType = 'UnitDriftDividedOut';
    }
  }
  const findings = comparison.geometryEquivalent ? [] : findingsFromGeometryComparison(comparison, settings);
  return {
    findings,
    comparison,
    normalizationAppliedType,
    normalizationFactor,
  };
}

// ---------------------------------------------------------------------------------------------
// Hierarchy
// ---------------------------------------------------------------------------------------------

function compareTransforms(expectedTransform, actualTransform, settings) {
  const drifts = [];
  if (!vectorsNear(expectedTransform.translation, actualTransform.translation, 3, settings.transformEpsilon)) {
    drifts.push({ fieldType: 'Translation', expected: expectedTransform.translation, actual: actualTransform.translation });
  }
  if (!vectorsNear(expectedTransform.scale, actualTransform.scale, 3, settings.transformEpsilon)) {
    drifts.push({ fieldType: 'Scale', expected: expectedTransform.scale, actual: actualTransform.scale });
  }
  const angle = quaternionAngle(expectedTransform.rotationQuaternion, actualTransform.rotationQuaternion);
  if (angle > settings.rotationToleranceRadians) {
    drifts.push({
      fieldType: 'Rotation',
      expected: expectedTransform.rotationQuaternion,
      actual: actualTransform.rotationQuaternion,
      angleRadians: angle,
    });
  }
  return drifts;
}

/**
 * Compare the node tree, including the transform of every node.
 *
 * The source transform is first expressed in the basis the export delivered, using
 * the conversion the export declared. Without that step a Z-up source and a Y-up
 * container would look like a hierarchy full of rotation drift, which is exactly the
 * false accusation this work order forbids.
 *
 * A uniform scale on every node that equals an already established unit factor is not
 * reported as transform drift: it is the same loss, already named, and repeating it as
 * a second finding would send two teams to the same file.
 */
export function compareHierarchy(from, to, options = {}, unitContext = null) {
  const settings = optionSet(options);
  const findings = [];
  const sourceNodes = new Map(from.hierarchy.map((node) => [node.nodePath, node]));
  const targetNodes = new Map(to.hierarchy.map((node) => [node.nodePath, node]));
  const conversion = to.axes === null ? 'Identity' : to.axes.conversionFromAuthoringType;
  const unitScaleFactor = unitContext === null || unitContext === undefined ? null : unitContext.scaleFactor;

  for (const [nodePath, sourceNode] of sourceNodes.entries()) {
    const targetNode = targetNodes.get(nodePath);
    if (targetNode === undefined) {
      findings.push(
        finding(
          DIFF_CODE_TYPES.hierarchyMismatch,
          'Error',
          `node ${JSON.stringify(nodePath)} exists in the source and is absent downstream`,
          {
            mismatchType: 'MissingNode',
            nodePath,
            parentNodePath: sourceNode.parentNodePath,
            objectType: sourceNode.objectType,
            sourceNodeCount: sourceNodes.size,
            targetNodeCount: targetNodes.size,
          },
        ),
      );
      continue;
    }
    if (targetNode.objectType !== sourceNode.objectType) {
      findings.push(
        finding(
          DIFF_CODE_TYPES.hierarchyMismatch,
          'Error',
          `node ${JSON.stringify(nodePath)} is ${sourceNode.objectType} in the source and ${targetNode.objectType} downstream`,
          {
            mismatchType: 'ObjectTypeMismatch',
            nodePath,
            expectedObjectType: sourceNode.objectType,
            actualObjectType: targetNode.objectType,
          },
        ),
      );
    }
    if (targetNode.parentNodePath !== sourceNode.parentNodePath) {
      const flattened = sourceNode.parentNodePath !== null && targetNode.parentNodePath === null;
      findings.push(
        finding(
          DIFF_CODE_TYPES.hierarchyMismatch,
          'Error',
          flattened
            ? `node ${JSON.stringify(nodePath)} was flattened onto the root; its parent ${JSON.stringify(sourceNode.parentNodePath)} is gone`
            : `node ${JSON.stringify(nodePath)} moved from parent ${JSON.stringify(sourceNode.parentNodePath)} ` +
              `to ${JSON.stringify(targetNode.parentNodePath)}`,
          {
            mismatchType: flattened ? 'Flattened' : 'Reparented',
            nodePath,
            expectedParentNodePath: sourceNode.parentNodePath,
            actualParentNodePath: targetNode.parentNodePath,
          },
        ),
      );
    }
    const expectedTransform = expressInDeliveredBasis(sourceNode.transform, conversion);
    const drifts = compareTransforms(expectedTransform, targetNode.transform, settings);
    const explainedDriftTypes = [];
    const unexplainedDrifts = [];
    for (const drift of drifts) {
      if (
        drift.fieldType === 'Scale' &&
        unitScaleFactor !== null &&
        !near(unitScaleFactor, 1, settings.scaleTolerance) &&
        vectorsNear(
          expectedTransform.scale.map((value) => value * unitScaleFactor),
          targetNode.transform.scale,
          3,
          settings.transformEpsilon,
        )
      ) {
        explainedDriftTypes.push('Scale');
        continue;
      }
      unexplainedDrifts.push(drift);
    }
    if (unexplainedDrifts.length > 0) {
      findings.push(
        finding(
          DIFF_CODE_TYPES.hierarchyMismatch,
          'Warning',
          `node ${JSON.stringify(nodePath)} transform drifted in ${unexplainedDrifts.map((entry) => entry.fieldType).join(', ')}`,
          {
            mismatchType: 'TransformDrift',
            nodePath,
            drifts: unexplainedDrifts,
            explainedDriftTypes,
            explainedByUnitDrift: explainedDriftTypes.length > 0,
            unitScaleFactor,
            basisConversionType: conversion,
            transformEpsilon: settings.transformEpsilon,
            expectedTransform,
            actualTransform: targetNode.transform,
          },
        ),
      );
    }
  }
  for (const nodePath of targetNodes.keys()) {
    if (sourceNodes.has(nodePath)) continue;
    findings.push(
      finding(
        DIFF_CODE_TYPES.hierarchyMismatch,
        'Warning',
        `node ${JSON.stringify(nodePath)} exists downstream and was never declared by the source`,
        { mismatchType: 'UnexpectedNode', nodePath },
      ),
    );
  }
  return {
    findings,
    comparedNodeCount: sourceNodes.size,
    targetNodeCount: targetNodes.size,
    basisConversionType: conversion,
  };
}

// ---------------------------------------------------------------------------------------------
// Materials
// ---------------------------------------------------------------------------------------------

function channelFieldsDiffer(expected, actual) {
  const drifts = [];
  for (const field of ['contentDigest', 'colorSpaceType', 'uvChannel']) {
    if (expected[field] !== actual[field]) drifts.push({ fieldType: field, expected: expected[field], actual: actual[field] });
  }
  const expectedSampler = expected.sampler;
  const actualSampler = actual.sampler;
  if (expectedSampler !== null && actualSampler !== null) {
    for (const field of Object.keys(expectedSampler)) {
      if (expectedSampler[field] !== actualSampler[field]) {
        drifts.push({ fieldType: `sampler.${field}`, expected: expectedSampler[field], actual: actualSampler[field] });
      }
    }
  }
  for (const field of ['scale', 'strength']) {
    if (expected[field] !== null && actual[field] !== null && !near(expected[field], actual[field], 1e-5)) {
      drifts.push({ fieldType: field, expected: expected[field], actual: actual[field] });
    }
  }
  return drifts;
}

function channelLossType(channelType, fieldType) {
  if (fieldType === 'contentDigest') return 'TextureContentDrift';
  if (fieldType === 'colorSpaceType') return 'ColorSpaceDrift';
  if (fieldType === 'uvChannel') return 'UvChannelDrift';
  if (fieldType === 'scale') return 'NormalScaleDrift';
  if (fieldType === 'strength') return 'OcclusionStrengthDrift';
  if (fieldType.startsWith('sampler')) return 'SamplerDrift';
  return `${channelType}ChannelDrift`;
}

/**
 * Compare material slots and the presentation semantics they declare.
 *
 * The list is deliberately explicit rather than a deep diff: `alphaMode` going
 * `MASK -> OPAQUE` is a named loss (`AlphaMaskRegressed`) because it is the exact
 * regression that makes a masked leaf render as a solid card, and a generic "field
 * changed" entry would hide that behind a path.
 */
export function compareMaterials(from, to, options = {}) {
  const settings = optionSet(options);
  const findings = [];
  const sourceSlots = new Map(from.materials.map((material) => [material.slotIndex, material]));
  const targetSlots = new Map(to.materials.map((material) => [material.slotIndex, material]));

  for (const [slotIndex, expected] of sourceSlots.entries()) {
    const actual = targetSlots.get(slotIndex);
    if (actual === undefined) {
      const byName = from.materials.length > 0 && expected.materialName !== null
        ? [...targetSlots.values()].find((entry) => entry.materialName === expected.materialName)
        : undefined;
      findings.push(
        finding(
          DIFF_CODE_TYPES.materialSemanticLoss,
          'Error',
          `material slot ${slotIndex}${expected.materialName === null ? '' : ` (${expected.materialName})`} is absent downstream`,
          {
            lossType: 'MaterialSlotMissing',
            slotIndex,
            materialName: expected.materialName,
            materialNameStillPresent: byName !== undefined,
            sourceSlotCount: sourceSlots.size,
            targetSlotCount: targetSlots.size,
          },
        ),
      );
      continue;
    }
    if (expected.materialName !== null && actual.materialName !== null && expected.materialName !== actual.materialName) {
      findings.push(
        finding(
          DIFF_CODE_TYPES.materialSemanticLoss,
          'Warning',
          `material slot ${slotIndex} is named ${JSON.stringify(actual.materialName)} downstream, ` +
            `the source names it ${JSON.stringify(expected.materialName)}`,
          { lossType: 'MaterialNameChanged', slotIndex, expectedMaterialName: expected.materialName, actualMaterialName: actual.materialName },
        ),
      );
    }
    if (expected.alphaModeType !== actual.alphaModeType) {
      const maskRegressed = expected.alphaModeType === 'Mask' && actual.alphaModeType === 'Opaque';
      const blendLost = expected.alphaModeType === 'Blend' && actual.alphaModeType === 'Opaque';
      findings.push(
        finding(
          DIFF_CODE_TYPES.materialSemanticLoss,
          'Error',
          maskRegressed
            ? `slot ${slotIndex} declares AlphaMask (MASK at cutoff ${expected.alphaCutoff}) and the delivered asset carries ` +
              'OPAQUE; the cut-out is silently replaced by a solid surface'
            : blendLost
              ? `slot ${slotIndex} declares translucency (BLEND) and the delivered asset carries OPAQUE`
              : `slot ${slotIndex} declares ${expected.alphaModeType} transparency and the delivered asset carries ${actual.alphaModeType}`,
          {
            lossType: maskRegressed ? 'AlphaMaskRegressed' : blendLost ? 'TranslucencyLost' : 'AlphaModeRegressed',
            slotIndex,
            materialName: expected.materialName,
            expectedAlphaModeType: expected.alphaModeType,
            actualAlphaModeType: actual.alphaModeType,
            expectedAlphaCutoff: expected.alphaCutoff,
            actualAlphaCutoff: actual.alphaCutoff,
            requiredEffectType: maskRegressed ? 'AlphaMask' : blendLost ? 'TranslucentBlend' : null,
          },
        ),
      );
    } else if (expected.alphaModeType === 'Mask' && !near(expected.alphaCutoff, actual.alphaCutoff, 1e-6)) {
      findings.push(
        finding(
          DIFF_CODE_TYPES.materialSemanticLoss,
          'Error',
          `slot ${slotIndex} declares alphaCutoff ${expected.alphaCutoff}, the delivered asset carries ${actual.alphaCutoff}`,
          {
            lossType: 'AlphaCutoffDrifted',
            slotIndex,
            materialName: expected.materialName,
            expectedAlphaCutoff: expected.alphaCutoff,
            actualAlphaCutoff: actual.alphaCutoff,
          },
        ),
      );
    }
    if (expected.doubleSided && !actual.doubleSided) {
      findings.push(
        finding(
          DIFF_CODE_TYPES.materialSemanticLoss,
          'Error',
          `slot ${slotIndex} is double sided in the source and single sided downstream; the back faces are gone`,
          { lossType: 'DoubleSidedLost', slotIndex, materialName: expected.materialName, requiredEffectType: 'DoubleSided' },
        ),
      );
    }
    const expectedEmissive = expected.emissiveFactor ?? [0, 0, 0];
    const actualEmissive = actual.emissiveFactor ?? [0, 0, 0];
    const expectedEmissiveSum = expectedEmissive.reduce((total, value) => total + Math.abs(value), 0);
    const actualEmissiveSum = actualEmissive.reduce((total, value) => total + Math.abs(value), 0);
    if (expectedEmissiveSum > settings.factorEpsilon && actualEmissiveSum <= settings.factorEpsilon) {
      findings.push(
        finding(DIFF_CODE_TYPES.materialSemanticLoss, 'Error', `slot ${slotIndex} is emissive in the source and dark downstream`, {
          lossType: 'EmissiveLost',
          slotIndex,
          materialName: expected.materialName,
          expectedEmissiveFactor: expected.emissiveFactor,
          actualEmissiveFactor: actual.emissiveFactor,
          requiredEffectType: 'Emissive',
        }),
      );
    } else if (expectedEmissiveSum > settings.factorEpsilon && !vectorsNear(expectedEmissive, actualEmissive, 3, settings.factorEpsilon)) {
      findings.push(
        finding(DIFF_CODE_TYPES.materialSemanticLoss, 'Warning', `slot ${slotIndex} emissive factor drifted`, {
          lossType: 'EmissiveFactorDrift',
          slotIndex,
          expectedEmissiveFactor: expected.emissiveFactor,
          actualEmissiveFactor: actual.emissiveFactor,
        }),
      );
    }
    if (expected.baseColorFactor !== null && actual.baseColorFactor !== null) {
      const length = expected.alphaModeType === 'Blend' ? 4 : 3;
      if (!vectorsNear(expected.baseColorFactor, actual.baseColorFactor, length, settings.factorEpsilon)) {
        findings.push(
          finding(DIFF_CODE_TYPES.materialSemanticLoss, 'Warning', `slot ${slotIndex} base colour factor drifted`, {
            lossType: 'BaseColorFactorDrift',
            slotIndex,
            expectedBaseColorFactor: expected.baseColorFactor,
            actualBaseColorFactor: actual.baseColorFactor,
            comparedComponentCount: length,
          }),
        );
      }
    }
    const factorDrift = [];
    if (expected.metallicFactor !== null && actual.metallicFactor !== null && !near(expected.metallicFactor, actual.metallicFactor, settings.factorEpsilon)) {
      factorDrift.push({ fieldType: 'metallicFactor', expected: expected.metallicFactor, actual: actual.metallicFactor });
    }
    if (expected.roughnessFactor !== null && actual.roughnessFactor !== null && !near(expected.roughnessFactor, actual.roughnessFactor, settings.factorEpsilon)) {
      factorDrift.push({ fieldType: 'roughnessFactor', expected: expected.roughnessFactor, actual: actual.roughnessFactor });
    }
    if (factorDrift.length > 0) {
      findings.push(
        finding(
          DIFF_CODE_TYPES.materialSemanticLoss,
          'Warning',
          `slot ${slotIndex} metallic/roughness channel drifted (${factorDrift.map((entry) => entry.fieldType).join(', ')})`,
          { lossType: 'MetallicRoughnessFactorDrift', slotIndex, drifts: factorDrift },
        ),
      );
    }
    for (const channelType of TEXTURE_CHANNEL_TYPES) {
      const expectedChannel = expected.channels[channelType];
      if (expectedChannel === undefined) continue;
      const actualChannel = actual.channels[channelType];
      if (actualChannel === undefined) {
        findings.push(
          finding(
            DIFF_CODE_TYPES.materialSemanticLoss,
            'Error',
            `slot ${slotIndex} declares a ${channelType} texture and the delivered material has none` +
              (channelType === 'Normal' ? '; the surface shading loses its normal detail' : '') +
              (channelType === 'MetallicRoughness' ? '; the metallic/roughness channels are lost' : ''),
            {
              lossType: `${channelType}ChannelLost`,
              slotIndex,
              materialName: expected.materialName,
              channelType,
              expectedContentDigest: expectedChannel.contentDigest,
              expectedColorSpaceType: expectedChannel.colorSpaceType,
              requiredEffectType: channelType === 'Normal' ? 'NormalMapping' : channelType === 'Emissive' ? 'Emissive' : null,
            },
          ),
        );
        continue;
      }
      const drifts = channelFieldsDiffer(expectedChannel, actualChannel);
      for (const drift of drifts) {
        const lossType = channelLossType(channelType, drift.fieldType);
        findings.push(
          finding(
            DIFF_CODE_TYPES.materialSemanticLoss,
            drift.fieldType === 'uvChannel' || drift.fieldType === 'sampler.minFilter' || drift.fieldType === 'sampler.magFilter'
              ? 'Warning'
              : 'Error',
            `slot ${slotIndex} ${channelType} ${drift.fieldType} changed from ${JSON.stringify(drift.expected)} ` +
              `to ${JSON.stringify(drift.actual)}`,
            {
              lossType,
              slotIndex,
              materialName: expected.materialName,
              channelType,
              fieldType: drift.fieldType,
              expected: drift.expected,
              actual: drift.actual,
              impliedColorSpaceType: CHANNEL_COLOR_SPACES[channelType],
            },
          ),
        );
      }
    }
    for (const channelType of Object.keys(actual.channels)) {
      if (expected.channels[channelType] !== undefined) continue;
      findings.push(
        finding(
          DIFF_CODE_TYPES.materialSemanticLoss,
          'Warning',
          `slot ${slotIndex} carries a ${channelType} texture the source never declared`,
          { lossType: 'UnexpectedChannel', slotIndex, channelType },
        ),
      );
    }
  }

  for (const slotIndex of targetSlots.keys()) {
    if (sourceSlots.has(slotIndex)) continue;
    findings.push(
      finding(DIFF_CODE_TYPES.materialSemanticLoss, 'Warning', `the delivered asset carries an extra material slot ${slotIndex}`, {
        lossType: 'MaterialSlotRemapped',
        slotIndex,
      }),
    );
  }

  return { findings, comparedSlotCount: sourceSlots.size, targetSlotCount: targetSlots.size };
}

// ---------------------------------------------------------------------------------------------
// What the runtime actually did
// ---------------------------------------------------------------------------------------------

function compareObservedHierarchy(loadStage, observationStage) {
  const findings = [];
  if (observationStage.hierarchy.length === 0) return findings;
  const rendered = new Set(observationStage.hierarchy.map((node) => node.nodePath));
  for (const node of loadStage.hierarchy) {
    if (rendered.has(node.nodePath)) continue;
    findings.push(
      finding(
        DIFF_CODE_TYPES.hierarchyMismatch,
        'Error',
        `entity ${JSON.stringify(node.nodePath)} is present in the loaded state and absent from the observed frame`,
        {
          mismatchType: 'NotRendered',
          nodePath: node.nodePath,
          objectType: node.objectType,
          loadedNodeCount: loadStage.hierarchy.length,
          observedNodeCount: observationStage.hierarchy.length,
        },
      ),
    );
  }
  return findings;
}

function compareObservedEffects(loadStage, observationStage) {
  const findings = [];
  const declared = loadStage.effectTypes.length > 0
    ? loadStage.effectTypes
    : deriveEffectTypes(loadStage.materials, { declaredEffectTypes: [] });
  if (observationStage.effectTypes.length === 0) return findings;
  for (const effectType of declared) {
    if (observationStage.effectTypes.includes(effectType)) continue;
    findings.push(
      finding(
        DIFF_CODE_TYPES.materialSemanticLoss,
        'Error',
        `the loaded state carries ${effectType} and the observed frame does not show it`,
        {
          lossType: 'EffectNotObserved',
          effectType,
          loadedEffectTypes: declared,
          observedEffectTypes: observationStage.effectTypes,
          observedBy: 'RuntimeObservation',
        },
      ),
    );
  }
  return findings;
}

/**
 * Compare the last executed pair when one of the two runtime stages is missing.
 *
 * A load observation and a render observation are different evidence, so the
 * comparison here is limited to what both actually assert: what is present, what it
 * looks like, and how much geometry was drawn.
 */
export function compareRuntimeObservation(loadStage, observationStage, options = {}) {
  const settings = optionSet(options);
  const findings = [
    ...compareObservedHierarchy(loadStage, observationStage),
    ...compareObservedEffects(loadStage, observationStage),
  ];
  // A render observation reports what was drawn, not a material table. Comparing a
  // material list the observation never declared would report every slot as missing,
  // so the material comparison only runs when the observation actually carries one.
  let comparedSlotCount = 0;
  if (observationStage.materials.length > 0) {
    const materialComparison = compareMaterials(loadStage, observationStage, settings);
    findings.push(...materialComparison.findings);
    comparedSlotCount = materialComparison.comparedSlotCount;
  }
  const expectedTriangles = loadStage.geometry.drawnTriangleCount ?? loadStage.geometry.triangleCount;
  const actualTriangles = observationStage.geometry.drawnTriangleCount;
  if (actualTriangles !== null && expectedTriangles !== null && actualTriangles !== expectedTriangles) {
    findings.push(
      finding(
        DIFF_CODE_TYPES.geometryLoss,
        'Warning',
        `the loaded state declares ${expectedTriangles} triangles and the observed frame drew ${actualTriangles}`,
        {
          lossType: 'DrawnTriangleCountMismatch',
          compareModeType: 'SummaryOnly',
          expectedDrawnTriangleCount: expectedTriangles,
          actualDrawnTriangleCount: actualTriangles,
          note: 'a drawn count below the loaded count may be culling; it is a warning, not a geometry loss',
        },
      ),
    );
  }
  return { findings, comparedSlotCount };
}

// ---------------------------------------------------------------------------------------------
// Frame integrity: the source frame may never masquerade as a runtime frame
// ---------------------------------------------------------------------------------------------

/**
 * Check that a runtime observation is bound to frames that are really its own.
 *
 * Two failures are possible and both are fatal to the audit:
 *
 *   * the observation cites no frame at all, so nothing ties it to a real run;
 *   * the observation cites a frame digest that is already a *source* frame. A
 *     render of the approved source is not a runtime observation, and accepting it
 *     would make every later comparison agree with the source by construction.
 */
export function checkObservationIntegrity(sourceStage, observationStage) {
  if (observationStage === null || observationStage.stageStatusType !== 'Executed') {
    return { statusType: 'NotApplicable', codeType: null, finding: null, checkedDigestCount: 0 };
  }
  const runtimeFrames = observationStage.frames.filter((frame) => frame.roleType === 'Runtime');
  if (runtimeFrames.length === 0) {
    return {
      statusType: 'Rejected',
      codeType: DIFF_CODE_TYPES.runtimeObservationUnbound,
      checkedDigestCount: observationStage.frames.length,
      finding: finding(
        DIFF_CODE_TYPES.runtimeObservationUnbound,
        'Error',
        'the runtime observation cites no frame with roleType Runtime; an observation without a bound frame is not evidence',
        {
          declaredFrameCount: observationStage.frames.length,
          declaredFrameRoleTypes: observationStage.frames.map((frame) => frame.roleType),
          sourceFrameCount: sourceStage.frames.length,
        },
      ),
    };
  }
  const sourceDigests = new Map(sourceStage.frames.map((frame) => [frame.digest, frame]));
  const masquerading = runtimeFrames.filter((frame) => sourceDigests.has(frame.digest));
  if (masquerading.length > 0) {
    return {
      statusType: 'Rejected',
      codeType: DIFF_CODE_TYPES.sourceFrameMasqueradingAsRuntime,
      checkedDigestCount: runtimeFrames.length,
      finding: finding(
        DIFF_CODE_TYPES.sourceFrameMasqueradingAsRuntime,
        'Error',
        `frame ${JSON.stringify(masquerading[0].frameId)} is declared as a Runtime observation while its digest is ` +
          'byte identical to an approved source frame; a render of the source is not a runtime observation',
        {
          masqueradingFrameIds: masquerading.map((frame) => frame.frameId),
          masqueradingDigests: masquerading.map((frame) => frame.digest),
          sourceFrameIds: [...sourceDigests.values()].map((frame) => frame.frameId),
          runtimeFrameCount: runtimeFrames.length,
          runtimeProcessIds: [...new Set(runtimeFrames.map((frame) => frame.runtimeProcessId).filter((value) => value !== null))],
        },
      ),
    };
  }
  return { statusType: 'Bound', codeType: null, finding: null, checkedDigestCount: runtimeFrames.length };
}

// ---------------------------------------------------------------------------------------------
// Pair and delivery comparison
// ---------------------------------------------------------------------------------------------

/** Compare one adjacent pair of executed stages. */
export function diffStagePair(options = {}) {
  const from = options.from;
  const to = options.to;
  if (from === undefined || to === undefined) {
    throw new TypeError('diffStagePair requires a from stage and a to stage');
  }
  if (from.stageStatusType !== 'Executed' || to.stageStatusType !== 'Executed') {
    throw new TypeError('diffStagePair compares executed stages only; a not executed stage has no values to compare');
  }
  const settings = optionSet(options);
  const pairType = `${from.stageType}To${to.stageType}`;
  const attributionType = ATTRIBUTION_BY_PAIR[pairType] ?? 'NotExecutedUnknown';

  // A pair that ends at the render observation is not a container-to-container
  // comparison: the observation asserts what was drawn, not a scene graph with
  // units and transforms. Comparing it with the generic rules would invent drift
  // out of fields the observation never claimed to have.
  const observationPair = to.stageType === 'RuntimeObservation';
  let findings;
  let unitAuthority = null;
  let hierarchy = { comparedNodeCount: from.hierarchy.length, targetNodeCount: to.hierarchy.length, basisConversionType: null };
  let geometry = {
    compareModeType: bothDecoded(from, to) ? 'DecodedStreams' : 'SummaryOnly',
    comparisonStatusType: 'NotRun',
    normalizationAppliedType: 'NotApplicable',
    normalizationFactor: null,
    expectedTriangleCount: from.geometry.triangleCount,
    actualTriangleCount: to.geometry.triangleCount,
  };
  let materials = { comparedSlotCount: from.materials.length, targetSlotCount: to.materials.length };

  if (observationPair) {
    const observationResult = compareRuntimeObservation(from, to, settings);
    findings = observationResult.findings;
    materials = {
      comparedSlotCount: observationResult.comparedSlotCount,
      targetSlotCount: to.materials.length,
    };
  } else {
    const unitResult = compareUnitAndAxes(from, to, settings);
    const hierarchyResult = compareHierarchy(from, to, settings, { scaleFactor: unitResult.scaleFactor });
    const geometryResult = compareGeometry(from, to, settings, { scaleFactor: unitResult.scaleFactor });
    const materialResult = compareMaterials(from, to, settings);
    findings = [
      ...unitResult.findings,
      ...hierarchyResult.findings,
      ...geometryResult.findings,
      ...materialResult.findings,
    ];
    unitAuthority = unitResult.unitAuthority;
    hierarchy = {
      comparedNodeCount: hierarchyResult.comparedNodeCount,
      targetNodeCount: hierarchyResult.targetNodeCount,
      basisConversionType: hierarchyResult.basisConversionType,
    };
    geometry = {
      ...geometry,
      comparisonStatusType: geometryResult.comparison === null ? 'NotRun' : geometryResult.comparison.statusType,
      normalizationAppliedType: geometryResult.normalizationAppliedType,
      normalizationFactor: geometryResult.normalizationFactor ?? null,
    };
    materials = {
      comparedSlotCount: materialResult.comparedSlotCount,
      targetSlotCount: materialResult.targetSlotCount,
    };
  }

  const tagged = findings.map((entry) => ({
    ...entry,
    pairType,
    fromStageType: from.stageType,
    toStageType: to.stageType,
    attributionType,
    attributionBasisType: 'Direct',
    rootCauseAttributionType: null,
  }));

  return {
    pairType,
    fromStageType: from.stageType,
    toStageType: to.stageType,
    statusType: tagged.some((entry) => entry.severityType === 'Error') ? 'Different' : 'Consistent',
    attributionType,
    findings: tagged,
    unitAuthority,
    hierarchy,
    geometry,
    materials,
  };
}

function bothDecoded(from, to) {
  return from.geometry.compareModeType === 'DecodedStreams' && to.geometry.compareModeType === 'DecodedStreams';
}

/**
 * Compare the whole delivery and attribute the outcome.
 *
 * Attribution is assigned once per finding, from the pair it was observed at, and
 * then deferred upstream when an earlier pair already diverged. That ordering is the
 * whole point: blaming the loader for a node the exporter never wrote would send the
 * fix to the wrong team, and blaming the renderer for a stage nobody ran is worse.
 */
export function diffDeliveryStages(options = {}) {
  const stages = options.stages ?? {};
  const settings = optionSet(options);
  const executed = STAGE_TYPES.filter((stageType) => {
    const stage = stages[stageType];
    return stage !== undefined && stage !== null && stage.stageStatusType === 'Executed';
  });
  const missingStages = STAGE_TYPES.filter((stageType) => !executed.includes(stageType));
  const rendererBlameForbidden = missingStages.includes('RuntimeLoad') || missingStages.includes('RuntimeObservation');

  const pairs = [];
  for (let index = 0; index + 1 < executed.length; index += 1) {
    pairs.push(diffStagePair({ from: stages[executed[index]], to: stages[executed[index + 1]], ...settings }));
  }

  const divergedIndex = pairs.findIndex((pair) => pair.statusType === 'Different');
  const findings = [];
  for (const [pairIndex, pair] of pairs.entries()) {
    for (const entry of pair.findings) {
      let attributionType = entry.attributionType;
      let attributionBasisType = 'Direct';
      if (attributionType === 'RuntimeRendererObservationDiff' && rendererBlameForbidden) {
        attributionType = 'NotExecutedUnknown';
        attributionBasisType = 'RendererBlameForbidden';
      }
      if (divergedIndex !== -1 && pairIndex > divergedIndex) {
        attributionType = pairs[divergedIndex].attributionType;
        attributionBasisType = 'DeferredToUpstreamPair';
      }
      if (attributionType === 'RuntimeRendererObservationDiff' && rendererBlameForbidden) {
        attributionType = 'NotExecutedUnknown';
        attributionBasisType = 'RendererBlameForbidden';
      }
      findings.push({
        ...entry,
        attributionType,
        attributionBasisType,
        rootCauseAttributionType: divergedIndex === -1 ? null : pairs[divergedIndex].attributionType,
        rootCausePairType: divergedIndex === -1 ? null : pairs[divergedIndex].pairType,
      });
    }
  }

  const errorFindings = findings.filter((entry) => entry.severityType === 'Error');
  const warningFindings = findings.filter((entry) => entry.severityType === 'Warning');
  const firstDiverged = divergedIndex === -1 ? null : pairs[divergedIndex];

  return {
    statusType: errorFindings.length > 0 ? 'LossAttributed' : warningFindings.length > 0 ? 'VerifiedWithWarnings' : 'Verified',
    executedStageTypes: executed,
    missingStageTypes: missingStages,
    rendererBlameForbidden,
    pairs: pairs.map((pair) => ({
      pairType: pair.pairType,
      fromStageType: pair.fromStageType,
      toStageType: pair.toStageType,
      statusType: pair.statusType,
      attributionType: pair.attributionType,
      findingCount: pair.findings.length,
      unitAuthority: pair.unitAuthority,
      hierarchy: pair.hierarchy,
      geometry: pair.geometry,
      materials: pair.materials,
    })),
    findings,
    counts: { errorCount: errorFindings.length, warningCount: warningFindings.length },
    codeTypes: [...new Set(findings.map((entry) => entry.codeType))].sort(),
    lossTypes: [...new Set(findings.map((entry) => entry.detail?.lossType ?? entry.detail?.driftType ?? entry.detail?.mismatchType).filter(Boolean))].sort(),
    attribution: {
      attributionType: firstDiverged === null ? null : firstDiverged.attributionType,
      blamedStageType: firstDiverged === null ? null : firstDiverged.toStageType,
      pairType: firstDiverged === null ? null : firstDiverged.pairType,
      basisType: 'FirstDivergingExecutedPair',
      rendererBlameForbidden,
      candidateAttributionTypes: firstDiverged === null
        ? []
        : firstDiverged.attributionType === 'NotExecutedUnknown'
          ? ['LoaderAdapterLoss', 'RuntimeRendererObservationDiff']
          : [firstDiverged.attributionType],
      note: firstDiverged === null
        ? 'every executed pair agreed; nothing is attributed'
        : firstDiverged.attributionType === 'ExportCompilerLoss'
          ? 'the export readback already disagrees with the source, so the compiler is investigated first'
          : firstDiverged.attributionType === 'LoaderAdapterLoss'
            ? 'the export agrees with the source and the loaded state does not, so the loader adapter is investigated'
            : firstDiverged.attributionType === 'RuntimeRendererObservationDiff'
              ? 'the export and the loaded state agree and the observed frame does not, so live rendering is investigated'
              : 'the stage boundary that would separate the loader from the renderer was not executed, so nothing is blamed',
    },
    warnings: warningsForMissingStages(missingStages, rendererBlameForbidden),
  };
}

/**
 * The warnings every answer carries about the stages that were not executed.
 *
 * Exported because the audit has paths that stop before any comparison exists (an
 * unapproved source, a suspended capability gate, a source only project) and those
 * answers still have to say which stages are unknown and that the renderer may not be
 * blamed.
 */
export function warningsForMissingStages(missingStages, rendererBlameForbidden) {
  const warnings = [];
  for (const stageType of missingStages) {
    warnings.push({
      codeType: 'StageNotExecuted',
      severityType: 'Warning',
      stageType,
      stageStatusType: 'NotExecutedUnknown',
      message: `${stageType} was not executed; its values are unknown and no conclusion may be drawn from them`,
    });
  }
  if (rendererBlameForbidden) {
    warnings.push({
      codeType: 'RendererBlameForbidden',
      severityType: 'Warning',
      stageStatusType: 'NotExecutedUnknown',
      message:
        'RuntimeLoad and RuntimeObservation are not both executed, so no finding may be attributed to the renderer; ' +
        'rendererBlameForbidden is part of every answer produced from these stages',
    });
  }
  return warnings;
}
