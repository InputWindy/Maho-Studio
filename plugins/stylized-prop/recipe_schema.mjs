// Closed declarative schema, validation, canonicalization and patch engine
// for Stylized Prop Recipes (`studio.stylized-prop.recipe/1.0`).
//
// Depends only on the public SDK surface (sdk/index.mjs) and Node built-ins.

import { canonicalDigest, isValidId } from '../../sdk/index.mjs';

export const RECIPE_SCHEMA_VERSION = '1.0.0';
export const RECIPE_PROTOCOL = 'studio.stylized-prop.recipe/1.0';

export const GEOMETRY_TYPES = Object.freeze([
  'Lathe',
  'BoxBevel',
  'CylinderBevel',
  'ArchExtrude',
  'SweepTube',
  'TorusBand',
  'FacetedCrystal',
  'PlankArray',
  'FastenerArray',
  'ScrollBracket',
]);

export const PART_ROLE_TYPES = Object.freeze([
  'Primary',
  'Secondary',
  'Tertiary',
  'Accent',
]);

export const SURFACE_TYPES = Object.freeze([
  'PaintedWood',
  'CarvedStone',
  'ForgedMetal',
  'AgedBronze',
  'GlazedCeramic',
  'FrostedGlass',
  'EmissiveCrystal',
  'TannedLeather',
  'WovenFabric',
  'BoneIvory',
]);

export const WEATHERING_TYPES = Object.freeze([
  'None',
  'Moss',
  'Dust',
  'Rust',
  'Soot',
  'Patina',
]);

export const ARCH_STYLE_TYPES = Object.freeze([
  'Round',
  'Pointed',
  'Tudor',
  'FlatChamfer',
]);

export const PLANK_LAYOUT_TYPES = Object.freeze([
  'Linear',
  'Radial',
  'RoofShingle',
]);

export const FASTENER_PATTERN_TYPES = Object.freeze([
  'Circle',
  'RectPerimeter',
  'Line',
]);

export const FASTENER_HEAD_TYPES = Object.freeze([
  'Dome',
  'Hex',
  'Pyramid',
]);

export const RENDER_ENGINE_TYPES = Object.freeze([
  'CYCLES',
  'BLENDER_EEVEE_NEXT',
  'WORKBENCH',
]);

export const PATCH_OP_TYPES = Object.freeze([
  'AddPart',
  'UpdatePart',
  'RemovePart',
  'AddMaterial',
  'UpdateMaterial',
  'UpdateMeta',
]);

const TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'propId',
  'title',
  'styleTag',
  'targetHeightMeters',
  'materials',
  'parts',
  'renderSettings',
]);

const MATERIAL_KEYS = new Set([
  'id',
  'surfaceType',
  'baseColor',
  'secondaryColor',
  'metallic',
  'roughness',
  'roughnessVariation',
  'verticalGradientStrength',
  'reliefScale',
  'reliefStrength',
  'edgeWearColor',
  'edgeWearStrength',
  'aoColor',
  'aoStrength',
  'weatheringType',
  'weatheringColor',
  'weatheringStrength',
  'coatWeight',
  'transmission',
  'emissionColor',
  'emissionStrength',
]);

const PART_KEYS = new Set([
  'id',
  'roleType',
  'geometryType',
  'materialId',
  'location',
  'rotationDeg',
  'scale',
  'params',
  'smoothShading',
  'mirrorX',
  'mirrorY',
  'parentId',
]);

const RENDER_KEYS = new Set([
  'engineType',
  'samples',
  'resolution',
  'keyLightAzimuthDeg',
  'keyLightElevationDeg',
  'keyLightEnergy',
  'backgroundTone',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function pushError(diagnostics, code, path, message) {
  diagnostics.push({ code, severityType: 'Error', path, message });
}

function checkUnknownKeys(obj, allowed, path, diagnostics) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      pushError(diagnostics, 'SchemaUnknownField', `${path}.${key}`, `Unknown field "${key}" in ${path}`);
    }
  }
}

function checkNumber(value, min, max, path, diagnostics) {
  if (!isFiniteNumber(value)) {
    pushError(diagnostics, 'SchemaNumberInvalid', path, `${path} must be a finite number`);
    return false;
  }
  if (value < min || value > max) {
    pushError(diagnostics, 'SchemaNumberRange', path, `${path} (${value}) must be within [${min}, ${max}]`);
    return false;
  }
  return true;
}

function checkInt(value, min, max, path, diagnostics) {
  if (!Number.isInteger(value)) {
    pushError(diagnostics, 'SchemaIntegerInvalid', path, `${path} must be an integer`);
    return false;
  }
  if (value < min || value > max) {
    pushError(diagnostics, 'SchemaIntegerRange', path, `${path} (${value}) must be within [${min}, ${max}]`);
    return false;
  }
  return true;
}

