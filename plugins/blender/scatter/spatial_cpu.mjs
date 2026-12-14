// C26 — the pure JavaScript spatial kernel behind `evaluateScatterCpu`.
//
// It runs the same acceptance pipeline the native Blender executor runs, against
// the *parsed* environment meshes instead of a `mathutils.bvhtree.BVHTree`:
//
//   support (centre + footprint ring) -> slope -> footprint spread
//   -> exclusion volumes -> spacing against already placed instances
//
// The kernel is what makes the four rejection categories unit-testable without a
// DCC, and it is deliberately the same arithmetic the Python side performs, so a
// divergence is a defect in one of the two implementations rather than an
// unexplained difference.
//
// World convention, matching the native plugin: Z is up and -Y is forward. A
// region area, a candidate position and an exclusion footprint live in the XY
// plane; a support probe is a ray along -Z.
//
// Geometry assumption, stated once: a support surface is a height field over the
// XY plane (the general case the vertical probe is defined for). A face that is
// vertical in XY carries no height and is skipped, which is exactly what a
// downward vertical ray does. The native executor additionally queries a real
// BVH, so it also handles geometry a height field cannot express; the CPU kernel
// refuses to guess at such geometry rather than approximating it.

import { canonicalDigest } from '../../../sdk/index.mjs';

import {
  REJECTION_CODES,
  ScatterValidationError,
  validateSceneEnvironment,
  validateScatterSpec,
} from './scatter_schema.mjs';
import { planDigestOf, planScatter } from './planner.mjs';

export const SPATIAL_KERNEL_VERSION = '1.0.0';
const EPSILON = 1e-9;

function fail(code, message) {
  throw new ScatterValidationError(code, message);
}

// ---------------------------------------------------------------------------------------------
// Triangle geometry
// ---------------------------------------------------------------------------------------------

function triangulate(face) {
  if (face.length === 3) return [[face[0], face[1], face[2]]];
  return [[face[0], face[1], face[2]], [face[0], face[2], face[3]]];
}

function triangleOf(vertices, indices) {
  const [a, b, c] = indices.map((index) => vertices[index]);
  return {
    a,
    b,
    c,
    minX: Math.min(a[0], b[0], c[0]),
    maxX: Math.max(a[0], b[0], c[0]),
    minY: Math.min(a[1], b[1], c[1]),
    maxY: Math.max(a[1], b[1], c[1]),
    minZ: Math.min(a[2], b[2], c[2]),
    maxZ: Math.max(a[2], b[2], c[2]),
  };
}

// Exact analytic normal of a triangle, oriented so its Z component is positive.
// A height field has one upward normal per footprint point, and the slope gate is
// about the surface the instance stands on, not about the file's winding.
function upwardNormalOf(triangle) {
  const [ax, ay, az] = triangle.a;
  const [bx, by, bz] = triangle.b;
  const [cx, cy, cz] = triangle.c;
  const ux = bx - ax;
  const uy = by - ay;
  const uz = bz - az;
  const vx = cx - ax;
  const vy = cy - ay;
  const vz = cz - az;
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const length = Math.hypot(nx, ny, nz);
  if (!(length > 0)) return null;
  nx /= length;
  ny /= length;
  nz /= length;
  if (nz < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
  }
  return [nx, ny, nz];
}

function slopeDegreesOf(normal) {
  const clamped = Math.min(1, Math.max(-1, normal[2]));
  return (Math.acos(clamped) * 180) / Math.PI;
}

// Height of the triangle's plane above (x, y), or null when the point is not
// inside the triangle's XY projection. Barycentric coordinates are computed in
// the XY plane; a degenerate (vertical) triangle answers null.
function heightAt(triangle, x, y) {
  const [ax, ay] = [triangle.a[0], triangle.a[1]];
  const [bx, by] = [triangle.b[0], triangle.b[1]];
  const [cx, cy] = [triangle.c[0], triangle.c[1]];
  const denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
  if (Math.abs(denominator) <= EPSILON) return null;
  const wA = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / denominator;
  const wB = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / denominator;
  const wC = 1 - wA - wB;
  const tolerance = -1e-9;
  if (wA < tolerance || wB < tolerance || wC < tolerance) return null;
  const z = wA * triangle.a[2] + wB * triangle.b[2] + wC * triangle.c[2];
  return { z, normal: upwardNormalOf(triangle) };
}

