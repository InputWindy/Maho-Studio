// Deterministic, explainable candidate viewpoint generation.
//
// The proposer never authorises anything. It reads a coverage measurement, finds
// the gaps that measurement actually proved, and returns camera poses that would
// close them, each carrying a measured prediction (visible ratio, covered
// directions, remaining occlusions) and a reason a host can put in front of a
// director. Every proposal is tagged `RequiresHostApproval`; nothing here renders,
// opens a file or touches an approved revision.
//
// Two modes, driven only by what the request declares:
//
//   * route mode - the request has an entry / turns / approach / arrival polyline.
//     The proposer walks it, measures curvature from the polyline itself, and
//     proposes viewpoints at the entry, at turns, on the approach, at the
//     arrival; then it adds the two gap-driven reasons (occlusion avoidance and
//     backside coverage) that a route alone cannot express;
//   * static mode - no route. The proposer derives viewer directions from the
//     uncovered spherical sectors of each target (front / side / back / high /
//     low) and poses cameras on that sector at a distance derived from the
//     target's own bounding sphere, the optics and the declared fill fraction.
//
// A pose is only proposed when a real ray cast from it reports at least one
// visible sample. The predicted numbers are produced by the same kernel the
// measurement uses, so a host can re-run them; the Blender entry point can also
// verify a proposed pose against the real scene without modifying it.

import {
  AUTHORIZATION_STATUS_TYPES,
  COVERAGE_SCHEMA_VERSION,
  PROPOSAL_REASON_TYPES,
  computeCameraPoseDigest,
  computeCoverageRequestDigest,
  normalizeCoverageRequest,
} from './schema.mjs';
import {
  add,
  buildBvh,
  classifyViewpointDirection,
  createCameraBasis,
  dot,
  length,
  measureSamplesAgainstScene,
  multiply,
  normalize,
  normalizeTriangles,
  projectPointsToImage,
  sampleSurfacePoints,
  sensorHalfAngles,
  subtract,
} from './visibility_kernel.mjs';

export const PROPOSAL_SCHEMA_VERSION = '1.0.0';

/** Width of the deterministic azimuth lattice used to search for an unoccluded direction. */
export const PROBE_AZIMUTH_COUNT = 12;

/** Elevations probed on every azimuth; the sector rules live in the kernel. */
export const PROBE_ELEVATIONS_DEGREES = Object.freeze([-20, 12, 40, 62]);

const REASON_PRIORITY = Object.freeze([
  'OcclusionAvoidance',
  'BacksideCoverage',
  'UncoveredDirection',
  'EntryShift',
  'CurvatureTurn',
  'Approach',
  'Arrival',
  'ScaleDetail',
]);

const DIRECTION_PROBES = Object.freeze({
  Front: { azimuths: [-30, 0, 30], elevations: [12, 32] },
  Side: { azimuths: [65, 90, 115, -65, -90, -115], elevations: [12, 32] },
  Back: { azimuths: [150, 165, 180, 195, 210], elevations: [12, 32, 48] },
  High: { azimuths: [0, 45, 90, 135, 180, -135, -90, -45], elevations: [50, 62] },
  Low: { azimuths: [0, 90, 180, -90], elevations: [-20] },
});

const DIRECTION_REGION_TYPES = Object.freeze({
  Front: 'FrontHemisphereUncovered',
  Side: 'SideCoverageMissing',
  Back: 'BackHemisphereUncovered',
  High: 'HighAngleUncovered',
  Low: 'LowAngleUncovered',
});

function radians(degrees) {
  return (degrees * Math.PI) / 180;
}

function degrees(radiansValue) {
  return (radiansValue * 180) / Math.PI;
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), maximum);
}

export class CoverageProposalError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'CoverageProposalError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// Geometry and pose helpers
// ---------------------------------------------------------------------------------------------

function chooseUpVector(forward, preferredUp, fallbackUp) {
  if (Math.abs(dot(forward, preferredUp)) <= 0.999) return [...preferredUp];
  if (Math.abs(dot(forward, fallbackUp)) <= 0.999) return [...fallbackUp];
  return [1, 0, 0];
}

