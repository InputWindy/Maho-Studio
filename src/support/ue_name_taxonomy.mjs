/**
 * Maho Studio - bridge export name heuristics (shared by every export reader).
 *
 * WHY A SEPARATE MODULE
 *   Classification from a bare name is a heuristic, and heuristics rot silently when they are
 *   buried inside a reader. Keeping them in one table makes the guess auditable, overridable and
 *   cheap to retune, and it keeps the reader about structure rather than about vocabulary.
 *
 * WHY A HEURISTIC IS ACCEPTABLE HERE
 *   `categoryType` and `semanticSurfaceType` in the frozen package are *declarations with a safe
 *   default*, not physical facts. Getting one wrong costs a wrong placement suggestion; it cannot
 *   corrupt geometry or textures. Every result is therefore recorded in the diagnostics with the
 *   rule that produced it, and the caller may override both wholesale.
 */

/** Category short codes used inside a generated asset id. */
const CATEGORY_ID_CODE = Object.freeze({
  Architecture: 'arch',
  Props: 'prop',
  Foliage: 'foli',
  Lighting: 'light',
  Decals: 'decal',
  Prefabs: 'prefab',
});

/**
 * Mesh-name rules, most specific first. A rule matches when one of its patterns is a substring of
 * the alphanumeric-lowercased name; the longest matching pattern wins so `SM_FloorLamp` stays a
 * lamp while `SM_ConcreteFloor` is a floor.
 */
const MESH_RULES = Object.freeze([
  { categoryType: 'Foliage', patterns: ['tree', 'birch', 'pine', 'oak', 'bush', 'shrub', 'plant', 'fern', 'grass', 'foliage', 'leaves'] },
  { categoryType: 'Lighting', patterns: ['lamp', 'lantern', 'spotlight', 'floodlight', 'streetlight', 'bulb', 'sconce', 'chandelier'] },
  { categoryType: 'Decals', patterns: ['decal', 'sticker', 'poster', 'banner', 'graffiti', 'signage'] },
  {
    categoryType: 'Architecture',
    patterns: [
      'wall', 'floor', 'roof', 'ceiling', 'pillar', 'column', 'beam', 'truss', 'stair', 'staircase',
      'ladder', 'railing', 'handrail', 'fence', 'window', 'door', 'gate', 'arch', 'pipe', 'duct',
      'platform', 'bridge', 'building', 'warehouse', 'tower', 'foundation', 'partition', 'frame',
    ],
  },
]);

/**
 * Surface rules for a material name. `blendModeType` and `emissiveIntensity` are consulted before
 * the name because they are authored facts, not guesses.
 */
const SURFACE_RULES = Object.freeze([
  { semanticSurfaceType: 'Glass', patterns: ['glass', 'transparent', 'mirror', 'acrylic'] },
  { semanticSurfaceType: 'Water', patterns: ['water', 'liquid', 'fluid'] },
  { semanticSurfaceType: 'Concrete', patterns: ['concrete', 'cement', 'plaster'] },
  { semanticSurfaceType: 'Stone', patterns: ['stone', 'brick', 'rock', 'marble', 'granite', 'tile'] },
  { semanticSurfaceType: 'BareMetal', patterns: ['metal', 'steel', 'iron', 'chrome', 'aluminium', 'aluminum', 'copper', 'brass'] },
  { semanticSurfaceType: 'PaintedMetal', patterns: ['painted', 'paint', 'coating', 'lacquer', 'enamel'] },
  { semanticSurfaceType: 'Wood', patterns: ['wood', 'plank', 'timber', 'oak', 'plywood'] },
  { semanticSurfaceType: 'Fabric', patterns: ['fabric', 'cloth', 'carpet', 'canvas', 'curtain', 'tarpaulin'] },
  { semanticSurfaceType: 'Foliage', patterns: ['leaf', 'leaves', 'foliage', 'plant', 'grass', 'bark', 'vegetation'] },
  { semanticSurfaceType: 'Terrain', patterns: ['terrain', 'landscape', 'ground', 'dirt', 'soil', 'gravel'] },
  { semanticSurfaceType: 'Emissive', patterns: ['emissive', 'glow', 'neon', 'light', 'led', 'screen'] },
  { semanticSurfaceType: 'Plastic', patterns: ['plastic', 'rubber', 'polymer', 'vinyl'] },
  { semanticSurfaceType: 'Decal', patterns: ['decal', 'sticker', 'label', 'sign'] },
]);

