/**
 * Maho DCC Foundry — orthogonal operator IR, frozen operator registry, pluggable backend
 * router, GLB <-> `DccAssetState` codec and the shared post-geometry invariant gate.
 *
 * Contract (docs/MAHO_DCC_FOUNDRY_ARCHITECTURE.md, iron laws D-R1..D-R4):
 *   1. Operators only ever exchange the standard `DccAssetState`; no backend-private format
 *      crosses an operator boundary.
 *   2. Every backend result passes the same `evaluateGeometryInvariants` ruler, so a low
 *      quality external DCC can never silently ship NaN, flipped or over-budget geometry.
 *   3. The router records the honest `backendType`, priority, timings and before/after
 *      metrics of every step, which is what the D3 lineage publisher consumes.
 *   4. Backends register per `operatorId`, therefore one recipe may mix the built-in Node
 *      engine with an external DCC operator by operator without any operator noticing.
 *
 * Zero dependencies: Node.js built-ins plus the existing Foundry `core/` codecs, which are
 * reused read-only (`canonical_json` for hashing, `glb_codec` for GLB container packing).
 *
 * Industrial provenance for the shared kernel:
 *   - Hard-edge angle thresholds and area-weighted normal accumulation follow the same
 *     model as Unreal `Engine/Source/Runtime/Engine/Private/StaticMeshBuild.cpp`
 *     (`BuildVertexNormals`): triangles are accumulated with area weights and split along
 *     edges whose dihedral deviation exceeds the smoothing threshold.
 *   - Tangent handedness (+/-1) follows MikkTSpace as consumed by UE's
 *     `GenerateTangents` path; the sign is derived from the accumulated bitangent.
 *   - Quadric error metrics (see `decimate_lod.mjs`) follow Garland & Heckbert 1997,
 *     "Surface Simplification Using Quadric Error Metrics".
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { contentHash, sha256, slugify } from '../support/canonical_json.mjs';
import {
  GLTF_COMPONENT_TYPE,
  GLTF_TYPE_COMPONENTS,
  packGLB,
  unpackGLB,
} from '../support/glb_codec.mjs';

// ---------------------------------------------------------------------------------------
// Frozen schema and enum surface
// ---------------------------------------------------------------------------------------

export const DCC_ASSET_STATE_SCHEMA = 'maho.dcc_asset_state/v1';
export const DCC_RECIPE_SCHEMA = 'maho.dcc_recipe/v1';
export const DCC_RECIPE_REPORT_SCHEMA = 'maho.dcc_recipe_report/v1';
export const DCC_BACKEND_TYPES = Object.freeze(['BuiltinNode', 'BlenderHeadless', 'CustomExternal']);
export const DCC_STAGE_TYPES = Object.freeze(['ShapeAndVertex', 'UvAndLod', 'ProceduralPbr', 'StylizedRamp']);

const SKILL_SHAPE_AND_VERTEX = 'maho-dcc-shape-and-vertex';
const SKILL_UV_AND_LOD = 'maho-dcc-uv-and-lod';
const SKILL_PROCEDURAL_PBR = 'maho-dcc-procedural-pbr';
const SKILL_STYLIZED_RAMP = 'maho-dcc-stylized-ramp';

const ATTRIBUTE_STREAM_ARITY = Object.freeze({
  positions: 3,
  normals: 3,
  tangents: 4,
  uvs: 2,
  uv1s: 2,
  colors: 4,
});

/**
 * Parameter descriptor used by the frozen operator table. `minValue`/`maxValue` are hard
 * safety bounds, `allowedValues` is a closed enumeration, `defaultValue` is what the router
 * injects when the recipe omits the parameter.
 *
 * @param {object} descriptor
 * @returns {Readonly<object>}
 */
function bound(descriptor) {
  return Object.freeze({ ...descriptor });
}

const FRONT_AXIS_TYPES = Object.freeze(['PosX', 'NegX', 'PosZ', 'NegZ']);
const PIVOT_TYPES = Object.freeze(['BottomCenter', 'Center']);
const AXIS_TYPES = Object.freeze(['X', 'Y', 'Z']);
const UV_CHANNEL_TYPES = Object.freeze([0, 1]);

/**
 * The 14 frozen atomic operators. Metadata is deep-frozen so no backend, skill or recipe can
 * widen a bound at runtime; `OperatorRegistry` is the only lookup path.
 */
