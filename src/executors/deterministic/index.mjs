/**
 * Maho Studio - deterministic (zero-vendor) operator backend.
 *
 * WHY THIS MODULE EXISTS
 *   `Op.4 compile_dcc_lookdev` derives a *plan*: which vertex streams must be
 *   rebuilt, which texture inputs must be compiled, and which DCC operator id
 *   each step maps to. A plan without an execution body is a drawing without a
 *   crew. This module is that body: every operator the plan can name has a real,
 *   deterministic, pure-CPU implementation here, so the pipeline can close its
 *   loop with no external DCC application installed.
 *
 * WHY PURE NODE IS ENOUGH FOR THIS OPERATOR FAMILY
 *   Everything migrated here is a closed-form or iterative CPU algorithm over
 *   vertex and pixel arrays:
 *     - vertex streams, hard-edge normals, MikkTSpace-style tangents, semantic
 *       mask bakes, smooth outline normals;
 *     - nine-slice stretch, free-form deformation, hard-edge bevel, split/merge;
 *     - Garland-Heckbert quadric simplification with boundary / UV-seam / material
 *       seam constraints; tight AABB collision proxies;
 *     - angle-clustered UV unwrap, skyline atlas packing, texel-density
 *       normalisation;
 *     - procedural PBR composition from deterministic noise plus the rasterised
 *       vertex masks, stylised ramp generation, delighting and palette remap.
 *   None of that needs a DCC host process. A DCC host earns its keep on the work
 *   listed under `VendorRequired` in `DCC_OPERATOR_CAPABILITIES` below - high
 *   accuracy ray bakes, organic quad remeshing, robust booleans, sculpting,
 *   simulation, and native authoring formats. Those stay out of this module.
 *
 * WHY THE CAPABILITY TIERS ARE DECLARED AND NOT GUESSED
 *   A pure-CPU implementation is not equally good at every operator. Silently
 *   treating "it produced bytes" as "it is production grade" is exactly the
 *   failure mode this tier table exists to prevent. Each tier states what the
 *   implementation is genuinely good for, and what its ceiling is, so a caller
 *   can decide to escalate to a vendor backend for the cases that need it
 *   instead of discovering the ceiling in a shipped frame.
 *
 * ENGINE-AGNOSTIC: this module knows nothing about any game engine. It exchanges
 * `DccAssetState` values and PNG/GLB bytes only.
 */

import {
  DCC_BACKEND_TYPES,
  DCC_OPERATORS,
  DCC_OPERATOR_IDS,
  DccError,
  DccInvariantError,
  DccParameterError,
  createDccAssetState,
  createDccAssetStateFromGlb,
  createDccRouter,
  describeRouterCoverage,
  evaluateGeometryInvariants,
  exportDccAssetStateToGlb,
  hashDccAssetState,
  validateOperatorParameters,
} from './dcc/operator_ir.mjs';
import { registerVertexStreamOperators } from './dcc/vertex_stream.mjs';
import { registerShapeDeformerOperators } from './dcc/shape_deformer.mjs';
import { registerDecimateLodOperators } from './dcc/decimate_lod.mjs';
import { registerUvUnwrapperOperators } from './dcc/uv_unwrapper.mjs';
import { registerProceduralTextureOperators } from './dcc/procedural_texture.mjs';
import { registerStylizedRampOperators } from './dcc/stylized_ramp.mjs';

/** Stable identifier of this backend inside a `BackendRegistry`. */
export const DETERMINISTIC_EXECUTOR_ID = 'deterministic-node';

/** The backend family name reported by `describeDeterministicCapabilities()`. */
export const DETERMINISTIC_ENGINE_FAMILY_TYPE = 'DeterministicCpu';

/** The DCC backend family every implementation in this module belongs to. */
export const DETERMINISTIC_DCC_BACKEND_TYPE = 'BuiltinNode';

/**
 * How far a pure-CPU implementation of an operator can be trusted.
 *
 *   NativeSufficient - the CPU result IS the final answer. Exhaustive, cheap and
 *                      physically meaningful at any mesh size this pipeline will
 *                      realistically carry.
 *   NativeAcceptable - the CPU result is usable in production, but the operator
 *                      has a known quality or throughput ceiling that a vendor
 *                      backend can beat. Chosen deliberately, with the ceiling
 *                      written down.
 *   VendorRequired   - NOT implemented here on purpose. Pretending a CPU
 *                      approximation were equivalent would be a silent quality
 *                      regression, so the capability is declared missing.
 */
