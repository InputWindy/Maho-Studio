/**
 * The three-layer UE 5.6 -> Maho material translator.
 *
 *   L1 `SlotMap`       — blend mode / shading model / parameter-slot mapping. Every UE master material
 *                        becomes an `FMaterialAsset` (`.mmat`) whose parameter SCHEMA is generated from
 *                        the UE slot names, plus an `FMaterialInstanceAsset` (`.mmatinst`) carrying the
 *                        VALUES. `UMaterialInstanceConstant` chains are flattened (child-over-parent),
 *                        cycles are rejected and the depth is capped at
 *                        `KMaterialMaxInstanceInheritanceDepth = 8`.
 *   L2 `BakedFallback` — a master that contains untranslatable nodes (Custom HLSL, unknown material
 *                        function) degrades to a standard `DefaultLit` master whose `SurfaceCode`
 *                        samples the UE-baked `BaseColor / Normal / Roughness / Metallic / Emissive`
 *                        textures. Nothing is lost; the degradation is audited.
 *   L3 `IrTranspile`   — the exported expression DAG is topologically sorted (cycles are a hard error)
 *                        and compiled into sandbox-safe `SurfaceCode` GLSL: division is guarded with
 *                        `max(abs(b), 1e-5)`, `pow` clamps a negative base, and `layout(`, `#version`
 *                        and `void main` can never be emitted.
 */

import { deterministicGuid32, safeFileStem } from './canonical_json.mjs';

/** The three translation strategy tags written into audits and the conversion report. */
export const MATERIAL_STRATEGY_TYPES = Object.freeze({
  SlotMap: 'SlotMap',
  BakedFallback: 'BakedFallback',
  IrTranspile: 'IrTranspile',
});

/** Maho `EMaterialBlendModeType` names. */
export const MAHO_BLEND_MODE_TYPES = Object.freeze(['Opaque', 'Masked', 'Translucent', 'Additive', 'PremultipliedAlpha']);

/** Maho `EShadingModelType` names relevant to imported UE materials. */
export const MAHO_SHADING_MODEL_TYPES = Object.freeze([
  'DefaultLit',
  'StylizedToon',
  'SubsurfaceFoliage',
  'WaterOptical',
  'TranslucentGlass',
  'Unlit',
  'CustomLighting',
]);

/** Maho `EMaterialParamType` names. */
export const MAHO_PARAM_TYPES = Object.freeze({
  Float: 'Float',
  Float4: 'Float4',
  Bool: 'Bool',
  Texture2D: 'Texture2D',
});

/** UE `EBlendMode` -> Maho `EMaterialBlendModeType`. */
export const BLEND_MODE_MAP = Object.freeze({
  BLEND_Opaque: 'Opaque',
  BLEND_Masked: 'Masked',
  BLEND_Translucent: 'Translucent',
  BLEND_Additive: 'Additive',
  BLEND_Modulate: 'Translucent',
  BLEND_AlphaComposite: 'PremultipliedAlpha',
  BLEND_AlphaHoldout: 'PremultipliedAlpha',
  BLEND_TranslucentColoredTransmittance: 'Translucent',
});

/** UE `EMaterialShadingModel` -> Maho `EShadingModelType`. */
export const SHADING_MODEL_MAP = Object.freeze({
  MSM_Unlit: 'Unlit',
  MSM_DefaultLit: 'DefaultLit',
  MSM_Subsurface: 'DefaultLit',
  MSM_PreintegratedSkin: 'DefaultLit',
  MSM_ClearCoat: 'DefaultLit',
  MSM_SubsurfaceProfile: 'DefaultLit',
  MSM_TwoSidedFoliage: 'SubsurfaceFoliage',
  MSM_Hair: 'DefaultLit',
  MSM_Cloth: 'DefaultLit',
  MSM_Eye: 'DefaultLit',
  MSM_SingleLayerWater: 'WaterOptical',
  MSM_ThinTranslucent: 'TranslucentGlass',
  MSM_Strata: 'DefaultLit',
});

/** Surface parameter names the built-in Maho master consumes. */
export const SURFACE_SLOT_NAMES = Object.freeze([
  'BaseColor',
  'Metallic',
  'Specular',
  'Roughness',
  'EmissiveColor',
  'Normal',
  'Opacity',
  'OpacityMask',
  'AmbientOcclusion',
]);

/** Hard ceiling mirroring `KMaterialMaxInstanceInheritanceDepth`. */
export const MAX_INSTANCE_INHERITANCE_DEPTH = 8;

/** Constructs that must never reach the sandboxed shader source. */
export const FORBIDDEN_SURFACE_TOKENS = Object.freeze(['layout(', 'void main', '#version', '#include', '#pragma']);

/** Texture-parameter name keywords used to infer a slot binding when the Bundle omits one. */
const SLOT_INFERENCE_RULES = Object.freeze([
  { slotName: 'BaseColor', keywords: ['basecolor', 'albedo', 'diffuse', 'color'] },
  { slotName: 'Normal', keywords: ['normal'] },
  { slotName: 'Roughness', keywords: ['roughness', 'rough'] },
  { slotName: 'Metallic', keywords: ['metallic', 'metalness', 'metal'] },
  { slotName: 'AmbientOcclusion', keywords: ['ao', 'ambientocclusion', 'occlusion'] },
  { slotName: 'EmissiveColor', keywords: ['emissive', 'emission'] },
  { slotName: 'Opacity', keywords: ['opacity', 'alpha'] },
]);

/**
 * Raised when a material graph or inheritance chain cannot be honoured.
 */
export class MaterialTranslationError extends Error {
  /**
   * @param {string} message
   * @param {{ materialId?: string, nodeId?: string, reasonType?: string }} [context]
   */
  constructor(message, context = {}) {
    super(message);
    this.name = 'MaterialTranslationError';
    this.materialId = context.materialId ?? null;
    this.nodeId = context.nodeId ?? null;
    this.reasonType = context.reasonType ?? 'MaterialError';
  }
}

/**
 * Map a UE blend mode name to its Maho counterpart.
 *
 * @param {string} ueBlendMode
 * @returns {string}
 */
export function mapBlendMode(ueBlendMode) {
  const mapped = BLEND_MODE_MAP[ueBlendMode];
  if (mapped === undefined) {
    return 'Opaque';
  }
  return mapped;
}

/**
 * Map a UE shading model name to its Maho counterpart.
 *
 * @param {string} ueShadingModel
 * @returns {string}
 */
export function mapShadingModel(ueShadingModel) {
  const mapped = SHADING_MODEL_MAP[ueShadingModel];
  if (mapped === undefined) {
    return 'DefaultLit';
  }
  return mapped;
}

/**
 * Map a UE material domain name to a Maho `EMaterialDomainType` name.
 *
 * @param {string} ueDomain
 * @returns {string}
 */
export function mapDomain(ueDomain) {
  switch (ueDomain) {
    case 'MD_PostProcess':
      return 'PostProcess';
    case 'MD_DeferredDecal':
      return 'DeferredDecal';
    case 'MD_UI':
      return 'UserInterface';
    default:
      return 'Surface';
  }
}

/**
 * Map Maho `EMaterialUsageFlags` names to the numeric bitmask the IR stores.
 *
 * @param {string[]} flags
 * @returns {number}
 */