function checkVec3(value, min, max, path, diagnostics) {
  if (!Array.isArray(value) || value.length !== 3) {
    pushError(diagnostics, 'SchemaVec3Invalid', path, `${path} must be a 3-number array`);
    return false;
  }
  let ok = true;
  for (let i = 0; i < 3; i += 1) {
    if (!checkNumber(value[i], min, max, `${path}[${i}]`, diagnostics)) ok = false;
  }
  return ok;
}

function checkColorRgb(value, path, diagnostics) {
  return checkVec3(value, 0, 1, path, diagnostics);
}

function checkEnum(value, allowed, path, diagnostics) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    pushError(diagnostics, 'SchemaEnumInvalid', path, `${path} must be one of: ${allowed.join(', ')}`);
    return false;
  }
  return true;
}

function checkNonEmptyString(value, maxLen, path, diagnostics) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    pushError(diagnostics, 'SchemaStringInvalid', path, `${path} must be a non-empty string`);
    return false;
  }
  if (value.length > maxLen) {
    pushError(diagnostics, 'SchemaStringTooLong', path, `${path} exceeds ${maxLen} characters`);
    return false;
  }
  return true;
}

function validateGeometryParams(geometryType, params, path, diagnostics) {
  if (!isPlainObject(params)) {
    pushError(diagnostics, 'SchemaParamsInvalid', path, `${path} must be an object`);
    return;
  }
  switch (geometryType) {
    case 'Lathe': {
      checkUnknownKeys(
        params,
        new Set(['profile', 'segments', 'fluteCount', 'fluteDepth', 'twistDegrees', 'capTop', 'capBottom', 'bevelWidth']),
        path,
        diagnostics,
      );
      if (!Array.isArray(params.profile) || params.profile.length < 3 || params.profile.length > 48) {
        pushError(diagnostics, 'SchemaLatheProfile', `${path}.profile`, 'Lathe profile must contain 3..48 [radius, z] pairs');
      } else {
        for (let i = 0; i < params.profile.length; i += 1) {
          const pt = params.profile[i];
          if (!Array.isArray(pt) || pt.length !== 2) {
            pushError(diagnostics, 'SchemaLathePoint', `${path}.profile[${i}]`, 'Profile point must be [radius, z]');
            continue;
          }
          checkNumber(pt[0], 0, 10, `${path}.profile[${i}][0]`, diagnostics);
          checkNumber(pt[1], -10, 10, `${path}.profile[${i}][1]`, diagnostics);
        }
      }
      if (params.segments !== undefined) checkInt(params.segments, 6, 64, `${path}.segments`, diagnostics);
      if (params.fluteCount !== undefined) checkInt(params.fluteCount, 0, 32, `${path}.fluteCount`, diagnostics);
      if (params.fluteDepth !== undefined) checkNumber(params.fluteDepth, 0, 0.25, `${path}.fluteDepth`, diagnostics);
      if (params.twistDegrees !== undefined) checkNumber(params.twistDegrees, -360, 360, `${path}.twistDegrees`, diagnostics);
      if (params.bevelWidth !== undefined) checkNumber(params.bevelWidth, 0, 0.1, `${path}.bevelWidth`, diagnostics);
      if (params.capTop !== undefined && typeof params.capTop !== 'boolean') {
        pushError(diagnostics, 'SchemaBoolInvalid', `${path}.capTop`, 'capTop must be boolean');
      }
      if (params.capBottom !== undefined && typeof params.capBottom !== 'boolean') {
        pushError(diagnostics, 'SchemaBoolInvalid', `${path}.capBottom`, 'capBottom must be boolean');
      }
      break;
    }
    case 'BoxBevel': {
      checkUnknownKeys(
        params,
        new Set(['width', 'depth', 'height', 'bevelWidth', 'bevelSegments', 'taperX', 'taperY', 'panelInset', 'panelDepth', 'organicNoise']),
        path,
        diagnostics,
      );
      checkNumber(params.width, 0.005, 10, `${path}.width`, diagnostics);
      checkNumber(params.depth, 0.005, 10, `${path}.depth`, diagnostics);
      checkNumber(params.height, 0.005, 10, `${path}.height`, diagnostics);
      if (params.bevelWidth !== undefined) checkNumber(params.bevelWidth, 0, 0.5, `${path}.bevelWidth`, diagnostics);
      if (params.bevelSegments !== undefined) checkInt(params.bevelSegments, 1, 6, `${path}.bevelSegments`, diagnostics);
      if (params.taperX !== undefined) checkNumber(params.taperX, 0.15, 2.5, `${path}.taperX`, diagnostics);
      if (params.taperY !== undefined) checkNumber(params.taperY, 0.15, 2.5, `${path}.taperY`, diagnostics);
      if (params.panelInset !== undefined) checkNumber(params.panelInset, 0, 0.4, `${path}.panelInset`, diagnostics);
      if (params.panelDepth !== undefined) checkNumber(params.panelDepth, -0.2, 0.2, `${path}.panelDepth`, diagnostics);
      if (params.organicNoise !== undefined) checkNumber(params.organicNoise, 0, 0.08, `${path}.organicNoise`, diagnostics);
      break;
    }
    case 'CylinderBevel': {
      checkUnknownKeys(
        params,
        new Set(['topRadius', 'bottomRadius', 'height', 'sides', 'bevelWidth', 'wallThickness', 'fluteCount', 'fluteDepth']),
        path,
        diagnostics,
      );
      checkNumber(params.topRadius, 0.002, 10, `${path}.topRadius`, diagnostics);
      checkNumber(params.bottomRadius, 0.002, 10, `${path}.bottomRadius`, diagnostics);
      checkNumber(params.height, 0.005, 10, `${path}.height`, diagnostics);
      if (params.sides !== undefined) checkInt(params.sides, 3, 64, `${path}.sides`, diagnostics);
      if (params.bevelWidth !== undefined) checkNumber(params.bevelWidth, 0, 0.25, `${path}.bevelWidth`, diagnostics);
      if (params.wallThickness !== undefined) checkNumber(params.wallThickness, 0, 2, `${path}.wallThickness`, diagnostics);
      if (params.fluteCount !== undefined) checkInt(params.fluteCount, 0, 32, `${path}.fluteCount`, diagnostics);
      if (params.fluteDepth !== undefined) checkNumber(params.fluteDepth, 0, 0.2, `${path}.fluteDepth`, diagnostics);
      break;
    }
    case 'ArchExtrude': {
      checkUnknownKeys(
        params,
        new Set(['span', 'depth', 'wallHeight', 'archHeight', 'archStyleType', 'segments', 'hollowThickness', 'bevelWidth']),
        path,
        diagnostics,
      );
      checkNumber(params.span, 0.02, 10, `${path}.span`, diagnostics);
      checkNumber(params.depth, 0.01, 10, `${path}.depth`, diagnostics);
      checkNumber(params.wallHeight, 0, 10, `${path}.wallHeight`, diagnostics);
      checkNumber(params.archHeight, 0.005, 10, `${path}.archHeight`, diagnostics);
      if (params.archStyleType !== undefined) checkEnum(params.archStyleType, ARCH_STYLE_TYPES, `${path}.archStyleType`, diagnostics);
      if (params.segments !== undefined) checkInt(params.segments, 4, 32, `${path}.segments`, diagnostics);
      if (params.hollowThickness !== undefined) checkNumber(params.hollowThickness, 0, 2, `${path}.hollowThickness`, diagnostics);
      if (params.bevelWidth !== undefined) checkNumber(params.bevelWidth, 0, 0.15, `${path}.bevelWidth`, diagnostics);
      break;
    }
    case 'SweepTube': {
      checkUnknownKeys(
        params,
        new Set(['points', 'radius', 'endRadius', 'sides', 'closed']),
        path,
        diagnostics,
      );
      if (!Array.isArray(params.points) || params.points.length < 2 || params.points.length > 32) {
        pushError(diagnostics, 'SchemaSweepPoints', `${path}.points`, 'SweepTube points must contain 2..32 [x, y, z] coordinates');
      } else {
        for (let i = 0; i < params.points.length; i += 1) {
          checkVec3(params.points[i], -10, 10, `${path}.points[${i}]`, diagnostics);
        }
      }
      checkNumber(params.radius, 0.002, 1, `${path}.radius`, diagnostics);
      if (params.endRadius !== undefined) checkNumber(params.endRadius, 0.001, 1, `${path}.endRadius`, diagnostics);
      if (params.sides !== undefined) checkInt(params.sides, 4, 24, `${path}.sides`, diagnostics);
      if (params.closed !== undefined && typeof params.closed !== 'boolean') {
        pushError(diagnostics, 'SchemaBoolInvalid', `${path}.closed`, 'closed must be boolean');
      }
      break;
    }
    case 'TorusBand': {
      checkUnknownKeys(
        params,
        new Set(['majorRadius', 'minorRadius', 'majorSegments', 'minorSegments', 'aspectZ', 'rivetCount', 'rivetRadius']),
        path,
        diagnostics,
      );
      checkNumber(params.majorRadius, 0.01, 10, `${path}.majorRadius`, diagnostics);
      checkNumber(params.minorRadius, 0.002, 2, `${path}.minorRadius`, diagnostics);
      if (params.majorSegments !== undefined) checkInt(params.majorSegments, 8, 64, `${path}.majorSegments`, diagnostics);
      if (params.minorSegments !== undefined) checkInt(params.minorSegments, 4, 24, `${path}.minorSegments`, diagnostics);
      if (params.aspectZ !== undefined) checkNumber(params.aspectZ, 0.2, 4, `${path}.aspectZ`, diagnostics);
      if (params.rivetCount !== undefined) checkInt(params.rivetCount, 0, 48, `${path}.rivetCount`, diagnostics);
      if (params.rivetRadius !== undefined) checkNumber(params.rivetRadius, 0.002, 0.2, `${path}.rivetRadius`, diagnostics);
      break;
    }
    case 'FacetedCrystal': {
      checkUnknownKeys(
        params,
        new Set(['radius', 'height', 'sides', 'tipRatio', 'asymmetry', 'clusterCount', 'seed']),
        path,
        diagnostics,
      );
      checkNumber(params.radius, 0.005, 5, `${path}.radius`, diagnostics);
      checkNumber(params.height, 0.01, 10, `${path}.height`, diagnostics);
      if (params.sides !== undefined) checkInt(params.sides, 4, 12, `${path}.sides`, diagnostics);
      if (params.tipRatio !== undefined) checkNumber(params.tipRatio, 0.1, 0.7, `${path}.tipRatio`, diagnostics);
      if (params.asymmetry !== undefined) checkNumber(params.asymmetry, 0, 0.35, `${path}.asymmetry`, diagnostics);
      if (params.clusterCount !== undefined) checkInt(params.clusterCount, 1, 7, `${path}.clusterCount`, diagnostics);
      if (params.seed !== undefined) checkInt(params.seed, 0, 999999, `${path}.seed`, diagnostics);
      break;
    }
    case 'PlankArray': {
      checkUnknownKeys(
        params,
        new Set(['count', 'plankWidth', 'plankHeight', 'plankDepth', 'gap', 'layoutType', 'radius', 'bevelWidth', 'jitter', 'seed']),
        path,
        diagnostics,
      );
      checkInt(params.count, 2, 48, `${path}.count`, diagnostics);
      checkNumber(params.plankWidth, 0.005, 5, `${path}.plankWidth`, diagnostics);
      checkNumber(params.plankHeight, 0.005, 5, `${path}.plankHeight`, diagnostics);
      checkNumber(params.plankDepth, 0.003, 2, `${path}.plankDepth`, diagnostics);
      if (params.gap !== undefined) checkNumber(params.gap, 0, 0.2, `${path}.gap`, diagnostics);
      if (params.layoutType !== undefined) checkEnum(params.layoutType, PLANK_LAYOUT_TYPES, `${path}.layoutType`, diagnostics);
      if (params.radius !== undefined) checkNumber(params.radius, 0.02, 5, `${path}.radius`, diagnostics);
      if (params.bevelWidth !== undefined) checkNumber(params.bevelWidth, 0, 0.05, `${path}.bevelWidth`, diagnostics);
      if (params.jitter !== undefined) checkNumber(params.jitter, 0, 0.05, `${path}.jitter`, diagnostics);
      if (params.seed !== undefined) checkInt(params.seed, 0, 999999, `${path}.seed`, diagnostics);
      break;
    }
    case 'FastenerArray': {
      checkUnknownKeys(
        params,
        new Set(['patternType', 'count', 'radius', 'spanX', 'spanY', 'size', 'headType']),
        path,
        diagnostics,
      );
      checkEnum(params.patternType, FASTENER_PATTERN_TYPES, `${path}.patternType`, diagnostics);
      checkInt(params.count, 2, 64, `${path}.count`, diagnostics);
      if (params.radius !== undefined) checkNumber(params.radius, 0.01, 5, `${path}.radius`, diagnostics);
      if (params.spanX !== undefined) checkNumber(params.spanX, 0.01, 10, `${path}.spanX`, diagnostics);
      if (params.spanY !== undefined) checkNumber(params.spanY, 0, 10, `${path}.spanY`, diagnostics);
      checkNumber(params.size, 0.003, 0.25, `${path}.size`, diagnostics);
      if (params.headType !== undefined) checkEnum(params.headType, FASTENER_HEAD_TYPES, `${path}.headType`, diagnostics);
      break;
    }
    case 'ScrollBracket': {
      checkUnknownKeys(
        params,
        new Set(['width', 'height', 'thickness', 'curlFactor', 'segments']),
        path,
        diagnostics,
      );
      checkNumber(params.width, 0.01, 5, `${path}.width`, diagnostics);
      checkNumber(params.height, 0.01, 5, `${path}.height`, diagnostics);
      checkNumber(params.thickness, 0.003, 0.5, `${path}.thickness`, diagnostics);
      if (params.curlFactor !== undefined) checkNumber(params.curlFactor, 0, 1, `${path}.curlFactor`, diagnostics);
      if (params.segments !== undefined) checkInt(params.segments, 6, 32, `${path}.segments`, diagnostics);
      break;
    }
    default:
      break;
  }
}