function buildSurfaceIndex(environment) {
  const index = new Map();
  for (const surface of environment.surfaces) {
    const triangles = [];
    for (const face of surface.faces) {
      for (const indices of triangulate(face)) triangles.push(triangleOf(surface.vertices, indices));
    }
    index.set(surface.objectName, triangles);
  }
  return index;
}

function buildExclusionIndex(environment) {
  const index = new Map();
  for (const mesh of environment.exclusionMeshes) {
    const triangles = [];
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const vertex of mesh.vertices) {
      minZ = Math.min(minZ, vertex[2]);
      maxZ = Math.max(maxZ, vertex[2]);
    }
    for (const face of mesh.faces) {
      for (const indices of triangulate(face)) triangles.push(triangleOf(mesh.vertices, indices));
    }
    index.set(mesh.objectName, { objectName: mesh.objectName, triangles, minZ, maxZ });
  }
  return index;
}

// Topmost support hit strictly below the probe's start height, within reach of it.
function probeSupport(region, surfaceIndex, x, y) {
  const startZ = region.supportProbe.startZ;
  const lowest = startZ - region.supportProbe.maxDistance;
  let best = null;
  for (const objectName of region.targetSurfaces) {
    const triangles = surfaceIndex.get(objectName) ?? [];
    for (const triangle of triangles) {
      if (x < triangle.minX - EPSILON || x > triangle.maxX + EPSILON) continue;
      if (y < triangle.minY - EPSILON || y > triangle.maxY + EPSILON) continue;
      const hit = heightAt(triangle, x, y);
      if (hit === null) continue;
      if (hit.z > startZ + EPSILON || hit.z < lowest - EPSILON) continue;
      if (best === null || hit.z > best.z + EPSILON) {
        best = { z: hit.z, normal: hit.normal, objectName, triangle };
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Exclusion volumes
// ---------------------------------------------------------------------------------------------

function distanceToSegment2D(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared <= EPSILON) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lengthSquared;
  t = Math.min(1, Math.max(0, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function pointInTriangle2D(px, py, triangle) {
  const [ax, ay] = [triangle.a[0], triangle.a[1]];
  const [bx, by] = [triangle.b[0], triangle.b[1]];
  const [cx, cy] = [triangle.c[0], triangle.c[1]];
  const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
  if (Math.abs(area) <= EPSILON) return false;
  const sign = area < 0 ? -1 : 1;
  const d1 = ((bx - ax) * (py - ay) - (px - ax) * (by - ay)) * sign;
  const d2 = ((cx - bx) * (py - by) - (px - bx) * (cy - by)) * sign;
  const d3 = ((ax - cx) * (py - cy) - (px - cx) * (ay - cy)) * sign;
  return d1 >= -EPSILON && d2 >= -EPSILON && d3 >= -EPSILON;
}

function distance2DTriangle(px, py, triangle) {
  if (pointInTriangle2D(px, py, triangle)) return 0;
  const [ax, ay] = [triangle.a[0], triangle.a[1]];
  const [bx, by] = [triangle.b[0], triangle.b[1]];
  const [cx, cy] = [triangle.c[0], triangle.c[1]];
  return Math.min(
    distanceToSegment2D(px, py, ax, ay, bx, by),
    distanceToSegment2D(px, py, bx, by, cx, cy),
    distanceToSegment2D(px, py, cx, cy, ax, ay),
  );
}

function spansOverlap(top, bottom, span) {
  return bottom <= span.max + EPSILON && span.min <= top + EPSILON;
}

// A volume is tested against the instance's vertical footprint: the circle of
// radius r around (x, y) swept over [baseZ, baseZ + height]. The horizontal test
// is the closed form XY distance to the volume's XY projection, which is exact
// for a box and a vertical cylinder and conservative for a sphere.
function exclusionDistance(volume, exclusionIndex, x, y, radius) {
  if (volume.exclusionType === 'AxisAlignedBox') {
    const dx = Math.max(volume.min[0] - x, 0, x - volume.max[0]);
    const dy = Math.max(volume.min[1] - y, 0, y - volume.max[1]);
    const distance = Math.hypot(dx, dy);
    return {
      distance,
      span: { min: volume.min[2], max: volume.max[2] },
      inside: distance === 0,
    };
  }
  if (volume.exclusionType === 'Cylinder') {
    const distance = Math.max(0, Math.hypot(x - volume.base[0], y - volume.base[1]) - volume.radius);
    return {
      distance,
      span: { min: volume.base[2], max: volume.base[2] + volume.height },
      inside: distance === 0,
    };
  }
  if (volume.exclusionType === 'Sphere') {
    const distance = Math.max(0, Math.hypot(x - volume.center[0], y - volume.center[1]) - volume.radius);
    return {
      distance,
      span: { min: volume.center[2] - volume.radius, max: volume.center[2] + volume.radius },
      inside: distance === 0,
    };
  }
  const mesh = exclusionIndex.get(volume.objectName);
  if (mesh === undefined) {
    fail(
      'ExclusionMeshMissing',
      `the scene environment does not provide exclusion mesh ${JSON.stringify(volume.objectName)}; an exclusion that cannot be queried is never ignored`,
    );
  }
  let distance = Infinity;
  for (const triangle of mesh.triangles) {
    distance = Math.min(distance, distance2DTriangle(x, y, triangle));
    if (distance === 0) break;
  }
  // A mesh exclusion is reported as an intersection, not as "inside": a point on
  // a vertical panel's XY projection has distance zero without being enclosed by
  // a solid, and claiming otherwise would overstate what was measured.
  return {
    distance: distance === Infinity ? Infinity : distance,
    span: { min: mesh.minZ, max: mesh.maxZ },
    inside: false,
  };
}

function findExclusionHit(region, exclusionIndex, x, y, baseZ, topZ, radius) {
  for (const volume of region.exclusionVolumes) {
    const result = exclusionDistance(volume, exclusionIndex, x, y, radius);
    if (!spansOverlap(topZ, baseZ, result.span)) continue;
    if (result.inside) {
      return { volume, detailType: 'InsideExclusionVolume', distance: 0 };
    }
    if (result.distance <= radius + EPSILON) {
      return { volume, detailType: 'FootprintIntersectsExclusion', distance: result.distance };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Region evaluation
// ---------------------------------------------------------------------------------------------

function effectiveClearance(minSpacing, leftRadius, rightRadius) {
  return Math.max(minSpacing, leftRadius + rightRadius);
}

function emptyRejectionCounts() {
  const counts = {};
  for (const code of Object.values(REJECTION_CODES)) counts[code] = 0;
  counts.total = 0;
  return counts;
}

function footprintSamples(footprintRadius, sampleCount) {
  const samples = [[0, 0]];
  for (let index = 0; index < sampleCount; index += 1) {
    const angle = (2 * Math.PI * index) / sampleCount;
    samples.push([Math.cos(angle) * footprintRadius, Math.sin(angle) * footprintRadius]);
  }
  return samples;
}

function densityReportOf(region, placedCount) {
  const [sizeX, sizeY] = region.area.size;
  const area = sizeX * sizeY;
  const minimumFromDensity = region.density.minimumDensity === undefined
    ? null
    : Math.ceil(region.density.minimumDensity * area - 1e-9);
  const maximumFromDensity = region.density.maximumDensity === undefined
    ? null
    : Math.floor(region.density.maximumDensity * area + 1e-9);
  const minimumCount = region.density.minimumCount ?? minimumFromDensity;
  const maximumCount = region.density.maximumCount ?? maximumFromDensity;
  const targetCount = region.density.targetCount ?? null;
  const required = Math.max(minimumCount ?? 0, targetCount ?? 0);
  const shortfall = Math.max(0, required - placedCount);
  const exceededBy = maximumCount === null ? 0 : Math.max(0, placedCount - maximumCount);
  const achievedDensity = area > 0 ? placedCount / area : 0;
  // A shortfall and an over-shoot are both reported, never silently corrected:
  // dropping placed instances to satisfy a declared maximum, or ignoring an
  // exclusion to satisfy a declared minimum, would be a hidden policy.
  const statusType = shortfall > 0 ? 'Unmet' : exceededBy > 0 ? 'Exceeded' : 'Met';
  return Object.freeze({
    regionId: region.regionId,
    areaSquareMeters: area,
    minimumCount: minimumCount ?? null,
    targetCount,
    requiredCount: required,
    minimumDensity: region.density.minimumDensity ?? null,
    maximumCount,
    maximumDensity: region.density.maximumDensity ?? null,
    achievedDensity,
    placedCount,
    shortfall,
    exceededBy,
    statusType,
  });
}

/**
 * Evaluate one region.
 *
 * Placement order is the candidate table order (stable instance id). A conflict
 * therefore resolves against candidates whose identity sorts earlier, which is
 * the same rule on the Python side and independent of the caller's write order.
 */
function evaluateRegion(region, planRegionEntry, assetById, surfaceIndex, exclusionIndex) {
  const rejectionCounts = emptyRejectionCounts();
  const rejectionDetailCounts = {};
  const rejections = [];
  const accepted = [];
  const placed = [];

  const record = (candidate, code, detailType, message, evidence) => {
    rejectionCounts[code] += 1;
    rejectionCounts.total += 1;
    rejectionDetailCounts[detailType] = (rejectionDetailCounts[detailType] ?? 0) + 1;
    rejections.push(Object.freeze({
      regionId: region.regionId,
      instanceId: candidate.instanceId,
      code,
      detailType,
      message,
      ...evidence,
    }));
  };

  let considered = planRegionEntry.candidates;
  if (region.candidateRule.ruleType === 'PoissonDisk') {
    // Deterministic dart throwing over the stable candidate field: the Poisson
    // disk property is enforced by rejecting candidates that land too close to an
    // already admitted candidate, in stable instance id order. Bridson's
    // incremental sampler is deliberately not used because its output order is
    // part of its state, which is exactly the coupling this work order removes.
    const admitted = [];
    const kept = [];
    for (const candidate of considered) {
      const [x, y] = candidate.position;
      let conflict = null;
      for (const other of admitted) {
        const clearance = effectiveClearance(region.minSpacing, candidate.footprintRadius, other.footprintRadius);
        const distance = Math.hypot(x - other.position[0], y - other.position[1]);
        if (distance < clearance - EPSILON) {
          conflict = { other, clearance, distance };
          break;
        }
      }
      if (conflict !== null) {
        record(
          candidate,
          REJECTION_CODES.spacingOrOverlapConflict,
          'CandidateThinning',
          `the candidate is ${conflict.distance.toFixed(6)} m from the admitted candidate ${conflict.other.instanceId}, below the ${conflict.clearance.toFixed(6)} m clearance`,
          { conflictInstanceId: conflict.other.instanceId, distance: conflict.distance, clearance: conflict.clearance },
        );
        continue;
      }
      admitted.push(candidate);
      kept.push(candidate);
    }
    considered = kept;
  }

  for (const candidate of considered) {
    const asset = assetById.get(candidate.assetId);
    const [x, y] = candidate.position;
    const sampleOffsets = footprintSamples(asset.footprintRadius, region.footprintSampleCount);
    const centre = probeSupport(region, surfaceIndex, x, y);
    if (centre === null) {
      record(
        candidate,
        REJECTION_CODES.noSupport,
        'NoSurfaceUnderFootprint',
        `no support surface was hit under the candidate centre (${x.toFixed(6)}, ${y.toFixed(6)})`,
        { position: [x, y] },
      );
      continue;
    }
    const sampleHits = [];
    let missingSample = null;
    for (const [offsetX, offsetY] of sampleOffsets) {
      const hit = probeSupport(region, surfaceIndex, x + offsetX, y + offsetY);
      if (hit === null) {
        missingSample = [x + offsetX, y + offsetY];
        break;
      }
      sampleHits.push(hit);
    }
    if (missingSample !== null) {
      record(
        candidate,
        REJECTION_CODES.noSupport,
        'FootprintSampleMissed',
        `the footprint of radius ${asset.footprintRadius} m has no support at (${missingSample[0].toFixed(6)}, ${missingSample[1].toFixed(6)}); the instance would overhang`,
        { position: [x, y], footprintRadius: asset.footprintRadius, missingSample },
      );
      continue;
    }
    if (centre.normal === null) {
      record(candidate, REJECTION_CODES.slopeExceeded, 'NormalSlopeExceeded', 'the support face has no usable normal', { position: [x, y] });
      continue;
    }
    const slopeDeg = slopeDegreesOf(centre.normal);
    if (slopeDeg > region.maxSlopeDeg + 1e-9) {
      record(
        candidate,
        REJECTION_CODES.slopeExceeded,
        'NormalSlopeExceeded',
        `the support normal is ${slopeDeg.toFixed(3)}° from vertical, above the ${region.maxSlopeDeg}° limit`,
        { position: [x, y], slopeDeg, maxSlopeDeg: region.maxSlopeDeg },
      );
      continue;
    }
    const baseZ = centre.z;
    let spread = 0;
    for (const hit of sampleHits) spread = Math.max(spread, Math.abs(hit.z - baseZ));
    if (spread > region.supportTolerance + 1e-9) {
      record(
        candidate,
        REJECTION_CODES.noSupport,
        'SupportSpreadExceeded',
        `the footprint sample heights span ${spread.toFixed(6)} m, above the ${region.supportTolerance} m support tolerance`,
        { position: [x, y], footprintSpread: spread, supportTolerance: region.supportTolerance },
      );
      continue;
    }
    const height = asset.prototypeHeight * candidate.attributes.scale;
    const exclusion = findExclusionHit(region, exclusionIndex, x, y, baseZ, baseZ + height, asset.footprintRadius);
    if (exclusion !== null) {
      record(
        candidate,
        REJECTION_CODES.exclusionVolumeHit,
        exclusion.detailType,
        `the instance footprint meets exclusion ${exclusion.volume.exclusionType}${exclusion.volume.objectName === undefined ? '' : ` ${exclusion.volume.objectName}`}`,
        { position: [x, y], exclusionType: exclusion.volume.exclusionType, exclusionDistance: exclusion.distance },
      );
      continue;
    }
    let spacingConflict = null;
    for (const other of placed) {
      const clearance = effectiveClearance(region.minSpacing, asset.footprintRadius, other.footprintRadius);
      const distance = Math.hypot(x - other.position[0], y - other.position[1]);
      if (distance < clearance - EPSILON) {
        spacingConflict = { other, clearance, distance };
        break;
      }
    }
    if (spacingConflict !== null) {
      record(
        candidate,
        REJECTION_CODES.spacingOrOverlapConflict,
        'PlacedInstanceConflict',
        `the instance is ${spacingConflict.distance.toFixed(6)} m from ${spacingConflict.other.instanceId}, below the ${spacingConflict.clearance.toFixed(6)} m clearance`,
        { position: [x, y], conflictInstanceId: spacingConflict.other.instanceId, distance: spacingConflict.distance, clearance: spacingConflict.clearance },
      );
      continue;
    }

    const scale = candidate.attributes.scale;
    const rotation = [
      candidate.attributes.pitchDeg,
      candidate.attributes.rollDeg,
      candidate.attributes.yawDeg,
    ];
    const instance = Object.freeze({
      regionId: region.regionId,
      instanceId: candidate.instanceId,
      assetId: asset.assetId,
      transform: Object.freeze({
        translation: Object.freeze([x, y, baseZ]),
        rotationDeg: Object.freeze(rotation),
        scale: Object.freeze([scale, scale, scale]),
      }),
      support: Object.freeze({
        objectName: centre.objectName,
        hitPoint: Object.freeze([x, y, baseZ]),
        normal: Object.freeze(centre.normal),
        slopeDeg,
        footprintSpread: spread,
        sampleCount: sampleHits.length,
        supportedSampleCount: sampleHits.length,
      }),
      attributes: candidate.attributes,
    });
    accepted.push(instance);
    placed.push(candidate);
  }

  const densityReport = densityReportOf(region, accepted.length);
  return {
    regionId: region.regionId,
    candidateCount: planRegionEntry.candidates.length,
    consideredCount: considered.length,
    placedCount: accepted.length,
    rejectionCounts,
    rejectionDetailCounts,
    rejections,
    instances: accepted,
    densityReport,
  };
}

/**
 * Evaluate a specification against a parsed scene environment.
 *
 * Returns `statusType: 'Evaluated'` when every region met its declared density,
 * and `statusType: 'Incomplete'` with an explicit `DensityTargetUnmet`
 * diagnostic when one did not. It never fills a shortfall by ignoring an
 * exclusion, overlapping an instance or substituting an asset.
 */
export function evaluateScatterCpu(spec, environment, options = {}) {
  const normalizedEnvironment = environment.schemaId === undefined ? validateSceneEnvironment(environment) : environment;
  const normalizedSpec = spec.schemaId === undefined
    ? validateScatterSpec(spec, { environment: normalizedEnvironment })
    : spec;
  const plan = options.plan ?? planScatter(normalizedSpec);
  const surfaceIndex = buildSurfaceIndex(normalizedEnvironment);
  const exclusionIndex = buildExclusionIndex(normalizedEnvironment);
  const assetById = new Map(normalizedSpec.approvedAssets.map((asset) => [asset.assetId, asset]));

  const regions = [];
  for (const region of normalizedSpec.regions) {
    const planEntry = plan.regions.find((entry) => entry.regionId === region.regionId);
    if (planEntry === undefined) fail('scatter.plan-mismatch', `the plan has no entry for region ${region.regionId}`);
    regions.push(evaluateRegion(region, planEntry, assetById, surfaceIndex, exclusionIndex));
  }

  const instances = regions.flatMap((region) => region.instances);
  const rejectionCounts = emptyRejectionCounts();
  const rejectionDetailCounts = {};
  for (const region of regions) {
    for (const code of Object.values(REJECTION_CODES)) rejectionCounts[code] += region.rejectionCounts[code];
    rejectionCounts.total += region.rejectionCounts.total;
    for (const [detail, count] of Object.entries(region.rejectionDetailCounts)) {
      rejectionDetailCounts[detail] = (rejectionDetailCounts[detail] ?? 0) + count;
    }
  }
  const unmet = regions.filter((region) => region.densityReport.statusType === 'Unmet');
  const exceeded = regions.filter((region) => region.densityReport.statusType === 'Exceeded');
  const diagnostics = [
    ...unmet.map((region) => ({
      code: 'DensityTargetUnmet',
      severityType: 'Error',
      message: `region ${region.regionId} placed ${region.densityReport.placedCount} instance(s), ${region.densityReport.shortfall} short of the ${region.densityReport.requiredCount} required; the shortfall is reported instead of being filled`,
    })),
    ...exceeded.map((region) => ({
      code: 'DensityTargetExceeded',
      severityType: 'Error',
      message: `region ${region.regionId} placed ${region.densityReport.placedCount} instance(s), ${region.densityReport.exceededBy} above the declared maximum ${region.densityReport.maximumCount}; the over-shoot is reported instead of silently thinning the placement`,
    })),
  ];
  const densityCode = unmet.length > 0
    ? 'DensityTargetUnmet'
    : exceeded.length > 0 ? 'DensityTargetExceeded' : 'DensityTargetMet';

  return Object.freeze({
    kernelVersion: SPATIAL_KERNEL_VERSION,
    statusType: diagnostics.length === 0 ? 'Evaluated' : 'Incomplete',
    code: densityCode,
    specDigest: canonicalDigest(normalizedSpec),
    planDigest: planDigestOf(plan),
    regionIds: normalizedSpec.regionIds,
    regions: Object.freeze(regions.map((region) => Object.freeze(region))),
    instances: Object.freeze(instances),
    instanceCount: instances.length,
    rejectionCounts: Object.freeze(rejectionCounts),
    rejectionDetailCounts: Object.freeze(rejectionDetailCounts),
    densityReports: Object.freeze(regions.map((region) => region.densityReport)),
    diagnostics: Object.freeze(diagnostics),
  });
}
