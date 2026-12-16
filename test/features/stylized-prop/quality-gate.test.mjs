import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePropQuality } from '../../../plugins/stylized-prop/index.mjs';

function makeHealthyReadback() {
  return {
    statusType: 'Ok',
    worldBounds: { min: [-0.25, -0.25, 0.0], max: [0.25, 0.25, 0.85] },
    parts: [
      { partId: 'base', roleType: 'Primary', geometryType: 'BoxBevel', triangleCount: 320, hasUvMap: true, nearestPartGapMeters: 0.0 },
      { partId: 'body', roleType: 'Primary', geometryType: 'Lathe', triangleCount: 960, hasUvMap: true, nearestPartGapMeters: 0.0 },
      { partId: 'hood', roleType: 'Secondary', geometryType: 'ArchExtrude', triangleCount: 420, hasUvMap: true, nearestPartGapMeters: 0.0 },
      { partId: 'collar', roleType: 'Secondary', geometryType: 'TorusBand', triangleCount: 360, hasUvMap: true, nearestPartGapMeters: 0.0 },
      { partId: 'handle', roleType: 'Tertiary', geometryType: 'SweepTube', triangleCount: 280, hasUvMap: true, nearestPartGapMeters: 0.004 },
      { partId: 'rivets', roleType: 'Tertiary', geometryType: 'FastenerArray', triangleCount: 240, hasUvMap: true, nearestPartGapMeters: 0.0 },
    ],
    materials: [
      { id: 'aged_iron', baseColor: [0.18, 0.19, 0.22], nodeCount: 22, hasAoNode: true, hasEdgeWearNode: true, hasBumpNode: true },
      { id: 'oak_wood', baseColor: [0.38, 0.24, 0.14], nodeCount: 22, hasAoNode: true, hasEdgeWearNode: true, hasBumpNode: true },
    ],
    renders: [
      { viewId: 'hero', exists: true, validPng: true, lumaStdDev: 0.14, foregroundCoverage: 0.34 },
      { viewId: 'front', exists: true, validPng: true, lumaStdDev: 0.12, foregroundCoverage: 0.31 },
      { viewId: 'side', exists: true, validPng: true, lumaStdDev: 0.12, foregroundCoverage: 0.28 },
      { viewId: 'back', exists: true, validPng: true, lumaStdDev: 0.11, foregroundCoverage: 0.3 },
    ],
  };
}

test('quality gate accepts rich multi-part weathered stylized prop', () => {
  const res = evaluatePropQuality(makeHealthyReadback());
  assert.equal(res.statusType, 'Accepted');
  assert.ok(res.score >= 80);
  assert.equal(res.failures.length, 0);
});

test('quality gate rejects single-material white-box and flat shaders', () => {
  const rb = makeHealthyReadback();
  rb.materials = [{ id: 'white_mat', baseColor: [0.8, 0.8, 0.8], nodeCount: 2, hasAoNode: false, hasEdgeWearNode: false, hasBumpNode: false }];
  const res = evaluatePropQuality(rb);
  assert.equal(res.statusType, 'Rejected');
  assert.ok(res.failures.some((f) => f.code === 'WhiteBoxSingleMaterial'));
  assert.ok(res.failures.some((f) => f.code === 'FlatShaderWhiteBoxRejected'));
});

test('quality gate rejects floating parts, ungrounded props, and missing UVs', () => {
  const rb = makeHealthyReadback();
  rb.worldBounds.min[2] = 0.18;
  rb.parts[4].nearestPartGapMeters = 0.15;
  rb.parts[2].hasUvMap = false;
  const res = evaluatePropQuality(rb);
  assert.equal(res.statusType, 'Rejected');
  assert.ok(res.failures.some((f) => f.code === 'NotGroundedAtOrigin'));
  assert.ok(res.failures.some((f) => f.code === 'FloatingPartsDetected'));
  assert.ok(res.failures.some((f) => f.code === 'MissingUvMap'));
});