export const DCC_OPERATORS = Object.freeze(
  [
    {
      operatorId: 'op.vertex.orient_and_ground',
      displayName: 'Orient front axis to -Z and ground the pivot',
      stageType: 'ShapeAndVertex',
      ownerSkillId: SKILL_SHAPE_AND_VERTEX,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        sourceFrontAxisType: bound({
          valueType: 'enum',
          allowedValues: FRONT_AXIS_TYPES,
          defaultValue: 'NegZ',
        }),
        pivotType: bound({ valueType: 'enum', allowedValues: PIVOT_TYPES, defaultValue: 'BottomCenter' }),
      }),
    },
    {
      operatorId: 'op.vertex.rebuild_normals_tangents',
      displayName: 'Rebuild hard-edge normals and MikkTSpace-style VEC4 tangents',
      stageType: 'ShapeAndVertex',
      ownerSkillId: SKILL_SHAPE_AND_VERTEX,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        hardEdgeAngleDegrees: bound({ valueType: 'number', minValue: 15, maxValue: 180, defaultValue: 60 }),
      }),
    },
    {
      operatorId: 'op.vertex.bake_semantic_masks',
      displayName: 'Bake curvature / AO / up-mask / ground-gradient into COLOR_0',
      stageType: 'ShapeAndVertex',
      ownerSkillId: SKILL_SHAPE_AND_VERTEX,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        aoRadiusMeters: bound({ valueType: 'number', minValue: 0.01, maxValue: 2, defaultValue: 0.35 }),
        groundHeightMeters: bound({ valueType: 'number', minValue: 0.001, maxValue: 5, defaultValue: 0.5 }),
        curvatureGain: bound({ valueType: 'number', minValue: 0, maxValue: 8, defaultValue: 2.4 }),
      }),
    },
    {
      operatorId: 'op.shape.stretch_9slice',
      displayName: 'Nine-slice stretch that keeps both frame ends rigid',
      stageType: 'ShapeAndVertex',
      ownerSkillId: SKILL_SHAPE_AND_VERTEX,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        axisType: bound({ valueType: 'enum', allowedValues: AXIS_TYPES, defaultValue: 'Y' }),
        targetExtentMeters: bound({ valueType: 'number', minValue: 0.05, maxValue: 200, defaultValue: 2 }),
        marginRatio: bound({ valueType: 'number', minValue: 0.1, maxValue: 0.4, defaultValue: 0.25 }),
      }),
    },
    {
      operatorId: 'op.shape.ffd_deform',
      displayName: 'Taper / bend / twist / 3x3x3 Bernstein lattice deformation',
      stageType: 'ShapeAndVertex',
      ownerSkillId: SKILL_SHAPE_AND_VERTEX,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        modeType: bound({
          valueType: 'enum',
          allowedValues: Object.freeze(['Taper', 'Bend', 'Twist', 'Lattice3x3x3']),
          defaultValue: 'Taper',
        }),
        strength: bound({ valueType: 'number', minValue: -1, maxValue: 1, defaultValue: 0.25 }),
        maxDisplacementRatio: bound({ valueType: 'number', minValue: 0, maxValue: 0.35, defaultValue: 0.2 }),
        latticeDisplacements: bound({
          valueType: 'vectorList',
          arity: 3,
          allowedLengths: Object.freeze([0, 27]),
          maxLength: 27,
          defaultValue: Object.freeze([]),
        }),
      }),
    },
    {
      operatorId: 'op.shape.bevel_hard_edges',
      displayName: 'Chamfer band on hard edges with overlap clamping',
      stageType: 'ShapeAndVertex',
      ownerSkillId: SKILL_SHAPE_AND_VERTEX,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        angleThresholdDegrees: bound({ valueType: 'number', minValue: 1, maxValue: 180, defaultValue: 30 }),
        bevelWidthMeters: bound({ valueType: 'number', minValue: 0.0005, maxValue: 0.08, defaultValue: 0.01 }),
      }),
    },
    {
      operatorId: 'op.mesh.split_or_merge',
      displayName: 'Split by material / connected component or merge primitives',
      stageType: 'ShapeAndVertex',
      ownerSkillId: SKILL_SHAPE_AND_VERTEX,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        actionType: bound({
          valueType: 'enum',
          allowedValues: Object.freeze(['SplitByMaterial', 'SplitConnected', 'MergeAll']),
          defaultValue: 'MergeAll',
        }),
      }),
    },
    {
      operatorId: 'op.mesh.qem_decimate',
      displayName: 'Garland-Heckbert QEM edge-collapse decimation with LOD chain',
      stageType: 'UvAndLod',
      ownerSkillId: SKILL_UV_AND_LOD,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        targetRatio: bound({ valueType: 'number', minValue: 0.1, maxValue: 0.98, defaultValue: 0.5 }),
        maxTriangles: bound({ valueType: 'number', minValue: 4, maxValue: 2000000, defaultValue: 2000000 }),
        preserveBoundary: bound({ valueType: 'boolean', defaultValue: true }),
        preserveUvSeams: bound({ valueType: 'boolean', defaultValue: true }),
        generateLods: bound({ valueType: 'boolean', defaultValue: false }),
      }),
    },
    {
      operatorId: 'op.mesh.build_collision_proxies',
      displayName: 'Build tight AABB collision proxy boxes',
      stageType: 'UvAndLod',
      ownerSkillId: SKILL_UV_AND_LOD,
      mutatesGeometry: false,
      mutatesUv: false,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        proxyModeType: bound({
          valueType: 'enum',
          allowedValues: Object.freeze(['SingleBox', 'SplitByPart', 'SubgridBoxes']),
          defaultValue: 'SingleBox',
        }),
        maxBoxes: bound({ valueType: 'number', minValue: 1, maxValue: 16, defaultValue: 8 }),
      }),
    },
    {
      operatorId: 'op.uv.smart_unwrap',
      displayName: 'Angle-clustered smart unwrap with skyline atlas packing',
      stageType: 'UvAndLod',
      ownerSkillId: SKILL_UV_AND_LOD,
      mutatesGeometry: true,
      mutatesUv: true,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        targetChannel: bound({ valueType: 'enum', allowedValues: UV_CHANNEL_TYPES, defaultValue: 0 }),
        angleThresholdDegrees: bound({ valueType: 'number', minValue: 5, maxValue: 179, defaultValue: 66 }),
        paddingPixels: bound({ valueType: 'number', minValue: 0, maxValue: 64, defaultValue: 4 }),
        resolution: bound({ valueType: 'number', minValue: 32, maxValue: 4096, defaultValue: 512 }),
      }),
    },
    {
      operatorId: 'op.uv.normalize_texel_density',
      displayName: 'Normalize texel density and repack UV islands',
      stageType: 'UvAndLod',
      ownerSkillId: SKILL_UV_AND_LOD,
      mutatesGeometry: false,
      mutatesUv: true,
      mutatesTextures: false,
      mutatesMaterials: false,
      paramBounds: Object.freeze({
        targetTexelsPerMeter: bound({ valueType: 'number', minValue: 1, maxValue: 8192, defaultValue: 512 }),
        textureSize: bound({ valueType: 'number', minValue: 32, maxValue: 4096, defaultValue: 512 }),
        targetChannel: bound({ valueType: 'enum', allowedValues: UV_CHANNEL_TYPES, defaultValue: 0 }),
        paddingPixels: bound({ valueType: 'number', minValue: 0, maxValue: 64, defaultValue: 2 }),
      }),
    },
    {
      operatorId: 'op.tex.procedural_pbr_graph',
      displayName: 'Procedural PBR graph compositor (D2)',
      stageType: 'ProceduralPbr',
      ownerSkillId: SKILL_PROCEDURAL_PBR,
      mutatesGeometry: false,
      mutatesUv: false,
      mutatesTextures: true,
      mutatesMaterials: true,
      // The frozen parameter table only carries scalar / boolean / enum / arity-three numeric
      // vector lists, so every structured input of this operator is a documented triple: the layer
      // stack (`[layerCode, strength, auxiliary]`), the base colour and the per-layer palette
      // (`[r, g, b]` in sRGB 8-bit units). `procedural_texture.mjs` owns the codecs
      // (`encodeLayerStack` / `decodeLayerStack`) and rejects an unknown layer code.
      paramBounds: Object.freeze({
        resolution: bound({
          valueType: 'enum',
          allowedValues: Object.freeze([256, 512, 1024]),
          defaultValue: 512,
        }),
        seed: bound({ valueType: 'number', minValue: 0, maxValue: 2147483647, defaultValue: 0 }),
        // Base colour used when the state carries no source albedo. sRGB 8-bit triple, as a
        // one-entry vector list because the frozen table only accepts numeric vectors.
        baseColorRgb: bound({
          valueType: 'vectorList',
          arity: 3,
          maxLength: 1,
          defaultValue: Object.freeze([Object.freeze([132, 138, 141])]),
        }),
        baseRoughness: bound({ valueType: 'number', minValue: 0, maxValue: 1, defaultValue: 0.62 }),
        baseMetallic: bound({ valueType: 'number', minValue: 0, maxValue: 1, defaultValue: 0.18 }),
        // Layer stack as `[layerCode, strength, auxiliary]` triples; codes are
        // 1 RecolorGrade, 2 EdgeWear, 3 CavityDirt, 4 GroundGrime, 5 TopDustOrSnow,
        // 6 RustPatches, 7 EmissiveAccent. An empty list means the canonical wasteland stack.
        layers: bound({ valueType: 'vectorList', arity: 3, maxLength: 7, defaultValue: Object.freeze([]) }),
        // Per-layer sRGB 8-bit colours indexed by `layerCode - 1`; missing entries use the
        // documented default palette.
        layerPaletteRgb: bound({
          valueType: 'vectorList',
          arity: 3,
          maxLength: 7,
          defaultValue: Object.freeze([
            Object.freeze([150, 116, 86]),
            Object.freeze([188, 192, 196]),
            Object.freeze([46, 40, 34]),
            Object.freeze([62, 54, 40]),
            Object.freeze([206, 202, 190]),
            Object.freeze([138, 76, 36]),
            Object.freeze([255, 148, 48]),
          ]),
        }),
        dilationPixels: bound({ valueType: 'number', minValue: 0, maxValue: 32, defaultValue: 6 }),
        normalStrength: bound({ valueType: 'number', minValue: 0, maxValue: 4, defaultValue: 1.25 }),
        wearScale: bound({ valueType: 'number', minValue: 0.5, maxValue: 48, defaultValue: 9 }),
        rustCoverage: bound({ valueType: 'number', minValue: 0, maxValue: 1, defaultValue: 0.5 }),
        emissiveIntensity: bound({ valueType: 'number', minValue: 0, maxValue: 16, defaultValue: 2.5 }),
        enforceSafeWindow: bound({ valueType: 'boolean', defaultValue: true }),
        safeWindowMin: bound({ valueType: 'number', minValue: 0, maxValue: 128, defaultValue: 35 }),
        safeWindowMax: bound({ valueType: 'number', minValue: 128, maxValue: 255, defaultValue: 235 }),
      }),
    },
    {
      operatorId: 'op.tex.stylized_ramp_and_delight',
      displayName: 'Stylized ramp generation and albedo delighting (D2)',
      stageType: 'StylizedRamp',
      ownerSkillId: SKILL_STYLIZED_RAMP,
      mutatesGeometry: false,
      mutatesUv: false,
      mutatesTextures: true,
      mutatesMaterials: true,
      // Same triple encoding contract as the procedural graph: `rampRows` is
      // `[rowIndex, position, packedRgb]` and `paletteHex` is the sRGB 8-bit triple a `#rrggbb`
      // literal denotes. `stylized_ramp.mjs` owns `encodeRampStop` / `decodeRampStop` /
      // `resolvePalette`, and the monotonicity audit rejects a non-monotone ramp outright.
      paramBounds: Object.freeze({
        delightStrength: bound({ valueType: 'number', minValue: 0, maxValue: 1, defaultValue: 0.65 }),
        posterizeLevels: bound({ valueType: 'number', minValue: 2, maxValue: 16, defaultValue: 5 }),
        resolution: bound({
          valueType: 'enum',
          allowedValues: Object.freeze([256, 512, 1024]),
          defaultValue: 512,
        }),
        rampWidth: bound({ valueType: 'number', minValue: 32, maxValue: 1024, defaultValue: 256 }),
        rampRowHeight: bound({ valueType: 'number', minValue: 4, maxValue: 128, defaultValue: 32 }),
        rampTransitionType: bound({
          valueType: 'enum',
          allowedValues: Object.freeze(['Stepped', 'SmoothStep']),
          defaultValue: 'SmoothStep',
        }),
        // Ramp stops as `[rowIndex, position, packedRgb]` triples (packedRgb = r * 65536 +
        // g * 256 + b); an empty list means the canonical four-row toon ramp.
        rampRows: bound({ valueType: 'vectorList', arity: 3, maxLength: 48, defaultValue: Object.freeze([]) }),
        // Stylisation palette as sRGB 8-bit triples (the values a `#rrggbb` literal denotes);
        // an empty list means the sourced colours are kept untouched.
        paletteHex: bound({ valueType: 'vectorList', arity: 3, maxLength: 8, defaultValue: Object.freeze([]) }),
        palettePullStrength: bound({ valueType: 'number', minValue: 0, maxValue: 1, defaultValue: 0.45 }),
        bilateralRadius: bound({ valueType: 'number', minValue: 1, maxValue: 6, defaultValue: 2 }),
        bilateralSigmaRange: bound({ valueType: 'number', minValue: 0.05, maxValue: 1, defaultValue: 0.25 }),
        normalSoftenFactor: bound({ valueType: 'number', minValue: 0, maxValue: 1, defaultValue: 0.5 }),
        targetRoughness: bound({ valueType: 'number', minValue: 0, maxValue: 1, defaultValue: 0.72 }),
        rampMonotonicityTolerance: bound({ valueType: 'number', minValue: 0, maxValue: 8, defaultValue: 0.5 }),
      }),
    },
    {
      operatorId: 'op.vertex.bake_smooth_outline_normals',
      displayName: 'Bake position-welded smooth outline normals (D2)',
      stageType: 'StylizedRamp',
      ownerSkillId: SKILL_STYLIZED_RAMP,
      mutatesGeometry: true,
      mutatesUv: false,
      mutatesTextures: false,
      // The baked outline width is written to every material slot, so the operator mutates the
      // material IR as well as the vertex streams.
      mutatesMaterials: true,
      paramBounds: Object.freeze({
        targetAttributeType: bound({
          valueType: 'enum',
          allowedValues: Object.freeze(['TexCoord1Octahedral', 'Color0Rgb']),
          defaultValue: 'TexCoord1Octahedral',
        }),
        outlineWidthMeters: bound({ valueType: 'number', minValue: 0, maxValue: 0.2, defaultValue: 0.02 }),
        weldToleranceMeters: bound({ valueType: 'number', minValue: 0.000001, maxValue: 0.01, defaultValue: 0.0001 }),
      }),
    },
  ].map((operator) => Object.freeze(operator)),
);

export const DCC_OPERATOR_IDS = Object.freeze(DCC_OPERATORS.map((operator) => operator.operatorId));

