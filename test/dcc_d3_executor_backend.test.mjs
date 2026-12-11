/**
 * Deterministic (zero-vendor) operator backend - contract and execution tests.
 *
 * These tests answer one question: can Maho Studio close the look-dev loop with
 * no DCC application installed? They do that by checking the three claims the
 * backend makes, in order of increasing strength:
 *
 *   1. it declares an honest capability tier for every frozen operator (a claim
 *      about what it can and cannot do, including the vendor-only gaps);
 *   2. every plan step `Op.4` can emit resolves to a real operator, so a plan
 *      can never name work that has no execution body;
 *   3. executing that body on a real mesh produces real vertex streams and real
 *      PNG bytes, deterministically.
 *
 * The third claim is the one that matters: a plan that merely *looks* complete
 * is exactly the failure this module exists to rule out.
 */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CAPABILITY_TIER_TYPES,
  DCC_OPERATOR_IDS,
  DETERMINISTIC_DCC_BACKEND_TYPE,
  DETERMINISTIC_ENGINE_FAMILY_TYPE,
  DETERMINISTIC_EXECUTOR_ID,
  VENDOR_ONLY_CAPABILITY_IDS,
  VERTEX_STREAM_NOOP_PLAN_IDS,
  VERTEX_STREAM_PLAN_BINDINGS,
  buildTextureRecipe,
  compileDeclaredSlot,
  createAssetState,
  createDeterministicRouter,
  describeDeterministicCapabilities,
  executeTextureCompilation,
  executeVertexStreamCompletion,
  exportAssetStateToGlb,
  texturePlanBindingFor,
  validateRecipeParameters,
} from '../src/executors/deterministic/index.mjs';
import { createDccAssetStateFromGlb } from '../src/executors/deterministic/dcc/operator_ir.mjs';
import { encodePNG } from '../src/executors/deterministic/support/png_codec.mjs';
import { createStudioRuntime, createSampleAssetSourcePackage, createSampleBlockoutGuideline } from '../src/operators/index.mjs';
import { runPgpPipeline } from '../src/core/pipeline_runner.mjs';

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = dirname(TEST_DIRECTORY);
const TEMP_PARENT = join(REPOSITORY_ROOT, 'Saved', 'MahoExecutorTest');
const WORK_DIRECTORY = join(TEMP_PARENT, 'deterministic');

/**
 * A real mesh, not a description of one: a unit quad split into two triangles
 * with positions, normals, VEC4 tangents, UVs and a semantic mask stream.
 */
function createQuadState() {
  const positions = [
    [0, 0, 0],
    [1, 0, 0],
    [1, 0, 1],
    [0, 0, 1],
  ];
  return createAssetState({
    assetId: 'probe_quad',
    assetName: 'ProbeQuad',
    meshes: [
      {
        name: 'Body',
        groupName: 'ProbeQuad',
        materialIndex: 0,
        positions,
        normals: positions.map(() => [0, 1, 0]),
        tangents: positions.map(() => [1, 0, 0, 1]),
        uvs: [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ],
        colors: positions.map(() => [0.5, 1, 1, 0]),
        indices: [
          [0, 1, 2],
          [0, 2, 3],
        ],
      },
    ],
    materials: [{ slotIndex: 0, materialName: 'MI_Probe', shadingModelType: 'DefaultLit' }],
  });
}

/** A texture compilation plan shaped exactly like the one `Op.4` emits. */
function createTexturePlan() {
  return [
    {
      textureInputType: 'Albedo',
      dccOperatorId: 'dcc.tex.procedural_synthesize_albedo',
      outputPath: 'textures/compiled/probe/albedo.png',
      sourceRef: null,
      sourceUsageType: 'Ignored',
      constraintStrengthType: 'IgnoreReference',
    },
    {
      textureInputType: 'Normal',
      dccOperatorId: 'dcc.tex.procedural_synthesize_normal',
      outputPath: 'textures/compiled/probe/normal.png',
      sourceRef: null,
      sourceUsageType: 'Ignored',
      constraintStrengthType: 'IgnoreReference',
    },
    {
      textureInputType: 'Orm',
      dccOperatorId: 'dcc.tex.procedural_synthesize_orm',
      outputPath: 'textures/compiled/probe/orm.png',
      sourceRef: null,
      sourceUsageType: 'Ignored',
      constraintStrengthType: 'IgnoreReference',
    },
    {
      textureInputType: 'StylizedRamp',
      dccOperatorId: 'dcc.tex.synthesize_stylized_ramp',
      outputPath: 'textures/compiled/probe/ramp.png',
      sourceRef: null,
      sourceUsageType: 'Ignored',
      constraintStrengthType: 'IgnoreReference',
    },
  ];
}