function makePose(location, lookAtPoint, preferredUp, fallbackUp, optics) {
  const forward = normalize(subtract(lookAtPoint, location));
  const upVector = chooseUpVector(forward, preferredUp, fallbackUp);
  return {
    location: [...location],
    lookAtPoint: [...lookAtPoint],
    upVector,
    focalLengthMm: optics.focalLengthMm,
    sensorWidthMm: optics.sensorWidthMm,
    sensorHeightMm: optics.sensorHeightMm,
    sensorFitType: optics.sensorFitType,
    clipStart: optics.clipStart,
    clipEnd: optics.clipEnd,
  };
}

function targetCenter(bounds) {
  return [(bounds.min[0] + bounds.max[0]) / 2, (bounds.min[1] + bounds.max[1]) / 2, (bounds.min[2] + bounds.max[2]) / 2];
}

function targetRadius(bounds) {
  return length(subtract(bounds.max, bounds.min)) / 2;
}

function distanceForTarget(bounds, optics, resolution, fillFraction) {
  const radius = Math.max(targetRadius(bounds), 1e-6);
  const { tanX, tanY } = sensorHalfAngles(optics, resolution);
  const halfFov = Math.atan(Math.min(tanX, tanY));
  if (!(halfFov > 0)) throw new CoverageProposalError('coverage.proposal-optics', 'the target optics produce a degenerate field of view');
  return radius / (Math.tan(halfFov) * clamp(fillFraction, 0.01, 1));
}

function directionOnSphere(orientation, azimuthDegrees, elevationDegrees) {
  const azimuth = radians(azimuthDegrees);
  const elevation = radians(elevationDegrees);
  const horizontal = add(
    multiply(orientation.frontAxis, Math.cos(azimuth)),
    multiply(orientation.rightAxis, Math.sin(azimuth)),
  );
  return normalize(add(multiply(horizontal, Math.cos(elevation)), multiply(orientation.upAxis, Math.sin(elevation))));
}

function poseOnSphere(targetInfo, azimuthDegrees, elevationDegrees, distance, optics) {
  const direction = directionOnSphere(targetInfo.orientation, azimuthDegrees, elevationDegrees);
  const location = add(targetInfo.centroid, multiply(direction, distance));
  return makePose(location, targetInfo.centroid, targetInfo.orientation.upAxis, targetInfo.orientation.frontAxis, optics);
}

// ---------------------------------------------------------------------------------------------
// Probing one pose with the real kernel
// ---------------------------------------------------------------------------------------------

function aggregateProposalOcclusions(outcomes, totalSamples) {
  const buckets = new Map();
  for (const outcome of outcomes) {
    if (outcome.statusType !== 'Occluded') continue;
    let bucket = buckets.get(outcome.firstHitObject);
    if (!bucket) {
      bucket = { firstHitObject: outcome.firstHitObject, firstHitDistance: outcome.firstHitDistance, targetDistance: outcome.targetDistance, occludedSampleCount: 0 };
      buckets.set(outcome.firstHitObject, bucket);
    }
    bucket.occludedSampleCount += 1;
    if (outcome.firstHitDistance < bucket.firstHitDistance) {
      bucket.firstHitDistance = outcome.firstHitDistance;
      bucket.targetDistance = outcome.targetDistance;
    }
  }
  return [...buckets.values()]
    .sort((left, right) => (left.firstHitObject < right.firstHitObject ? -1 : 1))
    .map((bucket) => ({ ...bucket, occludedRatio: totalSamples > 0 ? bucket.occludedSampleCount / totalSamples : 0 }));
}