/**
 * Read-only lookup over `DCC_OPERATORS`. Registration of new operators is deliberately not
 * supported: the table is the frozen contract every skill and backend is written against.
 */
export class OperatorRegistry {
  constructor(operators = DCC_OPERATORS) {
    this.byId = new Map(operators.map((operator) => [operator.operatorId, operator]));
    if (this.byId.size !== operators.length) {
      throw new Error('DCC operator table contains duplicate operatorId entries');
    }
  }

  has(operatorId) {
    return this.byId.has(operatorId);
  }

  get(operatorId) {
    const operator = this.byId.get(operatorId);
    if (!operator) {
      throw new DccParameterError(`Unknown DCC operator "${operatorId}"`);
    }
    return operator;
  }

  list() {
    return [...this.byId.values()];
  }

  listByStage(stageType) {
    return this.list().filter((operator) => operator.stageType === stageType);
  }

  listBySkill(skillId) {
    return this.list().filter((operator) => operator.ownerSkillId === skillId);
  }
}

export const DCC_OPERATOR_REGISTRY = new OperatorRegistry();

// ---------------------------------------------------------------------------------------
// Error surface
// ---------------------------------------------------------------------------------------

export class DccError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'DccError';
    this.code = code;
  }
}

export class DccParameterError extends DccError {
  constructor(message, issues = []) {
    super(message, 'DccParameterError');
    this.name = 'DccParameterError';
    this.issues = issues;
  }
}

export class DccBackendMissingError extends DccError {
  constructor(operatorId) {
    super(`No available backend handler is registered for "${operatorId}"`, 'DccBackendMissingError');
    this.name = 'DccBackendMissingError';
    this.operatorId = operatorId;
  }
}

export class DccInvariantError extends DccError {
  constructor(operatorId, invariantResult, stepReport) {
    const codes = [...new Set(invariantResult.issues.map((issue) => issue.code))].join(', ');
    super(`Post-geometry gate rejected "${operatorId}": ${codes}`, 'DccInvariantError');
    this.name = 'DccInvariantError';
    this.operatorId = operatorId;
    this.invariantResult = invariantResult;
    this.stepReport = stepReport;
  }
}

// ---------------------------------------------------------------------------------------
// Shared geometry kernel (reused by every built-in operator module)
// ---------------------------------------------------------------------------------------

/**
 * Round to the Foundry six-decimal contract and collapse negative zero so repeated runs and
 * canonical JSON stay byte-identical.
 *
 * @param {number} value
 * @returns {number}
 */
export function round6(value) {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * @param {number} value
 * @returns {number}
 */
export function clamp01(value) {
  if (!(value > 0)) {
    return 0;
  }
  return value < 1 ? value : 1;
}

/**
 * @param {number} value
 * @param {number} minValue
 * @param {number} maxValue
 * @returns {number}
 */
export function clamp(value, minValue, maxValue) {
  if (value < minValue) {
    return minValue;
  }
  return value > maxValue ? maxValue : value;
}

export function add3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function subtract3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function scale3(vector, scalar) {
  return [vector[0] * scalar, vector[1] * scalar, vector[2] * scalar];
}

export function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross3(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function length3(vector) {
  return Math.sqrt(dot3(vector, vector));
}

/**
 * @param {number[]} vector
 * @param {number[]} [fallback]
 * @returns {number[]}
 */
export function normalize3(vector, fallback = [0, 1, 0]) {
  const vectorLength = length3(vector);
  if (!(vectorLength > 1e-12)) {
    return [...fallback];
  }
  return [vector[0] / vectorLength, vector[1] / vectorLength, vector[2] / vectorLength];
}

/**
 * Area-weighted face normal; degenerate faces fall back to the normalized edge cross product
 * or to +Y when the triangle is fully collapsed.
 *
 * @param {number[]} a
 * @param {number[]} b
 * @param {number[]} c
 * @returns {{ normal: number[], area: number }}
 */
export function faceNormalAndArea(a, b, c) {
  const edge1 = subtract3(b, a);
  const edge2 = subtract3(c, a);
  const normalVector = cross3(edge1, edge2);
  const magnitude = length3(normalVector);
  return { normal: normalize3(normalVector), area: magnitude * 0.5 };
}

/**
 * @param {{ positions: number[][] }} mesh
 * @returns {{ min: number[], max: number[], center: number[], size: number[] }}
 */
export function computeMeshBounds(mesh) {
  return computePositionBounds(mesh.positions);
}

/**
 * @param {number[][]} positions
 * @returns {{ min: number[], max: number[], center: number[], size: number[] }}
 */
export function computePositionBounds(positions) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const position of positions) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = position[axis];
      if (value < min[axis]) {
        min[axis] = value;
      }
      if (value > max[axis]) {
        max[axis] = value;
      }
    }
  }
  if (!Number.isFinite(min[0])) {
    throw new DccError('Cannot compute bounds of an empty vertex stream', 'DccEmptyGeometry');
  }
  return {
    min: min.map(round6),
    max: max.map(round6),
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2].map(round6),
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]].map(round6),
  };
}

/**
 * @param {{ meshes: object[] }} state
 * @returns {{ min: number[], max: number[], center: number[], size: number[] }}
 */
export function computeAssetBounds(state) {
  const positions = [];
  for (const mesh of state.meshes) {
    for (const position of mesh.positions) {
      positions.push(position);
    }
  }
  return computePositionBounds(positions);
}

/**
 * Area-weighted per-vertex normals accumulated over the existing vertex split. Topology is
 * untouched, so hard edges already baked into the split stay hard and welded smooth surfaces
 * stay smooth — exactly the model UE's `BuildVertexNormals` uses.
 *
 * @param {{ positions: number[][], indices: number[][], normals?: number[][] | null }} mesh
 * @returns {object} mesh with a rebuilt normal stream
 */
export function refreshVertexNormals(mesh) {
  const accumulated = mesh.positions.map(() => [0, 0, 0]);
  for (const [a, b, c] of mesh.indices) {
    const { normal, area } = faceNormalAndArea(mesh.positions[a], mesh.positions[b], mesh.positions[c]);
    const weight = area > 1e-12 ? area : 1e-12;
    for (const vertex of [a, b, c]) {
      accumulated[vertex][0] += normal[0] * weight;
      accumulated[vertex][1] += normal[1] * weight;
      accumulated[vertex][2] += normal[2] * weight;
    }
  }
  const normals = accumulated.map((value, vertex) => {
    const normalized = normalize3(value, mesh.normals?.[vertex] ?? [0, 1, 0]);
    return normalized.map(round6);
  });
  return { ...mesh, normals };
}

/**
 * Deterministic weld table: vertices sharing the same six-decimal position are one logical
 * topology vertex. Real UE-exported `.glb` files duplicate vertices along every hard edge,
 * so topology analysis (islands, QEM, connected components) must run on the welded view.
 *
 * @param {{ positions: number[][] }} mesh
 * @returns {{ weldIndexOf: number[], weldedPositions: number[][], weldedVertexCount: number }}
 */
export function buildPositionWeld(mesh) {
  const weldByKey = new Map();
  const weldIndexOf = new Array(mesh.positions.length);
  const weldedPositions = [];
  for (let vertex = 0; vertex < mesh.positions.length; vertex += 1) {
    const position = mesh.positions[vertex];
    const key = `${round6(position[0])}|${round6(position[1])}|${round6(position[2])}`;
    let weldIndex = weldByKey.get(key);
    if (weldIndex === undefined) {
      weldIndex = weldedPositions.length;
      weldByKey.set(key, weldIndex);
      weldedPositions.push([position[0], position[1], position[2]]);
    }
    weldIndexOf[vertex] = weldIndex;
  }
  return { weldIndexOf, weldedPositions, weldedVertexCount: weldedPositions.length };
}

/**
 * Per-corner UV key used by seam detection and UV-island splitting.
 *
 * @param {number[] | null | undefined} uv
 * @returns {string}
 */
export function uvKey(uv) {
  if (!uv) {
    return 'none';
  }
  return `${round6(uv[0])}|${round6(uv[1])}`;
}

// ---------------------------------------------------------------------------------------
// Parameter validation against the frozen table
// ---------------------------------------------------------------------------------------

/**
 * Validate and normalize operator parameters against the frozen bounds. Unknown parameters
 * are rejected so a typo can never be silently ignored.
 *
 * @param {string} operatorId
 * @param {object} [params]
 * @param {OperatorRegistry} [registry]
 * @returns {{ pass: boolean, operatorId: string, normalized: object, issues: object[] }}
 */
