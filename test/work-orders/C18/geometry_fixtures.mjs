// Test-only geometry and document fixtures for work order C18.
//
// Everything here is ordinary geometry: axis aligned boxes, planar quads and
// look-at camera poses. The assertions in the test suite are therefore made
// against numbers a reader can recompute by hand, not against a recorded blob.
//
// Nothing in this file names a production scene, a fixed camera or a workspace
// path; the temporary directory is created by the operating system.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalDigest } from '../../../sdk/index.mjs';

const DEFAULT_OPTICS = Object.freeze({
  focalLengthMm: 35,
  sensorWidthMm: 36,
  sensorHeightMm: 24,
  sensorFitType: 'AUTO',
  clipStart: 0.1,
  clipEnd: 200,
});

/**
 * Twelve outward-wound triangles for an axis aligned box.
 *
 * The winding matters: the surface normal a sample reports is the geometric
 * normal of the triangle it fell on, and the direction sector of an uncovered
 * point is derived from it.
 */
export function boxTriangles({ objectName, center = [0, 0, 0], halfExtents }) {
  const [cx, cy, cz] = center;
  const [hx, hy, hz] = halfExtents;
  const xMin = cx - hx;
  const xMax = cx + hx;
  const yMin = cy - hy;
  const yMax = cy + hy;
  const zMin = cz - hz;
  const zMax = cz + hz;
  const corners = {
    xMinYMinZMin: [xMin, yMin, zMin],
    xMinYMinZMax: [xMin, yMin, zMax],
    xMinYMaxZMin: [xMin, yMax, zMin],
    xMinYMaxZMax: [xMin, yMax, zMax],
    xMaxYMinZMin: [xMax, yMin, zMin],
    xMaxYMinZMax: [xMax, yMin, zMax],
    xMaxYMaxZMin: [xMax, yMax, zMin],
    xMaxYMaxZMax: [xMax, yMax, zMax],
  };
  const faces = [
    [corners.xMaxYMinZMin, corners.xMaxYMaxZMin, corners.xMaxYMaxZMax, corners.xMaxYMinZMax],
    [corners.xMinYMinZMin, corners.xMinYMinZMax, corners.xMinYMaxZMax, corners.xMinYMaxZMin],
    [corners.xMinYMaxZMin, corners.xMinYMaxZMax, corners.xMaxYMaxZMax, corners.xMaxYMaxZMin],
    [corners.xMinYMinZMin, corners.xMaxYMinZMin, corners.xMaxYMinZMax, corners.xMinYMinZMax],
    [corners.xMinYMinZMax, corners.xMaxYMinZMax, corners.xMaxYMaxZMax, corners.xMinYMaxZMax],
    [corners.xMinYMinZMin, corners.xMinYMaxZMin, corners.xMaxYMaxZMin, corners.xMaxYMinZMin],
  ];
  const triangles = [];
  for (const [first, second, third, fourth] of faces) {
    triangles.push({ objectName, a: [...first], b: [...second], c: [...third] });
    triangles.push({ objectName, a: [...first], b: [...third], c: [...fourth] });
  }
  return triangles;
}

/** Two triangles for a planar quad, in the given corner order. */
export function quadTriangles({ objectName, corners }) {
  const [first, second, third, fourth] = corners;
  return [
    { objectName, a: [...first], b: [...second], c: [...third] },
    { objectName, a: [...first], b: [...third], c: [...fourth] },
  ];
}

export function cameraPose(options) {
  return {
    location: [...options.location],
    lookAtPoint: [...options.lookAtPoint],
    upVector: options.upVector === undefined ? [0, 0, 1] : [...options.upVector],
    focalLengthMm: options.focalLengthMm ?? DEFAULT_OPTICS.focalLengthMm,
    sensorWidthMm: options.sensorWidthMm ?? DEFAULT_OPTICS.sensorWidthMm,
    sensorHeightMm: options.sensorHeightMm ?? DEFAULT_OPTICS.sensorHeightMm,
    sensorFitType: options.sensorFitType ?? DEFAULT_OPTICS.sensorFitType,
    clipStart: options.clipStart ?? DEFAULT_OPTICS.clipStart,
    clipEnd: options.clipEnd ?? DEFAULT_OPTICS.clipEnd,
  };
}

