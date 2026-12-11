/**
 * The Maho asset taxonomy: category / sub-category / placement-surface / scale-class inference,
 * automatic keyword extraction and description generation.
 *
 * Every enum this module publishes is a reviewed, closed vocabulary whose field name ends in
 * `Type` (`categoryType`, `placementSurfaceType`, `scaleClassType`, `assetType`, ...). The word
 * The alternative classification suffix does not exist anywhere in this toolchain by design.
 *
 * Classification is deterministic: it depends only on the asset's own name, its material slots and
 * its measured size. No clock, no ordering of an unordered container, no locale collation.
 */

import { roundTo, uniqueSorted } from './canonical_json.mjs';

/** @typedef {'Architecture'|'Props'|'Foliage'|'Lighting'|'Decals'|'Materials'|'Prefabs'} CategoryType */

export const ASSET_TYPE_VALUES = Object.freeze(['Mesh', 'Material', 'Prefab']);
export const CATEGORY_TYPE_VALUES = Object.freeze([
  'Architecture',
  'Props',
  'Foliage',
  'Lighting',
  'Decals',
  'Materials',
  'Prefabs',
]);
export const PLACEMENT_SURFACE_TYPE_VALUES = Object.freeze([
  'Floor',
  'Wall',
  'Ceiling',
  'TableTop',
  'TerrainSlope',
  'Background',
  'SurfaceMaterial',
]);
export const SCALE_CLASS_TYPE_VALUES = Object.freeze([
  'Landmark',
  'Architecture',
  'LargeProp',
  'MediumProp',
  'SmallClutter',
  'MaterialSwatch',
]);
export const FRONT_AXIS_TYPE_VALUES = Object.freeze(['PosX', 'NegX', 'PosY', 'NegY', 'PosZ', 'NegZ']);
export const LICENSE_POOL_TYPE_VALUES = Object.freeze([
  'CommercialSafe',
  'InternalOnly',
  'LocalBenchmarkOnly',
]);
export const THUMBNAIL_SOURCE_TYPE_VALUES = Object.freeze([
  'MahoEngineBooth',
  'AlbedoSwatch',
  'Missing',
]);
export const SHADING_MODEL_TYPE_VALUES = Object.freeze([
  'DefaultLit',
  'StylizedToon',
  'SubsurfaceFoliage',
  'WaterOptical',
  'TranslucentGlass',
  'Unlit',
  'CustomLighting',
]);
export const BLEND_MODE_TYPE_VALUES = Object.freeze([
  'Opaque',
  'Masked',
  'Translucent',
  'Additive',
  'PremultipliedAlpha',
]);

/** Category short codes used inside an `assetId` (`fac_arch_sm_concretepillar33`). */
export const CATEGORY_ID_CODE = Object.freeze({
  Architecture: 'arch',
  Props: 'prop',
  Foliage: 'foli',
  Lighting: 'light',
  Decals: 'decal',
  Materials: 'mat',
  Prefabs: 'prefab',
});

/**
 * Ordered classification rules. A rule matches when its `pattern` occurs as a substring of the
 * alphanumeric-lowercased asset name; among all matches the LONGEST pattern wins, so
 * `SM_SignWetFloor01` classifies as a safety sign while `SM_ConcreteWall` is still a wall.
 */