export function validateOperatorParameters(operatorId, params = {}, registry = DCC_OPERATOR_REGISTRY) {
  const metadata = registry.get(operatorId);
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new DccParameterError(`Operator "${operatorId}" parameters must be a plain object`);
  }
  const issues = [];
  const normalized = {};
  for (const [name, descriptor] of Object.entries(metadata.paramBounds)) {
    const provided = params[name];
    if (provided === undefined) {
      if (descriptor.defaultValue !== undefined) {
        normalized[name] = descriptor.defaultValue;
      }
      continue;
    }
    if (descriptor.valueType === 'number') {
      if (typeof provided !== 'number' || !Number.isFinite(provided)) {
        issues.push({ code: 'ParameterType', parameter: name, message: `${name} must be a finite number` });
        continue;
      }
      if (descriptor.minValue !== undefined && provided < descriptor.minValue) {
        issues.push({
          code: 'ParameterOutOfBounds',
          parameter: name,
          message: `${name}=${provided} is below the hard floor ${descriptor.minValue}`,
          limit: descriptor.minValue,
        });
        continue;
      }
      if (descriptor.maxValue !== undefined && provided > descriptor.maxValue) {
        issues.push({
          code: 'ParameterOutOfBounds',
          parameter: name,
          message: `${name}=${provided} is above the hard ceiling ${descriptor.maxValue}`,
          limit: descriptor.maxValue,
        });
        continue;
      }
      normalized[name] = provided;
      continue;
    }
    if (descriptor.valueType === 'boolean') {
      if (typeof provided !== 'boolean') {
        issues.push({ code: 'ParameterType', parameter: name, message: `${name} must be a boolean` });
        continue;
      }
      normalized[name] = provided;
      continue;
    }
    if (descriptor.valueType === 'enum') {
      if (!descriptor.allowedValues.includes(provided)) {
        issues.push({
          code: 'ParameterEnum',
          parameter: name,
          message: `${name}="${String(provided)}" is not one of ${descriptor.allowedValues.join('|')}`,
        });
        continue;
      }
      normalized[name] = provided;
      continue;
    }
    if (descriptor.valueType === 'vectorList') {
      if (!Array.isArray(provided)) {
        issues.push({ code: 'ParameterType', parameter: name, message: `${name} must be an array of vectors` });
        continue;
      }
      if (descriptor.allowedLengths !== undefined && !descriptor.allowedLengths.includes(provided.length)) {
        issues.push({
          code: 'ParameterOutOfBounds',
          parameter: name,
          message: `${name} holds ${provided.length} vectors, allowed lengths are ${descriptor.allowedLengths.join('|')}`,
          limit: Math.max(...descriptor.allowedLengths),
        });
        continue;
      }
      if (descriptor.maxLength !== undefined && provided.length > descriptor.maxLength) {
        issues.push({
          code: 'ParameterOutOfBounds',
          parameter: name,
          message: `${name} holds ${provided.length} vectors, the ceiling is ${descriptor.maxLength}`,
          limit: descriptor.maxLength,
        });
        continue;
      }
      const arity = descriptor.arity ?? 3;
      const vectors = [];
      let invalid = false;
      for (let index = 0; index < provided.length; index += 1) {
        const entry = provided[index];
        if (!Array.isArray(entry) || entry.length < arity || entry.slice(0, arity).some((value) => !Number.isFinite(value))) {
          issues.push({
            code: 'ParameterType',
            parameter: name,
            message: `${name}[${index}] must be an array of ${arity} finite numbers`,
          });
          invalid = true;
          break;
        }
        vectors.push(entry.slice(0, arity));
      }
      if (!invalid) {
        normalized[name] = vectors;
      }
      continue;
    }
    throw new DccError(`Parameter descriptor for ${name} has an unsupported valueType`, 'DccSchemaError');
  }
  for (const name of Object.keys(params)) {
    if (!(name in metadata.paramBounds)) {
      issues.push({ code: 'ParameterUnknown', parameter: name, message: `"${name}" is not a declared parameter` });
    }
  }
  return { pass: issues.length === 0, operatorId, normalized, issues };
}

/**
 * @param {string} operatorId
 * @param {object} [params]
 * @param {OperatorRegistry} [registry]
 * @returns {object} normalized parameters
 */
export function assertOperatorParameters(operatorId, params = {}, registry = DCC_OPERATOR_REGISTRY) {
  const result = validateOperatorParameters(operatorId, params, registry);
  if (!result.pass) {
    throw new DccParameterError(
      `Operator "${operatorId}" rejected parameters: ${result.issues.map((issue) => issue.message).join('; ')}`,
      result.issues,
    );
  }
  return result.normalized;
}

// ---------------------------------------------------------------------------------------
// DccAssetState construction, cloning and hashing
// ---------------------------------------------------------------------------------------

function assertFiniteArray(value, arity, label) {
  if (!Array.isArray(value) || value.length < arity) {
    throw new DccParameterError(`${label} must be an array with at least ${arity} components`);
  }
  for (let index = 0; index < arity; index += 1) {
    if (typeof value[index] !== 'number' || !Number.isFinite(value[index])) {
      throw new DccParameterError(`${label} contains a non-finite component`);
    }
  }
}

function normalizeAttributeStream(stream, arity, vertexCount, label) {
  if (stream === undefined || stream === null) {
    return null;
  }
  if (!Array.isArray(stream)) {
    throw new DccParameterError(`${label} must be an array`);
  }
  if (stream.length !== vertexCount) {
    throw new DccParameterError(`${label} length ${stream.length} must equal positions length ${vertexCount}`);
  }
  return stream.map((entry, vertex) => {
    assertFiniteArray(entry, arity, `${label}[${vertex}]`);
    return entry.slice(0, arity);
  });
}

/**
 * Normalize one mesh into the standard state stream layout. Every stream is either absent
 * (null) or exactly aligned with `positions`.
 *
 * @param {object} mesh
 * @param {number} meshIndex
 * @returns {object}
 */
export function normalizeDccMesh(mesh, meshIndex) {
  if (!mesh || typeof mesh !== 'object') {
    throw new DccParameterError(`Mesh ${meshIndex} must be an object`);
  }
  if (!Array.isArray(mesh.positions) || mesh.positions.length === 0) {
    throw new DccParameterError(`Mesh ${meshIndex} requires a non-empty positions array`);
  }
  const positions = mesh.positions.map((position, vertex) => {
    assertFiniteArray(position, 3, `Mesh ${meshIndex} positions[${vertex}]`);
    return [position[0], position[1], position[2]];
  });
  const vertexCount = positions.length;
  const normals = normalizeAttributeStream(mesh.normals, 3, vertexCount, `Mesh ${meshIndex} normals`);
  const tangents = normalizeAttributeStream(mesh.tangents, 4, vertexCount, `Mesh ${meshIndex} tangents`);
  const uvs = normalizeAttributeStream(mesh.uvs, 2, vertexCount, `Mesh ${meshIndex} uvs`);
  const uv1s = normalizeAttributeStream(mesh.uv1s, 2, vertexCount, `Mesh ${meshIndex} uv1s`);
  const colors = normalizeAttributeStream(mesh.colors, 4, vertexCount, `Mesh ${meshIndex} colors`);
  if (!Array.isArray(mesh.indices) || mesh.indices.length === 0) {
    throw new DccParameterError(`Mesh ${meshIndex} requires at least one triangle`);
  }
  const indices = mesh.indices.map((triangle, triangleIndex) => {
    if (!Array.isArray(triangle) || triangle.length !== 3) {
      throw new DccParameterError(`Mesh ${meshIndex} triangle ${triangleIndex} must have three indices`);
    }
    for (const index of triangle) {
      if (!Number.isInteger(index) || index < 0 || index >= vertexCount) {
        throw new DccParameterError(
          `Mesh ${meshIndex} triangle ${triangleIndex} index ${index} is out of range [0, ${vertexCount})`,
        );
      }
    }
    return [triangle[0], triangle[1], triangle[2]];
  });
  return {
    name: mesh.name ?? `Mesh_${meshIndex}`,
    groupName: mesh.groupName ?? null,
    materialIndex: mesh.materialIndex === undefined ? null : mesh.materialIndex,
    positions,
    normals,
    tangents,
    uvs,
    uv1s,
    colors,
    indices,
  };
}

/**
 * Build a validated `DccAssetState`. This is the single entry point used by the GLB loader,
 * the tests and every backend that has to materialize a new asset.
 *
 * @param {{
 *   meshes: object[],
 *   assetId?: string,
 *   assetName?: string,
 *   parentAssetId?: string|null,
 *   materials?: object[],
 *   textures?: object,
 *   lods?: object,
 *   collisionProxies?: object[],
 *   sockets?: object[],
 *   lineage?: object,
 * }} input
 * @returns {object}
 */
export function createDccAssetState(input) {
  if (!input || typeof input !== 'object') {
    throw new DccParameterError('createDccAssetState requires an input object');
  }
  if (!Array.isArray(input.meshes) || input.meshes.length === 0) {
    throw new DccParameterError('createDccAssetState requires at least one mesh');
  }
  const meshes = input.meshes.map((mesh, meshIndex) => normalizeDccMesh(mesh, meshIndex));
  const assetName = input.assetName ?? 'MahoDccAsset';
  const assetId = input.assetId ?? slugify(assetName);
  const textures = {
    albedo: null,
    normal: null,
    orm: null,
    emissive: null,
    ramp: null,
    ...(input.textures ?? {}),
  };
  return {
    schemaType: DCC_ASSET_STATE_SCHEMA,
    assetId,
    assetName,
    parentAssetId: input.parentAssetId ?? null,
    meshes,
    lods: { LOD0: null, LOD1: null, LOD2: null, ...(input.lods ?? {}) },
    textures,
    materials: (input.materials ?? []).map((material) => ({ ...material })),
    collisionProxies: (input.collisionProxies ?? []).map((proxy) => ({ ...proxy })),
    sockets: (input.sockets ?? []).map((socket) => ({ ...socket })),
    lineage: {
      parentAssetId: input.parentAssetId ?? input.lineage?.parentAssetId ?? null,
      parentContentHash: input.lineage?.parentContentHash ?? null,
      appliedOperators: (input.lineage?.appliedOperators ?? []).map((entry) => ({ ...entry })),
    },
  };
}

/**
 * Copy-on-write clone: attribute arrays are shared until an operator replaces a stream, so
 * routing 11 operators over a 100k-triangle asset does not copy megabytes per step.
 *
 * @param {object} state
 * @returns {object}
 */
export function cloneAssetState(state) {
  return {
    ...state,
    meshes: state.meshes.map((mesh) => ({ ...mesh })),
    lods: { ...state.lods },
    textures: { ...state.textures },
    materials: state.materials.map((material) => ({ ...material })),
    collisionProxies: state.collisionProxies.map((proxy) => ({ ...proxy })),
    sockets: state.sockets.map((socket) => ({ ...socket })),
    lineage: {
      ...state.lineage,
      appliedOperators: (state.lineage?.appliedOperators ?? []).map((entry) => ({ ...entry })),
    },
  };
}