function probePose({ pose, resolution, targetInfo, bvh }) {
  const camera = createCameraBasis(pose, resolution);
  const outcomes = measureSamplesAgainstScene({ camera, samples: targetInfo.samples, target: targetInfo, bvh });
  let visibleSampleCount = 0;
  let occludedSampleCount = 0;
  let selfOccludedSampleCount = 0;
  let outsideFrustumSampleCount = 0;
  for (const outcome of outcomes) {
    if (outcome.statusType === 'Visible') visibleSampleCount += 1;
    else if (outcome.statusType === 'Occluded') occludedSampleCount += 1;
    else if (outcome.statusType === 'SelfOccluded') selfOccludedSampleCount += 1;
    else if (outcome.statusType === 'OutsideFrustum') outsideFrustumSampleCount += 1;
  }
  const direction = classifyViewpointDirection(camera.position, targetInfo.centroid, targetInfo.orientation);
  const projection = projectPointsToImage(
    camera,
    targetInfo.samples.map((sample) => sample.point),
    resolution,
  );
  return {
    visibleSampleCount,
    visibleRatio: targetInfo.samples.length > 0 ? visibleSampleCount / targetInfo.samples.length : 0,
    occludedSampleCount,
    selfOccludedSampleCount,
    outsideFrustumSampleCount,
    unoccluded: occludedSampleCount === 0,
    directionTypes: direction.directionTypes,
    azimuthDegrees: direction.azimuthDegrees,
    elevationDegrees: direction.elevationDegrees,
    screenFraction: projection.screenFraction,
    occlusions: aggregateProposalOcclusions(outcomes, targetInfo.samples.length),
  };
}

// ---------------------------------------------------------------------------------------------
// Turning a probe into a proposal
// ---------------------------------------------------------------------------------------------

function resolveRegionTypes(target, predicted) {
  const regionTypes = [];
  const addRegion = (regionType) => {
    if (!regionTypes.includes(regionType)) regionTypes.push(regionType);
  };
  for (const directionType of predicted.directionTypes) {
    if (target.uncoveredDirectionTypes.includes(directionType)) addRegion(DIRECTION_REGION_TYPES[directionType]);
  }
  if (target.uncoveredRegionTypes.includes('InsufficientViewCount')) addRegion('InsufficientViewCount');
  if (target.uncoveredRegionTypes.includes('OccludedRegion') && predicted.unoccluded && predicted.visibleSampleCount > 0) {
    addRegion('OccludedRegion');
  }
  if (target.uncoveredRegionTypes.includes('TargetNotVisible') && predicted.visibleSampleCount > 0) addRegion('TargetNotVisible');
  if (target.uncoveredRegionTypes.includes('VisibleRatioBelowRequired') && predicted.visibleSampleCount > 0) {
    // A single extra view closes this region only if the target is small enough
    // for one frame; the measured ratio decides, not the intent.
    if (predicted.visibleRatio >= target.requiredVisibleRatio) addRegion('VisibleRatioBelowRequired');
  }
  return regionTypes;
}

function createProposal({ reasonType, target, pose, predicted, resolution, routeContext, justification }) {
  if (!PROPOSAL_REASON_TYPES.includes(reasonType)) {
    throw new CoverageProposalError('coverage.proposal-reason', `unknown proposal reason ${reasonType}`);
  }
  if (predicted.visibleSampleCount === 0) return null;
  const cameraPose = pose;
  const cameraPoseDigest = computeCameraPoseDigest(cameraPose);
  return {
    proposalId: `proposal-${computeCameraPoseDigest({ targetId: target.targetId, reasonType, cameraPose }).slice('sha256:'.length, 'sha256:'.length + 16)}`,
    proposalIndex: -1,
    reasonType,
    authorizationStatusType: 'RequiresHostApproval',
    targetIds: [target.targetId],
    cameraPose,
    cameraPoseDigest,
    predictedVisibleRatio: predicted.visibleRatio,
    predictedVisibleSampleCount: predicted.visibleSampleCount,
    predictedSampleCount: target.samples.length,
    predictedOccludedSampleCount: predicted.occludedSampleCount,
    predictedSelfOccludedSampleCount: predicted.selfOccludedSampleCount,
    predictedOutsideFrustumSampleCount: predicted.outsideFrustumSampleCount,
    predictedUnoccluded: predicted.unoccluded,
    predictedOcclusions: predicted.occlusions,
    predictedCoveredDirectionTypes: predicted.directionTypes,
    predictedAzimuthDegrees: predicted.azimuthDegrees,
    predictedElevationDegrees: predicted.elevationDegrees,
    predictedScreenFraction: predicted.screenFraction,
    predictedResolvesRegionTypes: resolveRegionTypes(target, predicted),
    routeContext,
    justification,
  };
}

