/**
 * Maho Studio - asset library plugin: closed vocabulary and classification.
 *
 * WHAT WAS KEPT AND WHAT WAS CUT
 *   The library this replaces carried its own copy of the material-surface vocabulary, its own
 *   front-axis list and a `Materials` first-class asset category. All three were duplication or
 *   drift:
 *
 *     - the surface / UV / front-axis vocabularies are IMPORTED from `src/core/ir_schemas.mjs`, so
 *       there is exactly one spelling of "PaintedMetal" in the whole repository;
 *     - `Materials` is not an asset category. A material is a per-slot declaration, and the
 *       pipeline already forbids `categoryType === 'Materials'`. Keeping it here would have meant
 *       a library that can produce documents the pipeline must reject;
 *     - `MahoEngineBooth` and `AlbedoSwatch` described how a picture was taken by one specific
 *       engine. Preview is now a browser concern, so the vocabulary shrinks to what the library
 *       can honestly know about itself.
 *
 * WHY CLASSIFICATION IS STILL A HEURISTIC AND STILL KEPT
 *   A name is the only thing an imported mesh reliably carries. Guessing `Props` instead of
 *   `Architecture` costs a suboptimal placement suggestion; it cannot corrupt geometry. So the
 *   table stays, but every answer records the rule that produced it and the caller may override.
 */

import {
  ASSET_CATEGORY_TYPES,
  FRONT_AXIS_TYPES,
  PIVOT_TYPES,
  SEMANTIC_SURFACE_TYPES,
  UV_LAYOUT_TYPES,
} from '../../../src/core/ir_schemas.mjs';

export {
  ASSET_CATEGORY_TYPES,
  FRONT_AXIS_TYPES,
  PIVOT_TYPES,
  SEMANTIC_SURFACE_TYPES,
  UV_LAYOUT_TYPES,
};

/**
 * How a library entry is physically realised. Deliberately narrower than the old `assetType`:
 * `Material` is gone because a material is never a library entry.
 */
export const ASSET_FORM_TYPES = Object.freeze(['Mesh', 'Prefab', 'Assembly']);

/** Where an agent may place the asset. */
export const PLACEMENT_SURFACE_TYPES = Object.freeze([
  'Floor',
  'Wall',
  'Ceiling',
  'TableTop',
  'TerrainSlope',
  'Background',
]);

/** How big the asset reads in a level, which decides how it is dressed around. */
export const SCALE_CLASS_TYPES = Object.freeze([
  'Landmark',
  'Architecture',
  'LargeProp',
  'MediumProp',
  'SmallClutter',
]);

/**
 * What the catalog may claim about an entry's preview.
 *
 * `BrowserRendered` means "the browser can draw this from the shipped GLB, on demand" - it does
 * NOT mean a picture is stored. `Missing` means the entry has no renderable geometry and a viewer
 * must show a placeholder. There is deliberately no value for "a specific engine took a photo".
 */
export const PREVIEW_SOURCE_TYPES = Object.freeze(['BrowserRendered', 'Missing']);

/** How the entry may be used. */
export const LICENSE_POOL_TYPES = Object.freeze(['CommercialSafe', 'InternalOnly', 'LocalBenchmarkOnly']);

/** Category short code used inside a generated asset id. */
export const CATEGORY_ID_CODE = Object.freeze({
  Architecture: 'arch',
  Props: 'prop',
  Foliage: 'foli',
  Lighting: 'light',
  Decals: 'decal',
  Prefabs: 'prefab',
});

/**
 * Mesh-name rules, ordered by PRIORITY: the first rule with a matching pattern wins.
 *
 * Order is the priority document on purpose. A "longest pattern wins" rule looks fairer but
 * misclassifies exactly the cases that matter: `SM_CeilingLamp04` would match the architectural
 * noun "ceiling" (7 characters) over the object noun "lamp" (4), so a light fixture would be filed
 * as a building. Object nouns therefore come first, and the architectural surface nouns come last.
 */