function normalizeMaterial(mat) {
  const baseColor = mat.baseColor;
  const secondaryColor = mat.secondaryColor ?? [
    Math.max(0, Math.min(1, baseColor[0] * 0.78)),
    Math.max(0, Math.min(1, baseColor[1] * 0.76)),
    Math.max(0, Math.min(1, baseColor[2] * 0.8)),
  ];
  const edgeWearColor = mat.edgeWearColor ?? [
    Math.min(1, baseColor[0] * 1.28 + 0.08),
    Math.min(1, baseColor[1] * 1.25 + 0.07),
    Math.min(1, baseColor[2] * 1.18 + 0.06),
  ];
  const aoColor = mat.aoColor ?? [
    baseColor[0] * 0.25,
    baseColor[1] * 0.22,
    baseColor[2] * 0.28,
  ];
  const weatheringColor = mat.weatheringColor ?? [0.18, 0.24, 0.14];
  const emissionColor = mat.emissionColor ?? [1.0, 0.72, 0.3];

  return {
    id: mat.id,
    surfaceType: mat.surfaceType,
    baseColor,
    secondaryColor,
    metallic: mat.metallic ?? 0,
    roughness: mat.roughness ?? 0.55,
    roughnessVariation: mat.roughnessVariation ?? 0.18,
    verticalGradientStrength: mat.verticalGradientStrength ?? 0.35,
    reliefScale: mat.reliefScale ?? 14,
    reliefStrength: mat.reliefStrength ?? 0.22,
    edgeWearColor,
    edgeWearStrength: mat.edgeWearStrength ?? 0.42,
    aoColor,
    aoStrength: mat.aoStrength ?? 0.55,
    weatheringType: mat.weatheringType ?? 'None',
    weatheringColor,
    weatheringStrength: mat.weatheringStrength ?? 0,
    coatWeight: mat.coatWeight ?? 0,
    transmission: mat.transmission ?? 0,
    emissionColor,
    emissionStrength: mat.emissionStrength ?? 0,
  };
}