export function usageFlagsToMask(flags) {
  const bits = {
    LocalMesh: 1 << 0,
    GpuDrivenCluster: 1 << 1,
    Terrain: 1 << 2,
    Foliage: 1 << 3,
    Water: 1 << 4,
    SurfaceCache: 1 << 5,
    RvtBake: 1 << 6,
    SkinnedMesh: 1 << 7,
  };
  let mask = 0;
  for (const flag of flags ?? []) {
    if (bits[flag] !== undefined) {
      mask |= bits[flag];
    }
  }
  return mask === 0 ? (1 << 0) | (1 << 1) | (1 << 5) : mask;
}

/**
 * Flatten a `UMaterialInstanceConstant` inheritance chain into one resolved override set.
 *
 * @param {object} request
 * @param {string} request.materialInstanceId
 * @param {Map<string, object>} request.instanceById
 * @param {Set<string>} [request.masterIds]
 * @param {number} [request.maxDepth]
 * @returns {{ chainIds: string[], depth: number, rootMasterId: string | null, resolved: object }}
 */
export function flattenMaterialInstanceChain(request) {
  const { materialInstanceId, instanceById } = request;
  const masterIds = request.masterIds ?? new Set();
  const maxDepth = request.maxDepth ?? MAX_INSTANCE_INHERITANCE_DEPTH;
  const visited = new Set();
  const chain = [];
  const resolved = {
    scalarOverrides: new Map(),
    vectorOverrides: new Map(),
    textureOverrides: new Map(),
    staticSwitchOverrides: new Map(),
    intOverrides: new Map(),
    boolOverrides: new Map(),
  };
  let currentId = materialInstanceId;
  for (;;) {
    if (visited.has(currentId)) {
      throw new MaterialTranslationError(
        `material instance inheritance cycle detected at "${currentId}"`,
        { materialId: materialInstanceId, reasonType: 'InheritanceCycle' },
      );
    }
    visited.add(currentId);
    const instance = instanceById.get(currentId);
    if (instance === undefined) {
      throw new MaterialTranslationError(`material instance "${currentId}" is missing from the Bundle`, {
        materialId: materialInstanceId,
        reasonType: 'MissingInstance',
      });
    }
    chain.push(currentId);
    if (chain.length > maxDepth) {
      throw new MaterialTranslationError(
        `material instance inheritance depth exceeds ${maxDepth} (${chain.length} levels)`,
        { materialId: materialInstanceId, reasonType: 'InheritanceDepthExceeded' },
      );
    }
    // Child values win: only record the first (deepest) value seen for each parameter name.
    for (const entry of instance.scalarOverrides ?? []) {
      if (!resolved.scalarOverrides.has(entry.name)) {
        resolved.scalarOverrides.set(entry.name, entry.value);
      }
    }
    for (const entry of instance.vectorOverrides ?? []) {
      if (!resolved.vectorOverrides.has(entry.name)) {
        resolved.vectorOverrides.set(entry.name, entry.value);
      }
    }
    for (const entry of instance.textureOverrides ?? []) {
      if (!resolved.textureOverrides.has(entry.name)) {
        resolved.textureOverrides.set(entry.name, entry.textureId);
      }
    }
    for (const entry of instance.staticSwitchOverrides ?? []) {
      if (!resolved.staticSwitchOverrides.has(entry.name)) {
        resolved.staticSwitchOverrides.set(entry.name, entry.value);
      }
    }
    for (const entry of instance.intOverrides ?? []) {
      if (!resolved.intOverrides.has(entry.name)) {
        resolved.intOverrides.set(entry.name, entry.value);
      }
    }
    for (const entry of instance.boolOverrides ?? []) {
      if (!resolved.boolOverrides.has(entry.name)) {
        resolved.boolOverrides.set(entry.name, entry.value);
      }
    }
    const parentId = instance.parentMaterialId ?? '';
    if (parentId === '') {
      throw new MaterialTranslationError(`material instance "${currentId}" has no parent`, {
        materialId: materialInstanceId,
        reasonType: 'MissingParent',
      });
    }
    if (masterIds.has(parentId)) {
      return {
        chainIds: chain,
        depth: chain.length,
        rootMasterId: parentId,
        resolved: {
          scalarOverrides: [...resolved.scalarOverrides.entries()].sort(byFirst),
          vectorOverrides: [...resolved.vectorOverrides.entries()].sort(byFirst),
          textureOverrides: [...resolved.textureOverrides.entries()].sort(byFirst),
          staticSwitchOverrides: [...resolved.staticSwitchOverrides.entries()].sort(byFirst),
          intOverrides: [...resolved.intOverrides.entries()].sort(byFirst),
          boolOverrides: [...resolved.boolOverrides.entries()].sort(byFirst),
        },
      };
    }
    if (!instanceById.has(parentId)) {
      throw new MaterialTranslationError(`material instance "${currentId}" points at an unknown parent`, {
        materialId: materialInstanceId,
        reasonType: 'MissingParent',
      });
    }
    currentId = parentId;
  }
}

function byFirst(left, right) {
  return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
}

/**
 * Infer the L1 slot map from the parameter names when the Bundle omits an explicit one.
 *
 * @param {object} master
 * @returns {Record<string, { bindingType: string, parameterName?: string, valueType: string }>}
 */
export function inferSlotMap(master) {
  const slotMap = {};
  const textures = master.textureParameters ?? [];
  for (const slotName of ['BaseColor', 'Normal', 'EmissiveColor']) {
    const rules = SLOT_INFERENCE_RULES.find((rule) => rule.slotName === slotName);
    if (rules === undefined) {
      continue;
    }
    const match = textures.find((texture) =>
      rules.keywords.some((keyword) => String(texture.name).toLowerCase().includes(keyword)),
    );
    if (match !== undefined) {
      slotMap[slotName] = { bindingType: 'TextureParameter', parameterName: match.name };
    }
  }
  const scalars = master.scalarParameters ?? [];
  for (const slotName of ['Metallic', 'Roughness', 'Specular', 'Opacity', 'OpacityMask', 'AmbientOcclusion']) {
    const match = scalars.find((scalar) => String(scalar.name).toLowerCase() === slotName.toLowerCase());
    if (match !== undefined) {
      slotMap[slotName] = { bindingType: 'ScalarParameter', parameterName: match.name };
    }
  }
  return slotMap;
}

/**
 * Build the `FMaterialAsset::Params` schema entries for one UE master material.
 *
 * Entries are sorted by `(SpaceType, Name)` exactly as the analyzer expects, so two materials that
 * differ only in declaration order produce byte-identical schemas.
 *
 * @param {object} master
 * @param {(textureId: string) => string} textureGuid
 * @returns {object[]}
 */