export const CAPABILITY_TIER_TYPES = Object.freeze([
  'NativeSufficient',
  'NativeAcceptable',
  'VendorRequired',
]);

/**
 * Per-operator capability declaration.
 *
 * `ceilingNote` is the honest engineering limit; `vendorEscalationNote` states
 * the concrete situation in which a caller should route elsewhere. Both are
 * required so that "we decided not to do it here" can never be mistaken for
 * "nobody thought about it".
 */
export const DCC_OPERATOR_CAPABILITIES = Object.freeze({
  'op.vertex.orient_and_ground': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote: 'Exact by construction: a rigid transform plus a pivot translation.',
    vendorEscalationNote: null,
  }),
  'op.vertex.rebuild_normals_tangents': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote:
      'Area-weighted accumulation split at the hard-edge threshold, with VEC4 tangent handedness derived from the accumulated bitangent. Matches the classic build-time scheme; it is not a bit-identical port of a specific vendor tool.',
    vendorEscalationNote: null,
  }),
  'op.vertex.bake_semantic_masks': Object.freeze({
    capabilityTierType: 'NativeAcceptable',
    ceilingNote:
      'Curvature and the up/ground masks are exact topological statistics. The occlusion channel is a bounded one-ring hemisphere kernel inside `aoRadiusMeters`, NOT a ray-cast bake: it sees local crevices only and cannot shadow from distant geometry.',
    vendorEscalationNote:
      'Escalate when the AO channel drives lighting rather than wear masking, or when the asset self-occludes at a scale larger than the one-ring neighbourhood.',
  }),
  'op.shape.stretch_9slice': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote: 'Exact: only the middle band moves, both frame ends stay rigid.',
    vendorEscalationNote: null,
  }),
  'op.shape.ffd_deform': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote:
      'Bernstein lattice, taper, bend and twist with a displacement clamp. Self-intersection is bounded by the clamp, not solved.',
    vendorEscalationNote: null,
  }),
  'op.shape.bevel_hard_edges': Object.freeze({
    capabilityTierType: 'NativeAcceptable',
    ceilingNote:
      'Chamfer-and-perturb along edges past the angle threshold. It is an outline treatment for highlight definition, not a full topological bevel that rebuilds the cage.',
    vendorEscalationNote:
      'Escalate when the bevel must remain manifold under subdivision or must produce authored support loops.',
  }),
  'op.mesh.split_or_merge': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote: 'Exact by construction: deterministic partition or weld.',
    vendorEscalationNote: null,
  }),
  'op.mesh.qem_decimate': Object.freeze({
    capabilityTierType: 'NativeAcceptable',
    ceilingNote:
      'Real Garland-Heckbert quadrics with boundary, UV-seam and material-seam constraint planes, a deterministic (cost, id) heap and flip rejection. Quality is competitive; throughput is roughly an order of magnitude below an optimised C++ simplifier on meshes past a few hundred thousand triangles.',
    vendorEscalationNote:
      'Escalate when a single mesh exceeds the offline budget, or when the target requires silhouette-aware / appearance-driven simplification.',
  }),
  'op.mesh.build_collision_proxies': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote: 'Exact by construction: tight AABBs from the real vertex distribution.',
    vendorEscalationNote: null,
  }),
  'op.uv.smart_unwrap': Object.freeze({
    capabilityTierType: 'NativeAcceptable',
    ceilingNote:
      'Angle-threshold chart growth projected onto a per-chart tangent plane, packed by a deterministic skyline packer. This is box/planar-chart class unwrapping: excellent for hard-surface kit pieces, visibly stretched on organic and character shells.',
    vendorEscalationNote:
      'Escalate for organic or deforming meshes that need angle-based flattening (LSCM / ABF++) or artist-cut seams.',
  }),
  'op.uv.normalize_texel_density': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote:
      'Measured 3D-to-UV area ratio, rescaled and repacked. When the atlas cannot hold the requested density the honest drift is reported instead of being clamped away.',
    vendorEscalationNote: null,
  }),
  'op.tex.procedural_pbr_graph': Object.freeze({
    capabilityTierType: 'NativeAcceptable',
    ceilingNote:
      'Deterministic tileable noise (FBM / Worley / scratches / stripes / grime), vertex masks rasterised into UV space with multi-round island dilation, Sobel normal derivation and a physical safe window. Output is procedurally invented detail; it cannot reproduce a photographed surface or authored text.',
    vendorEscalationNote:
      'Escalate for hero assets whose surface identity comes from a captured scan or from lettering and decals that must stay legible.',
  }),
  'op.tex.stylized_ramp_and_delight': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote:
      'Ramp generation with a luminance-monotonicity audit, bilateral delighting and palette attraction. Both the audit and the remap are exact and deterministic.',
    vendorEscalationNote: null,
  }),
  'op.vertex.bake_smooth_outline_normals': Object.freeze({
    capabilityTierType: 'NativeSufficient',
    ceilingNote:
      'Area-weighted averaging over welded positions: every split corner of one physical vertex receives an identical normal, which is what removes outline cracks. Octahedral encoding round-trips inside 0.02 rad.',
    vendorEscalationNote: null,
  }),
});