const MESH_RULES = Object.freeze([
  // ── Foliage ────────────────────────────────────────────────────────────────────────────────
  { categoryType: 'Foliage', subCategory: 'Tree', patterns: ['tree', 'birch', 'pine', 'oak'] },
  { categoryType: 'Foliage', subCategory: 'Plant', patterns: ['plant', 'potplant', 'fern', 'palm'] },
  { categoryType: 'Foliage', subCategory: 'Shrub', patterns: ['bush', 'shrub', 'hedge'] },
  { categoryType: 'Foliage', subCategory: 'Grass', patterns: ['grass', 'lawn', 'moss'] },
  { categoryType: 'Foliage', subCategory: 'Foliage', patterns: ['foliage', 'leaves', 'flower', 'vine'] },

  // ── Lighting ───────────────────────────────────────────────────────────────────────────────
  { categoryType: 'Lighting', subCategory: 'LampSet', patterns: ['lampset'] },
  { categoryType: 'Lighting', subCategory: 'LampArch', patterns: ['lamparch'] },
  { categoryType: 'Lighting', subCategory: 'Spotlight', patterns: ['spotlight', 'floodlight'] },
  { categoryType: 'Lighting', subCategory: 'StreetLight', patterns: ['streetlight'] },
  { categoryType: 'Lighting', subCategory: 'Lamp', patterns: ['lamp', 'lantern', 'bulb'] },
  { categoryType: 'Lighting', subCategory: 'SignalLight', patterns: ['siren', 'signal', 'firesignal'] },
  { categoryType: 'Lighting', subCategory: 'HeadLight', patterns: ['headlight', 'taillight'] },
  { categoryType: 'Lighting', subCategory: 'Emissive', patterns: ['glow', 'neon'] },
  { categoryType: 'Lighting', subCategory: 'Light', patterns: ['light'] },

  // ── Decals ─────────────────────────────────────────────────────────────────────────────────
  { categoryType: 'Decals', subCategory: 'Decal', patterns: ['decal', 'decalsset'] },
  { categoryType: 'Decals', subCategory: 'Sticker', patterns: ['sticker', 'graffiti'] },
  { categoryType: 'Decals', subCategory: 'Poster', patterns: ['poster', 'billboard', 'displayboard'] },
  { categoryType: 'Decals', subCategory: 'Banner', patterns: ['banner'] },
  { categoryType: 'Decals', subCategory: 'Ticker', patterns: ['ticker'] },
  { categoryType: 'Decals', subCategory: 'Sign', patterns: ['sign'] },
  { categoryType: 'Decals', subCategory: 'Label', patterns: ['label'] },
  { categoryType: 'Decals', subCategory: 'LayoutMarking', patterns: ['layout', 'marker', 'markings'] },

  // ── Architecture ───────────────────────────────────────────────────────────────────────────
  { categoryType: 'Architecture', subCategory: 'BackgroundStructure', patterns: ['background'] },
  { categoryType: 'Architecture', subCategory: 'Ceiling', patterns: ['ceiling'] },
  { categoryType: 'Architecture', subCategory: 'Roof', patterns: ['roof'] },
  { categoryType: 'Architecture', subCategory: 'Wall', patterns: ['wall'] },
  { categoryType: 'Architecture', subCategory: 'Partition', patterns: ['partition'] },
  { categoryType: 'Architecture', subCategory: 'Floor', patterns: ['floor', 'ground', 'tile'] },
  { categoryType: 'Architecture', subCategory: 'Path', patterns: ['path', 'walkway', 'catwalk'] },
  { categoryType: 'Architecture', subCategory: 'Pillar', patterns: ['pillar', 'column'] },
  { categoryType: 'Architecture', subCategory: 'Beam', patterns: ['beam', 'truss'] },
  { categoryType: 'Architecture', subCategory: 'Frame', patterns: ['frame'] },
  { categoryType: 'Architecture', subCategory: 'Stair', patterns: ['stair', 'staircase', 'ladder'] },
  { categoryType: 'Architecture', subCategory: 'Railing', patterns: ['railing', 'handrail', 'guardrail'] },
  { categoryType: 'Architecture', subCategory: 'Fence', patterns: ['fence', 'barbedwire'] },
  { categoryType: 'Architecture', subCategory: 'Window', patterns: ['window'] },
  { categoryType: 'Architecture', subCategory: 'Door', patterns: ['door'] },
  { categoryType: 'Architecture', subCategory: 'Gate', patterns: ['gate'] },
  { categoryType: 'Architecture', subCategory: 'Pipe', patterns: ['pipe', 'duct', 'cabletray'] },
  { categoryType: 'Architecture', subCategory: 'Platform', patterns: ['platform', 'bridge'] },
  { categoryType: 'Architecture', subCategory: 'Building', patterns: ['building', 'warehouse', 'factory'] },
  { categoryType: 'Architecture', subCategory: 'Tower', patterns: ['tower', 'hangar', 'antenna'] },
  { categoryType: 'Architecture', subCategory: 'Trim', patterns: ['trim', 'siding', 'skirting'] },
  { categoryType: 'Architecture', subCategory: 'Panel', patterns: ['panel', 'corner', 'arch'] },
  { categoryType: 'Architecture', subCategory: 'Foundation', patterns: ['foundation', 'concretebase'] },

  // ── Props ──────────────────────────────────────────────────────────────────────────────────
  { categoryType: 'Props', subCategory: 'SafetySign', patterns: ['wetfloor', 'crasharea'] },
  { categoryType: 'Props', subCategory: 'Vehicle', patterns: ['forklift', 'truck', 'train', 'loader', 'drone'] },
  { categoryType: 'Props', subCategory: 'Machine', patterns: ['machine', 'robot', 'roboarm', 'conveyor', 'motor'] },
  { categoryType: 'Props', subCategory: 'Lift', patterns: ['lift', 'crane', 'hoist'] },
  { categoryType: 'Props', subCategory: 'Container', patterns: ['barrel', 'container', 'crate', 'bottle', 'bucket'] },
  { categoryType: 'Props', subCategory: 'Storage', patterns: ['locker', 'shelf', 'cabinet', 'pallet', 'box', 'bin'] },
  { categoryType: 'Props', subCategory: 'Furniture', patterns: ['chair', 'desk', 'table', 'sofa', 'bench'] },
  { categoryType: 'Props', subCategory: 'Appliance', patterns: ['vending', 'cooler', 'toilet', 'sink', 'boiler'] },
  { categoryType: 'Props', subCategory: 'Tool', patterns: ['tool', 'wrench', 'hammer', 'scissors'] },
  { categoryType: 'Props', subCategory: 'Equipment', patterns: ['extinguisher', 'fireequipment', 'electrical', 'hose'] },
  { categoryType: 'Props', subCategory: 'Cable', patterns: ['cable', 'wire', 'hvsocket'] },
  { categoryType: 'Props', subCategory: 'Clutter', patterns: ['cup', 'paper', 'clothes', 'helmet', 'tire', 'wheel'] },
  { categoryType: 'Props', subCategory: 'Cart', patterns: ['cart', 'trolley', 'trailer'] },
]);