/**
 * Geometry-only content hash. Timings, backend names and lineage are excluded on purpose:
 * two runs of the same recipe on the same source must produce the same digest.
 *
 * @param {object} state
 * @returns {string}
 */
export function hashDccAssetState(state) {
  return contentHash({
    assetId: state.assetId,
    meshes: state.meshes.map((mesh) => ({
      name: mesh.name,
      materialIndex: mesh.materialIndex ?? null,
      positions: mesh.positions,
      normals: mesh.normals ?? null,
      tangents: mesh.tangents ?? null,
      uvs: mesh.uvs ?? null,
      uv1s: mesh.uv1s ?? null,
      colors: mesh.colors ?? null,
      indices: mesh.indices,
    })),
    lods: Object.fromEntries(
      Object.entries(state.lods ?? {}).map(([lodName, lodMeshes]) => [
        lodName,
        lodMeshes === null || lodMeshes === undefined
          ? null
          : lodMeshes.map((mesh) => ({ positions: mesh.positions, indices: mesh.indices })),
      ]),
    ),
    collisionProxies: state.collisionProxies ?? [],
  });
}

/**
 * @param {object[]} meshes
 * @returns {number}
 */
export function countTriangles(meshes) {
  let total = 0;
  for (const mesh of meshes ?? []) {
    total += mesh.indices.length;
  }
  return total;
}

/**
 * Light-weight metrics recorded around every routed step.
 *
 * @param {object} state
 * @returns {object}
 */
export function computeAssetMetrics(state) {
  let vertexCount = 0;
  let triangleCount = 0;
  for (const mesh of state.meshes) {
    vertexCount += mesh.positions.length;
    triangleCount += mesh.indices.length;
  }
  const lodTriangleCounts = {};
  for (const [lodName, lodMeshes] of Object.entries(state.lods ?? {})) {
    lodTriangleCounts[lodName] = lodMeshes ? countTriangles(lodMeshes) : null;
  }
  return {
    meshCount: state.meshes.length,
    vertexCount,
    triangleCount,
    lodTriangleCounts,
    collisionProxyCount: (state.collisionProxies ?? []).length,
    socketCount: (state.sockets ?? []).length,
  };
}

// ---------------------------------------------------------------------------------------
// Post-geometry invariant gate
// ---------------------------------------------------------------------------------------

const DEFAULT_BUDGETS = Object.freeze({
  maxTriangles: Infinity,
  maxDegenerateTriangles: 0,
  maxUvOutOfBoundsCount: 0,
  minUvCoverageRatio: 0,
  requireUnitNormals: true,
  requireUnitTangents: true,
  normalLengthTolerance: 1e-3,
  degenerateAreaEpsilon: 1e-12,
  uvEpsilon: 1e-6,
});

/**
 * The single ruler every backend must pass. Backend agnostic by construction: it only reads
 * the standard state streams.
 *
 * Checks: non-finite values, index range, degenerate triangles, unit-length normals and
 * tangents, UV bounds/coverage and the triangle budget.
 *
 * @param {object} state
 * @param {object} [budgets]
 * @returns {{ pass: boolean, issues: object[], metrics: object }}
 */
export function evaluateGeometryInvariants(state, budgets = {}) {
  if (!state || state.schemaType !== DCC_ASSET_STATE_SCHEMA) {
    throw new DccError('evaluateGeometryInvariants requires a DccAssetState', 'DccSchemaError');
  }
  const limits = { ...DEFAULT_BUDGETS, ...budgets };
  const issues = [];
  const metrics = {
    meshCount: state.meshes.length,
    vertexCount: 0,
    triangleCount: 0,
    nonFiniteValueCount: 0,
    outOfRangeIndexCount: 0,
    degenerateTriangleCount: 0,
    nonUnitNormalCount: 0,
    nonUnitTangentCount: 0,
    uvOutOfBoundsCount: 0,
    uvCoverageRatio: 0,
    bounds: null,
  };
  const normalTolerance = limits.normalLengthTolerance;
  for (let meshIndex = 0; meshIndex < state.meshes.length; meshIndex += 1) {
    const mesh = state.meshes[meshIndex];
    const vertexCount = mesh.positions.length;
    metrics.vertexCount += vertexCount;
    metrics.triangleCount += mesh.indices.length;
    const streams = [
      ['positions', mesh.positions, 3],
      ['normals', mesh.normals, 3],
      ['tangents', mesh.tangents, 4],
      ['uvs', mesh.uvs, 2],
      ['uv1s', mesh.uv1s, 2],
      ['colors', mesh.colors, 4],
    ];
    for (const [streamName, stream, arity] of streams) {
      if (!stream) {
        continue;
      }
      for (let vertex = 0; vertex < stream.length; vertex += 1) {
        const entry = stream[vertex];
        for (let component = 0; component < arity; component += 1) {
          if (!Number.isFinite(entry[component])) {
            metrics.nonFiniteValueCount += 1;
            if (metrics.nonFiniteValueCount <= 4) {
              issues.push({
                code: 'NonFiniteValue',
                severity: 'Error',
                meshIndex,
                stream: streamName,
                vertex,
                component,
                message: `${streamName}[${vertex}][${component}] is not finite`,
              });
            }
          }
        }
      }
    }
    for (let triangleIndex = 0; triangleIndex < mesh.indices.length; triangleIndex += 1) {
      const triangle = mesh.indices[triangleIndex];
      let outOfRange = false;
      for (const index of triangle) {
        if (!Number.isInteger(index) || index < 0 || index >= vertexCount) {
          outOfRange = true;
        }
      }
      if (outOfRange) {
        metrics.outOfRangeIndexCount += 1;
        if (metrics.outOfRangeIndexCount <= 4) {
          issues.push({
            code: 'IndexOutOfRange',
            severity: 'Error',
            meshIndex,
            triangleIndex,
            message: `triangle ${triangleIndex} references a vertex outside [0, ${vertexCount})`,
          });
        }
        continue;
      }
      const { area } = faceNormalAndArea(
        mesh.positions[triangle[0]],
        mesh.positions[triangle[1]],
        mesh.positions[triangle[2]],
      );
      if (!(area > limits.degenerateAreaEpsilon)) {
        metrics.degenerateTriangleCount += 1;
        // The budget is the authority: a caller that explicitly allows N sliver triangles must
        // not be failed by the per-triangle diagnostic for the first N of them.
        if (
          metrics.degenerateTriangleCount > limits.maxDegenerateTriangles &&
          metrics.degenerateTriangleCount <= limits.maxDegenerateTriangles + 4
        ) {
          issues.push({
            code: 'DegenerateTriangle',
            severity: 'Error',
            meshIndex,
            triangleIndex,
            area,
            message: `triangle ${triangleIndex} has area ${area}`,
          });
        }
      }
    }
    if (limits.requireUnitNormals && mesh.normals) {
      for (let vertex = 0; vertex < mesh.normals.length; vertex += 1) {
        const normal = mesh.normals[vertex];
        const magnitude = Math.sqrt(normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]);
        if (!(Math.abs(magnitude - 1) <= normalTolerance)) {
          metrics.nonUnitNormalCount += 1;
          if (metrics.nonUnitNormalCount <= 4) {
            issues.push({
              code: 'NonUnitNormal',
              severity: 'Error',
              meshIndex,
              vertex,
              length: magnitude,
              message: `normal ${vertex} has length ${magnitude}`,
            });
          }
        }
      }
    }
    if (limits.requireUnitTangents && mesh.tangents) {
      for (let vertex = 0; vertex < mesh.tangents.length; vertex += 1) {
        const tangent = mesh.tangents[vertex];
        const magnitude = Math.sqrt(
          tangent[0] * tangent[0] + tangent[1] * tangent[1] + tangent[2] * tangent[2],
        );
        if (!(Math.abs(magnitude - 1) <= normalTolerance) || Math.abs(Math.abs(tangent[3]) - 1) > 1e-3) {
          metrics.nonUnitTangentCount += 1;
          if (metrics.nonUnitTangentCount <= 4) {
            issues.push({
              code: 'NonUnitTangent',
              severity: 'Error',
              meshIndex,
              vertex,
              length: magnitude,
              handedness: tangent[3],
              message: `tangent ${vertex} has length ${magnitude} and handedness ${tangent[3]}`,
            });
          }
        }
      }
    }
    const uvStream = mesh.uvs;
    if (uvStream) {
      let uvArea = 0;
      for (const triangle of mesh.indices) {
        const [a, b, c] = triangle;
        if (a >= uvStream.length || b >= uvStream.length || c >= uvStream.length) {
          continue;
        }
        uvArea += Math.abs(
          (uvStream[b][0] - uvStream[a][0]) * (uvStream[c][1] - uvStream[a][1]) -
            (uvStream[c][0] - uvStream[a][0]) * (uvStream[b][1] - uvStream[a][1]),
        ) * 0.5;
      }
      metrics.uvCoverageRatio += uvArea;
    }
    for (const channelType of ['uvs', 'uv1s']) {
      const channelStream = mesh[channelType];
      if (!channelStream) {
        continue;
      }
      for (let vertex = 0; vertex < channelStream.length; vertex += 1) {
        const uv = channelStream[vertex];
        const outside =
          uv[0] < -limits.uvEpsilon || uv[0] > 1 + limits.uvEpsilon || uv[1] < -limits.uvEpsilon || uv[1] > 1 + limits.uvEpsilon;
        if (outside) {
          metrics.uvOutOfBoundsCount += 1;
          if (metrics.uvOutOfBoundsCount <= 4) {
            issues.push({
              code: 'UvOutOfBounds',
              severity: 'Error',
              meshIndex,
              stream: channelType,
              vertex,
              uv: [uv[0], uv[1]],
              message: `${channelType}[${vertex}] = (${uv[0]}, ${uv[1]}) leaves the unit square`,
            });
          }
        }
      }
    }
  }
  metrics.uvCoverageRatio = round6(metrics.uvCoverageRatio);
  try {
    metrics.bounds = computeAssetBounds(state);
  } catch {
    metrics.bounds = null;
  }
  if (metrics.nonFiniteValueCount > 4) {
    issues.push({
      code: 'NonFiniteValue',
      severity: 'Error',
      message: `${metrics.nonFiniteValueCount} non-finite components in total`,
    });
  }
  if (metrics.outOfRangeIndexCount > 4) {
    issues.push({
      code: 'IndexOutOfRange',
      severity: 'Error',
      message: `${metrics.outOfRangeIndexCount} out-of-range triangles in total`,
    });
  }
  if (metrics.degenerateTriangleCount > limits.maxDegenerateTriangles) {
    issues.push({
      code: 'DegenerateTriangle',
      severity: 'Error',
      message: `${metrics.degenerateTriangleCount} degenerate triangles exceed the budget ${limits.maxDegenerateTriangles}`,
    });
  }
  if (metrics.uvOutOfBoundsCount > limits.maxUvOutOfBoundsCount) {
    issues.push({
      code: 'UvOutOfBounds',
      severity: 'Error',
      message: `${metrics.uvOutOfBoundsCount} UVs leave the unit square (budget ${limits.maxUvOutOfBoundsCount})`,
    });
  }
  if (metrics.nonUnitNormalCount > 0) {
    issues.push({
      code: 'NonUnitNormal',
      severity: 'Error',
      message: `${metrics.nonUnitNormalCount} normals are not unit length`,
    });
  }
  if (metrics.nonUnitTangentCount > 0) {
    issues.push({
      code: 'NonUnitTangent',
      severity: 'Error',
      message: `${metrics.nonUnitTangentCount} tangents are not unit length or have invalid handedness`,
    });
  }
  if (Number.isFinite(limits.maxTriangles) && metrics.triangleCount > limits.maxTriangles) {
    issues.push({
      code: 'TriangleBudgetExceeded',
      severity: 'Error',
      triangleCount: metrics.triangleCount,
      maxTriangles: limits.maxTriangles,
      message: `${metrics.triangleCount} triangles exceed the budget ${limits.maxTriangles}`,
    });
  }
  if (limits.minUvCoverageRatio > 0 && metrics.uvCoverageRatio < limits.minUvCoverageRatio) {
    issues.push({
      code: 'UvCoverageBelowBudget',
      severity: 'Error',
      uvCoverageRatio: metrics.uvCoverageRatio,
      minUvCoverageRatio: limits.minUvCoverageRatio,
      message: `UV coverage ${metrics.uvCoverageRatio} is below the required ${limits.minUvCoverageRatio}`,
    });
  }
  return { pass: issues.length === 0, issues, metrics };
}