// ---------------------------------------------------------------------------------------------
// Route derived proposals
// ---------------------------------------------------------------------------------------------

function polylineLengths(controlPoints) {
  const lengths = [0];
  let total = 0;
  for (let index = 1; index < controlPoints.length; index += 1) {
    total += length(subtract(controlPoints[index].point, controlPoints[index - 1].point));
    lengths.push(total);
  }
  return lengths;
}

function turnAngleRadians(controlPoints, index) {
  if (index <= 0 || index >= controlPoints.length - 1) return 0;
  const incoming = normalize(subtract(controlPoints[index].point, controlPoints[index - 1].point));
  const outgoing = normalize(subtract(controlPoints[index + 1].point, controlPoints[index].point));
  return Math.acos(clamp(dot(incoming, outgoing), -1, 1));
}

function nearestApprovedObservation(measurement, position) {
  let nearest = null;
  for (const observation of measurement.observations) {
    if (observation.observationStatusType !== 'Valid' || !observation.cameraPose) continue;
    const observationDistance = length(subtract(observation.cameraPose.location, position));
    if (nearest === null || observationDistance < nearest.distance) {
      nearest = { observationId: observation.observationId, distance: observationDistance };
    }
  }
  return nearest;
}

function routeProposals({ request, measurement, targets, optics, resolution, probe }) {
  if (request.route === null) return [];
  const proposals = [];
  const lengths = polylineLengths(request.route.controlPoints);
  for (const controlPoint of request.route.controlPoints) {
    const reasonType =
      controlPoint.controlPointType === 'Entry'
        ? 'EntryShift'
        : controlPoint.controlPointType === 'Turn'
          ? 'CurvatureTurn'
          : controlPoint.controlPointType === 'Approach'
            ? 'Approach'
            : 'Arrival';
    for (const target of targets) {
      const directionToTarget = normalize(subtract(target.centroid, controlPoint.point));
      const pose = makePose(
        controlPoint.point,
        target.centroid,
        target.orientation.upAxis,
        target.orientation.frontAxis,
        optics,
      );
      const predicted = probe(pose, target);
      if (predicted.visibleSampleCount === 0) continue;
      const routeContext = {
        controlPointIndex: controlPoint.index,
        controlPointType: controlPoint.controlPointType,
        routeDistanceFromEntry: lengths[controlPoint.index],
        turnAngleRadians: controlPoint.controlPointType === 'Turn' ? turnAngleRadians(request.route.controlPoints, controlPoint.index) : 0,
      };
      const nearest = nearestApprovedObservation(measurement, controlPoint.point);
      const justification = {
        reasonType,
        routeId: request.route.routeId,
        controlPointIndex: controlPoint.index,
        controlPointType: controlPoint.controlPointType,
        routeDistanceFromEntry: lengths[controlPoint.index],
        distanceToTarget: length(subtract(target.centroid, controlPoint.point)),
        viewDirectionTypes: predicted.directionTypes,
        nearestApprovedObservationId: nearest === null ? null : nearest.observationId,
        nearestApprovedObservationDistance: nearest === null ? null : nearest.distance,
        turnAngleRadians: routeContext.turnAngleRadians,
        turnAngleDegrees: degrees(routeContext.turnAngleRadians),
        aimDirection: directionToTarget,
      };
      proposals.push(
        createProposal({ reasonType, target, pose, predicted, resolution, routeContext, justification }),
      );
    }
  }
  return proposals.filter((proposal) => proposal !== null);
}

// ---------------------------------------------------------------------------------------------
// Gap driven proposals
// ---------------------------------------------------------------------------------------------

