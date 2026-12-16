import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RECIPE_SCHEMA_VERSION,
  applyRecipePatch,
  validatePropRecipe,
} from '../../../plugins/stylized-prop/index.mjs';

function makeSampleRecipe() {
  return {
    schemaVersion: RECIPE_SCHEMA_VERSION,
    propId: 'test_lantern_01',
    title: 'Stylized Guard Lantern',
    styleTag: 'hand-painted-fantasy',
    targetHeightMeters: 0.72,
    materials: [
      {
        id: 'forged_iron',
        surfaceType: 'ForgedMetal',
        baseColor: [0.16, 0.17, 0.2],
        secondaryColor: [0.1, 0.11, 0.13],
        metallic: 0.85,
        roughness: 0.42,
        edgeWearStrength: 0.65,
        aoStrength: 0.7,
        weatheringType: 'Rust',
        weatheringColor: [0.42, 0.18, 0.08],
        weatheringStrength: 0.35,
      },
      {
        id: 'amber_glass',
        surfaceType: 'EmissiveCrystal',
        baseColor: [0.95, 0.68, 0.25],
        roughness: 0.15,
        emissionColor: [1.0, 0.68, 0.22],
        emissionStrength: 4.5,
        edgeWearStrength: 0.2,
        aoStrength: 0.25,
      },
    ],
    parts: [
      {
        id: 'base_pedestal',
        roleType: 'Primary',
        geometryType: 'CylinderBevel',
        materialId: 'forged_iron',
        location: [0, 0, 0],
        params: { topRadius: 0.15, bottomRadius: 0.18, height: 0.08, sides: 8, bevelWidth: 0.012 },
      },
      {
        id: 'lantern_core',
        roleType: 'Accent',
        geometryType: 'Lathe',
        materialId: 'amber_glass',
        location: [0, 0, 0.08],
        params: {
          profile: [[0.11, 0], [0.13, 0.14], [0.11, 0.3]],
          segments: 12,
        },
      },
      {
        id: 'top_collar',
        roleType: 'Secondary',
        geometryType: 'TorusBand',
        materialId: 'forged_iron',
        location: [0, 0, 0.38],
        params: { majorRadius: 0.13, minorRadius: 0.018, rivetCount: 8, rivetRadius: 0.01 },
      },
    ],
  };
}

test('PropRecipe schema accepts valid recipe and computes deterministic canonical digest', () => {
  const a = validatePropRecipe(makeSampleRecipe());
  const b = validatePropRecipe(makeSampleRecipe());
  assert.equal(a.statusType, 'Accepted');
  assert.equal(a.digest, b.digest);
  assert.match(a.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(a.recipe.renderSettings.engineType, 'CYCLES');
});

test('PropRecipe schema refuses unknown fields, bad material references, and invalid geometry params', () => {
  const unknownField = makeSampleRecipe();
  unknownField.sneakyExtra = true;
  assert.equal(validatePropRecipe(unknownField).statusType, 'Rejected');

  const badMatRef = makeSampleRecipe();
  badMatRef.parts[0].materialId = 'nonexistent_mat';
  const r1 = validatePropRecipe(badMatRef);
  assert.equal(r1.statusType, 'Rejected');
  assert.ok(r1.diagnostics.some((d) => d.code === 'SchemaUnknownMaterialRef'));

  const badLathe = makeSampleRecipe();
  badLathe.parts[1].params.profile = [[0.1, 0]];
  const r2 = validatePropRecipe(badLathe);
  assert.equal(r2.statusType, 'Rejected');
  assert.ok(r2.diagnostics.some((d) => d.code === 'SchemaLatheProfile'));
});

test('applyRecipePatch applies targeted upgrades and enforces protectedPartIds', () => {
  const base = makeSampleRecipe();
  const blocked = applyRecipePatch(
    base,
    {
      operations: [{ opType: 'UpdatePart', partId: 'base_pedestal', changes: { scale: [2, 2, 2] } }],
    },
    ['base_pedestal'],
  );
  assert.equal(blocked.statusType, 'Rejected');
  assert.ok(blocked.diagnostics.some((d) => d.code === 'ProtectedPartViolation'));

  const ok = applyRecipePatch(
    base,
    {
      operations: [
        {
          opType: 'AddPart',
          part: {
            id: 'base_rivets',
            roleType: 'Tertiary',
            geometryType: 'FastenerArray',
            materialId: 'forged_iron',
            location: [0, 0, 0.04],
            params: { patternType: 'Circle', count: 8, radius: 0.165, size: 0.012, headType: 'Dome' },
          },
        },
        {
          opType: 'UpdateMaterial',
          materialId: 'forged_iron',
          changes: { weatheringStrength: 0.55 },
        },
      ],
    },
    ['base_pedestal'],
  );
  assert.equal(ok.statusType, 'Accepted');
  assert.equal(ok.recipe.parts.length, 4);
  assert.equal(ok.recipe.materials[0].weatheringStrength, 0.55);
});