export function candidateCamera(options = {}) {
  return {
    focalLengthMm: options.focalLengthMm ?? DEFAULT_OPTICS.focalLengthMm,
    sensorWidthMm: options.sensorWidthMm ?? DEFAULT_OPTICS.sensorWidthMm,
    sensorHeightMm: options.sensorHeightMm ?? DEFAULT_OPTICS.sensorHeightMm,
    sensorFitType: options.sensorFitType ?? DEFAULT_OPTICS.sensorFitType,
    clipStart: options.clipStart ?? DEFAULT_OPTICS.clipStart,
    clipEnd: options.clipEnd ?? DEFAULT_OPTICS.clipEnd,
    resolution: { width: options.width ?? 96, height: options.height ?? 72 },
  };
}

export function coveragePolicy(overrides = {}) {
  return {
    minimumObservationCount: 2,
    minimumAngularSeparationDegrees: 30,
    minimumVisibleRatio: 0.6,
    minimumUsableViewVisibleRatio: 0.15,
    maximumUsableViewOccludedRatio: 0.25,
    forbidSingleImageCoverage: true,
    minimumScreenFraction: 0.05,
    candidateFillFraction: 0.6,
    maximumProposalCount: 8,
    ...overrides,
  };
}

export function targetDeclaration(overrides = {}) {
  return {
    targetId: 'target-box',
    objectName: 'TargetBox',
    sampleCount: 64,
    requiredVisibleRatio: 0.6,
    requiredViewDirectionTypes: ['Front', 'Side', 'Back'],
    orientation: { frontAxis: [0, -1, 0], upAxis: [0, 0, 1] },
    ...overrides,
  };
}

export function observation(overrides) {
  return {
    observationId: 'obs-front',
    cameraPose: null,
    cameraName: null,
    frameSceneRevisionDigest: overrides.frameSceneRevisionDigest,
    arrivalEventSucceeded: false,
    resolution: { width: 96, height: 72 },
    ...overrides,
  };
}

export function coverageRequest(overrides) {
  return {
    requestVersion: '1.0.0',
    requestName: 'coverage fixture',
    sceneRevisionDigest: overrides.sceneRevisionDigest,
    targets: overrides.targets,
    route: overrides.route ?? null,
    observations: overrides.observations ?? [],
    coveragePolicy: overrides.coveragePolicy ?? coveragePolicy(),
    candidateCamera: overrides.candidateCamera ?? candidateCamera(),
  };
}

/** A stable digest for a triangle soup, so a test can label its own scene revision. */
export function geometryDigest(triangles) {
  return canonicalDigest(
    triangles.map((triangle) => ({
      objectName: triangle.objectName,
      a: triangle.a,
      b: triangle.b,
      c: triangle.c,
    })),
  );
}

export function temporaryContainer(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c18 ${label} `));
}

export function removeContainer(container) {
  if (typeof container !== 'string' || !container.startsWith(os.tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(container, { recursive: true, force: true });
}

export function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

/** Distance from a ray origin to a plane along the ray, as plain arithmetic. */
export function rayPlaneDistance(origin, point, planePoint, planeNormal) {
  const direction = [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];
  const length = Math.sqrt(direction[0] ** 2 + direction[1] ** 2 + direction[2] ** 2);
  const unit = [direction[0] / length, direction[1] / length, direction[2] / length];
  const offset = [planePoint[0] - origin[0], planePoint[1] - origin[1], planePoint[2] - origin[2]];
  const numerator = offset[0] * planeNormal[0] + offset[1] * planeNormal[1] + offset[2] * planeNormal[2];
  const denominator = unit[0] * planeNormal[0] + unit[1] * planeNormal[1] + unit[2] * planeNormal[2];
  return numerator / denominator;
}

export function distanceBetween(left, right) {
  return Math.sqrt((left[0] - right[0]) ** 2 + (left[1] - right[1]) ** 2 + (left[2] - right[2]) ** 2);
}