const CATEGORY_RULES = Object.freeze([
  { categoryType: 'Foliage', subCategory: 'Vegetation', patterns: ['tree', 'birch', 'pine', 'oak', 'bush', 'shrub', 'plant', 'fern', 'grass', 'foliage', 'leaves', 'hedge'] },
  { categoryType: 'Lighting', subCategory: 'Fixture', patterns: ['lamp', 'lantern', 'spotlight', 'floodlight', 'streetlight', 'bulb', 'sconce', 'chandelier', 'neon'] },
  { categoryType: 'Decals', subCategory: 'Decal', patterns: ['decal', 'sticker', 'poster', 'banner', 'graffiti', 'signage', 'label', 'marking'] },
  { categoryType: 'Props', subCategory: 'Vehicle', patterns: ['forklift', 'truck', 'train', 'loader', 'drone'] },
  { categoryType: 'Props', subCategory: 'Machine', patterns: ['machine', 'robot', 'motor', 'turbine', 'compressor', 'conveyor'] },
  { categoryType: 'Props', subCategory: 'Container', patterns: ['barrel', 'container', 'crate', 'bottle', 'bucket', 'bin'] },
  { categoryType: 'Props', subCategory: 'Storage', patterns: ['locker', 'shelf', 'cabinet', 'pallet', 'box'] },
  { categoryType: 'Props', subCategory: 'Furniture', patterns: ['chair', 'desk', 'table', 'sofa', 'bench'] },
  { categoryType: 'Props', subCategory: 'Equipment', patterns: ['extinguisher', 'hose', 'electrical', 'valve', 'pump'] },
  {
    categoryType: 'Architecture',
    subCategory: 'Structure',
    patterns: [
      'wall', 'floor', 'roof', 'ceiling', 'pillar', 'column', 'beam', 'truss', 'stair', 'staircase',
      'ladder', 'railing', 'handrail', 'fence', 'window', 'door', 'gate', 'arch', 'pipe', 'duct',
      'platform', 'bridge', 'building', 'warehouse', 'tower', 'foundation', 'partition', 'frame',
    ],
  },
]);

/** Alphanumeric-lowercase form used by every rule match. */
export function normalizeNameToken(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '')
    .toLowerCase();
}

function matchRules(normalized, rules) {
  for (const rule of rules) {
    for (const pattern of rule.patterns) {
      if (normalized.includes(pattern)) {
        return { rule, pattern };
      }
    }
  }
  return null;
}

/**
 * Classify one entry by name.
 *
 * @param {{ assetName: string }} input
 * @returns {{ categoryType: string, subCategory: string, matchedPatternType: string | null }}
 */
export function classifyAsset(input) {
  const normalized = normalizeNameToken(input?.assetName);
  const match = matchRules(normalized, CATEGORY_RULES);
  if (match === null) {
    return { categoryType: 'Props', subCategory: 'General', matchedPatternType: null };
  }
  return {
    categoryType: match.rule.categoryType,
    subCategory: match.rule.subCategory,
    matchedPatternType: match.pattern,
  };
}

/** `assetId` prefix for a category; always starts with a letter so the id stays an identifier. */
export function categoryIdCode(categoryType) {
  return `lib_${CATEGORY_ID_CODE[categoryType] ?? 'prop'}`;
}

/**
 * Infer which surface an agent should place the entry against.
 *
 * @param {{ categoryType: string, subCategory: string, assetName: string, sizeMeters: number[] }} input
 * @returns {string}
 */
export function inferPlacementSurfaceType(input) {
  const subCategory = String(input?.subCategory ?? '');
  const normalized = normalizeNameToken(input?.assetName);
  const sizeMeters = Array.isArray(input?.sizeMeters) ? input.sizeMeters : [0, 0, 0];
  const height = Number(sizeMeters[1] ?? 0);

  if (input?.categoryType === 'Decals') {
    return 'Wall';
  }
  if (input?.categoryType === 'Foliage') {
    return 'TerrainSlope';
  }
  if (normalized.includes('background')) {
    return 'Background';
  }
  if (subCategory === 'Fixture' && /ceiling|pendant/.test(normalized)) {
    return 'Ceiling';
  }
  if (/wall|window|door|gate|signage/.test(normalized)) {
    return 'Wall';
  }
  if (/floor|ground|platform|path/.test(normalized)) {
    return 'Floor';
  }
  // A small object that is not architecture reads as table-top dressing; anything above knee
  // height is treated as standing on the floor rather than balanced on furniture.
  if (height > 0 && height <= 0.45) {
    return 'TableTop';
  }
  return 'Floor';
}