before(() => {
  mkdirSync(WORK_DIRECTORY, { recursive: true });
});

after(() => {
  rmSync(WORK_DIRECTORY, { recursive: true, force: true });
  try {
    rmSync(TEMP_PARENT, { recursive: true, force: true });
  } catch {
    // Another concurrent run still owns the parent; the per-run directory is gone either way.
  }
});

/* ------------------------------------------------------------------------- */
/* 1. Capability declaration                                                 */
/* ------------------------------------------------------------------------- */

describe('capability declaration', () => {
  test('every frozen operator carries a tier from the closed set', () => {
    const capabilities = describeDeterministicCapabilities();
    assert.equal(capabilities.operatorCount, DCC_OPERATOR_IDS.length);
    const seen = new Set();
    for (const operator of capabilities.operators) {
      assert.equal(CAPABILITY_TIER_TYPES.includes(operator.capabilityTierType), true, operator.operatorId);
      assert.equal(typeof operator.ceilingNote, 'string');
      assert.ok(operator.ceilingNote.length >= 20, `${operator.operatorId} must state a real ceiling`);
      seen.add(operator.capabilityTierType);
    }
    assert.deepEqual(
      DCC_OPERATOR_IDS.filter((operatorId) => !capabilities.operators.some((o) => o.operatorId === operatorId)),
      [],
      'no operator may be silently missing from the capability table',
    );
    assert.deepEqual([...seen].sort(), ['NativeAcceptable', 'NativeSufficient']);
  });

  test('the vendor-only gaps are declared instead of quietly approximated', () => {
    const capabilities = describeDeterministicCapabilities();
    assert.ok(VENDOR_ONLY_CAPABILITY_IDS.length >= 4);
    assert.deepEqual(capabilities.vendorOnlyCapabilityIds, VENDOR_ONLY_CAPABILITY_IDS);
    for (const capabilityId of VENDOR_ONLY_CAPABILITY_IDS) {
      assert.match(capabilityId, /^vendor\./);
      assert.equal(
        capabilities.operators.some((operator) => operator.operatorId === capabilityId),
        false,
        `${capabilityId} must not be claimed as a shipped operator`,
      );
    }
  });

  test('acceptable-tier operators all explain when to escalate', () => {
    const capabilities = describeDeterministicCapabilities();
    for (const operator of capabilities.operators) {
      if (operator.capabilityTierType !== 'NativeAcceptable') {
        continue;
      }
      assert.equal(
        typeof operator.vendorEscalationNote,
        'string',
        `${operator.operatorId} is NativeAcceptable and must say when to escalate`,
      );
      assert.ok(operator.vendorEscalationNote.length >= 30);
    }
  });

  test('the backend reports its own identity', () => {
    const capabilities = describeDeterministicCapabilities();
    assert.equal(capabilities.backendId, DETERMINISTIC_EXECUTOR_ID);
    assert.equal(capabilities.engineFamilyType, DETERMINISTIC_ENGINE_FAMILY_TYPE);
    assert.equal(capabilities.dccBackendType, DETERMINISTIC_DCC_BACKEND_TYPE);
  });
});

/* ------------------------------------------------------------------------- */
/* 2. Coverage and plan bindings                                             */
/* ------------------------------------------------------------------------- */