const MATERIAL_RULES = Object.freeze([
  { subCategory: 'Concrete', patterns: ['concrete', 'cement', 'stone', 'brick'] },
  { subCategory: 'Metal', patterns: ['metal', 'steel', 'chrome', 'iron', 'aluminium', 'aluminum', 'copper'] },
  { subCategory: 'Glass', patterns: ['glass', 'transparent', 'mirror'] },
  { subCategory: 'Emissive', patterns: ['glow', 'emissive', 'neon', 'lamp', 'light'] },
  { subCategory: 'Wood', patterns: ['wood', 'plank', 'timber'] },
  { subCategory: 'Fabric', patterns: ['carpet', 'fabric', 'cloth', 'curtain', 'tarpaulin', 'jeans'] },
  { subCategory: 'Plastic', patterns: ['plastic', 'rubber'] },
  { subCategory: 'Decal', patterns: ['decal', 'sticker', 'label', 'sign'] },
  { subCategory: 'Liquid', patterns: ['water', 'liquid'] },
  { subCategory: 'Floor', patterns: ['floor'] },
  { subCategory: 'Wall', patterns: ['wall'] },
  { subCategory: 'Paint', patterns: ['painted', 'paint'] },
]);

/** Alphanumeric-lowercase form used by every rule match. */
export function normalizeNameToken(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '')
    .toLowerCase();
}

/**
 * Match one rule table by longest pattern. Ties break toward the earlier rule, which keeps the
 * table itself the priority document.
 *
 * @param {string} normalizedName
 * @param {ReadonlyArray<{ categoryType?: string, subCategory: string, patterns: readonly string[] }>} rules
 * @returns {{ categoryType?: string, subCategory: string, matchedPattern: string } | null}
 */
function matchRule(normalizedName, rules) {
  let best = null;
  for (const rule of rules) {
    for (const pattern of rule.patterns) {
      if (!normalizedName.includes(pattern)) {
        continue;
      }
      if (best === null || pattern.length > best.matchedPattern.length) {
        best = { rule, matchedPattern: pattern };
      }
    }
  }
  if (best === null) {
    return null;
  }
  return {
    categoryType: best.rule.categoryType,
    subCategory: best.rule.subCategory,
    matchedPattern: best.matchedPattern,
  };
}

/**
 * Classify one mesh asset by name (and optionally by its dominant material behaviour).
 *
 * @param {{ assetName: string, blendModeTypes?: string[], materialNames?: string[] }} input
 * @returns {{ assetType: 'Mesh', categoryType: CategoryType, subCategory: string, matchedPattern: string | null }}
 */