/**
 * Infer how big the entry reads in a level.
 *
 * @param {number[]} sizeMeters
 * @param {{ staticPlaceable?: boolean }} [options]
 * @returns {string}
 */
export function inferScaleClassType(sizeMeters, options = {}) {
  const dims = Array.isArray(sizeMeters) ? sizeMeters.map(Number) : [0, 0, 0];
  const largest = Math.max(...dims.filter(Number.isFinite), 0);
  if (largest <= 0) {
    return 'SmallClutter';
  }
  if (largest > 24) {
    return 'Landmark';
  }
  if (largest > 6) {
    return 'Architecture';
  }
  if (largest > 1.8) {
    return 'LargeProp';
  }
  if (largest > 0.5 || options.staticPlaceable !== false) {
    return largest > 0.5 ? 'MediumProp' : 'SmallClutter';
  }
  return 'SmallClutter';
}

/**
 * Describe one material slot's surface.
 *
 * Authored facts win over the name: a translucent slot is glass-like whatever it is called.
 *
 * @param {{ slotName: string, blendModeType: string, shadingModelType: string, emissiveIntensity: number }} input
 * @returns {{ semanticSurfaceType: string, decidedByType: string }}
 */
export function classifySlotSurface(input) {
  const { slotName, blendModeType, shadingModelType, emissiveIntensity } = input;
  const normalized = normalizeNameToken(slotName);
  const translucent =
    blendModeType === 'Translucent' || blendModeType === 'Additive' || blendModeType === 'PremultipliedAlpha';
  if (translucent) {
    return normalized.includes('water')
      ? { semanticSurfaceType: 'Water', decidedByType: 'BlendModeAndName' }
      : { semanticSurfaceType: 'Glass', decidedByType: 'BlendMode' };
  }
  if (shadingModelType === 'Unlit' && Number.isFinite(emissiveIntensity) && emissiveIntensity > 0) {
    return { semanticSurfaceType: 'Emissive', decidedByType: 'ShadingModel' };
  }
  const surfaceRules = [
    ['Glass', ['glass', 'mirror', 'acrylic']],
    ['Water', ['water', 'liquid']],
    ['Concrete', ['concrete', 'cement', 'plaster']],
    ['Stone', ['stone', 'brick', 'rock', 'marble', 'granite', 'tile']],
    ['BareMetal', ['metal', 'steel', 'iron', 'chrome', 'aluminium', 'aluminum', 'copper', 'brass']],
    ['PaintedMetal', ['painted', 'paint', 'coating', 'enamel']],
    ['Wood', ['wood', 'plank', 'timber', 'plywood']],
    ['Fabric', ['fabric', 'cloth', 'carpet', 'canvas', 'curtain']],
    ['Foliage', ['leaf', 'leaves', 'foliage', 'bark', 'vegetation']],
    ['Terrain', ['terrain', 'landscape', 'ground', 'dirt', 'soil', 'gravel']],
    ['Emissive', ['emissive', 'glow', 'neon', 'light', 'led', 'screen']],
    ['Plastic', ['plastic', 'rubber', 'polymer', 'vinyl']],
    ['Decal', ['decal', 'sticker', 'label', 'sign']],
  ];
  let best = null;
  for (const [surfaceType, patterns] of surfaceRules) {
    for (const pattern of patterns) {
      if (normalized.includes(pattern) && (best === null || pattern.length > best.pattern.length)) {
        best = { surfaceType, pattern };
      }
    }
  }
  if (best !== null) {
    return { semanticSurfaceType: best.surfaceType, decidedByType: 'Name' };
  }
  if (Number.isFinite(emissiveIntensity) && emissiveIntensity > 0) {
    return { semanticSurfaceType: 'Emissive', decidedByType: 'EmissiveIntensity' };
  }
  return { semanticSurfaceType: 'Plastic', decidedByType: 'GenericDielectricFallback' };
}