function normalizePart(part) {
  return {
    id: part.id,
    roleType: part.roleType ?? 'Secondary',
    geometryType: part.geometryType,
    materialId: part.materialId,
    location: part.location ?? [0, 0, 0],
    rotationDeg: part.rotationDeg ?? [0, 0, 0],
    scale: part.scale ?? [1, 1, 1],
    params: part.params,
    smoothShading: part.smoothShading ?? true,
    mirrorX: part.mirrorX ?? false,
    mirrorY: part.mirrorY ?? false,
    ...(part.parentId !== undefined ? { parentId: part.parentId } : {}),
  };
}

function normalizeRenderSettings(settings = {}) {
  return {
    engineType: settings.engineType ?? 'CYCLES',
    samples: settings.samples ?? 48,
    resolution: settings.resolution ?? 768,
    keyLightAzimuthDeg: settings.keyLightAzimuthDeg ?? 38,
    keyLightElevationDeg: settings.keyLightElevationDeg ?? 46,
    keyLightEnergy: settings.keyLightEnergy ?? 4.2,
    backgroundTone: settings.backgroundTone ?? [0.09, 0.1, 0.13],
  };
}

export function validatePropRecipe(raw) {
  const diagnostics = [];
  if (!isPlainObject(raw)) {
    pushError(diagnostics, 'SchemaRootInvalid', '$', 'PropRecipe must be a plain object');
    return { statusType: 'Rejected', diagnostics };
  }

  checkUnknownKeys(raw, TOP_LEVEL_KEYS, '$', diagnostics);

  if (raw.schemaVersion !== RECIPE_SCHEMA_VERSION) {
    pushError(
      diagnostics,
      'SchemaVersionMismatch',
      '$.schemaVersion',
      `schemaVersion must be "${RECIPE_SCHEMA_VERSION}"`,
    );
  }
  if (typeof raw.propId !== 'string' || !isValidId(raw.propId)) {
    pushError(diagnostics, 'SchemaPropIdInvalid', '$.propId', 'propId must be a valid ASCII Id');
  }
  checkNonEmptyString(raw.title, 120, '$.title', diagnostics);
  checkNonEmptyString(raw.styleTag, 80, '$.styleTag', diagnostics);
  checkNumber(raw.targetHeightMeters, 0.05, 12, '$.targetHeightMeters', diagnostics);

  const materialIds = new Set();
  if (!Array.isArray(raw.materials) || raw.materials.length < 1 || raw.materials.length > 24) {
    pushError(diagnostics, 'SchemaMaterialsInvalid', '$.materials', 'materials must be an array of 1..24 entries');
  } else {
    for (let i = 0; i < raw.materials.length; i += 1) {
      const m = raw.materials[i];
      const p = `$.materials[${i}]`;
      if (!isPlainObject(m)) {
        pushError(diagnostics, 'SchemaMaterialInvalid', p, `${p} must be an object`);
        continue;
      }
      checkUnknownKeys(m, MATERIAL_KEYS, p, diagnostics);
      if (typeof m.id !== 'string' || !isValidId(m.id)) {
        pushError(diagnostics, 'SchemaMaterialIdInvalid', `${p}.id`, `${p}.id must be a valid ASCII Id`);
      } else if (materialIds.has(m.id)) {
        pushError(diagnostics, 'SchemaDuplicateMaterialId', `${p}.id`, `Duplicate material id "${m.id}"`);
      } else {
        materialIds.add(m.id);
      }
      checkEnum(m.surfaceType, SURFACE_TYPES, `${p}.surfaceType`, diagnostics);
      checkColorRgb(m.baseColor, `${p}.baseColor`, diagnostics);
      if (m.secondaryColor !== undefined) checkColorRgb(m.secondaryColor, `${p}.secondaryColor`, diagnostics);
      if (m.metallic !== undefined) checkNumber(m.metallic, 0, 1, `${p}.metallic`, diagnostics);
      if (m.roughness !== undefined) checkNumber(m.roughness, 0.02, 1, `${p}.roughness`, diagnostics);
      if (m.roughnessVariation !== undefined) checkNumber(m.roughnessVariation, 0, 0.6, `${p}.roughnessVariation`, diagnostics);
      if (m.verticalGradientStrength !== undefined) checkNumber(m.verticalGradientStrength, 0, 1, `${p}.verticalGradientStrength`, diagnostics);
      if (m.reliefScale !== undefined) checkNumber(m.reliefScale, 0.5, 120, `${p}.reliefScale`, diagnostics);
      if (m.reliefStrength !== undefined) checkNumber(m.reliefStrength, 0, 1, `${p}.reliefStrength`, diagnostics);
      if (m.edgeWearColor !== undefined) checkColorRgb(m.edgeWearColor, `${p}.edgeWearColor`, diagnostics);
      if (m.edgeWearStrength !== undefined) checkNumber(m.edgeWearStrength, 0, 1, `${p}.edgeWearStrength`, diagnostics);
      if (m.aoColor !== undefined) checkColorRgb(m.aoColor, `${p}.aoColor`, diagnostics);
      if (m.aoStrength !== undefined) checkNumber(m.aoStrength, 0, 1, `${p}.aoStrength`, diagnostics);
      if (m.weatheringType !== undefined) checkEnum(m.weatheringType, WEATHERING_TYPES, `${p}.weatheringType`, diagnostics);
      if (m.weatheringColor !== undefined) checkColorRgb(m.weatheringColor, `${p}.weatheringColor`, diagnostics);
      if (m.weatheringStrength !== undefined) checkNumber(m.weatheringStrength, 0, 1, `${p}.weatheringStrength`, diagnostics);
      if (m.coatWeight !== undefined) checkNumber(m.coatWeight, 0, 1, `${p}.coatWeight`, diagnostics);
      if (m.transmission !== undefined) checkNumber(m.transmission, 0, 1, `${p}.transmission`, diagnostics);
      if (m.emissionColor !== undefined) checkColorRgb(m.emissionColor, `${p}.emissionColor`, diagnostics);
      if (m.emissionStrength !== undefined) checkNumber(m.emissionStrength, 0, 30, `${p}.emissionStrength`, diagnostics);
    }
  }

  const partIds = new Set();
  if (!Array.isArray(raw.parts) || raw.parts.length < 1 || raw.parts.length > 96) {
    pushError(diagnostics, 'SchemaPartsInvalid', '$.parts', 'parts must be an array of 1..96 entries');
  } else {
    for (let i = 0; i < raw.parts.length; i += 1) {
      const part = raw.parts[i];
      const p = `$.parts[${i}]`;
      if (!isPlainObject(part)) {
        pushError(diagnostics, 'SchemaPartInvalid', p, `${p} must be an object`);
        continue;
      }
      checkUnknownKeys(part, PART_KEYS, p, diagnostics);
      if (typeof part.id !== 'string' || !isValidId(part.id)) {
        pushError(diagnostics, 'SchemaPartIdInvalid', `${p}.id`, `${p}.id must be a valid ASCII Id`);
      } else if (partIds.has(part.id)) {
        pushError(diagnostics, 'SchemaDuplicatePartId', `${p}.id`, `Duplicate part id "${part.id}"`);
      } else {
        partIds.add(part.id);
      }
      if (part.roleType !== undefined) checkEnum(part.roleType, PART_ROLE_TYPES, `${p}.roleType`, diagnostics);
      if (checkEnum(part.geometryType, GEOMETRY_TYPES, `${p}.geometryType`, diagnostics)) {
        validateGeometryParams(part.geometryType, part.params, `${p}.params`, diagnostics);
      }
      if (typeof part.materialId !== 'string' || !materialIds.has(part.materialId)) {
        pushError(diagnostics, 'SchemaUnknownMaterialRef', `${p}.materialId`, `Unknown materialId "${part.materialId}"`);
      }
      if (part.location !== undefined) checkVec3(part.location, -20, 20, `${p}.location`, diagnostics);
      if (part.rotationDeg !== undefined) checkVec3(part.rotationDeg, -360, 360, `${p}.rotationDeg`, diagnostics);
      if (part.scale !== undefined) checkVec3(part.scale, 0.05, 20, `${p}.scale`, diagnostics);
      if (part.smoothShading !== undefined && typeof part.smoothShading !== 'boolean') {
        pushError(diagnostics, 'SchemaBoolInvalid', `${p}.smoothShading`, 'smoothShading must be boolean');
      }
      if (part.mirrorX !== undefined && typeof part.mirrorX !== 'boolean') {
        pushError(diagnostics, 'SchemaBoolInvalid', `${p}.mirrorX`, 'mirrorX must be boolean');
      }
      if (part.mirrorY !== undefined && typeof part.mirrorY !== 'boolean') {
        pushError(diagnostics, 'SchemaBoolInvalid', `${p}.mirrorY`, 'mirrorY must be boolean');
      }
    }
    for (let i = 0; i < raw.parts.length; i += 1) {
      const part = raw.parts[i];
      if (isPlainObject(part) && part.parentId !== undefined) {
        if (typeof part.parentId !== 'string' || !partIds.has(part.parentId) || part.parentId === part.id) {
          pushError(diagnostics, 'SchemaInvalidParentRef', `$.parts[${i}].parentId`, `Invalid parentId "${part.parentId}"`);
        }
      }
    }
  }

  if (raw.renderSettings !== undefined) {
    if (!isPlainObject(raw.renderSettings)) {
      pushError(diagnostics, 'SchemaRenderSettingsInvalid', '$.renderSettings', 'renderSettings must be an object');
    } else {
      checkUnknownKeys(raw.renderSettings, RENDER_KEYS, '$.renderSettings', diagnostics);
      if (raw.renderSettings.engineType !== undefined) {
        checkEnum(raw.renderSettings.engineType, RENDER_ENGINE_TYPES, '$.renderSettings.engineType', diagnostics);
      }
      if (raw.renderSettings.samples !== undefined) {
        checkInt(raw.renderSettings.samples, 4, 512, '$.renderSettings.samples', diagnostics);
      }
      if (raw.renderSettings.resolution !== undefined) {
        checkInt(raw.renderSettings.resolution, 256, 2048, '$.renderSettings.resolution', diagnostics);
      }
      if (raw.renderSettings.keyLightAzimuthDeg !== undefined) {
        checkNumber(raw.renderSettings.keyLightAzimuthDeg, -360, 360, '$.renderSettings.keyLightAzimuthDeg', diagnostics);
      }
      if (raw.renderSettings.keyLightElevationDeg !== undefined) {
        checkNumber(raw.renderSettings.keyLightElevationDeg, 5, 89, '$.renderSettings.keyLightElevationDeg', diagnostics);
      }
      if (raw.renderSettings.keyLightEnergy !== undefined) {
        checkNumber(raw.renderSettings.keyLightEnergy, 0.1, 50, '$.renderSettings.keyLightEnergy', diagnostics);
      }
      if (raw.renderSettings.backgroundTone !== undefined) {
        checkColorRgb(raw.renderSettings.backgroundTone, '$.renderSettings.backgroundTone', diagnostics);
      }
    }
  }

  if (diagnostics.length > 0) {
    return { statusType: 'Rejected', diagnostics };
  }

  const normalized = {
    schemaVersion: RECIPE_SCHEMA_VERSION,
    propId: raw.propId,
    title: raw.title.trim(),
    styleTag: raw.styleTag.trim(),
    targetHeightMeters: raw.targetHeightMeters,
    materials: raw.materials.map(normalizeMaterial),
    parts: raw.parts.map(normalizePart),
    renderSettings: normalizeRenderSettings(raw.renderSettings),
  };

  return {
    statusType: 'Accepted',
    recipe: normalized,
    digest: canonicalDigest(normalized),
    diagnostics: [],
  };
}