describe('coverage and plan bindings', () => {
  test('the router covers every frozen operator with a built-in handler', () => {
    const router = createDeterministicRouter();
    for (const operatorId of DCC_OPERATOR_IDS) {
      const handlers = router.listHandlers(operatorId);
      assert.ok(handlers.length > 0, `${operatorId} has no handler`);
      assert.equal(handlers[0].backendType, DETERMINISTIC_DCC_BACKEND_TYPE);
    }
  });

  test('every vertex-stream plan id Op.4 can emit is bound or explicitly a no-op', async () => {
    const runtime = createStudioRuntime();
    const run = await runPgpPipeline({
      kernel: runtime.kernel,
      backend: runtime.backendRegistry.get('dryrun-reference'),
      assetSourcePackage: createSampleAssetSourcePackage(),
      blockoutGuideline: createSampleBlockoutGuideline(),
      maxDepth: 3,
    });
    const plannedIds = new Set();
    for (const region of run.declaredMaterialScene.regions) {
      for (const declaration of region.materialDeclarations) {
        assert.ok(Array.isArray(declaration.requiredVertexStreamTypes));
      }
    }
    for (const region of run.compiledLookDevScene.regions) {
      for (const ref of region.compiledLookDevRefs) {
        for (const step of ref.vertexStreamCompletionPlan.completionSteps) {
          plannedIds.add(step.dccOperatorId);
        }
      }
    }
    assert.ok(plannedIds.size > 0, 'the sample world must exercise at least one vertex stream completion');
    const unbound = [...plannedIds]
      .filter((dccOperatorId) => !Object.hasOwn(VERTEX_STREAM_PLAN_BINDINGS, dccOperatorId))
      .filter((dccOperatorId) => !VERTEX_STREAM_NOOP_PLAN_IDS.includes(dccOperatorId));
    assert.deepEqual(unbound, [], `unbound vertex-stream plan ids: ${unbound.join(', ')}`);
  });

  test('every texture plan id Op.4 can emit resolves to a real operator', async () => {
    const runtime = createStudioRuntime();
    const run = await runPgpPipeline({
      kernel: runtime.kernel,
      backend: runtime.backendRegistry.get('dryrun-reference'),
      assetSourcePackage: createSampleAssetSourcePackage(),
      blockoutGuideline: createSampleBlockoutGuideline(),
      maxDepth: 3,
    });
    const plannedIds = new Set();
    for (const region of run.compiledLookDevScene.regions) {
      for (const ref of region.compiledLookDevRefs) {
        for (const entry of ref.textureCompilationPlan) {
          plannedIds.add(entry.dccOperatorId);
          const binding = texturePlanBindingFor(entry);
          assert.equal(DCC_OPERATOR_IDS.includes(binding.operatorId), true, entry.dccOperatorId);
        }
      }
    }
    assert.ok(plannedIds.size > 0, 'the sample world must exercise at least one texture input');
  });

  test('an unbound plan id fails loudly instead of being skipped', async () => {
    const state = createQuadState();
    await assert.rejects(
      () =>
        executeVertexStreamCompletion(state, {
          missingStreamTypes: ['Weight'],
          completionSteps: [{ streamType: 'Weight', dccOperatorId: 'dcc.geom.invent_weight_stream' }],
        }),
      (error) => error.code === 'UNBOUND_VERTEX_STREAM_PLAN_STEP',
    );
  });

  test('buildTextureRecipe rejects an unsupported bake resolution', () => {
    assert.throws(() => buildTextureRecipe(createTexturePlan(), { resolution: 4096 }), /resolution/);
  });
});

/* ------------------------------------------------------------------------- */
/* 3. Real execution                                                         */
/* ------------------------------------------------------------------------- */