/**
 * Operators a vendor backend would have to supply. Declared, not implemented.
 *
 * These are listed so that "the deterministic backend covers everything the
 * pipeline plans" is a claim a reader can check, rather than an omission.
 */
export const VENDOR_ONLY_CAPABILITY_IDS = Object.freeze([
  'vendor.bake.ray_ao_thickness_curvature',
  'vendor.geom.organic_quad_remesh',
  'vendor.geom.robust_boolean',
  'vendor.geom.sculpt_and_retopo',
  'vendor.sim.cloth_hair_fluid',
  'vendor.io.authoring_native_formats',
]);

/** Placeholder tolerant registration: each module registers its own operators. */
const REGISTRATION_MODULES = Object.freeze([
  registerVertexStreamOperators,
  registerShapeDeformerOperators,
  registerDecimateLodOperators,
  registerUvUnwrapperOperators,
  registerProceduralTextureOperators,
  registerStylizedRampOperators,
]);

/**
 * Build a router with every frozen DCC operator registered as `BuiltinNode`.
 *
 * @param {{ now?: () => number }} [options]
 * @returns {object} a `DccBackendRouter` whose coverage is total.
 */
export function createDeterministicRouter(options = {}) {
  const router = createDccRouter(options);
  for (const registerModule of REGISTRATION_MODULES) {
    registerModule(router);
  }
  const coveredOperatorIds = new Set(
    describeRouterCoverage(router)
      .filter((entry) => entry.handlerCount > 0)
      .map((entry) => entry.operatorId),
  );
  const uncovered = DCC_OPERATOR_IDS.filter((operatorId) => !coveredOperatorIds.has(operatorId));
  if (uncovered.length > 0) {
    throw new DccError(
      `the deterministic backend does not cover every frozen operator: ${uncovered.join(', ')}`,
      'DETERMINISTIC_COVERAGE_INCOMPLETE',
    );
  }
  return router;
}

/**
 * Report what this backend can and cannot do.
 *
 * @returns {{
 *   backendId: string,
 *   engineFamilyType: string,
 *   dccBackendType: string,
 *   operatorCount: number,
 *   capabilityTierTypes: readonly string[],
 *   operators: object[],
 *   vendorOnlyCapabilityIds: readonly string[],
 * }}
 */
