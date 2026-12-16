// Independent commercial-quality gate for stylized 3D prop assets.
// Rejects white-box meshes, primitive blockouts, floating parts, missing UVs,
// non-editable merged blobs, flat materials without weathering layers, and
// broken multi-view renders.

export const DEFAULT_QUALITY_THRESHOLDS = Object.freeze({
  minPartCount: 6,
  minDistinctMaterials: 2,
  minTriangleCount: 600,
  maxTriangleCount: 80000,
  maxGroundOffsetMeters: 0.025,
  maxFloatingGapMeters: 0.035,
  minSilhouetteCoverage: 0.06,
  maxSilhouetteCoverage: 0.88,
  minWeatheringEnabledRatio: 0.5,
  minLumaStdDev: 0.035,
});

const TERTIARY_GEOMETRIES = new Set([
  'FastenerArray',
  'TorusBand',
  'SweepTube',
  'ScrollBracket',
  'PlankArray',
]);

export function evaluatePropQuality(readback, recipe = null, customThresholds = {}) {
  const thresholds = { ...DEFAULT_QUALITY_THRESHOLDS, ...customThresholds };
  const failures = [];
  const warnings = [];

  if (!readback || typeof readback !== 'object' || readback.statusType !== 'Ok') {
    return {
      statusType: 'Rejected',
      score: 0,
      failures: [{ code: 'ReadbackUnavailable', message: 'Independent Blender readback did not succeed' }],
      warnings: [],
      metrics: {},
    };
  }

  const parts = Array.isArray(readback.parts) ? readback.parts : [];
  const materials = Array.isArray(readback.materials) ? readback.materials : [];
  const renders = Array.isArray(readback.renders) ? readback.renders : [];
  const bounds = readback.worldBounds ?? null;

  const partCount = parts.length;
  const totalTriangles = parts.reduce((acc, item) => acc + (item.triangleCount ?? 0), 0);
  const uvMissingParts = parts.filter((item) => !item.hasUvMap).map((item) => item.partId ?? item.name);
  const identityMissingParts = parts.filter((item) => !item.partId).map((item) => item.name);
  const zeroTriParts = parts.filter((item) => (item.triangleCount ?? 0) <= 0).map((item) => item.partId ?? item.name);
  const floatingParts = parts
    .filter((item) => typeof item.nearestPartGapMeters === 'number' && item.nearestPartGapMeters > thresholds.maxFloatingGapMeters)
    .map((item) => ({ partId: item.partId ?? item.name, gapMeters: item.nearestPartGapMeters }));

  if (partCount < thresholds.minPartCount) {
    failures.push({
      code: 'InsufficientPartHierarchy',
      message: `Prop has ${partCount} editable parts; minimum ${thresholds.minPartCount} required for commercial silhouette depth`,
    });
  }

  if (identityMissingParts.length > 0) {
    failures.push({
      code: 'MissingPartIdentity',
      message: `Parts missing maho_part_id custom property: ${identityMissingParts.join(', ')}`,
    });
  }

  if (uvMissingParts.length > 0) {
    failures.push({
      code: 'MissingUvMap',
      message: `Editable parts missing UV maps: ${uvMissingParts.join(', ')}`,
    });
  }

  if (zeroTriParts.length > 0) {
    failures.push({
      code: 'DegenerateGeometry',
      message: `Parts produced zero triangles: ${zeroTriParts.join(', ')}`,
    });
  }

  if (totalTriangles < thresholds.minTriangleCount) {
    failures.push({
      code: 'PrimitiveBlockoutTooLowPoly',
      message: `Total triangle count (${totalTriangles}) is below stylized detail floor (${thresholds.minTriangleCount})`,
    });
  } else if (totalTriangles > thresholds.maxTriangleCount) {
    failures.push({
      code: 'TriangleBudgetExceeded',
      message: `Total triangle count (${totalTriangles}) exceeds game-prop ceiling (${thresholds.maxTriangleCount})`,
    });
  }

  const hasTertiaryDetail = parts.some(
    (item) => item.roleType === 'Tertiary' || item.roleType === 'Accent' || TERTIARY_GEOMETRIES.has(item.geometryType),
  );
  if (!hasTertiaryDetail) {
    failures.push({
      code: 'MissingTertiaryDetail',
      message: 'Prop lacks tertiary/accent details (fasteners, hoops, brackets, swept trim, or plank arrays)',
    });
  }

  const distinctMaterials = materials.length;
  if (distinctMaterials < thresholds.minDistinctMaterials) {
    failures.push({
      code: 'WhiteBoxSingleMaterial',
      message: `Prop uses ${distinctMaterials} material(s); at least ${thresholds.minDistinctMaterials} distinct stylized materials required`,
    });
  }

  const weatheredMaterials = materials.filter(
    (m) => m.hasAoNode && m.hasEdgeWearNode && m.hasBumpNode && (m.nodeCount ?? 0) >= 12,
  );
  const weatheredRatio = distinctMaterials > 0 ? weatheredMaterials.length / distinctMaterials : 0;
  if (weatheredRatio < thresholds.minWeatheringEnabledRatio) {
    failures.push({
      code: 'FlatShaderWhiteBoxRejected',
      message: `Only ${weatheredMaterials.length}/${distinctMaterials} materials carry stylized AO + edge-wear + relief shader graphs`,
    });
  }

  const baseColors = materials.map((m) => (Array.isArray(m.baseColor) ? m.baseColor.join(',') : ''));
  if (distinctMaterials >= 2 && new Set(baseColors).size < 2) {
    failures.push({
      code: 'UniformAlbedoRejected',
      message: 'All materials share identical baseColor; prop behaves like an untextured grey/white blockout',
    });
  }

  if (!bounds || !Array.isArray(bounds.min) || !Array.isArray(bounds.max)) {
    failures.push({
      code: 'MissingWorldBounds',
      message: 'Readback did not report world bounding box',
    });
  } else {
    const minZ = bounds.min[2];
    const height = bounds.max[2] - bounds.min[2];
    if (Math.abs(minZ) > thresholds.maxGroundOffsetMeters) {
      failures.push({
        code: 'NotGroundedAtOrigin',
        message: `Lowest Z (${minZ.toFixed(4)}m) deviates from ground plane Z=0 beyond ${thresholds.maxGroundOffsetMeters}m`,
      });
    }
    if (height < 0.04) {
      failures.push({
        code: 'CollapsedHeight',
        message: `Measured height (${height.toFixed(4)}m) is collapsed`,
      });
    }
    if (recipe && typeof recipe.targetHeightMeters === 'number') {
      const ratio = height / recipe.targetHeightMeters;
      if (ratio < 0.55 || ratio > 1.65) {
        warnings.push({
          code: 'TargetHeightDrift',
          message: `Measured height ${height.toFixed(3)}m diverges from targetHeightMeters ${recipe.targetHeightMeters.toFixed(3)}m`,
        });
      }
    }
  }

  if (floatingParts.length > 0) {
    failures.push({
      code: 'FloatingPartsDetected',
      message: `Disconnected floating parts detected: ${floatingParts.map((f) => `${f.partId}(${f.gapMeters.toFixed(3)}m)`).join(', ')}`,
    });
  }

  const requiredViews = ['hero', 'front', 'side', 'back'];
  const renderMap = new Map(renders.map((r) => [r.viewId, r]));
  for (const viewId of requiredViews) {
    const frame = renderMap.get(viewId);
    if (!frame || !frame.exists || !frame.validPng) {
      failures.push({
        code: 'MissingRenderView',
        message: `Required multi-view render "${viewId}" is missing or invalid PNG`,
      });
      continue;
    }
    if (typeof frame.lumaStdDev === 'number' && frame.lumaStdDev < thresholds.minLumaStdDev) {
      failures.push({
        code: 'BlankOrFlatRender',
        message: `Render "${viewId}" has low luminance variance (${frame.lumaStdDev.toFixed(4)})`,
      });
    }
    if (
      typeof frame.foregroundCoverage === 'number' &&
      (frame.foregroundCoverage < thresholds.minSilhouetteCoverage ||
        frame.foregroundCoverage > thresholds.maxSilhouetteCoverage)
    ) {
      warnings.push({
        code: 'FramingCoverageWarning',
        message: `Render "${viewId}" foreground coverage ${(frame.foregroundCoverage * 100).toFixed(1)}% outside ideal band`,
      });
    }
  }

  // Deterministic composite score (0..100) for benchmarking base vs LoRA models.
  let score = 0;
  score += Math.min(20, Math.round((Math.min(partCount, 14) / 14) * 20));
  score += hasTertiaryDetail ? 15 : 0;
  score += uvMissingParts.length === 0 && identityMissingParts.length === 0 ? 10 : 0;
  score += Math.min(15, Math.round((Math.min(distinctMaterials, 4) / 4) * 15));
  score += Math.round(weatheredRatio * 15);
  score += floatingParts.length === 0 ? 10 : 0;
  score += bounds && Math.abs(bounds.min[2]) <= thresholds.maxGroundOffsetMeters ? 5 : 0;
  const validViews = requiredViews.filter((v) => renderMap.get(v)?.validPng).length;
  score += Math.round((validViews / requiredViews.length) * 10);

  return {
    statusType: failures.length === 0 ? 'Accepted' : 'Rejected',
    score,
    failures,
    warnings,
    metrics: {
      partCount,
      totalTriangles,
      distinctMaterials,
      weatheredMaterialsCount: weatheredMaterials.length,
      weatheredRatio,
      floatingPartCount: floatingParts.length,
      uvCoverageRatio: partCount > 0 ? (partCount - uvMissingParts.length) / partCount : 0,
      validRenderViews: validViews,
      heightMeters: bounds ? Number((bounds.max[2] - bounds.min[2]).toFixed(4)) : 0,
      minZMeters: bounds ? Number(bounds.min[2].toFixed(4)) : null,
    },
  };
}