/** Alphanumeric-lowercase form used by every rule match. */
export function normalizeNameToken(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '')
    .toLowerCase();
}

/** Longest-pattern match; ties keep the earlier rule so the table itself is the priority document. */
function matchRules(normalized, rules) {
  let best = null;
  for (const rule of rules) {
    for (const pattern of rule.patterns) {
      if (!normalized.includes(pattern)) {
        continue;
      }
      if (best === null || pattern.length > best.pattern.length) {
        best = { rule, pattern };
      }
    }
  }
  return best;
}

/**
 * Classify one mesh by name.
 *
 * @param {{ assetName: string }} input
 * @returns {{ categoryType: string, matchedPatternType: string | null }}
 */
export function classifyMeshCategory(input) {
  const normalized = normalizeNameToken(input?.assetName);
  const match = matchRules(normalized, MESH_RULES);
  if (match === null) {
    return { categoryType: 'Props', matchedPatternType: null };
  }
  return { categoryType: match.rule.categoryType, matchedPatternType: match.pattern };
}

/** `assetId` prefix for a category. Always starts with a letter so the id stays an identifier. */
export function categoryIdCode(categoryType) {
  return `ui_${CATEGORY_ID_CODE[categoryType] ?? 'prop'}`;
}

/**
 * Decide the declared surface of one material slot.
 *
 * Authored facts win over the name: a translucent material is glass-like regardless of what the
 * artist called it, and a non-zero emissive intensity is emissive. Only then does the name table
 * answer, and only then does the generic dielectric fallback apply.
 *
 * @param {{ slotName: string, blendModeType: string, shadingModelType: string, emissiveIntensity: number }} input
 * @returns {{ semanticSurfaceType: string, decidedByType: string }}
 */
export function classifyMaterialSurface(input) {
  const { slotName, blendModeType, shadingModelType, emissiveIntensity } = input;
  const normalized = normalizeNameToken(slotName);
  const translucent =
    blendModeType === 'Translucent' || blendModeType === 'Additive' || blendModeType === 'PremultipliedAlpha';
  if (translucent) {
    const match = matchRules(normalized, SURFACE_RULES);
    if (match !== null && match.rule.semanticSurfaceType === 'Water') {
      return { semanticSurfaceType: 'Water', decidedByType: 'BlendMode' };
    }
    return { semanticSurfaceType: 'Glass', decidedByType: 'BlendMode' };
  }
  if (shadingModelType === 'Unlit' && Number.isFinite(emissiveIntensity) && emissiveIntensity > 0) {
    return { semanticSurfaceType: 'Emissive', decidedByType: 'ShadingModel' };
  }
  if (Number.isFinite(emissiveIntensity) && emissiveIntensity > 0) {
    const match = matchRules(normalized, SURFACE_RULES);
    if (match !== null && match.rule.semanticSurfaceType === 'Emissive') {
      return { semanticSurfaceType: 'Emissive', decidedByType: 'NameAndEmissive' };
    }
  }
  const match = matchRules(normalized, SURFACE_RULES);
  if (match !== null) {
    return { semanticSurfaceType: match.rule.semanticSurfaceType, decidedByType: 'Name' };
  }
  return { semanticSurfaceType: 'Plastic', decidedByType: 'GenericDielectricFallback' };
}

/**
 * Decide how the slot's UV layout is described.
 *
 * This is deliberately conservative. A slot that carries authored textures is declared
 * `UniqueBaked`, which later resolves to the `LockDetail` constraint: the pipeline must preserve
 * what the artist authored rather than restyle it. Only a texture-less slot is declared `Tileable`,
 * where nothing is lost by synthesising the surface. Guessing "Tileable" on textured slots would
 * silently license a restyle the source never agreed to.
 *
 * @param {{ hasAnyTexture: boolean }} input
 * @returns {{ uvLayoutType: string, decidedByType: string }}
 */
export function decideUvLayout(input) {
  return input.hasAnyTexture
    ? { uvLayoutType: 'UniqueBaked', decidedByType: 'AuthoredTexturesPresent' }
    : { uvLayoutType: 'Tileable', decidedByType: 'NoAuthoredTextures' };
}