export function describeDeterministicCapabilities() {
  const operators = DCC_OPERATORS.map((operator) => {
    const capability = DCC_OPERATOR_CAPABILITIES[operator.operatorId];
    if (!capability) {
      throw new DccError(
        `operator "${operator.operatorId}" has no declared capability tier`,
        'CAPABILITY_TIER_MISSING',
      );
    }
    return {
      operatorId: operator.operatorId,
      displayName: operator.displayName,
      stageType: operator.stageType,
      capabilityTierType: capability.capabilityTierType,
      ceilingNote: capability.ceilingNote,
      vendorEscalationNote: capability.vendorEscalationNote,
    };
  });
  return {
    backendId: DETERMINISTIC_EXECUTOR_ID,
    engineFamilyType: DETERMINISTIC_ENGINE_FAMILY_TYPE,
    dccBackendType: DETERMINISTIC_DCC_BACKEND_TYPE,
    operatorCount: operators.length,
    capabilityTierTypes: CAPABILITY_TIER_TYPES,
    operators,
    vendorOnlyCapabilityIds: VENDOR_ONLY_CAPABILITY_IDS,
  };
}

/* ------------------------------------------------------------------------- */
/* Plan -> real operator bridging                                             */
/* ------------------------------------------------------------------------- */

/**
 * The deterministic operator that satisfies one Op.4 vertex-stream plan entry.
 *
 * `dcc.geom.rebuild_position_stream` has no entry on purpose: positions are the
 * mesh, so "rebuilding" them is not an operation - claiming otherwise would be a
 * fake step in the lineage.
 */
export const VERTEX_STREAM_PLAN_BINDINGS = Object.freeze({
  'dcc.geom.recompute_normals': Object.freeze({ operatorId: 'op.vertex.rebuild_normals_tangents', params: {} }),
  'dcc.geom.recompute_tangents': Object.freeze({ operatorId: 'op.vertex.rebuild_normals_tangents', params: {} }),
  'dcc.bake.semantic_mask_ao_curvature': Object.freeze({
    operatorId: 'op.vertex.bake_semantic_masks',
    params: {},
  }),
  'dcc.geom.smooth_outline_normals': Object.freeze({
    operatorId: 'op.vertex.bake_smooth_outline_normals',
    params: {},
  }),
  'dcc.uv.rebake_unique_uv0': Object.freeze({ operatorId: 'op.uv.smart_unwrap', params: { targetChannel: 0 } }),
  'dcc.uv.generate_lightmap_uv1': Object.freeze({ operatorId: 'op.uv.smart_unwrap', params: { targetChannel: 1 } }),
});

/** Plan entries that intentionally have no CPU operation. */
export const VERTEX_STREAM_NOOP_PLAN_IDS = Object.freeze(['dcc.geom.rebuild_position_stream']);

/**
 * The deterministic operator that satisfies one Op.4 texture plan entry.
 *
 * Every "synthesize / transfer / procedural" variant resolves to the procedural
 * PBR graph, because that is the operator that can consume the constraint mode
 * and the optional source maps. `StylizedRamp` is the one texture input with its
 * own dedicated operator.
 */
export function texturePlanBindingFor(planEntry) {
  if (!planEntry || typeof planEntry !== 'object') {
    throw new DccParameterError('texturePlanBindingFor requires a plan entry object');
  }
  if (planEntry.textureInputType === 'StylizedRamp') {
    return { operatorId: 'op.tex.stylized_ramp_and_delight', params: {} };
  }
  return { operatorId: 'op.tex.procedural_pbr_graph', params: {} };
}

/**
 * Map a declaration's texture compilation plan onto a concrete operator recipe.
 *
 * The constraint mode decides how the source maps are consumed, which is the
 * whole point of carrying `LockDetail` / `GuideStructure` / `IgnoreReference`
 * this far instead of collapsing it early.
 *
 * @param {object} plan a `textureCompilationPlan` array from Op.4
 * @param {{ resolution?: number, seed?: number }} [options]
 * @returns {{ steps: object[], sourceUsageByInputType: object }}
 */
export function buildTextureRecipe(plan, options = {}) {
  if (!Array.isArray(plan)) {
    throw new DccParameterError('buildTextureRecipe requires a textureCompilationPlan array');
  }
  const resolution = options.resolution ?? 512;
  if (![256, 512, 1024].includes(resolution)) {
    throw new DccParameterError(`unsupported bake resolution ${String(resolution)}; use 256, 512 or 1024`);
  }
  const steps = [];
  const sourceUsageByInputType = {};
  for (const entry of plan) {
    const binding = texturePlanBindingFor(entry);
    const params = { resolution, ...binding.params };
    if (binding.operatorId === 'op.tex.procedural_pbr_graph' && Number.isInteger(options.seed)) {
      params.seed = options.seed;
    }
    steps.push({
      textureInputType: entry.textureInputType,
      outputPath: entry.outputPath,
      constraintStrengthType: entry.constraintStrengthType,
      sourceUsageType: entry.sourceUsageType,
      operatorId: binding.operatorId,
      params,
    });
    sourceUsageByInputType[entry.textureInputType] = entry.sourceUsageType;
  }
  return { steps, sourceUsageByInputType };
}