export function applyRecipePatch(baseRecipe, patch, protectedPartIds = []) {
  const diagnostics = [];
  const baseCheck = validatePropRecipe(baseRecipe);
  if (baseCheck.statusType !== 'Accepted') {
    return { statusType: 'Rejected', diagnostics: baseCheck.diagnostics };
  }
  if (!isPlainObject(patch) || !Array.isArray(patch.operations)) {
    pushError(diagnostics, 'PatchInvalid', '$', 'Patch must be an object with an operations array');
    return { statusType: 'Rejected', diagnostics };
  }
  const protectedSet = new Set(protectedPartIds);
  const next = structuredClone(baseCheck.recipe);

  for (let i = 0; i < patch.operations.length; i += 1) {
    const op = patch.operations[i];
    const p = `$.operations[${i}]`;
    if (!isPlainObject(op) || !PATCH_OP_TYPES.includes(op.opType)) {
      pushError(diagnostics, 'PatchOpInvalid', p, `Invalid opType at ${p}`);
      continue;
    }
    if (op.opType === 'AddMaterial') {
      if (!isPlainObject(op.material)) {
        pushError(diagnostics, 'PatchMaterialMissing', p, 'AddMaterial requires material object');
        continue;
      }
      if (next.materials.some((item) => item.id === op.material.id)) {
        pushError(diagnostics, 'PatchDuplicateMaterial', p, `Material "${op.material.id}" already exists`);
        continue;
      }
      next.materials.push(op.material);
    } else if (op.opType === 'UpdateMaterial') {
      const idx = next.materials.findIndex((item) => item.id === op.materialId);
      if (idx < 0 || !isPlainObject(op.changes)) {
        pushError(diagnostics, 'PatchTargetMissing', p, `Material "${op.materialId}" not found or changes invalid`);
        continue;
      }
      next.materials[idx] = { ...next.materials[idx], ...op.changes, id: op.materialId };
    } else if (op.opType === 'AddPart') {
      if (!isPlainObject(op.part)) {
        pushError(diagnostics, 'PatchPartMissing', p, 'AddPart requires part object');
        continue;
      }
      if (next.parts.some((item) => item.id === op.part.id)) {
        pushError(diagnostics, 'PatchDuplicatePart', p, `Part "${op.part.id}" already exists`);
        continue;
      }
      next.parts.push(op.part);
    } else if (op.opType === 'UpdatePart') {
      if (protectedSet.has(op.partId)) {
        pushError(diagnostics, 'ProtectedPartViolation', p, `Part "${op.partId}" is protected and cannot be modified`);
        continue;
      }
      const idx = next.parts.findIndex((item) => item.id === op.partId);
      if (idx < 0 || !isPlainObject(op.changes)) {
        pushError(diagnostics, 'PatchTargetMissing', p, `Part "${op.partId}" not found or changes invalid`);
        continue;
      }
      const mergedParams = isPlainObject(op.changes.params)
        ? { ...next.parts[idx].params, ...op.changes.params }
        : next.parts[idx].params;
      next.parts[idx] = { ...next.parts[idx], ...op.changes, id: op.partId, params: mergedParams };
    } else if (op.opType === 'RemovePart') {
      if (protectedSet.has(op.partId)) {
        pushError(diagnostics, 'ProtectedPartViolation', p, `Part "${op.partId}" is protected and cannot be removed`);
        continue;
      }
      const idx = next.parts.findIndex((item) => item.id === op.partId);
      if (idx < 0) {
        pushError(diagnostics, 'PatchTargetMissing', p, `Part "${op.partId}" not found`);
        continue;
      }
      next.parts.splice(idx, 1);
    } else if (op.opType === 'UpdateMeta') {
      if (!isPlainObject(op.changes)) {
        pushError(diagnostics, 'PatchMetaInvalid', p, 'UpdateMeta requires changes object');
        continue;
      }
      for (const field of ['title', 'styleTag', 'targetHeightMeters']) {
        if (op.changes[field] !== undefined) next[field] = op.changes[field];
      }
    }
  }

  if (diagnostics.length > 0) {
    return { statusType: 'Rejected', diagnostics };
  }

  const recheck = validatePropRecipe(next);
  if (recheck.statusType !== 'Accepted') {
    return { statusType: 'Rejected', diagnostics: recheck.diagnostics };
  }

  return {
    statusType: 'Accepted',
    recipe: recheck.recipe,
    digest: recheck.digest,
    diagnostics: [],
  };
}