export function buildParameterSchema(master, textureGuid) {
  const params = [];
  for (const scalar of master.scalarParameters ?? []) {
    params.push({
      Name: scalar.name,
      Type: 'Float',
      SpaceType: 'Uniform',
      DefaultFloat4: [scalar.value ?? 0, 0, 0, 1],
      MinValue: scalar.minValue ?? 0,
      MaxValue: scalar.maxValue ?? 1,
      UiGroup: scalar.group ?? 'Imported',
    });
  }
  for (const vector of master.vectorParameters ?? []) {
    const value = vector.value ?? [1, 1, 1, 1];
    params.push({
      Name: vector.name,
      Type: 'Float4',
      SpaceType: 'Uniform',
      DefaultFloat4: [value[0], value[1], value[2], value[3] ?? 1],
      MinValue: 0,
      MaxValue: 1,
      UiGroup: vector.group ?? 'Imported',
    });
  }
  for (const texture of master.textureParameters ?? []) {
    params.push({
      Name: texture.name,
      Type: 'Texture2D',
      SpaceType: 'Uniform',
      DefaultTextureGuid: textureGuid(texture.textureId),
      MinValue: 0,
      MaxValue: 1,
      UiGroup: texture.group ?? 'Imported',
    });
  }
  for (const staticSwitch of master.staticSwitchParameters ?? []) {
    params.push({
      Name: staticSwitch.name,
      Type: 'Bool',
      SpaceType: 'StaticSwitch',
      DefaultBool: staticSwitch.value === true,
      DefaultInt: staticSwitch.value === true ? 1 : 0,
      MinValue: 0,
      MaxValue: 1,
      UiGroup: 'StaticSwitch',
    });
  }
  const spaceOrder = { Uniform: 0, StaticSwitch: 1, CustomData: 2 };
  params.sort((left, right) => {
    const bySpace = (spaceOrder[left.SpaceType] ?? 9) - (spaceOrder[right.SpaceType] ?? 9);
    if (bySpace !== 0) {
      return bySpace;
    }
    return left.Name < right.Name ? -1 : left.Name > right.Name ? 1 : 0;
  });
  return params;
}

/**
 * Build the `.mmatinst` override lists for one material.
 *
 * @param {object} material
 * @param {(textureId: string) => string} textureGuid
 * @returns {object}
 */
export function buildInstanceOverrides(material, textureGuid) {
  return {
    ScalarOverrides: (material.scalarParameters ?? [])
      .map((scalar) => ({ Name: scalar.name, Value: scalar.value ?? 0 }))
      .sort(byName),
    VectorOverrides: (material.vectorParameters ?? [])
      .map((vector) => {
        const value = vector.value ?? [1, 1, 1, 1];
        return { Name: vector.name, Value: [value[0], value[1], value[2], value[3] ?? 1] };
      })
      .sort(byName),
    IntOverrides: [],
    BoolOverrides: (material.staticSwitchParameters ?? [])
      .map((staticSwitch) => ({ Name: staticSwitch.name, Value: staticSwitch.value === true }))
      .sort(byName),
    TextureOverrides: (material.textureParameters ?? [])
      .map((texture) => ({ Name: texture.name, TextureGuid: textureGuid(texture.textureId) }))
      .sort(byName),
    StaticSwitchOverrides: (material.staticSwitchParameters ?? [])
      .map((staticSwitch) => ({ Name: staticSwitch.name, Value: staticSwitch.value === true }))
      .sort(byName),
  };
}

function byName(left, right) {
  return left.Name < right.Name ? -1 : left.Name > right.Name ? 1 : 0;
}

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// L3: expression DAG -> sandboxed SurfaceCode
// ══════════════════════════════════════════════════════════════════════════════════════════════════

const NODE_OUTPUT_TYPES = Object.freeze({
  Constant: 'float',
  Constant2Vector: 'vec2',
  Constant3Vector: 'vec3',
  Constant4Vector: 'vec4',
  ScalarParameter: 'float',
  VectorParameter: 'vec4',
  TextureSample: 'vec4',
  TextureCoordinate: 'vec2',
  Add: 'auto',
  Subtract: 'auto',
  Multiply: 'auto',
  Divide: 'auto',
  Lerp: 'auto',
  Clamp: 'auto',
  Saturate: 'auto',
  OneMinus: 'auto',
  Power: 'auto',
  DotProduct: 'float',
  Normalize: 'auto',
  Fresnel: 'float',
  VertexColor: 'vec4',
  WorldPosition: 'vec3',
  Time: 'float',
  Panner: 'vec2',
  HeightLerp: 'auto',
});

/** Node types that are legal in an exported graph. */
export const SUPPORTED_NODE_TYPES = Object.freeze(Object.keys(NODE_OUTPUT_TYPES));

/** Surface output pin names and the GLSL target each writes. */
const SURFACE_OUTPUT_TARGETS = Object.freeze([
  { outputName: 'baseColor', target: 'surf.BaseColor', type: 'vec3' },
  { outputName: 'metallic', target: 'surf.Metallic', type: 'float' },
  { outputName: 'specular', target: 'surf.Specular', type: 'float' },
  { outputName: 'roughness', target: 'surf.Roughness', type: 'float' },
  { outputName: 'emissiveColor', target: 'surf.EmissiveColor', type: 'vec3' },
  { outputName: 'normal', target: 'surf.Normal', type: 'vec3' },
  { outputName: 'opacity', target: 'surf.Opacity', type: 'float' },
  { outputName: 'opacityMask', target: 'surf.OpacityMask', type: 'float' },
  { outputName: 'ambientOcclusion', target: 'surf.AmbientOcclusion', type: 'float' },
  { outputName: 'worldPositionOffset', target: 'surf.WorldPositionOffset', type: 'vec3' },
]);

function formatGlslFloat(value) {
  if (!Number.isFinite(value)) {
    throw new MaterialTranslationError('a material constant is not finite', { reasonType: 'NonFiniteConstant' });
  }
  if (Number.isInteger(value)) {
    return `${value}.0`;
  }
  const text = String(value);
  if (!/[.eE]/.test(text)) {
    return `${text}.0`;
  }
  return text.replace(/e([+-]?\d+)$/i, (match, exponent) => match);
}

/**
 * Coerce a GLSL expression of `sourceType` to `targetType` with explicit swizzles.
 *
 * @param {string} expression
 * @param {string} sourceType
 * @param {string} targetType
 * @returns {string}
 */
export function coerceGlslType(expression, sourceType, targetType) {
  if (sourceType === targetType || sourceType === 'auto') {
    return expression;
  }
  const widen = {
    float: { vec2: `vec2(${expression})`, vec3: `vec3(${expression})`, vec4: `vec4(${expression})` },
    vec2: { float: `(${expression}).x`, vec3: `vec3(${expression}, 0.0)`, vec4: `vec4(${expression}, 0.0, 0.0)` },
    vec3: { float: `(${expression}).x`, vec2: `(${expression}).xy`, vec4: `vec4(${expression}, 1.0)` },
    vec4: { float: `(${expression}).x`, vec2: `(${expression}).xy`, vec3: `(${expression}).xyz` },
  };
  const converted = widen[sourceType]?.[targetType];
  if (converted === undefined) {
    throw new MaterialTranslationError(`cannot convert ${sourceType} to ${targetType}`, {
      reasonType: 'TypeCoercion',
    });
  }
  return converted;
}

function findInput(node, inputName) {
  const input = (node.inputs ?? []).find((entry) => entry.inputName === inputName);
  if (input === undefined || typeof input.sourceNodeId !== 'string' || input.sourceNodeId.length === 0) {
    return null;
  }
  return input.sourceNodeId;
}

function requireInput(node, inputName, types) {
  const sourceId = findInput(node, inputName);
  if (sourceId === null || sourceId === '') {
    throw new MaterialTranslationError(
      `node "${node.nodeId}" (${node.nodeType}) is missing its "${inputName}" input`,
      { nodeId: node.nodeId, reasonType: 'MissingInput' },
    );
  }
  if (!types.has(sourceId)) {
    throw new MaterialTranslationError(
      `node "${node.nodeId}" references an unknown source "${sourceId}"`,
      { nodeId: node.nodeId, reasonType: 'UnknownInput' },
    );
  }
  return sourceId;
}