export function classifyMesh(input) {
  const assetName = String(input?.assetName ?? '');
  const match = matchRule(normalizeNameToken(assetName), MESH_RULES);
  const blendModeTypes = input?.blendModeTypes ?? [];
  const translucent = blendModeTypes.filter(
    (entry) => entry === 'Translucent' || entry === 'Additive' || entry === 'PremultipliedAlpha',
  );
  if (match !== null) {
    return {
      assetType: 'Mesh',
      categoryType: /** @type {CategoryType} */ (match.categoryType),
      subCategory: match.subCategory,
      matchedPattern: match.matchedPattern,
    };
  }
  if (translucent.length > 0 && blendModeTypes.length === 1) {
    return {
      assetType: 'Mesh',
      categoryType: 'Decals',
      subCategory: 'Decal',
      matchedPattern: null,
    };
  }
  return { assetType: 'Mesh', categoryType: 'Props', subCategory: 'Industrial', matchedPattern: null };
}

/**
 * Classify one pure material asset by name and blend mode.
 *
 * @param {{ assetName: string, blendModeType?: string }} input
 * @returns {{ assetType: 'Material', categoryType: 'Materials', subCategory: string, matchedPattern: string | null }}
 */
export function classifyMaterial(input) {
  const assetName = String(input?.assetName ?? '');
  const match = matchRule(normalizeNameToken(assetName), MATERIAL_RULES);
  if (match !== null) {
    return {
      assetType: 'Material',
      categoryType: 'Materials',
      subCategory: match.subCategory,
      matchedPattern: match.matchedPattern,
    };
  }
  if (input?.blendModeType === 'Translucent') {
    return {
      assetType: 'Material',
      categoryType: 'Materials',
      subCategory: 'Glass',
      matchedPattern: null,
    };
  }
  return { assetType: 'Material', categoryType: 'Materials', subCategory: 'Surface', matchedPattern: null };
}

/**
 * Infer which surface an agent should place this asset against.
 *
 * @param {{ categoryType: CategoryType, subCategory: string, assetName: string, sizeMeters?: number[] }} input
 * @returns {string}
 */
export function inferPlacementSurfaceType(input) {
  if (input.categoryType === 'Materials') {
    return 'SurfaceMaterial';
  }
  if (input.categoryType === 'Decals') {
    return 'Wall';
  }
  const subCategory = input.subCategory;
  const name = normalizeNameToken(input.assetName);
  const size = Array.isArray(input.sizeMeters) ? input.sizeMeters : [0, 0, 0];
  if (subCategory === 'BackgroundStructure' || name.includes('background')) {
    return 'Background';
  }
  if (subCategory === 'Ceiling' || subCategory === 'Roof' || subCategory === 'LampSet') {
    return 'Ceiling';
  }
  if (subCategory === 'Wall' || subCategory === 'Window' || subCategory === 'Door' || subCategory === 'Gate') {
    return 'Wall';
  }
  if (subCategory === 'Floor' || subCategory === 'Path' || subCategory === 'Platform') {
    return 'Floor';
  }
  if (input.categoryType === 'Foliage') {
    return 'TerrainSlope';
  }
  // Small hand-held / desk-top clutter is most useful on a table top.
  const maxExtent = Math.max(size[0] ?? 0, size[1] ?? 0, size[2] ?? 0);
  if (maxExtent > 0 && maxExtent <= 0.6) {
    return 'TableTop';
  }
  return 'Floor';
}

/**
 * Infer the scale class from the measured world size.
 *
 * @param {number[]} sizeMeters
 * @param {{ assetType?: string }} [options]
 * @returns {string}
 */
export function inferScaleClassType(sizeMeters, options = {}) {
  if (options.assetType === 'Material') {
    return 'MaterialSwatch';
  }
  const size = Array.isArray(sizeMeters) ? sizeMeters : [];
  const maxExtent = Math.max(
    Math.abs(size[0] ?? 0),
    Math.abs(size[1] ?? 0),
    Math.abs(size[2] ?? 0),
  );
  if (maxExtent >= 25) {
    return 'Landmark';
  }
  if (maxExtent >= 4) {
    return 'Architecture';
  }
  if (maxExtent >= 1.5) {
    return 'LargeProp';
  }
  if (maxExtent >= 0.4) {
    return 'MediumProp';
  }
  return 'SmallClutter';
}

/**
 * Split an asset name into lowercase search tokens (`SM_ConcretePillar33` -> concrete, pillar,
 * sm, 33). The `SM`/`MI`/`M`/`T` DCC prefixes are dropped because they carry no meaning for an
 * agent.
 *
 * @param {string} assetName
 * @returns {string[]}
 */