/* ------------------------------------------------------------------------- */
/* Execution                                                                  */
/* ------------------------------------------------------------------------- */

async function runStepSequence(state, steps, options) {
  const router = options.router ?? createDeterministicRouter();
  let current = state;
  const reports = [];
  let stepIndex = 0;
  for (const step of steps) {
    const result = await router.executeOperator(
      current,
      { operatorId: step.operatorId, params: step.params ?? {} },
      { stepIndex, budgets: options.budgets ?? {}, enforceInvariants: options.enforceInvariants !== false },
    );
    current = result.state;
    reports.push({
      stepIndex,
      operatorId: step.operatorId,
      backendType: result.report?.backendType ?? DETERMINISTIC_DCC_BACKEND_TYPE,
      stateHash: hashDccAssetState(current),
    });
    stepIndex += 1;
  }
  return { state: current, reports };
}

/**
 * Execute an Op.4 vertex-stream completion plan for real.
 *
 * @param {object} state a `DccAssetState` carrying real vertex arrays
 * @param {object} plan  the `vertexStreamCompletionPlan` produced by Op.4
 * @param {{ router?: object, budgets?: object }} [options]
 * @returns {Promise<{ state: object, executedSteps: object[], skippedStreamTypes: string[], missingStreamTypes: string[] }>}
 */
export async function executeVertexStreamCompletion(state, plan, options = {}) {
  if (!plan || !Array.isArray(plan.completionSteps)) {
    throw new DccParameterError('executeVertexStreamCompletion requires a vertexStreamCompletionPlan');
  }
  const steps = [];
  const skippedStreamTypes = [];
  for (const completionStep of plan.completionSteps) {
    const binding = VERTEX_STREAM_PLAN_BINDINGS[completionStep.dccOperatorId];
    if (binding) {
      steps.push({ operatorId: binding.operatorId, params: { ...binding.params } });
      continue;
    }
    if (VERTEX_STREAM_NOOP_PLAN_IDS.includes(completionStep.dccOperatorId)) {
      skippedStreamTypes.push(completionStep.streamType);
      continue;
    }
    throw new DccError(
      `no deterministic operator satisfies the planned vertex stream step "${completionStep.dccOperatorId}"`,
      'UNBOUND_VERTEX_STREAM_PLAN_STEP',
    );
  }
  const executed = await runStepSequence(state, steps, options);
  return {
    state: executed.state,
    executedSteps: executed.reports,
    skippedStreamTypes: skippedStreamTypes.sort(),
    missingStreamTypes: [...plan.missingStreamTypes],
  };
}

/**
 * Execute an Op.4 texture compilation plan for real.
 *
 * Returns the resulting `DccAssetState` whose `textures` map now holds real RGBA
 * buffers. Writing those buffers to disk stays the caller's decision, so this
 * function is pure with respect to the filesystem.
 *
 * @param {object} state a `DccAssetState`
 * @param {object[]} plan the `textureCompilationPlan` produced by Op.4
 * @param {{ router?: object, resolution?: number, seed?: number, budgets?: object }} [options]
 * @returns {Promise<{ state: object, executedSteps: object[], textureRoles: string[] }>}
 */
export async function executeTextureCompilation(state, plan, options = {}) {
  const recipe = buildTextureRecipe(plan, options);
  const executed = await runStepSequence(state, recipe.steps, options);
  const textureRoles = Object.keys(executed.state.textures ?? {}).sort();
  return {
    state: executed.state,
    executedSteps: executed.reports.map((report, index) => ({
      ...report,
      textureInputType: recipe.steps[index].textureInputType,
      outputPath: recipe.steps[index].outputPath,
      sourceUsageType: recipe.steps[index].sourceUsageType,
    })),
    textureRoles,
  };
}