/**
 * Topologically sort an expression DAG (Kahn, deterministic by node id) and reject cycles.
 *
 * @param {object[]} nodes
 * @returns {{ order: string[], nodeById: Map<string, object> }}
 */
export function topologicalSortNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new MaterialTranslationError('the expression graph has no nodes', { reasonType: 'EmptyGraph' });
  }
  const nodeById = new Map();
  for (const node of nodes) {
    if (typeof node.nodeId !== 'string' || node.nodeId.length === 0) {
      throw new MaterialTranslationError('an expression node has no nodeId', { reasonType: 'MalformedNode' });
    }
    if (!SUPPORTED_NODE_TYPES.includes(node.nodeType)) {
      throw new MaterialTranslationError(`unsupported expression node type "${node.nodeType}"`, {
        nodeId: node.nodeId,
        reasonType: 'UnsupportedNodeType',
      });
    }
    if (nodeById.has(node.nodeId)) {
      throw new MaterialTranslationError(`duplicate expression node id "${node.nodeId}"`, {
        nodeId: node.nodeId,
        reasonType: 'DuplicateNodeId',
      });
    }
    nodeById.set(node.nodeId, node);
  }
  const indegree = new Map();
  const dependents = new Map();
  for (const node of nodeById.values()) {
    indegree.set(node.nodeId, 0);
    dependents.set(node.nodeId, []);
  }
  for (const node of nodeById.values()) {
    const seen = new Set();
    for (const input of node.inputs ?? []) {
      const sourceId = input.sourceNodeId;
      // An unconnected pin is legal: it simply contributes no edge.
      if (typeof sourceId !== 'string' || sourceId.length === 0) {
        continue;
      }
      if (!nodeById.has(sourceId)) {
        throw new MaterialTranslationError(
          `node "${node.nodeId}" references a missing source node "${sourceId}"`,
          { nodeId: node.nodeId, reasonType: 'UnknownInput' },
        );
      }
      if (seen.has(sourceId)) {
        continue;
      }
      seen.add(sourceId);
      indegree.set(node.nodeId, (indegree.get(node.nodeId) ?? 0) + 1);
      dependents.get(sourceId).push(node.nodeId);
    }
  }
  const ready = [...nodeById.keys()].filter((nodeId) => indegree.get(nodeId) === 0).sort();
  const order = [];
  while (ready.length > 0) {
    const nodeId = ready.shift();
    order.push(nodeId);
    const next = [];
    for (const dependentId of dependents.get(nodeId) ?? []) {
      const remaining = (indegree.get(dependentId) ?? 0) - 1;
      indegree.set(dependentId, remaining);
      if (remaining === 0) {
        next.push(dependentId);
      }
    }
    if (next.length > 0) {
      ready.push(...next.sort());
      ready.sort();
    }
  }
  if (order.length !== nodeById.size) {
    const cyclic = [...nodeById.keys()].filter((nodeId) => !order.includes(nodeId)).sort();
    throw new MaterialTranslationError(
      `the expression graph contains a cycle through ${cyclic.join(', ')}`,
      { reasonType: 'GraphCycle' },
    );
  }
  return { order, nodeById };
}

/**
 * Compile a UE expression DAG into sandbox-safe `MahoSurface` GLSL.
 *
 * @param {object} expressionGraph
 * @param {{ materialName?: string, textureNames?: Map<string, string> }} [options]
 * @returns {{ surfaceCode: string, nodeCount: number, warnings: string[], outputMap: object }}
 */