describe('real execution', () => {
  test('vertex stream completion writes a real semantic mask stream', async () => {
    const state = createQuadState();
    const before = state.meshes[0].colors.map((color) => [...color]);
    const result = await executeVertexStreamCompletion(state, {
      missingStreamTypes: ['Color0SemanticMasks'],
      completionSteps: [
        { streamType: 'Color0SemanticMasks', dccOperatorId: 'dcc.bake.semantic_mask_ao_curvature' },
      ],
    });
    assert.equal(result.executedSteps.length, 1);
    assert.equal(result.executedSteps[0].operatorId, 'op.vertex.bake_semantic_masks');
    assert.equal(result.executedSteps[0].backendType, DETERMINISTIC_DCC_BACKEND_TYPE);
    const after = result.state.meshes[0].colors;
    assert.equal(after.length, before.length);
    for (let index = 0; index < after.length; index += 1) {
      assert.equal(after[index].length, 4);
      for (const component of after[index]) {
        assert.equal(Number.isFinite(component), true);
        assert.ok(component >= 0 && component <= 1, 'semantic mask channels must stay normalised');
      }
    }
    assert.notDeepEqual(after, before, 'the bake must actually change the mask stream');
  });

  test('texture compilation produces real PNG-encodable images', async () => {
    const state = createQuadState();
    const result = await executeTextureCompilation(state, createTexturePlan(), { resolution: 256 });
    assert.equal(result.executedSteps.length, 4);
    for (const role of ['albedo', 'normal', 'orm', 'ramp']) {
      const image = result.state.textures[role];
      assert.ok(image, `missing ${role} texture`);
      assert.equal(image.channels, 4);
      // The three PBR channels are square bakes at the requested resolution; a
      // ramp is a strip whose height is rowCount * rowHeight, so only its width
      // is pinned to the bake resolution.
      assert.equal(image.width, 256, `${role} width`);
      if (role === 'ramp') {
        assert.ok(image.height > 0 && image.height <= 1024, 'ramp height must stay a finite strip');
      } else {
        assert.equal(image.height, 256, `${role} height`);
      }
      assert.equal(image.data.length, image.width * image.height * 4);
      const png = encodePNG({ width: image.width, height: image.height, channels: 4, data: image.data });
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }
  });

  test('a compiled slot is deterministic across runs', async () => {
    const plan = createTexturePlan();
    const vertexPlan = {
      missingStreamTypes: ['Color0SemanticMasks'],
      completionSteps: [
        { streamType: 'Color0SemanticMasks', dccOperatorId: 'dcc.bake.semantic_mask_ao_curvature' },
      ],
    };
    const first = await compileDeclaredSlot({
      state: createQuadState(),
      vertexStreamCompletionPlan: vertexPlan,
      textureCompilationPlan: plan,
      resolution: 256,
    });
    const second = await compileDeclaredSlot({
      state: createQuadState(),
      vertexStreamCompletionPlan: vertexPlan,
      textureCompilationPlan: plan,
      resolution: 256,
    });
    assert.equal(first.state.textures.albedo.data.equals(second.state.textures.albedo.data), true);
    assert.equal(first.state.textures.orm.data.equals(second.state.textures.orm.data), true);
    assert.deepEqual(
      first.executedSteps.map((step) => [step.stepIndex, step.operatorId, step.stateHash]),
      second.executedSteps.map((step) => [step.stepIndex, step.operatorId, step.stateHash]),
    );
    assert.equal(first.geometryInvariants.pass, true);
  });

  test('compiled state survives a real GLB round trip', async () => {
    const compiled = await compileDeclaredSlot({
      state: createQuadState(),
      vertexStreamCompletionPlan: {
        missingStreamTypes: ['Color0SemanticMasks'],
        completionSteps: [
          { streamType: 'Color0SemanticMasks', dccOperatorId: 'dcc.bake.semantic_mask_ao_curvature' },
        ],
      },
      textureCompilationPlan: [],
      resolution: 256,
    });
    const glbPath = join(WORK_DIRECTORY, 'probe_quad.glb');
    exportAssetStateToGlb(compiled.state, glbPath);
    const reloaded = createDccAssetStateFromGlb({ glbBufferOrPath: glbPath });
    assert.equal(reloaded.meshes.length >= 1, true);
    assert.equal(reloaded.meshes[0].indices.length, 2);
    const maskStream = reloaded.meshes[0].colors;
    assert.equal(maskStream.length, 4);
    for (const mask of maskStream) {
      assert.equal(mask.length, 4);
      for (const component of mask) {
        assert.ok(Math.abs(component - Math.round(component * 1e6) / 1e6) < 1e-6);
      }
    }
    assert.ok(readFileSync(glbPath).length > 0);
  });

  test('recipe validation rejects a parameter outside the frozen bounds', () => {
    const results = validateRecipeParameters([
      { operatorId: 'op.tex.procedural_pbr_graph', params: { resolution: 300 } },
      { operatorId: 'op.tex.procedural_pbr_graph', params: { resolution: 256 } },
    ]);
    const firstInvalid = JSON.stringify(results[0].result);
    const secondValid = JSON.stringify(results[1].result);
    assert.notEqual(firstInvalid, secondValid, 'an illegal resolution must be reported differently');
    assert.match(firstInvalid, /300|resolution/i);
  });
});