/**
 * Compile one declared material slot end to end: vertex streams first, then the
 * texture set, because the texture bake consumes the masks the first phase just
 * wrote.
 *
 * @param {{
 *   state: object,
 *   vertexStreamCompletionPlan?: object|null,
 *   textureCompilationPlan?: object[]|null,
 *   resolution?: number,
 *   seed?: number,
 *   router?: object,
 *   budgets?: object,
 * }} input
 * @returns {Promise<{ state: object, executedSteps: object[], geometryInvariants: object }>}
 */
export async function compileDeclaredSlot(input) {
  if (!input || typeof input !== 'object') {
    throw new DccParameterError('compileDeclaredSlot requires an input object');
  }
  if (!input.state || typeof input.state !== 'object') {
    throw new DccParameterError('compileDeclaredSlot requires a DccAssetState in `state`');
  }
  const router = input.router ?? createDeterministicRouter();
  let current = input.state;
  const executedSteps = [];

  if (input.vertexStreamCompletionPlan) {
    const vertexPhase = await executeVertexStreamCompletion(current, input.vertexStreamCompletionPlan, {
      router,
      budgets: input.budgets,
    });
    current = vertexPhase.state;
    executedSteps.push(...vertexPhase.executedSteps);
  }

  if (Array.isArray(input.textureCompilationPlan) && input.textureCompilationPlan.length > 0) {
    const texturePhase = await executeTextureCompilation(current, input.textureCompilationPlan, {
      router,
      resolution: input.resolution,
      seed: input.seed,
      budgets: input.budgets,
    });
    current = texturePhase.state;
    executedSteps.push(...texturePhase.executedSteps);
  }

  return {
    state: current,
    executedSteps,
    geometryInvariants: evaluateGeometryInvariants(current, input.budgets ?? {}),
  };
}

/* ------------------------------------------------------------------------- */
/* Byte-level entry points                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Load a real `.glb` into a `DccAssetState` so the operator chain can run on it.
 *
 * The codec underneath takes `glbBufferOrPath`; this entry point accepts either `glbPath` or that
 * name, because the two spellings grew apart and a caller that used the documented one would silently
 * hit the codec's own guard instead of a useful error.
 *
 * @param {{ glbPath?: string, glbBufferOrPath?: string | Buffer, assetId?: string, assetName?: string }} input
 * @returns {object} a `DccAssetState`
 */
export function loadAssetStateFromGlb(input) {
  const source = input?.glbBufferOrPath ?? input?.glbPath;
  if (typeof source !== 'string' && !Buffer.isBuffer(source)) {
    throw new DccParameterError('loadAssetStateFromGlb requires a `glbPath` or `glbBufferOrPath`');
  }
  if (typeof source === 'string' && source.length === 0) {
    throw new DccParameterError('loadAssetStateFromGlb requires a non-empty `glbPath`');
  }
  return createDccAssetStateFromGlb({ ...input, glbBufferOrPath: source });
}

/**
 * Serialise a compiled `DccAssetState` back to a real `.glb`.
 *
 * @param {object} state a `DccAssetState`
 * @param {string} outPath destination path chosen by the caller
 * @returns {object} the GLB export report
 */
export function exportAssetStateToGlb(state, outPath) {
  return exportDccAssetStateToGlb(state, outPath);
}

/** Build a `DccAssetState` from in-memory arrays (used by tests and by callers that already hold data). */
export function createAssetState(input) {
  return createDccAssetState(input);
}

/** Check one operator recipe against the frozen parameter table without executing it. */
export function validateRecipeParameters(steps) {
  if (!Array.isArray(steps)) {
    throw new DccParameterError('validateRecipeParameters requires an array of steps');
  }
  return steps.map((step) => ({
    operatorId: step.operatorId,
    result: validateOperatorParameters(step.operatorId, step.params ?? {}),
  }));
}

export {
  DCC_BACKEND_TYPES,
  DCC_OPERATORS,
  DCC_OPERATOR_IDS,
  DccError,
  DccInvariantError,
  DccParameterError,
  evaluateGeometryInvariants,
  hashDccAssetState,
};