export function tokenizeAssetName(assetName) {
  const PREPOSITIONS = new Set(['sm', 'mi', 'm', 't', 'bp', 'staticmesh', 'material']);
  return uniqueSorted(
    String(assetName ?? '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Za-z])([0-9])/g, '$1 $2')
      .split(/[^A-Za-z0-9]+/)
      .map((token) => token.toLowerCase())
      .filter((token) => token.length >= 3 && !PREPOSITIONS.has(token)),
  );
}

/**
 * Build the deterministic keyword list stored on an asset passport.
 *
 * @param {{
 *   assetName: string,
 *   categoryType: string,
 *   subCategory: string,
 *   styleTags?: string[],
 *   placementSurfaceType?: string,
 *   extra?: string[],
 * }} input
 * @returns {string[]}
 */
export function buildKeywords(input) {
  return uniqueSorted([
    ...tokenizeAssetName(input.assetName),
    input.subCategory.toLowerCase(),
    input.categoryType.toLowerCase(),
    input.placementSurfaceType ? String(input.placementSurfaceType).toLowerCase() : '',
    ...(input.styleTags ?? []).map((tag) => String(tag).toLowerCase()),
    ...(input.extra ?? []).map((tag) => String(tag).toLowerCase()),
  ]).slice(0, 16);
}

/**
 * Build the human/agent readable one-line description of an asset.
 *
 * @param {{
 *   assetName: string,
 *   categoryType: string,
 *   subCategory: string,
 *   sizeMeters?: number[],
 *   styleTags?: string[],
 *   placementSurfaceType: string,
 * }} input
 * @returns {string}
 */
export function buildDescription(input) {
  const size = Array.isArray(input.sizeMeters) && input.sizeMeters.length === 3
    ? input.sizeMeters.map((value) => roundTo(value, 2).toFixed(2)).join('m x ') + 'm'
    : null;
  const styles = (input.styleTags ?? []).join(' ');
  const parts = [`${input.subCategory} asset "${input.assetName}"`];
  if (size !== null) {
    parts.push(`(${size})`);
  }
  if (styles.length > 0) {
    parts.push(`${styles} style`);
  }
  parts.push(`${input.placementSurfaceType} placement`);
  return `${parts.join(', ')}.`;
}

/** @param {string} categoryType */
export function categoryIdCode(categoryType) {
  return CATEGORY_ID_CODE[categoryType] ?? 'asset';
}

/**
 * The published taxonomy document (`Catalog/taxonomy.json`).
 *
 * @returns {object}
 */
export function buildTaxonomyDocument() {
  const subCategories = {};
  for (const rule of MESH_RULES) {
    if (!subCategories[rule.categoryType]) {
      subCategories[rule.categoryType] = [];
    }
    subCategories[rule.categoryType].push(rule.subCategory);
  }
  for (const rule of MATERIAL_RULES) {
    if (!subCategories.Materials) {
      subCategories.Materials = [];
    }
    subCategories.Materials.push(rule.subCategory);
  }
  const normalizedSubCategories = {};
  for (const key of Object.keys(subCategories).sort()) {
    normalizedSubCategories[key] = uniqueSorted(subCategories[key]);
  }
  return {
    $type: 'FMahoAssetTaxonomy',
    $version: 1,
    assetTypeValues: [...ASSET_TYPE_VALUES],
    categoryTypeValues: [...CATEGORY_TYPE_VALUES],
    placementSurfaceTypeValues: [...PLACEMENT_SURFACE_TYPE_VALUES],
    scaleClassTypeValues: [...SCALE_CLASS_TYPE_VALUES],
    frontAxisTypeValues: [...FRONT_AXIS_TYPE_VALUES],
    licensePoolTypeValues: [...LICENSE_POOL_TYPE_VALUES],
    thumbnailSourceTypeValues: [...THUMBNAIL_SOURCE_TYPE_VALUES],
    shadingModelTypeValues: [...SHADING_MODEL_TYPE_VALUES],
    blendModeTypeValues: [...BLEND_MODE_TYPE_VALUES],
    subCategoryTypeValues: normalizedSubCategories,
    namingRule: 'Every enum and enum-bearing field uses the Type suffix; the alternative suffix is forbidden.',
    folderRule: 'Library/<categoryType>/<assetId> holds one self-contained unit.',
    description:
      'Closed vocabulary for Maho asset library agents: classify, place and filter assets without guessing.',
  };
}