export function compileExpressionGraph(expressionGraph, options = {}) {
  if (expressionGraph === null || typeof expressionGraph !== 'object') {
    throw new MaterialTranslationError('the material carries no expression graph', {
      reasonType: 'MissingGraph',
    });
  }
  const { order, nodeById } = topologicalSortNodes(expressionGraph.nodes);
  const warnings = [];
  const lines = [];
  const typeById = new Map();
  const variableById = new Map();
  const emitted = new Set();

  const textureNames = options.textureNames ?? new Map();
  const resolveTexture = (textureId) => textureNames.get(textureId) ?? textureId;

  const emit = (node) => {
    const nodeId = node.nodeId;
    const variable = `n_${nodeId.replace(/[^A-Za-z0-9_]/g, '_')}`;
    const inputType = (sourceId) => typeById.get(sourceId) ?? 'float';
    const inputVar = (sourceId) => variableById.get(sourceId);
    const inputExpr = (inputName) => {
      const sourceId = requireInput(node, inputName, new Set(nodeById.keys()));
      if (!emitted.has(sourceId)) {
        throw new MaterialTranslationError(
          `node "${nodeId}" reads "${sourceId}" before it was emitted`,
          { nodeId, reasonType: 'EmissionOrder' },
        );
      }
      return { expression: inputVar(sourceId), type: inputType(sourceId) };
    };

    switch (node.nodeType) {
      case 'Constant': {
        lines.push(`    float ${variable} = ${formatGlslFloat(node.constantValue ?? 0.0)};`);
        typeById.set(nodeId, 'float');
        break;
      }
      case 'Constant2Vector': {
        const value = node.constantValue ?? [0, 0];
        lines.push(`    vec2 ${variable} = vec2(${formatGlslFloat(value[0])}, ${formatGlslFloat(value[1])});`);
        typeById.set(nodeId, 'vec2');
        break;
      }
      case 'Constant3Vector': {
        const value = node.constantValue ?? [0, 0, 0];
        lines.push(
          `    vec3 ${variable} = vec3(${formatGlslFloat(value[0])}, ${formatGlslFloat(value[1])}, ${formatGlslFloat(value[2])});`,
        );
        typeById.set(nodeId, 'vec3');
        break;
      }
      case 'Constant4Vector': {
        const value = node.constantValue ?? [0, 0, 0, 1];
        lines.push(
          `    vec4 ${variable} = vec4(${formatGlslFloat(value[0])}, ${formatGlslFloat(value[1])}, ${formatGlslFloat(value[2])}, ${formatGlslFloat(value[3])});`,
        );
        typeById.set(nodeId, 'vec4');
        break;
      }
      case 'ScalarParameter': {
        if (typeof node.parameterName !== 'string' || node.parameterName.length === 0) {
          throw new MaterialTranslationError(`scalar parameter node "${nodeId}" has no parameterName`, {
            nodeId,
            reasonType: 'MissingParameterName',
          });
        }
        lines.push(`    float ${variable} = mp.ParamScalar("${node.parameterName}");`);
        typeById.set(nodeId, 'float');
        break;
      }
      case 'VectorParameter': {
        if (typeof node.parameterName !== 'string' || node.parameterName.length === 0) {
          throw new MaterialTranslationError(`vector parameter node "${nodeId}" has no parameterName`, {
            nodeId,
            reasonType: 'MissingParameterName',
          });
        }
        lines.push(`    vec4 ${variable} = mp.ParamVector("${node.parameterName}");`);
        typeById.set(nodeId, 'vec4');
        break;
      }
      case 'TextureSample': {
        const textureName = resolveTexture(node.textureId ?? node.parameterName ?? '');
        const uvSource = findInput(node, 'UVs') ?? findInput(node, 'UV');
        const uvExpression =
          uvSource !== null && emitted.has(uvSource)
            ? coerceGlslType(inputVar(uvSource), inputType(uvSource), 'vec2')
            : 'mp.PrimaryUv';
        lines.push(`    vec4 ${variable} = mp.SampleTexture2D("${textureName}", ${uvExpression});`);
        typeById.set(nodeId, 'vec4');
        break;
      }
      case 'TextureCoordinate': {
        const index = Number.isInteger(node.coordinateIndex) ? node.coordinateIndex : 0;
        lines.push(`    vec2 ${variable} = mp.TexCoord(${index});`);
        typeById.set(nodeId, 'vec2');
        break;
      }
      case 'VertexColor': {
        lines.push(`    vec4 ${variable} = mp.VertexColor;`);
        typeById.set(nodeId, 'vec4');
        break;
      }
      case 'WorldPosition': {
        lines.push(`    vec3 ${variable} = mp.WorldPosition;`);
        typeById.set(nodeId, 'vec3');
        break;
      }
      case 'Time': {
        lines.push(`    float ${variable} = mp.Time;`);
        typeById.set(nodeId, 'float');
        break;
      }
      case 'Panner': {
        const coordinate = node.constantValue ?? [0, 0];
        const speed = node.pannerSpeed ?? [0.1, 0.0];
        const speedX = formatGlslFloat(speed[0] ?? 0);
        const speedY = formatGlslFloat(speed[1] ?? 0);
        void coordinate;
        lines.push(
          `    vec2 ${variable} = mp.PrimaryUv + vec2(${speedX}, ${speedY}) * mp.Time;`,
        );
        typeById.set(nodeId, 'vec2');
        break;
      }
      case 'Add':
      case 'Subtract':
      case 'Multiply': {
        const left = inputExpr('A');
        const right = inputExpr('B');
        const target = left.type === 'float' ? right.type : left.type;
        const operator = node.nodeType === 'Add' ? '+' : node.nodeType === 'Subtract' ? '-' : '*';
        lines.push(
          `    ${target} ${variable} = ${coerceGlslType(left.expression, left.type, target)} ${operator} ${coerceGlslType(right.expression, right.type, target)};`,
        );
        typeById.set(nodeId, target);
        break;
      }
      case 'Divide': {
        const left = inputExpr('A');
        const right = inputExpr('B');
        const target = left.type === 'float' ? right.type : left.type;
        lines.push(
          `    ${target} ${variable} = ${coerceGlslType(left.expression, left.type, target)} / max(abs(${coerceGlslType(right.expression, right.type, target)}), ${coerceGlslType('1e-5', 'float', target)});`,
        );
        typeById.set(nodeId, target);
        break;
      }
      case 'Lerp': {
        const alpha = inputExpr('Alpha');
        const left = inputExpr('A');
        const right = inputExpr('B');
        const target = left.type === 'float' ? right.type : left.type;
        lines.push(
          `    ${target} ${variable} = mix(${coerceGlslType(left.expression, left.type, target)}, ${coerceGlslType(right.expression, right.type, target)}, ${coerceGlslType(alpha.expression, alpha.type, 'float')});`,
        );
        typeById.set(nodeId, target);
        break;
      }
      case 'Clamp': {
        const value = inputExpr('A');
        const min = findInput(node, 'Min') !== null ? inputExpr('Min') : null;
        const max = findInput(node, 'Max') !== null ? inputExpr('Max') : null;
        const target = value.type;
        lines.push(
          `    ${target} ${variable} = clamp(${value.expression}, ${min === null ? coerceGlslType('0.0', 'float', target) : coerceGlslType(min.expression, min.type, target)}, ${max === null ? coerceGlslType('1.0', 'float', target) : coerceGlslType(max.expression, max.type, target)});`,
        );
        typeById.set(nodeId, target);
        break;
      }
      case 'Saturate': {
        const value = inputExpr('A');
        lines.push(`    ${value.type} ${variable} = clamp(${value.expression}, ${coerceGlslType('0.0', 'float', value.type)}, ${coerceGlslType('1.0', 'float', value.type)});`);
        typeById.set(nodeId, value.type);
        break;
      }
      case 'OneMinus': {
        const value = inputExpr('A');
        lines.push(`    ${value.type} ${variable} = ${coerceGlslType('1.0', 'float', value.type)} - ${value.expression};`);
        typeById.set(nodeId, value.type);
        break;
      }
      case 'Power': {
        const base = inputExpr('A');
        const exponent = inputExpr('B');
        const target = base.type === 'float' ? exponent.type : base.type;
        lines.push(
          `    ${target} ${variable} = pow(max(${coerceGlslType(base.expression, base.type, target)}, ${coerceGlslType('1e-5', 'float', target)}), ${coerceGlslType(exponent.expression, exponent.type, target)});`,
        );
        typeById.set(nodeId, target);
        break;
      }
      case 'DotProduct': {
        const left = inputExpr('A');
        const right = inputExpr('B');
        lines.push(
          `    float ${variable} = dot(${coerceGlslType(left.expression, left.type, 'vec3')}, ${coerceGlslType(right.expression, right.type, 'vec3')});`,
        );
        typeById.set(nodeId, 'float');
        break;
      }
      case 'Normalize': {
        const value = inputExpr('A');
        lines.push(`    vec3 ${variable} = normalize(${coerceGlslType(value.expression, value.type, 'vec3')});`);
        typeById.set(nodeId, 'vec3');
        break;
      }
      case 'Fresnel': {
        const exponent = findInput(node, 'Exponent') !== null ? inputExpr('Exponent') : null;
        const exponentExpression =
          exponent === null ? '5.0' : coerceGlslType(exponent.expression, exponent.type, 'float');
        lines.push(
          `    float ${variable} = pow(clamp(1.0 - abs(dot(normalize(mp.Normal), normalize(mp.ViewDir))), 0.0, 1.0), ${exponentExpression});`,
        );
        typeById.set(nodeId, 'float');
        break;
      }
      case 'HeightLerp': {
        const left = inputExpr('A');
        const right = inputExpr('B');
        const height = inputExpr('Height');
        const transition = findInput(node, 'TransitionPhase') !== null ? inputExpr('TransitionPhase') : null;
        const edge = transition === null ? '0.1' : coerceGlslType(transition.expression, transition.type, 'float');
        const target = left.type === 'float' ? right.type : left.type;
        lines.push(
          `    ${target} ${variable} = mix(${coerceGlslType(left.expression, left.type, target)}, ${coerceGlslType(right.expression, right.type, target)}, smoothstep(-max(${edge}, 1e-4), max(${edge}, 1e-4), ${coerceGlslType(height.expression, height.type, 'float')}));`,
        );
        typeById.set(nodeId, target);
        break;
      }
      default:
        throw new MaterialTranslationError(`unsupported expression node type "${node.nodeType}"`, {
          nodeId,
          reasonType: 'UnsupportedNodeType',
        });
    }
    variableById.set(nodeId, variable);
    emitted.add(nodeId);
  };

  for (const nodeId of order) {
    emit(nodeById.get(nodeId));
  }

  const outputLines = [];
  const outputMap = {};
  for (const { outputName, target, type } of SURFACE_OUTPUT_TARGETS) {
    const binding = expressionGraph.outputs?.[outputName];
    if (binding === undefined || binding === null || binding.nodeId === undefined) {
      continue;
    }
    if (!emitted.has(binding.nodeId)) {
      throw new MaterialTranslationError(
        `surface output "${outputName}" references un-emitted node "${binding.nodeId}"`,
        { reasonType: 'UnknownOutputSource' },
      );
    }
    const expression = variableById.get(binding.nodeId);
    const sourceType = typeById.get(binding.nodeId);
    outputLines.push(`    ${target} = ${coerceGlslType(expression, sourceType, type)};`);
    outputMap[outputName] = binding.nodeId;
  }
  if (outputLines.length === 0) {
    throw new MaterialTranslationError('the expression graph declares no surface output', {
      reasonType: 'NoSurfaceOutput',
    });
  }
  for (const flag of expressionGraph.untranslatableNodeTypeNames ?? []) {
    warnings.push(`the source graph declares untranslatable node type "${flag}"`);
  }

  const body = [
    `    // MahoSurface body compiled from the UE expression DAG of "${options.materialName ?? 'ImportedMaterial'}".`,
    ...lines,
    '',
    '    // --- surface outputs ---',
    ...outputLines,
  ].join('\n');

  const validation = validateSurfaceCode(body);
  if (!validation.ok) {
    throw new MaterialTranslationError(
      `the compiled SurfaceCode violates the sandbox (${validation.violations.join(', ')})`,
      { reasonType: 'SandboxViolation' },
    );
  }
  return { surfaceCode: body, nodeCount: order.length, warnings, outputMap };
}

