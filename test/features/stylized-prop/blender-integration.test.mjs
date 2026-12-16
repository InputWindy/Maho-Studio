import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readPngSummary } from '../../../plugins/blender/render/index.mjs';
import {
  RECIPE_SCHEMA_VERSION,
  buildAndInspectProp,
  evaluatePropQuality,
  resolveBlenderExecutable,
  validatePropRecipe,
} from '../../../plugins/stylized-prop/index.mjs';

function makeIntegrationRecipe() {
  return {
    schemaVersion: RECIPE_SCHEMA_VERSION,
    propId: 'smoke_waystone_lantern',
    title: 'Stylized Stone Waypost Lantern',
    styleTag: 'hand-painted-adventure',
    targetHeightMeters: 1.05,
    materials: [
      {
        id: 'carved_granite',
        surfaceType: 'CarvedStone',
        baseColor: [0.46, 0.45, 0.43],
        secondaryColor: [0.32, 0.31, 0.3],
        roughness: 0.78,
        edgeWearColor: [0.68, 0.66, 0.61],
        edgeWearStrength: 0.58,
        aoStrength: 0.72,
        reliefScale: 16,
        reliefStrength: 0.35,
        weatheringType: 'Moss',
        weatheringColor: [0.22, 0.34, 0.16],
        weatheringStrength: 0.52,
      },
      {
        id: 'wrought_iron',
        surfaceType: 'ForgedMetal',
        baseColor: [0.16, 0.17, 0.2],
        secondaryColor: [0.09, 0.1, 0.12],
        metallic: 0.88,
        roughness: 0.4,
        edgeWearColor: [0.55, 0.58, 0.62],
        edgeWearStrength: 0.62,
        aoStrength: 0.65,
        weatheringType: 'Rust',
        weatheringColor: [0.44, 0.2, 0.08],
        weatheringStrength: 0.32,
      },
      {
        id: 'warm_crystal',
        surfaceType: 'EmissiveCrystal',
        baseColor: [0.98, 0.74, 0.32],
        secondaryColor: [0.92, 0.48, 0.16],
        roughness: 0.18,
        edgeWearStrength: 0.25,
        aoStrength: 0.2,
        emissionColor: [1.0, 0.68, 0.24],
        emissionStrength: 5.5,
      },
    ],
    parts: [
      {
        id: 'plinth_lower',
        roleType: 'Primary',
        geometryType: 'BoxBevel',
        materialId: 'carved_granite',
        location: [0, 0, 0],
        params: { width: 0.46, depth: 0.46, height: 0.14, bevelWidth: 0.025, taperX: 0.9, taperY: 0.9 },
      },
      {
        id: 'pillar_shaft',
        roleType: 'Primary',
        geometryType: 'CylinderBevel',
        materialId: 'carved_granite',
        location: [0, 0, 0.13],
        params: { topRadius: 0.12, bottomRadius: 0.16, height: 0.48, sides: 8, bevelWidth: 0.015, fluteCount: 8, fluteDepth: 0.08 },
      },
      {
        id: 'mid_collar',
        roleType: 'Secondary',
        geometryType: 'TorusBand',
        materialId: 'wrought_iron',
        location: [0, 0, 0.58],
        params: { majorRadius: 0.135, minorRadius: 0.022, rivetCount: 8, rivetRadius: 0.012 },
      },
      {
        id: 'lantern_housing',
        roleType: 'Secondary',
        geometryType: 'ArchExtrude',
        materialId: 'wrought_iron',
        location: [0, 0, 0.6],
        params: { span: 0.28, depth: 0.28, wallHeight: 0.14, archHeight: 0.12, archStyleType: 'Pointed', hollowThickness: 0.04, bevelWidth: 0.01 },
      },
      {
        id: 'glowing_core',
        roleType: 'Accent',
        geometryType: 'FacetedCrystal',
        materialId: 'warm_crystal',
        location: [0, 0, 0.62],
        params: { radius: 0.07, height: 0.2, sides: 6, tipRatio: 0.35, clusterCount: 3, seed: 7 },
      },
      {
        id: 'roof_cap',
        roleType: 'Secondary',
        geometryType: 'Lathe',
        materialId: 'carved_granite',
        location: [0, 0, 0.85],
        params: {
          profile: [[0.24, 0], [0.22, 0.04], [0.12, 0.14], [0.04, 0.2], [0.005, 0.22]],
          segments: 8,
          bevelWidth: 0.008,
        },
      },
      {
        id: 'side_bracket',
        roleType: 'Tertiary',
        geometryType: 'ScrollBracket',
        materialId: 'wrought_iron',
        location: [0.12, 0, 0.48],
        mirrorX: true,
        params: { width: 0.12, height: 0.18, thickness: 0.016, curlFactor: 0.6 },
      },
      {
        id: 'plinth_studs',
        roleType: 'Tertiary',
        geometryType: 'FastenerArray',
        materialId: 'wrought_iron',
        location: [0, 0, 0.14],
        params: { patternType: 'RectPerimeter', count: 8, spanX: 0.36, spanY: 0.36, size: 0.016, headType: 'Pyramid' },
      },
    ],
    renderSettings: {
      engineType: 'CYCLES',
      samples: 16,
      resolution: 384,
    },
  };
}

test('stylized-prop Blender integration builds editable weathered prop and passes quality gate', async (t) => {
  const blender = resolveBlenderExecutable();
  assert.ok(blender, 'Native Blender required for prop integration');

  const outDir = mkdtempSync(join(tmpdir(), 'maho-stylized-prop-test-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const checked = validatePropRecipe(makeIntegrationRecipe());
  assert.equal(checked.statusType, 'Accepted');

  const invalid = await buildAndInspectProp({ recipe: { ...checked.recipe, propId: '../escape' }, outDir });
  assert.equal(invalid.statusType, 'Rejected');
  await assert.rejects(buildAndInspectProp({ recipe: checked.recipe, outDir, blenderExecutable: blender }), { code: 'EEXIST' });
  const res = await buildAndInspectProp({
    recipe: checked.recipe,
    outDir: join(outDir, 'candidate'),
    blenderExecutable: blender,
    renderViews: true,
  });

  assert.equal(res.statusType, 'Ok', `Blender build/readback failed: ${res.buildRun?.stderr ?? ''}`);
  assert.ok(existsSync(res.blendPath));
  assert.ok(existsSync(join(res.rendersDir, 'contact_sheet.png')));

  for (const view of ['hero', 'front', 'side', 'back', 'contact_sheet']) {
    assert.ok(readPngSummary(join(res.rendersDir, view + '.png')).safeChunks, view);
  }

  const gate = evaluatePropQuality(res.readback, checked.recipe);
  assert.equal(gate.statusType, 'Accepted', `Quality gate failures: ${JSON.stringify(gate.failures)}`);
  assert.ok(gate.score >= 85, `Expected score >= 85, got ${gate.score}`);
  assert.equal(gate.metrics.floatingPartCount, 0);
  assert.equal(gate.metrics.uvCoverageRatio, 1);
  assert.equal(gate.metrics.validRenderViews, 4);
});