// ---------------------------------------------------------------------------------------
// GLB <-> DccAssetState codec (TANGENT VEC4 / TEXCOORD_1 / COLOR_0 capable)
// ---------------------------------------------------------------------------------------

const COMPONENT_BYTE_SIZE = Object.freeze({
  [GLTF_COMPONENT_TYPE.BYTE]: 1,
  [GLTF_COMPONENT_TYPE.UNSIGNED_BYTE]: 1,
  [GLTF_COMPONENT_TYPE.SHORT]: 2,
  [GLTF_COMPONENT_TYPE.UNSIGNED_SHORT]: 2,
  [GLTF_COMPONENT_TYPE.UNSIGNED_INT]: 4,
  [GLTF_COMPONENT_TYPE.FLOAT]: 4,
});

function readGlbAccessor(gltf, binary, accessorIndex) {
  const accessor = gltf.accessors?.[accessorIndex];
  if (!accessor) {
    throw new DccError(`glTF accessor ${accessorIndex} does not exist`, 'DccGlbError');
  }
  const components = GLTF_TYPE_COMPONENTS[accessor.type];
  if (!components) {
    throw new DccError(`Unsupported glTF accessor type ${accessor.type}`, 'DccGlbError');
  }
  const view = gltf.bufferViews?.[accessor.bufferView];
  if (!view) {
    throw new DccError(`glTF bufferView ${accessor.bufferView} does not exist`, 'DccGlbError');
  }
  const componentSize = COMPONENT_BYTE_SIZE[accessor.componentType];
  if (!componentSize) {
    throw new DccError(`Unsupported glTF component type ${accessor.componentType}`, 'DccGlbError');
  }
  const elementSize = componentSize * components;
  const stride = view.byteStride ?? elementSize;
  const baseOffset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const values = new Array(accessor.count);
  for (let element = 0; element < accessor.count; element += 1) {
    const offset = baseOffset + element * stride;
    if (offset + elementSize > binary.length) {
      throw new DccError('glTF accessor reads beyond the BIN chunk', 'DccGlbError');
    }
    const entry = new Array(components);
    for (let component = 0; component < components; component += 1) {
      const componentOffset = offset + component * componentSize;
      let value;
      switch (accessor.componentType) {
        case GLTF_COMPONENT_TYPE.FLOAT:
          value = binary.readFloatLE(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.UNSIGNED_INT:
          value = binary.readUInt32LE(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.UNSIGNED_SHORT:
          value = binary.readUInt16LE(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.SHORT:
          value = binary.readInt16LE(componentOffset);
          break;
        case GLTF_COMPONENT_TYPE.UNSIGNED_BYTE:
          value = binary.readUInt8(componentOffset);
          break;
        default:
          value = binary.readInt8(componentOffset);
          break;
      }
      if (accessor.normalized && accessor.componentType !== GLTF_COMPONENT_TYPE.FLOAT) {
        if (accessor.componentType === GLTF_COMPONENT_TYPE.UNSIGNED_BYTE) {
          value /= 255;
        } else if (accessor.componentType === GLTF_COMPONENT_TYPE.UNSIGNED_SHORT) {
          value /= 65535;
        } else if (accessor.componentType === GLTF_COMPONENT_TYPE.BYTE) {
          value = Math.max(value / 127, -1);
        } else if (accessor.componentType === GLTF_COMPONENT_TYPE.SHORT) {
          value = Math.max(value / 32767, -1);
        }
      }
      entry[component] = value;
    }
    values[element] = entry;
  }
  return values;
}

function materialFromGltf(gltfMaterial, slotIndex) {
  const pbr = gltfMaterial?.pbrMetallicRoughness ?? {};
  const baseColor = pbr.baseColorFactor ?? [1, 1, 1, 1];
  return {
    slotIndex,
    materialName: gltfMaterial?.name ?? `Material_${slotIndex}`,
    shadingModelType: 'DefaultLit',
    baseColorFactor: [round6(baseColor[0]), round6(baseColor[1]), round6(baseColor[2]), round6(baseColor[3] ?? 1)],
    metallicFactor: round6(pbr.metallicFactor ?? 0),
    roughnessFactor: round6(pbr.roughnessFactor ?? 0.5),
    emissiveColor: (gltfMaterial?.emissiveFactor ?? [0, 0, 0]).map(round6),
    emissiveIntensity: 1,
    outlineWidthMeters: 0,
    doubleSided: Boolean(gltfMaterial?.doubleSided),
  };
}

/**
 * Decode a `.glb` (path or bytes) into the standard `DccAssetState`.
 *
 * Supports every primitive of every mesh, `TANGENT` (VEC4), `TEXCOORD_0`, `TEXCOORD_1` and
 * `COLOR_0` (VEC3 or VEC4), so the state can round-trip an UE-exported `.glb` without losing
 * the lighting inputs the D2 texture stage needs.
 *
 * @param {{
 *   glbBufferOrPath: Buffer | Uint8Array | string,
 *   assetId?: string,
 *   assetName?: string,
 *   parentAssetId?: string|null,
 * }} input
 * @returns {object}
 */
export function createDccAssetStateFromGlb(input) {
  if (!input || input.glbBufferOrPath === undefined) {
    throw new DccParameterError('createDccAssetStateFromGlb requires `glbBufferOrPath`');
  }
  const source = input.glbBufferOrPath;
  const isPath = typeof source === 'string';
  const buffer = isPath ? readFileSync(source) : Buffer.isBuffer(source) ? source : Buffer.from(source);
  const { json, binary } = unpackGLB(buffer);
  if (json.asset?.version !== '2.0') {
    throw new DccError(`Unsupported glTF asset version ${json.asset?.version}`, 'DccGlbError');
  }
  const meshes = [];
  const gltfMeshes = json.meshes ?? [];
  for (let meshIndex = 0; meshIndex < gltfMeshes.length; meshIndex += 1) {
    const gltfMesh = gltfMeshes[meshIndex];
    const primitives = gltfMesh.primitives ?? [];
    for (let primitiveIndex = 0; primitiveIndex < primitives.length; primitiveIndex += 1) {
      const primitive = primitives[primitiveIndex];
      if (primitive.mode !== undefined && primitive.mode !== 4) {
        throw new DccError(`Only triangle primitives are supported, got mode ${primitive.mode}`, 'DccGlbError');
      }
      const attributes = primitive.attributes ?? {};
      if (attributes.POSITION === undefined) {
        throw new DccError('glTF primitive is missing POSITION', 'DccGlbError');
      }
      const positions = readGlbAccessor(json, binary, attributes.POSITION).map((position) => [
        position[0],
        position[1],
        position[2],
      ]);
      const normals =
        attributes.NORMAL !== undefined
          ? readGlbAccessor(json, binary, attributes.NORMAL).map((normal) => [normal[0], normal[1], normal[2]])
          : null;
      let tangents = null;
      if (attributes.TANGENT !== undefined) {
        tangents = readGlbAccessor(json, binary, attributes.TANGENT).map((tangent) => [
          tangent[0],
          tangent[1],
          tangent[2],
          tangent[3] ?? 1,
        ]);
      }
      const uvs =
        attributes.TEXCOORD_0 !== undefined
          ? readGlbAccessor(json, binary, attributes.TEXCOORD_0).map((uv) => [uv[0], uv[1]])
          : null;
      const uv1s =
        attributes.TEXCOORD_1 !== undefined
          ? readGlbAccessor(json, binary, attributes.TEXCOORD_1).map((uv) => [uv[0], uv[1]])
          : null;
      let colors = null;
      if (attributes.COLOR_0 !== undefined) {
        colors = readGlbAccessor(json, binary, attributes.COLOR_0).map((color) =>
          color.length === 3 ? [color[0], color[1], color[2], 1] : [color[0], color[1], color[2], color[3]],
        );
      }
      let indices;
      if (primitive.indices !== undefined) {
        const flat = readGlbAccessor(json, binary, primitive.indices).map((entry) => entry[0]);
        if (flat.length % 3 !== 0) {
          throw new DccError('glTF triangle index count is not divisible by three', 'DccGlbError');
        }
        indices = [];
        for (let index = 0; index < flat.length; index += 3) {
          indices.push([flat[index], flat[index + 1], flat[index + 2]]);
        }
      } else {
        indices = [];
        for (let index = 0; index + 2 < positions.length; index += 3) {
          indices.push([index, index + 1, index + 2]);
        }
      }
      meshes.push({
        name: gltfMesh.name ?? `Mesh_${meshIndex}`,
        groupName: gltfMesh.name ?? `Mesh_${meshIndex}`,
        materialIndex: primitive.material ?? null,
        positions,
        normals,
        tangents,
        uvs,
        uv1s,
        colors,
        indices,
      });
    }
  }
  if (meshes.length === 0) {
    throw new DccError('.glb contains no triangle primitive', 'DccGlbError');
  }
  // `exportDccAssetStateToGlb` stores the identity in `asset.extras`; honouring it here makes a
  // `.glb` written by the foundry round-trip without silently renaming the asset.
  const assetExtras = json.asset?.extras ?? {};
  const assetName =
    input.assetName ??
    assetExtras.assetName ??
    (isPath ? source.split(/[\\/]/).pop().replace(/\.glb$/i, '') : 'MahoDccAsset');
  const assetId = input.assetId ?? assetExtras.assetId ?? slugify(assetName);
  const parentAssetId = input.parentAssetId ?? assetExtras.parentAssetId ?? null;
  const materials = (json.materials ?? []).map((material, slotIndex) => materialFromGltf(material, slotIndex));
  return createDccAssetState({
    meshes,
    assetId,
    assetName,
    parentAssetId,
    materials,
    lineage: {
      parentAssetId,
      parentContentHash: sha256(buffer),
      appliedOperators: [],
    },
  });
}

function padTo4(length) {
  return (4 - (length % 4)) % 4;
}

function writeFloat32(values) {
  const buffer = Buffer.allocUnsafe(values.length * 4);
  for (let index = 0; index < values.length; index += 1) {
    buffer.writeFloatLE(values[index], index * 4);
  }
  return buffer;
}

function writeUInt32(values) {
  const buffer = Buffer.allocUnsafe(values.length * 4);
  for (let index = 0; index < values.length; index += 1) {
    buffer.writeUInt32LE(values[index], index * 4);
  }
  return buffer;
}

function flattenStream(stream, componentCount) {
  const flat = new Array(stream.length * componentCount);
  for (let vertex = 0; vertex < stream.length; vertex += 1) {
    for (let component = 0; component < componentCount; component += 1) {
      const value = stream[vertex][component];
      if (!Number.isFinite(value)) {
        throw new DccError(`Cannot export a non-finite ${componentCount}-component vertex stream`, 'DccGlbError');
      }
      flat[vertex * componentCount + component] = value;
    }
  }
  return flat;
}

/**
 * Encode a `DccAssetState` into a self-contained `.glb` with deterministic accessor order,
 * UNSIGNED_INT indices and optional NORMAL / TANGENT(VEC4) / TEXCOORD_0 / TEXCOORD_1 /
 * COLOR_0. Meshes sharing a `groupName` become one glTF mesh with several primitives, which
 * is how multi-material DCC assets are represented.
 *
 * @param {object} state
 * @param {string} [outPath]
 * @returns {Buffer}
 */
export function exportDccAssetStateToGlb(state, outPath) {
  if (!state || state.schemaType !== DCC_ASSET_STATE_SCHEMA) {
    throw new DccError('exportDccAssetStateToGlb requires a DccAssetState', 'DccSchemaError');
  }
  const groups = [];
  const groupByKey = new Map();
  for (const mesh of state.meshes) {
    const key = mesh.groupName ?? state.assetName;
    let group = groupByKey.get(key);
    if (!group) {
      group = { name: key, meshes: [] };
      groupByKey.set(key, group);
      groups.push(group);
    }
    group.meshes.push(mesh);
  }
  const bufferParts = [];
  const bufferViews = [];
  const accessors = [];
  let byteLength = 0;
  const addBufferView = (data, target) => {
    const byteOffset = byteLength;
    bufferParts.push(data);
    byteLength += data.length;
    const view = { buffer: 0, byteOffset, byteLength: data.length, target };
    bufferViews.push(view);
    const padding = padTo4(byteLength);
    if (padding > 0) {
      bufferParts.push(Buffer.alloc(padding));
      byteLength += padding;
    }
    return bufferViews.length - 1;
  };
  const addAccessor = (viewIndex, componentType, count, type, minValue, maxValue) => {
    const accessor = { bufferView: viewIndex, componentType, count, type };
    if (minValue && maxValue) {
      accessor.min = minValue;
      accessor.max = maxValue;
    }
    accessors.push(accessor);
    return accessors.length - 1;
  };
  const boundsOf = (positions) => {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const position of positions) {
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis], position[axis]);
        max[axis] = Math.max(max[axis], position[axis]);
      }
    }
    return { min: min.map(round6), max: max.map(round6) };
  };
  const gltfMeshes = [];
  for (const group of groups) {
    const primitives = [];
    for (let primitiveIndex = 0; primitiveIndex < group.meshes.length; primitiveIndex += 1) {
      const mesh = group.meshes[primitiveIndex];
      const vertexCount = mesh.positions.length;
      const attributes = {};
      const bounds = boundsOf(mesh.positions);
      attributes.POSITION = addAccessor(
        addBufferView(writeFloat32(flattenStream(mesh.positions, 3)), 34962),
        GLTF_COMPONENT_TYPE.FLOAT,
        vertexCount,
        'VEC3',
        bounds.min,
        bounds.max,
      );
      if (mesh.normals) {
        attributes.NORMAL = addAccessor(
          addBufferView(writeFloat32(flattenStream(mesh.normals, 3)), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          vertexCount,
          'VEC3',
        );
      }
      if (mesh.tangents) {
        attributes.TANGENT = addAccessor(
          addBufferView(writeFloat32(flattenStream(mesh.tangents, 4)), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          vertexCount,
          'VEC4',
        );
      }
      if (mesh.uvs) {
        attributes.TEXCOORD_0 = addAccessor(
          addBufferView(writeFloat32(flattenStream(mesh.uvs, 2)), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          vertexCount,
          'VEC2',
        );
      }
      if (mesh.uv1s) {
        attributes.TEXCOORD_1 = addAccessor(
          addBufferView(writeFloat32(flattenStream(mesh.uv1s, 2)), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          vertexCount,
          'VEC2',
        );
      }
      if (mesh.colors) {
        attributes.COLOR_0 = addAccessor(
          addBufferView(writeFloat32(flattenStream(mesh.colors, 4)), 34962),
          GLTF_COMPONENT_TYPE.FLOAT,
          vertexCount,
          'VEC4',
        );
      }
      const indexValues = new Array(mesh.indices.length * 3);
      for (let triangleIndex = 0; triangleIndex < mesh.indices.length; triangleIndex += 1) {
        const triangle = mesh.indices[triangleIndex];
        indexValues[triangleIndex * 3] = triangle[0];
        indexValues[triangleIndex * 3 + 1] = triangle[1];
        indexValues[triangleIndex * 3 + 2] = triangle[2];
      }
      const primitive = {
        attributes,
        indices: addAccessor(
          addBufferView(writeUInt32(indexValues), 34963),
          GLTF_COMPONENT_TYPE.UNSIGNED_INT,
          indexValues.length,
          'SCALAR',
        ),
        mode: 4,
      };
      if (mesh.materialIndex !== null && mesh.materialIndex !== undefined) {
        primitive.material = mesh.materialIndex;
      }
      primitives.push(primitive);
    }
    gltfMeshes.push({ name: group.name, primitives });
  }
  const materials =
    state.materials.length > 0
      ? state.materials.map((material) => ({
          name: material.materialName ?? `Material_${material.slotIndex ?? 0}`,
          pbrMetallicRoughness: {
            baseColorFactor: material.baseColorFactor ?? [1, 1, 1, 1],
            metallicFactor: material.metallicFactor ?? 0,
            roughnessFactor: material.roughnessFactor ?? 0.5,
          },
          emissiveFactor: material.emissiveColor ?? [0, 0, 0],
          doubleSided: Boolean(material.doubleSided),
        }))
      : [
          {
            name: 'MahoDefaultPBR',
            pbrMetallicRoughness: {
              baseColorFactor: [0.8, 0.8, 0.8, 1],
              metallicFactor: 0,
              roughnessFactor: 0.5,
            },
            doubleSided: false,
          },
        ];
  const json = {
    asset: {
      version: '2.0',
      generator: 'MahoDccFoundry',
      extras: {
        mahoSchemaType: DCC_ASSET_STATE_SCHEMA,
        assetId: state.assetId,
        assetName: state.assetName,
        parentAssetId: state.parentAssetId ?? null,
      },
    },
    scene: 0,
    scenes: [{ name: 'MahoScene', nodes: gltfMeshes.map((_, index) => index) }],
    nodes: gltfMeshes.map((group, index) => ({ name: group.name, mesh: index })),
    meshes: gltfMeshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
  };
  const buffer = packGLB(json, Buffer.concat(bufferParts));
  if (outPath !== undefined) {
    writeFileSync(outPath, buffer);
  }
  return buffer;
}

// ---------------------------------------------------------------------------------------
// Pluggable backend router
// ---------------------------------------------------------------------------------------

const BACKEND_RANK = new Map(DCC_BACKEND_TYPES.map((backendType, index) => [backendType, index]));

function compareHandlers(left, right) {
  if (left.priority !== right.priority) {
    return right.priority - left.priority;
  }
  const leftRank = BACKEND_RANK.get(left.backendType) ?? DCC_BACKEND_TYPES.length;
  const rightRank = BACKEND_RANK.get(right.backendType) ?? DCC_BACKEND_TYPES.length;
  if (leftRank !== rightRank) {
    return leftRank - rightRank;
  }
  return left.sequence - right.sequence;
}

/**
 * Per-operator backend dispatcher.
 *
 * Handlers are keyed by `operatorId` and ordered by priority, then by the declared backend
 * order, then by registration order, so resolution is fully deterministic. A handler that
 * reports `isAvailable() === false` is skipped; when a `preferredBackendType` is requested
 * but unavailable, the router falls back to `BuiltinNode` (the zero-dependency guarantee of
 * D-R3) instead of failing the recipe.
 */
export class DccBackendRouter {
  constructor(options = {}) {
    this.registry = options.registry ?? DCC_OPERATOR_REGISTRY;
    this.handlersByOperator = new Map();
    this.sequence = 0;
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * @param {{
   *   operatorId: string,
   *   backendType: string,
   *   priority?: number,
   *   isAvailable?: () => boolean,
   *   execute: (context: object) => object | Promise<object>,
   *   label?: string,
   * }} handler
   * @returns {DccBackendRouter}
   */
  registerBackendHandler(handler) {
    if (!handler || typeof handler !== 'object') {
      throw new DccParameterError('registerBackendHandler requires a handler object');
    }
    const { operatorId, backendType, execute } = handler;
    if (!this.registry.has(operatorId)) {
      throw new DccParameterError(`Cannot register a backend for unknown operator "${String(operatorId)}"`);
    }
    if (!DCC_BACKEND_TYPES.includes(backendType)) {
      throw new DccParameterError(
        `backendType must be one of ${DCC_BACKEND_TYPES.join('|')}, got "${String(backendType)}"`,
      );
    }
    if (typeof execute !== 'function') {
      throw new DccParameterError('registerBackendHandler requires an execute function');
    }
    const priority = handler.priority ?? 0;
    if (typeof priority !== 'number' || !Number.isFinite(priority)) {
      throw new DccParameterError('handler priority must be a finite number');
    }
    const entry = {
      operatorId,
      backendType,
      priority,
      label: handler.label ?? `${backendType}:${operatorId}`,
      isAvailable: typeof handler.isAvailable === 'function' ? handler.isAvailable : () => true,
      execute,
      sequence: this.sequence,
    };
    this.sequence += 1;
    const list = this.handlersByOperator.get(operatorId) ?? [];
    list.push(entry);
    list.sort(compareHandlers);
    this.handlersByOperator.set(operatorId, list);
    return this;
  }

  /**
   * @param {string} operatorId
   * @returns {object[]}
   */
  listHandlers(operatorId) {
    return [...(this.handlersByOperator.get(operatorId) ?? [])];
  }

  /**
   * @param {string} operatorId
   * @param {{ preferredBackendType?: string }} [options]
   * @returns {object|null}
   */
  resolveHandler(operatorId, options = {}) {
    const candidates = (this.handlersByOperator.get(operatorId) ?? []).filter((handler) => {
      try {
        return Boolean(handler.isAvailable());
      } catch {
        return false;
      }
    });
    if (candidates.length === 0) {
      return null;
    }
    const preferredBackendType = options.preferredBackendType;
    if (preferredBackendType) {
      const preferred = candidates.find((handler) => handler.backendType === preferredBackendType);
      if (preferred) {
        return preferred;
      }
      const builtin = candidates.find((handler) => handler.backendType === 'BuiltinNode');
      if (builtin) {
        return builtin;
      }
    }
    return candidates[0];
  }

  /**
   * Execute a single operator step, then run the shared post-geometry gate.
   *
   * @param {object} state
   * @param {{ operatorId: string, params?: object, label?: string, preferredBackendType?: string }} step
   * @param {{
   *   stepIndex?: number,
   *   preferredBackendType?: string,
   *   budgets?: object,
   *   enforceInvariants?: boolean,
   *   validateParameters?: boolean,
   * }} [options]
   * @returns {Promise<{ state: object, report: object }>}
   */
  async executeOperator(state, step, options = {}) {
    if (!step || typeof step !== 'object' || typeof step.operatorId !== 'string') {
      throw new DccParameterError('executeOperator requires a step with a string operatorId');
    }
    const metadata = this.registry.get(step.operatorId);
    const params =
      options.validateParameters === false
        ? { ...step.params }
        : assertOperatorParameters(step.operatorId, step.params ?? {}, this.registry);
    const resolved = this.resolveHandler(step.operatorId, {
      preferredBackendType: options.preferredBackendType ?? step.preferredBackendType,
    });
    if (!resolved) {
      throw new DccBackendMissingError(step.operatorId);
    }
    const beforeMetrics = computeAssetMetrics(state);
    const startedAt = this.now();
    const executionResult = await resolved.execute({
      state,
      params,
      operatorId: step.operatorId,
      backendType: resolved.backendType,
      stepIndex: options.stepIndex ?? 0,
      metadata,
    });
    const elapsedMs = round6(Math.max(0, this.now() - startedAt));
    const nextState = executionResult?.state ?? executionResult;
    if (!nextState || nextState.schemaType !== DCC_ASSET_STATE_SCHEMA) {
      throw new DccError(
        `Backend "${resolved.label}" returned a value that is not a DccAssetState`,
        'DccBackendContractError',
      );
    }
    const invariantResult = evaluateGeometryInvariants(nextState, options.budgets ?? {});
    const stepReport = {
      stepIndex: options.stepIndex ?? 0,
      operatorId: step.operatorId,
      label: step.label ?? null,
      backendType: resolved.backendType,
      backendLabel: resolved.label,
      priority: resolved.priority,
      params,
      elapsedMs,
      beforeMetrics,
      afterMetrics: computeAssetMetrics(nextState),
      invariantResult,
      stats: executionResult?.stats ?? null,
    };
    if (!invariantResult.pass && options.enforceInvariants !== false) {
      throw new DccInvariantError(step.operatorId, invariantResult, stepReport);
    }
    const lineageState = {
      ...nextState,
      lineage: {
        ...nextState.lineage,
        appliedOperators: [
          ...(nextState.lineage?.appliedOperators ?? []),
          { operatorId: step.operatorId, backendType: resolved.backendType },
        ],
      },
    };
    return { state: lineageState, report: stepReport };
  }

  /**
   * Execute a declarative recipe and collect one report entry per step.
   *
   * @param {object} state
   * @param {{ schemaType?: string, recipeId?: string, steps: object[] }} recipe
   * @param {object} [options]
   * @returns {Promise<{ state: object, report: object }>}
   */
  async executeRecipe(state, recipe, options = {}) {
    if (!recipe || typeof recipe !== 'object' || !Array.isArray(recipe.steps)) {
      throw new DccParameterError('executeRecipe requires a recipe with a steps array');
    }
    if (recipe.schemaType !== undefined && recipe.schemaType !== DCC_RECIPE_SCHEMA) {
      throw new DccParameterError(`recipe.schemaType must be "${DCC_RECIPE_SCHEMA}"`);
    }
    let current = state;
    const steps = [];
    for (let stepIndex = 0; stepIndex < recipe.steps.length; stepIndex += 1) {
      const result = await this.executeOperator(current, recipe.steps[stepIndex], {
        ...options,
        stepIndex,
      });
      current = result.state;
      steps.push(result.report);
    }
    const report = {
      schemaType: DCC_RECIPE_REPORT_SCHEMA,
      recipeId: recipe.recipeId ?? null,
      assetId: current.assetId,
      stepCount: steps.length,
      steps,
      finalMetrics: computeAssetMetrics(current),
      invariantResult: evaluateGeometryInvariants(current, options.budgets ?? {}),
    };
    return { state: current, report };
  }
}

/**
 * Convenience factory: a router with every built-in geometry backend registered.
 *
 * @param {{ operatorModules?: Array<(router: DccBackendRouter) => void> }} [options]
 * @returns {DccBackendRouter}
 */
export function createDccRouter(options = {}) {
  const router = new DccBackendRouter();
  for (const register of options.operatorModules ?? []) {
    register(router);
  }
  return router;
}

/**
 * Frozen backend-capability snapshot, useful for the D3 CLI `operators` command.
 *
 * @param {DccBackendRouter} router
 * @returns {object[]}
 */
export function describeRouterCoverage(router) {
  return DCC_OPERATORS.map((operator) => {
    const handlers = router.listHandlers(operator.operatorId);
    return {
      operatorId: operator.operatorId,
      stageType: operator.stageType,
      ownerSkillId: operator.ownerSkillId,
      backendTypes: [...new Set(handlers.map((handler) => handler.backendType))],
      handlerCount: handlers.length,
    };
  });
}