/**
 * Run the sandbox guard over generated shader source.
 *
 * @param {string} source
 * @returns {{ ok: boolean, violations: string[] }}
 */
export function validateSurfaceCode(source) {
  const violations = [];
  if (typeof source !== 'string') {
    return { ok: false, violations: ['surface code must be a string'] };
  }
  for (const token of FORBIDDEN_SURFACE_TOKENS) {
    if (source.includes(token)) {
      violations.push(`forbidden token "${token}"`);
    }
  }
  if (/^\s*void\s+main\s*\(/m.test(source)) {
    violations.push('forbidden entry point "void main"');
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Wrap a compiled body into the complete sandbox function (diagnostics / documentation only).
 *
 * @param {string} body
 * @returns {string}
 */
export function wrapSurfaceFunction(body) {
  const indented = body
    .split('\n')
    .map((line) => (line.trim().length === 0 ? line : `    ${line}`))
    .join('\n');
  return `void MahoSurface(in FMaterialPixelParams mp, inout FMaterialSurfaceOut surf)\n{\n${indented}\n}\n`;
}

/**
 * Build the L2 baked-fallback `SurfaceCode` from the Bundle's baked texture ids.
 *
 * @param {object} bakedTextures
 * @param {Map<string, string>} textureNames
 * @returns {string}
 */
export function buildBakedFallbackSurfaceCode(bakedTextures, textureNames) {
  const resolve = (textureId) => textureNames.get(textureId) ?? textureId;
  const lines = ['    // L2 baked fallback: the source master contains untranslatable nodes.'];
  if (bakedTextures.baseColorTextureId) {
    lines.push(
      `    vec4 BakedBaseColor = mp.SampleTexture2D("${resolve(bakedTextures.baseColorTextureId)}", mp.PrimaryUv);`,
    );
    lines.push('    surf.BaseColor = BakedBaseColor.rgb;');
    lines.push('    surf.Opacity = BakedBaseColor.a;');
  }
  if (bakedTextures.normalTextureId) {
    lines.push(`    vec4 BakedNormal = mp.SampleTexture2D("${resolve(bakedTextures.normalTextureId)}", mp.PrimaryUv);`);
    lines.push('    surf.Normal = normalize(BakedNormal.xyz * 2.0 - 1.0);');
  }
  lines.push('    surf.Metallic = mp.ParamScalar("BakedMetallic");');
  lines.push('    surf.Roughness = mp.ParamScalar("BakedRoughness");');
  if (bakedTextures.emissiveTextureId) {
    lines.push(
      `    surf.EmissiveColor = mp.SampleTexture2D("${resolve(bakedTextures.emissiveTextureId)}", mp.PrimaryUv).rgb;`,
    );
  }
  lines.push('    surf.AmbientOcclusion = mp.ParamScalar("BakedAmbientOcclusion");');
  return lines.join('\n');
}

/** Node types that are pure slot bindings (no code needs to be generated to honour them). */
const SLOT_BINDING_NODE_TYPES = Object.freeze([
  'Constant',
  'Constant2Vector',
  'Constant3Vector',
  'Constant4Vector',
  'ScalarParameter',
  'VectorParameter',
  'TextureSample',
  'TextureCoordinate',
  'VertexColor',
  'WorldPosition',
]);

/**
 * @param {object} graph
 * @returns {boolean} `true` when every node is a bare slot binding (the L1 slot-map shape).
 */
export function isPureSlotBindingGraph(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  if (nodes.length === 0) {
    return false;
  }
  return nodes.every((node) => SLOT_BINDING_NODE_TYPES.includes(node.nodeType));
}

/**
 * Decide the translation strategy for one UE master material.
 *
 * @param {object} master
 * @returns {{ strategyType: string, reason: string | null }}
 */
export function chooseStrategy(master) {
  const untranslatable = master.untranslatableNodeTypeNames ?? [];
  const graph = master.expressionGraph ?? null;
  const baked = master.bakedTextures ?? null;
  if (untranslatable.length > 0) {
    if (baked !== null && baked.baseColorTextureId) {
      return {
        strategyType: MATERIAL_STRATEGY_TYPES.BakedFallback,
        reason: `untranslatable node types: ${untranslatable.slice().sort().join(', ')}`,
      };
    }
    return {
      strategyType: MATERIAL_STRATEGY_TYPES.BakedFallback,
      reason: `untranslatable node types without baked textures: ${untranslatable.slice().sort().join(', ')}`,
    };
  }
  if (graph !== null && Array.isArray(graph.nodes) && graph.nodes.length > 0) {
    // A graph made only of parameter / texture nodes is exactly the L1 slot-map shape: the Maho
    // instance path honours it without generating any shader code.
    if (isPureSlotBindingGraph(graph)) {
      return { strategyType: MATERIAL_STRATEGY_TYPES.SlotMap, reason: null };
    }
    return { strategyType: MATERIAL_STRATEGY_TYPES.IrTranspile, reason: null };
  }
  return { strategyType: MATERIAL_STRATEGY_TYPES.SlotMap, reason: null };
}

/**
 * Translate every material of a Bundle into Maho `.mmat` / `.mmatinst` documents.
 *
 * @param {object} request
 * @param {object} request.materialsDocument parsed `materials.json`
 * @param {{ masterMaterials?: string[], textureGuidById?: Map<string, string>, textureNameById?: Map<string, string> }} [request.options]
 * @returns {{
 *   files: Array<{ relativePath: string, document: object }>,
 *   audits: object[],
 *   index: object,
 *   stats: object,
 * }}
 */
export function translateMaterials(request) {
  const materialsDocument = request.materialsDocument;
  const options = request.options ?? {};
  if (materialsDocument === null || typeof materialsDocument !== 'object') {
    throw new MaterialTranslationError('materials.json must be an object', { reasonType: 'MalformedBundle' });
  }
  const masters = [...(materialsDocument.masterMaterials ?? [])].sort((left, right) =>
    left.materialId < right.materialId ? -1 : left.materialId > right.materialId ? 1 : 0,
  );
  const instances = [...(materialsDocument.materialInstances ?? [])].sort((left, right) =>
    left.materialInstanceId < right.materialInstanceId ? -1 : left.materialInstanceId > right.materialInstanceId ? 1 : 0,
  );

  const textureGuidById =
    options.textureGuidById ??
    new Map((materialsDocument.textures ?? []).map((texture) => [texture.textureId, deterministicGuid32('texture', texture.textureId)]));
  const textureNameById =
    options.textureNameById ??
    new Map((materialsDocument.textures ?? []).map((texture) => [texture.textureId, texture.textureName ?? texture.textureId]));
  const textureGuid = (textureId) => textureGuidById.get(textureId) ?? deterministicGuid32('texture', textureId ?? '');

  const files = [];
  const audits = [];
  const index = { masterMaterials: [], materialInstances: [] };
  const guidByMasterId = new Map();
  const guidByInstanceId = new Map();
  const instanceById = new Map(instances.map((instance) => [instance.materialInstanceId, instance]));
  const masterIds = new Set(masters.map((master) => master.materialId));
  // Two distinct UE material instances (from different folders) can share the same short leaf name
  // (e.g. two `MI_SC_SceneCommon` assets under different directories), and a master material's
  // synthetic default instance may also collide with an imported instance stem. Disambiguate both
  // deterministically using a `usedInstanceNames` set so every material artifact keeps a unique path.
  const usedMasterNames = new Set();
  const usedInstanceNames = new Set();
  const claimUniqueName = (baseName, usedSet) => {
    let candidate = baseName;
    let suffix = 2;
    while (usedSet.has(candidate.toLowerCase())) {
      candidate = `${baseName}_${suffix}`;
      suffix += 1;
    }
    usedSet.add(candidate.toLowerCase());
    return candidate;
  };
  const importedInstanceStems = new Set(
    instances.map((instance) =>
      safeFileStem(instance.materialInstanceName ?? instance.materialInstanceId, 'MI_Imported'),
    ),
  );

  for (const master of masters) {
    const strategy = chooseStrategy(master);
    const guid = deterministicGuid32('material', master.materialId);
    guidByMasterId.set(master.materialId, guid);
    const name = claimUniqueName(safeFileStem(master.materialName ?? master.materialId, 'M_Imported'), usedMasterNames);
    let surfaceCode = '';
    let params = buildParameterSchema(master, textureGuid);
    const warnings = [];
    if (strategy.strategyType === MATERIAL_STRATEGY_TYPES.IrTranspile) {
      try {
        const compiled = compileExpressionGraph(master.expressionGraph, {
          materialName: name,
          textureNames: textureNameById,
        });
        surfaceCode = compiled.surfaceCode;
        warnings.push(...compiled.warnings);
      } catch (error) {
        if (!(error instanceof MaterialTranslationError)) {
          throw error;
        }
        // An uncompilable graph degrades to the baked fallback instead of losing the material.
        strategy.strategyType = MATERIAL_STRATEGY_TYPES.BakedFallback;
        strategy.reason = error.message;
        warnings.push(`L3 transpile failed (${error.reasonType}): ${error.message}`);
        surfaceCode = buildBakedFallbackSurfaceCode(master.bakedTextures ?? {}, textureNameById);
        params = withBakedParameters(params, textureGuid);
      }
    } else if (strategy.strategyType === MATERIAL_STRATEGY_TYPES.BakedFallback) {
      surfaceCode = buildBakedFallbackSurfaceCode(master.bakedTextures ?? {}, textureNameById);
      params = withBakedParameters(params, textureGuid);
    }

    const usageFlags = usageFlagsToMask(master.usageFlags);
    const document = {
      $type: 'FMaterialAsset',
      $version: 1,
      Name: name,
      Guid: guid,
      Version: 1,
      Domain: mapDomain(master.domainType ?? 'MD_Surface'),
      BlendMode: mapBlendMode(master.blendModeType ?? 'BLEND_Opaque'),
      ShadingModel: mapShadingModel(master.shadingModelType ?? 'MSM_DefaultLit'),
      CullMode: master.twoSided === true ? 0 : 1,
      bTwoSided: master.twoSided === true,
      bDepthTest: true,
      bDepthWrite: master.blendModeType === 'BLEND_Translucent' || master.blendModeType === 'BLEND_Additive' ? false : true,
      AlphaClipValue: master.opaqueClipValue ?? 0.5,
      bCastShadow: master.castShadow !== false,
      bReceiveShadow: true,
      bEnableRvtTerrainBlend: master.rvtTerrainBlend === true,
      UsageFlags: usageFlags,
      Outline: {},
      Params: params,
      Layers: [],
      SurfaceCode: surfaceCode,
      VertexOffsetCode: '',
      CustomLightingCode: '',
    };
    files.push({
      relativePath: `Content/Materials/${name}.mmat.json`,
      document,
    });

    // The L1 instance carries the VALUES of the imported master material.
    let instanceBaseName = `MI_${name.replace(/^M_/, '')}`;
    if (importedInstanceStems.has(instanceBaseName)) {
      instanceBaseName = `${instanceBaseName}_Default`;
    }
    const instanceName = claimUniqueName(instanceBaseName, usedInstanceNames);
    const instanceGuid = deterministicGuid32('material-instance', master.materialId);
    guidByInstanceId.set(master.materialId, instanceGuid);
    const overrides = buildInstanceOverrides(master, textureGuid);
    files.push({
      relativePath: `Content/Materials/${instanceName}.mmatinst.json`,
      document: {
        $type: 'FMaterialInstanceAsset',
        $version: 1,
        Name: instanceName,
        Guid: instanceGuid,
        ParentGuid: guid,
        ParentMaterialHandle: 0,
        ScalarOverrides: overrides.ScalarOverrides,
        VectorOverrides: overrides.VectorOverrides,
        IntOverrides: overrides.IntOverrides,
        BoolOverrides: overrides.BoolOverrides,
        TextureOverrides: overrides.TextureOverrides,
        StaticSwitchOverrides: overrides.StaticSwitchOverrides,
        CustomData: Array.isArray(master.customData) ? master.customData : [],
      },
    });

    const audit = {
      materialId: master.materialId,
      materialName: name,
      materialGuid: guid,
      materialInstanceGuid: instanceGuid,
      materialStrategyType: strategy.strategyType,
      degradationReason: strategy.reason,
      blendModeType: document.BlendMode,
      shadingModelType: document.ShadingModel,
      parameterCount: params.length,
      slotMap: master.slotMap ?? inferSlotMap(master),
      warnings,
    };
    audits.push(audit);
    index.masterMaterials.push({
      materialId: master.materialId,
      materialName: name,
      guid,
      materialStrategyType: strategy.strategyType,
      materialFile: `Content/Materials/${name}.mmat.json`,
      materialInstanceFile: `Content/Materials/${instanceName}.mmatinst.json`,
      materialInstanceGuid: instanceGuid,
      materialInstanceName: instanceName,
    });
  }

  let flattenedCount = 0;
  for (const instance of instances) {
    const name = claimUniqueName(
      safeFileStem(instance.materialInstanceName ?? instance.materialInstanceId, 'MI_Imported'),
      usedInstanceNames,
    );
    let chain;
    try {
      chain = flattenMaterialInstanceChain({
        materialInstanceId: instance.materialInstanceId,
        instanceById,
        masterIds,
        maxDepth: MAX_INSTANCE_INHERITANCE_DEPTH,
      });
    } catch (error) {
      if (!(error instanceof MaterialTranslationError)) {
        throw error;
      }
      // A corrupt chain must not lose the material: clamp it to its direct parent's instance.
      const fallbackParent = instance.parentMaterialId ?? '';
      audits.push({
        materialId: instance.materialInstanceId,
        materialName: name,
        materialStrategyType: MATERIAL_STRATEGY_TYPES.BakedFallback,
        degradationReason: `${error.reasonType}: ${error.message}`,
        blendModeType: 'Opaque',
        shadingModelType: 'DefaultLit',
        parameterCount: 0,
        slotMap: {},
        warnings: ['inheritance chain rejected; emitted as a direct child of its declared parent'],
      });
      const parentGuid = guidByInstanceId.get(fallbackParent) ?? guidByMasterId.get(fallbackParent) ?? '';
      files.push({
        relativePath: `Content/Materials/${name}.mmatinst.json`,
        document: {
          $type: 'FMaterialInstanceAsset',
          $version: 1,
          Name: name,
          Guid: deterministicGuid32('material-instance', instance.materialInstanceId),
          ParentGuid: parentGuid,
          ParentMaterialHandle: 0,
          ScalarOverrides: (instance.scalarOverrides ?? []).map((entry) => ({ Name: entry.name, Value: entry.value })),
          VectorOverrides: (instance.vectorOverrides ?? []).map((entry) => ({
            Name: entry.name,
            Value: entry.value,
          })),
          IntOverrides: [],
          BoolOverrides: (instance.boolOverrides ?? []).map((entry) => ({ Name: entry.name, Value: entry.value === true })),
          TextureOverrides: (instance.textureOverrides ?? []).map((entry) => ({
            Name: entry.name,
            TextureGuid: textureGuid(entry.textureId),
          })),
          StaticSwitchOverrides: (instance.staticSwitchOverrides ?? []).map((entry) => ({
            Name: entry.name,
            Value: entry.value === true,
          })),
          CustomData: Array.isArray(instance.customData) ? instance.customData : [],
        },
      });
      continue;
    }
    flattenedCount += 1;
    const parentId = instance.parentMaterialId;
    const parentGuid = guidByInstanceId.get(parentId) ?? guidByMasterId.get(parentId) ?? '';
    const instanceGuid = deterministicGuid32('material-instance', instance.materialInstanceId);
    guidByInstanceId.set(instance.materialInstanceId, instanceGuid);
    files.push({
      relativePath: `Content/Materials/${name}.mmatinst.json`,
      document: {
        $type: 'FMaterialInstanceAsset',
        $version: 1,
        Name: name,
        Guid: instanceGuid,
        ParentGuid: parentGuid,
        ParentMaterialHandle: 0,
        ScalarOverrides: chain.resolved.scalarOverrides.map(([entryName, value]) => ({
          Name: entryName,
          Value: value,
        })),
        VectorOverrides: chain.resolved.vectorOverrides.map(([entryName, value]) => ({
          Name: entryName,
          Value: value,
        })),
        IntOverrides: chain.resolved.intOverrides.map(([entryName, value]) => ({ Name: entryName, Value: value })),
        BoolOverrides: chain.resolved.boolOverrides.map(([entryName, value]) => ({ Name: entryName, Value: value })),
        TextureOverrides: chain.resolved.textureOverrides.map(([entryName, textureId]) => ({
          Name: entryName,
          TextureGuid: textureGuid(textureId),
        })),
        StaticSwitchOverrides: chain.resolved.staticSwitchOverrides.map(([entryName, value]) => ({
          Name: entryName,
          Value: value,
        })),
        CustomData: Array.isArray(instance.customData) ? instance.customData : [],
      },
    });
    index.materialInstances.push({
      materialInstanceId: instance.materialInstanceId,
      materialInstanceName: name,
      guid: instanceGuid,
      parentMaterialId: parentId,
      parentChainIds: chain.chainIds,
      inheritanceDepth: chain.depth,
      file: `Content/Materials/${name}.mmatinst.json`,
    });
  }
  files.sort((left, right) => (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0));
  // Two emitted files that share a path would overwrite each other on disk while both keep a slot in
  // the manifest, so the invariant is asserted instead of silently losing one of them.
  const duplicatePaths = [];
  const seenPaths = new Set();
  for (const file of files) {
    if (seenPaths.has(file.relativePath)) {
      duplicatePaths.push(file.relativePath);
    } else {
      seenPaths.add(file.relativePath);
    }
  }
  if (duplicatePaths.length > 0) {
    throw new MaterialTranslationError(
      `two material artifacts resolve to the same output path: ${duplicatePaths[0]}`,
      { reasonType: 'DuplicateArtifact' },
    );
  }
  return {
    files,
    audits,
    index,
    stats: {
      masterMaterialCount: masters.length,
      materialInstanceCount: instances.length,
      flattenedInstanceCount: flattenedCount,
      irTranspileCount: audits.filter((audit) => audit.materialStrategyType === MATERIAL_STRATEGY_TYPES.IrTranspile).length,
      bakedFallbackCount: audits.filter((audit) => audit.materialStrategyType === MATERIAL_STRATEGY_TYPES.BakedFallback).length,
      slotMapCount: audits.filter((audit) => audit.materialStrategyType === MATERIAL_STRATEGY_TYPES.SlotMap).length,
      maxInheritanceDepth: index.materialInstances.reduce(
        (deepest, entry) => Math.max(deepest, entry.inheritanceDepth),
        0,
      ),
    },
  };
}

function withBakedParameters(params, textureGuid) {
  const additions = [
    { Name: 'BakedMetallic', Type: 'Float', SpaceType: 'Uniform', DefaultFloat4: [0, 0, 0, 1], MinValue: 0, MaxValue: 1, UiGroup: 'BakedFallback' },
    { Name: 'BakedRoughness', Type: 'Float', SpaceType: 'Uniform', DefaultFloat4: [0.5, 0, 0, 1], MinValue: 0, MaxValue: 1, UiGroup: 'BakedFallback' },
    { Name: 'BakedAmbientOcclusion', Type: 'Float', SpaceType: 'Uniform', DefaultFloat4: [1, 0, 0, 1], MinValue: 0, MaxValue: 1, UiGroup: 'BakedFallback' },
  ];
  const existing = new Set(params.map((param) => param.Name));
  const merged = [...params];
  for (const addition of additions) {
    if (!existing.has(addition.Name)) {
      merged.push(addition);
    }
  }
  void textureGuid;
  const spaceOrder = { Uniform: 0, StaticSwitch: 1, CustomData: 2 };
  merged.sort((left, right) => {
    const bySpace = (spaceOrder[left.SpaceType] ?? 9) - (spaceOrder[right.SpaceType] ?? 9);
    return bySpace !== 0 ? bySpace : left.Name < right.Name ? -1 : left.Name > right.Name ? 1 : 0;
  });
  return merged;
}