function compareProbes(left, right) {
  if (left.resolveRegionTypes.length !== right.resolveRegionTypes.length) {
    return right.resolveRegionTypes.length - left.resolveRegionTypes.length;
  }
  if (left.predicted.unoccluded !== right.predicted.unoccluded) return left.predicted.unoccluded ? -1 : 1;
  if (left.predicted.visibleSampleCount !== right.predicted.visibleSampleCount) {
    return right.predicted.visibleSampleCount - left.predicted.visibleSampleCount;
  }
  if (left.predicted.screenFraction !== right.predicted.screenFraction) {
    return right.predicted.screenFraction - left.predicted.screenFraction;
  }
  if (left.azimuthDegrees !== right.azimuthDegrees) return left.azimuthDegrees - right.azimuthDegrees;
  return left.elevationDegrees - right.elevationDegrees;
}

function occlusionAvoidanceProposals({ measurement, targets, optics, resolution, probe, probePoses, counter }) {
  const proposals = [];
  for (const target of targets) {
    const measuredTarget = measurement.targets.find((entry) => entry.targetId === target.targetId);
    const occlusions = measuredTarget?.occlusions ?? [];
    const needsAvoidance = occlusions.length > 0 || target.uncoveredRegionTypes.includes('OccludedRegion');
    if (!needsAvoidance) continue;
    const blockedObservationIds = [...new Set(occlusions.map((entry) => entry.observationId))];
    const firstHitObjects = [...new Set(occlusions.map((entry) => entry.firstHitObject))].sort();
    const distance = distanceForTarget(target.bounds, optics, resolution, 0.55);
    const candidates = [];
    for (let step = 0; step < PROBE_AZIMUTH_COUNT; step += 1) {
      const azimuthDegrees = -180 + (step * 360) / PROBE_AZIMUTH_COUNT;
      for (const elevationDegrees of PROBE_ELEVATIONS_DEGREES) {
        counter.probes += 1;
        const pose = poseOnSphere(target, azimuthDegrees, elevationDegrees, distance, optics);
        const predicted = probe(pose, target);
        candidates.push({
          pose,
          predicted,
          azimuthDegrees,
          elevationDegrees,
          resolveRegionTypes: resolveRegionTypes(target, predicted),
        });
      }
    }
    candidates.sort(compareProbes);
    const unoccluded = candidates.filter(
      (entry) => entry.predicted.unoccluded && entry.predicted.visibleSampleCount > 0 && entry.resolveRegionTypes.length > 0,
    );
    for (const selected of unoccluded.slice(0, 2)) {
      proposals.push(
        createProposal({
          reasonType: 'OcclusionAvoidance',
          target,
          pose: selected.pose,
          predicted: selected.predicted,
          resolution,
          routeContext: null,
          justification: {
            reasonType: 'OcclusionAvoidance',
            blockedObservationIds,
            firstHitObjects,
            probedPoseCount: candidates.length,
            unoccludedPoseCount: unoccluded.length,
            selectedAzimuthDegrees: selected.azimuthDegrees,
            selectedElevationDegrees: selected.elevationDegrees,
            distanceFromTargetCenter: distance,
            predictedOcclusions: selected.predicted.occlusions,
          },
        }),
      );
    }
  }
  return proposals.filter((proposal) => proposal !== null);
}

function sectorProposals({ measurement, targets, optics, resolution, probe, directionTypes, reasonType }) {
  const proposals = [];
  for (const target of targets) {
    const wanted = target.uncoveredDirectionTypes.filter((directionType) => directionTypes.includes(directionType));
    if (wanted.length === 0) continue;
    const distance = distanceForTarget(target.bounds, optics, resolution, 0.6);
    for (const directionType of wanted) {
      const probes = DIRECTION_PROBES[directionType];
      const candidates = [];
      for (const azimuthDegrees of probes.azimuths) {
        for (const elevationDegrees of probes.elevations) {
          const pose = poseOnSphere(target, azimuthDegrees, elevationDegrees, distance, optics);
          const predicted = probe(pose, target);
          candidates.push({
            pose,
            predicted,
            azimuthDegrees,
            elevationDegrees,
            resolveRegionTypes: resolveRegionTypes(target, predicted),
          });
        }
      }
      candidates.sort(compareProbes);
      const usable = candidates.filter((entry) => entry.predicted.visibleSampleCount > 0 && entry.resolveRegionTypes.length > 0);
      for (const selected of usable.slice(0, 1)) {
        proposals.push(
          createProposal({
            reasonType,
            target,
            pose: selected.pose,
            predicted: selected.predicted,
            resolution,
            routeContext: null,
            justification: {
              reasonType,
              directionType,
              probedPoseCount: candidates.length,
              selectedAzimuthDegrees: selected.azimuthDegrees,
              selectedElevationDegrees: selected.elevationDegrees,
              distanceFromTargetCenter: distance,
              predictedOcclusions: selected.predicted.occlusions,
            },
          }),
        );
      }
    }
  }
  return proposals.filter((proposal) => proposal !== null);
}

function scaleDetailProposals({ measurement, targets, optics, resolution, probe, policy }) {
  const proposals = [];
  for (const target of targets) {
    if (!(target.screenFraction < policy.minimumScreenFraction)) continue;
    const measuredTarget = measurement.targets.find((entry) => entry.targetId === target.targetId);
    const currentFraction = Math.max(measuredTarget?.screenFraction ?? 0, 1e-6);
    const bestObservation = [...measurement.observations]
      .filter((entry) => entry.observationStatusType === 'Valid' && entry.cameraPose)
      .sort((left, right) => {
        const leftRatio = measuredTarget?.observationCoverages.find((entry) => entry.observationId === left.observationId)?.visibleRatio ?? 0;
        const rightRatio = measuredTarget?.observationCoverages.find((entry) => entry.observationId === right.observationId)?.visibleRatio ?? 0;
        return rightRatio - leftRatio;
      })[0];
    const currentDistance =
      bestObservation === undefined
        ? distanceForTarget(target.bounds, optics, resolution, policy.candidateFillFraction)
        : length(subtract(bestObservation.cameraPose.location, target.centroid));
    const viewDirection =
      bestObservation === undefined
        ? target.orientation.frontAxis
        : normalize(subtract(bestObservation.cameraPose.location, target.centroid));
    let distance = currentDistance * Math.sqrt(currentFraction / policy.minimumScreenFraction);
    distance = Math.max(distance, targetRadius(target.bounds) * 1.05);
    let selected = null;
    for (let attempt = 0; attempt < 6 && selected === null; attempt += 1) {
      const location = add(target.centroid, multiply(viewDirection, distance));
      const pose = makePose(location, target.centroid, target.orientation.upAxis, target.orientation.frontAxis, optics);
      const predicted = probe(pose, target);
      if (predicted.visibleSampleCount > 0 && predicted.screenFraction >= policy.minimumScreenFraction) {
        selected = { pose, predicted, distance };
      } else {
        distance *= 0.75;
        if (!(distance > targetRadius(target.bounds) * 1.05)) break;
      }
    }
    if (selected === null) continue;
    proposals.push(
      createProposal({
        reasonType: 'ScaleDetail',
        target,
        pose: selected.pose,
        predicted: selected.predicted,
        resolution,
        routeContext: null,
        justification: {
          reasonType: 'ScaleDetail',
          currentScreenFraction: currentFraction,
          minimumScreenFraction: policy.minimumScreenFraction,
          selectedScreenFraction: selected.predicted.screenFraction,
          selectedDistanceFromTargetCenter: selected.distance,
          referenceObservationId: bestObservation === undefined ? null : bestObservation.observationId,
        },
      }),
    );
  }
  return proposals.filter((proposal) => proposal !== null);
}

// ---------------------------------------------------------------------------------------------
// Deduplication and ordering
// ---------------------------------------------------------------------------------------------

function deduplicateProposals(proposals) {
  const kept = new Map();
  for (const proposal of proposals) {
    const key = `${proposal.targetIds[0]}::${proposal.cameraPoseDigest}`;
    const existing = kept.get(key);
    if (existing === undefined) {
      kept.set(key, proposal);
      continue;
    }
    for (const regionType of proposal.predictedResolvesRegionTypes) {
      if (!existing.predictedResolvesRegionTypes.includes(regionType)) existing.predictedResolvesRegionTypes.push(regionType);
    }
  }
  return [...kept.values()];
}

function compareProposals(left, right) {
  const leftPriority = REASON_PRIORITY.indexOf(left.reasonType);
  const rightPriority = REASON_PRIORITY.indexOf(right.reasonType);
  if (leftPriority !== rightPriority) return leftPriority - rightPriority;
  if (left.predictedVisibleRatio !== right.predictedVisibleRatio) return right.predictedVisibleRatio - left.predictedVisibleRatio;
  if (left.targetIds[0] !== right.targetIds[0]) return left.targetIds[0] < right.targetIds[0] ? -1 : 1;
  return left.cameraPoseDigest < right.cameraPoseDigest ? -1 : 1;
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

function opticsFromObservations(observations) {
  for (const observation of observations) {
    if (observation.cameraPose === null) continue;
    return { ...observation.cameraPose, resolution: observation.resolution };
  }
  return null;
}

function buildTargetInfos({ request, measurement, triangles }) {
  const groups = new Map();
  for (const triangle of triangles) {
    if (!groups.has(triangle.objectName)) groups.set(triangle.objectName, []);
    groups.get(triangle.objectName).push(triangle);
  }
  const targets = [];
  const skippedTargetIds = [];
  for (const declaration of request.targets) {
    const measured = measurement.targets.find((entry) => entry.targetId === declaration.targetId);
    if (!measured || measured.triangleCount === 0 || !measured.bounds) {
      skippedTargetIds.push(declaration.targetId);
      continue;
    }
    if (measured.coverageStatusType === 'Covered') continue;
    const targetTriangles = groups.get(declaration.objectName) ?? [];
    let samples;
    if (declaration.surfaceSamples !== null) {
      samples = declaration.surfaceSamples.map((sample) => ({
        sampleIndex: sample.sampleIndex,
        point: [...sample.point],
        normal: sample.normal === null ? [0, 0, 1] : [...sample.normal],
        triangleIndex: null,
        objectName: declaration.objectName,
      }));
    } else {
      samples = sampleSurfacePoints(targetTriangles, declaration.sampleCount);
    }
    targets.push({
      targetId: declaration.targetId,
      objectName: declaration.objectName,
      orientation: declaration.orientation,
      centroid: targetCenter(measured.bounds),
      bounds: measured.bounds,
      samples,
      triangleCount: measured.triangleCount,
      requiredVisibleRatio: measured.requiredVisibleRatio,
      uncoveredDirectionTypes: measured.uncoveredDirectionTypes,
      uncoveredRegionTypes: measured.uncoveredRegionTypes,
      occlusions: measured.occlusions,
      screenFraction: measured.screenFraction,
      coverageStatusType: measured.coverageStatusType,
    });
  }
  return { targets, skippedTargetIds };
}

/**
 * Turn a measurement into supplementary viewpoint proposals.
 *
 * `triangles` is the same world-space geometry the measurement judged (the pure
 * kernel's soup, or the target/occluder geometry measured inside the project).
 * The proposer needs it to predict what a proposed pose would actually see; a
 * proposal without a measured prediction would be a guess.
 */
export function proposeCoverageCandidates({ request: requestValue, measurement, triangles }) {
  const request = normalizeCoverageRequest(requestValue);
  if (measurement === null || typeof measurement !== 'object' || !Array.isArray(measurement.targets)) {
    throw new CoverageProposalError('coverage.measurement', 'a coverage measurement document is required');
  }
  const normalizedTriangles = normalizeTriangles(triangles ?? [], 'triangles');
  const warnings = [];
  if (normalizedTriangles.length === 0) {
    warnings.push({
      code: 'SceneGeometryMissing',
      severityType: 'Error',
      message: 'no world triangles were supplied, so no proposed pose could be measured; the proposer returns no candidates',
    });
  }
  const optics = request.candidateCamera ?? opticsFromObservations(request.observations);
  if (optics === null) {
    warnings.push({
      code: 'CandidateOpticsMissing',
      severityType: 'Error',
      message: 'the request declares no candidateCamera and has no observation with a camera pose to borrow optics from',
    });
  }
  const resolution = optics?.resolution ?? null;
  const bvh = normalizedTriangles.length > 0 ? buildBvh(normalizedTriangles) : null;
  const { targets, skippedTargetIds } = buildTargetInfos({
    request,
    measurement,
    triangles: normalizedTriangles,
  });
  for (const targetId of skippedTargetIds) {
    warnings.push({
      code: 'TargetGeometryMissing',
      severityType: 'Warning',
      message: `target ${targetId} has no measured geometry, so no candidate viewpoint can be proposed for it`,
    });
  }
  if (bvh === null || optics === null || targets.length === 0) {
    return buildProposalDocument({
      request,
      measurement,
      proposals: [],
      warnings,
      skippedTargetIds,
      probedPoseCount: 0,
    });
  }

  const counter = { probes: 0 };
  const probe = (pose, target) => {
    counter.probes += 1;
    return probePose({ pose, resolution, targetInfo: target, bvh });
  };
  const proposals = [];
  proposals.push(...routeProposals({ request, measurement, targets, optics, resolution, probe }));
  proposals.push(...occlusionAvoidanceProposals({ measurement, targets, optics, resolution, probe, counter }));
  proposals.push(
    ...sectorProposals({ measurement, targets, optics, resolution, probe, directionTypes: ['Back'], reasonType: 'BacksideCoverage' }),
  );
  proposals.push(
    ...sectorProposals({
      measurement,
      targets,
      optics,
      resolution,
      probe,
      directionTypes: ['Front', 'Side', 'High', 'Low'],
      reasonType: 'UncoveredDirection',
    }),
  );
  proposals.push(...scaleDetailProposals({ measurement, targets, optics, resolution, probe, policy: request.coveragePolicy }));

  const deduplicated = deduplicateProposals(proposals.filter((proposal) => proposal !== null));
  deduplicated.sort(compareProposals);
  const capped = deduplicated.slice(0, request.coveragePolicy.maximumProposalCount);
  capped.forEach((proposal, index) => {
    proposal.proposalIndex = index;
  });
  return buildProposalDocument({
    request,
    measurement,
    proposals: capped,
    warnings,
    skippedTargetIds,
    probedPoseCount: counter.probes,
  });
}

function buildProposalDocument({ request, measurement, proposals, warnings, skippedTargetIds, probedPoseCount }) {
  const targetIdsWithGaps = measurement.targets
    .filter((target) => target.coverageStatusType !== 'Covered')
    .map((target) => target.targetId);
  const authorizationStatusType = 'RequiresHostApproval';
  if (!AUTHORIZATION_STATUS_TYPES.includes(authorizationStatusType)) {
    throw new CoverageProposalError('coverage.proposal-authorization', 'the proposal document needs an authorization status the schema allows');
  }
  return {
    proposalVersion: PROPOSAL_SCHEMA_VERSION,
    statusType: 'Proposed',
    authorizationStatusType,
    coverageSchemaVersion: COVERAGE_SCHEMA_VERSION,
    requestDigest: computeCoverageRequestDigest(request),
    sceneRevisionDigest: measurement.sceneRevisionDigest,
    coverageStatusType: measurement.coverageStatusType,
    uncoveredRegionTypes: measurement.uncoveredRegionTypes,
    targetIdsWithGaps,
    skippedTargetIds,
    proposals,
    proposalCount: proposals.length,
    probedPoseCount,
    rendersTriggered: 0,
    warnings,
  };
}
