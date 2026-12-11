/**
 * Maho Studio - frozen PGP IR contracts and strict validators (Schema v1).
 *
 * Four first-class IR contracts are frozen here:
 *   - AssetIR               (maho.pgp.asset_ir/v1)
 *   - BlockoutGuideline     (maho.pgp.blockout_guideline/v1)
 *   - SceneHierarchyIR      (maho.pgp.scene_hierarchy_ir/v1)
 *   - Grounded3CSpec        (maho.pgp.grounded_3c_spec/v1)
 *
 * Supporting envelopes used by the operator graph are frozen here as well:
 *   - AssetSourcePackage    (input of Op.0)
 *   - AssetLibrary          (output of Op.0)
 *   - GameplayCalibration   (output of Op.3A)
 *   - PipelineRunReport     (output of the top-level orchestrator)
 *   - VCycleResult          (output of the generic V-Cycle runner)
 *
 * Every validator is strict: unknown keys are rejected, enumerations are closed,
 * numbers must be finite, string paths must be repository-relative POSIX paths,
 * and stage-specific invariants are enforced (no premature 3C lock-in, no
 * `Materials` asset category, geometry-only sculpted scenes, complete material
 * declaration coverage, cache-consistent DCC compilation, and a Grounded3CSpec
 * permanently anchored to the sculpted scene content hash).
 */

import {
  PgpSchemaError,
  compareText,
  containsMachinePath,
  isPlainObject,
  toSafeRelativePosixPath,
  uniqueSorted,
} from './canonical.mjs';

/* ------------------------------------------------------------------------- */
/* Frozen schema identifiers                                                  */
/* ------------------------------------------------------------------------- */

export const ASSET_IR_SCHEMA = 'maho.pgp.asset_ir/v1';
export const ASSET_LIBRARY_SCHEMA = 'maho.pgp.asset_library/v1';
export const ASSET_SOURCE_PACKAGE_SCHEMA = 'maho.pgp.asset_source_package/v1';
export const BLOCKOUT_GUIDELINE_SCHEMA = 'maho.pgp.blockout_guideline/v1';
export const SCENE_HIERARCHY_IR_SCHEMA = 'maho.pgp.scene_hierarchy_ir/v1';
export const GROUNDED_3C_SPEC_SCHEMA = 'maho.pgp.grounded_3c_spec/v1';
export const GAMEPLAY_CALIBRATION_SCHEMA = 'maho.pgp.gameplay_calibration/v1';
export const PIPELINE_RUN_REPORT_SCHEMA = 'maho.pgp.pipeline_run_report/v1';
export const VCYCLE_RESULT_SCHEMA = 'maho.pgp.vcycle_result/v1';
export const SKILLS_INDEX_SCHEMA = 'maho.pgp.skills_index/v1';

export const PGP_SCHEMA_VERSION = 1;

/* ------------------------------------------------------------------------- */
/* Frozen enumerations                                                        */
/* ------------------------------------------------------------------------- */

export const ASSET_CATEGORY_TYPES = Object.freeze([
  'Architecture',
  'Props',
  'Foliage',
  'Lighting',
  'Decals',
  'Prefabs',
]);

export const ASSET_SOURCE_TYPES = Object.freeze([
  'UeImported',
  'ExternalDccImported',
  'ProceduralGenerated',
  'DccRemixed',
]);

export const VERTEX_STREAM_TYPES = Object.freeze([
  'Position',
  'Normal',
  'Tangent',
  'TexCoord0',
  'TexCoord1',
  'Color0SemanticMasks',
  'SmoothOutlineNormal',
]);

export const SEMANTIC_SURFACE_TYPES = Object.freeze([
  'Concrete',
  'PaintedMetal',
  'BareMetal',
  'Wood',
  'Stone',
  'Glass',
  'Fabric',
  'Foliage',
  'Terrain',
  'Water',
  'Emissive',
  'Plastic',
  'Decal',
]);

export const UV_LAYOUT_TYPES = Object.freeze(['Tileable', 'UniqueBaked', 'TrimSheet', 'Triplanar']);

/**
 * Where a texture plan entry's value ends up.
 *
 * `File` - the bake writes a texture the project caches and the renderer samples.
 * `InsideBake` - the channel is consumed while composing another one (a height field feeding the
 * normal map, a curvature or AO mask arriving as vertex data), so there is no file to name.
 */
/**
 * Ceiling on any collection whose length follows a level's contents (assets in a package, entities and
 * declarations in a region).
 *
 * This used to be 512. A real conversion project carries 522 meshes, so the first honest import
 * tripped a ceiling that was never a design constraint - it was a number picked when the schema was
 * written against a four-asset sample. The bound still exists so a runaway producer cannot emit an
 * unbounded document, but it is sized for a level rather than for a demo.
 */
export const MAX_LEVEL_COLLECTION_ENTRIES = 8192;

export const ARTIFACT_OUTPUT_TYPES = Object.freeze(['File', 'InsideBake']);

/** Which published file role each texture input type produces. */
export const TEXTURE_ROLE_BY_INPUT_TYPE = Object.freeze({
  Albedo: 'albedo',
  Normal: 'normal',
  Orm: 'orm',
  Emissive: 'emissive',
  StylizedRamp: 'ramp',
});

export const TEXTURE_INPUT_TYPES = Object.freeze([
  'Albedo',
  'Normal',
  'Orm',
  'Emissive',
  'StylizedRamp',
  'Height',
  'CurvatureMask',
  'AoMask',
]);

export const TEXTURE_SLOT_TYPES = Object.freeze([
  'albedo',
  'normal',
  'orm',
  'emissive',
  'height',
  'curvature',
  'ao',
]);

export const CONSTRAINT_STRENGTH_TYPES = Object.freeze([
  'LockDetail',
  'GuideStructure',
  'IgnoreReference',
]);

export const SCENE_STAGE_TYPES = Object.freeze([
  'BlockoutGuideline',
  'BlockoutScene',
  'SculptedGeometryScene',
  'Calibrated3CScene',
  'DeclaredMaterialScene',
  'CompiledLookDevScene',
]);

export const REGION_ROLE_TYPES = Object.freeze(['World', 'Biome', 'SubZone', 'MicroArea']);

export const FOOTPRINT_SHAPE_TYPES = Object.freeze(['Polygon2D', 'Circle2D', 'Box2D']);

export const FUSION_DOMAIN_TYPES = Object.freeze(['GeometrySeam', 'MaterialSeam']);

export const BIOME_TYPES = Object.freeze([
  'Mountain',
  'Lake',
  'Forest',
  'Desert',
  'Ruin',
  'Industrial',
  'Coastal',
  'Custom',
]);

export const STYLE_TYPES = Object.freeze(['Realistic', 'SemiStylized', 'Stylized', 'Painterly']);

export const DIRECTION_TYPES = Object.freeze([
  'North',
  'South',
  'East',
  'West',
  'NorthEast',
  'NorthWest',
  'SouthEast',
  'SouthWest',
]);

export const TRAVERSAL_INTENT_TYPES = Object.freeze([
  'LinearTraverse',
  'AscendingPath',
  'DescendingPath',
  'LoopCircuit',
  'DeadEndArena',
  'VerticalAscent',
]);

export const WORK_STATUS_TYPES = Object.freeze(['Pending', 'InProgress', 'Completed', 'Failed']);

export const FRONT_AXIS_TYPES = Object.freeze(['PosX', 'NegX', 'PosZ', 'NegZ']);

export const PIVOT_TYPES = Object.freeze(['BottomCenter', 'Center', 'Custom']);

export const SKY_MODEL_TYPES = Object.freeze(['PhysicalSky', 'StylizedGradient', 'SolidColor']);

export const SOURCE_USAGE_TYPES = Object.freeze(['FullTransfer', 'StructureOnly', 'Ignored']);

export const COVER_USAGE_TYPES = Object.freeze([
  'LowCover',
  'HighCover',
  'Vault',
  'Climb',
  'SightlineBreak',
]);

export const CHECKPOINT_PURPOSE_TYPES = Object.freeze([
  'Entry',
  'Traversal',
  'Landmark',
  'Exit',
  'SafeZone',
]);

export const MOVE_MODE_TYPES = Object.freeze(['Walk', 'Run', 'Sprint', 'Jump', 'Climb', 'Vault', 'Swim']);

export const DEFAULT_MAX_MASTER_MATERIAL_ARCHETYPES = 16;
export const MAX_SCENE_DEPTH = 8;

const VERTEX_STREAM_ORDER = new Map(VERTEX_STREAM_TYPES.map((entry, index) => [entry, index]));
const TEXTURE_INPUT_ORDER = new Map(TEXTURE_INPUT_TYPES.map((entry, index) => [entry, index]));

/**
 * Sort an enumeration-backed list into the frozen schema order and de-duplicate
 * it. Keeps every generated IR byte-identical between runs.
 */
export function sortByCanonicalOrder(values, orderTable) {
  return [...new Set(values)].sort((left, right) => {
    const leftIndex = orderTable.has(left) ? orderTable.get(left) : Number.MAX_SAFE_INTEGER;
    const rightIndex = orderTable.has(right) ? orderTable.get(right) : Number.MAX_SAFE_INTEGER;
    if (leftIndex !== rightIndex) {
      return leftIndex - rightIndex;
    }
    return compareText(left, right);
  });
}

export function sortVertexStreamTypes(values) {
  return sortByCanonicalOrder(values, VERTEX_STREAM_ORDER);
}

export function sortTextureInputTypes(values) {
  return sortByCanonicalOrder(values, TEXTURE_INPUT_ORDER);
}

/* ------------------------------------------------------------------------- */
/* Identifier / path conventions                                              */
/* ------------------------------------------------------------------------- */

const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9_]*$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

/* ------------------------------------------------------------------------- */
/* Strict checking context                                                    */
/* ------------------------------------------------------------------------- */

class SchemaCheck {
  constructor(schemaType) {
    this.schemaType = schemaType;
    this.errors = [];
  }

  get ok() {
    return this.errors.length === 0;
  }

  fail(path, message, code = 'SCHEMA_VIOLATION') {
    this.errors.push({ path, message, code });
  }

  result() {
    return {
      ok: this.ok,
      schemaType: this.schemaType,
      errorCount: this.errors.length,
      errors: this.errors,
    };
  }

  describe(value) {
    if (value === null) {
      return 'null';
    }
    if (Array.isArray(value)) {
      return 'array';
    }
    return typeof value;
  }

  objectExact(path, value, allowedKeys) {
    if (!isPlainObject(value)) {
      this.fail(path, `expected object, received ${this.describe(value)}`, 'TYPE_OBJECT');
      return false;
    }
    const allowed = new Set(allowedKeys);
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) {
        this.fail(
          `${path}.${key}`,
          'unknown key rejected by the frozen schema (classification fields must use a Type suffix)',
          'UNKNOWN_KEY',
        );
      }
    }
    for (const key of allowedKeys) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        this.fail(`${path}.${key}`, 'missing required key', 'MISSING_KEY');
      }
    }
    return true;
  }

  literal(path, value, expected) {
    if (value !== expected) {
      this.fail(path, `expected ${JSON.stringify(expected)}, received ${JSON.stringify(value)}`, 'LITERAL_MISMATCH');
      return false;
    }
    return true;
  }

  expectSchemaType(path, value, expected) {
    if (!this.literal(path, value, expected)) {
      return false;
    }
    return true;
  }

  schemaVersion(path, value) {
    if (value !== PGP_SCHEMA_VERSION) {
      this.fail(path, `schemaVersion must be ${PGP_SCHEMA_VERSION}`, 'SCHEMA_VERSION_MISMATCH');
      return false;
    }
    return true;
  }

  enumValue(path, value, allowed, label = 'value') {
    if (typeof value !== 'string') {
      this.fail(path, `${label} must be a string, received ${this.describe(value)}`, 'TYPE_STRING');
      return false;
    }
    if (!allowed.includes(value)) {
      this.fail(
        path,
        `${label} "${value}" is not in the frozen enumeration [${allowed.join(', ')}]`,
        'ENUM_OUT_OF_RANGE',
      );
      return false;
    }
    return true;
  }

  stringValue(path, value, options = {}) {
    const {
      minLength = 0,
      maxLength = 4096,
      pattern = null,
      patternHint = null,
      allowEmpty = false,
    } = options;
    if (typeof value !== 'string') {
      this.fail(path, `expected string, received ${this.describe(value)}`, 'TYPE_STRING');
      return false;
    }
    if (!allowEmpty && value.length === 0) {
      this.fail(path, 'string must not be empty', 'EMPTY_STRING');
      return false;
    }
    if (value.length < minLength) {
      this.fail(path, `string must have at least ${minLength} characters`, 'STRING_TOO_SHORT');
      return false;
    }
    if (value.length > maxLength) {
      this.fail(path, `string must have at most ${maxLength} characters`, 'STRING_TOO_LONG');
      return false;
    }
    if (containsMachinePath(value)) {
      this.fail(path, 'string must not contain a machine-specific absolute path', 'MACHINE_PATH_DETECTED');
      return false;
    }
    if (pattern && !pattern.test(value)) {
      this.fail(path, patternHint ?? `string does not match ${pattern}`, 'PATTERN_MISMATCH');
      return false;
    }
    return true;
  }

  identifier(path, value) {
    return this.stringValue(path, value, {
      minLength: 1,
      maxLength: 160,
      pattern: IDENTIFIER_PATTERN,
      patternHint: 'identifier must match ^[a-z0-9][a-z0-9_]*$',
    });
  }

  numberValue(path, value, options = {}) {
    const {
      min = -1e9,
      max = 1e9,
      integer = false,
      exclusiveMin = false,
      exclusiveMax = false,
    } = options;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      this.fail(path, `expected finite number, received ${this.describe(value)}`, 'TYPE_NUMBER');
      return false;
    }
    if (integer && !Number.isInteger(value)) {
      this.fail(path, 'expected integer number', 'TYPE_INTEGER');
      return false;
    }
    if (exclusiveMin ? value <= min : value < min) {
      this.fail(path, `number must be ${exclusiveMin ? '>' : '>='} ${min}`, 'NUMBER_OUT_OF_RANGE');
      return false;
    }
    if (exclusiveMax ? value >= max : value > max) {
      this.fail(path, `number must be ${exclusiveMax ? '<' : '<='} ${max}`, 'NUMBER_OUT_OF_RANGE');
      return false;
    }
    return true;
  }

  booleanValue(path, value) {
    if (typeof value !== 'boolean') {
      this.fail(path, `expected boolean, received ${this.describe(value)}`, 'TYPE_BOOLEAN');
      return false;
    }
    return true;
  }

  arrayValue(path, value, options = {}) {
    const { minLength = 0, maxLength = 4096 } = options;
    if (!Array.isArray(value)) {
      this.fail(path, `expected array, received ${this.describe(value)}`, 'TYPE_ARRAY');
      return false;
    }
    if (value.length < minLength) {
      this.fail(path, `array must contain at least ${minLength} entries`, 'ARRAY_TOO_SHORT');
      return false;
    }
    if (value.length > maxLength) {
      this.fail(path, `array must contain at most ${maxLength} entries`, 'ARRAY_TOO_LONG');
      return false;
    }
    return true;
  }

  vector(path, value, length) {
    if (!this.arrayValue(path, value, { minLength: length, maxLength: length })) {
      return false;
    }
    let valid = true;
    for (let index = 0; index < value.length; index += 1) {
      if (!this.numberValue(`${path}[${index}]`, value[index], { min: -1e7, max: 1e7 })) {
        valid = false;
      }
    }
    return valid;
  }

  positiveVector(path, value, length) {
    if (!this.arrayValue(path, value, { minLength: length, maxLength: length })) {
      return false;
    }
    let valid = true;
    for (let index = 0; index < value.length; index += 1) {
      if (!this.numberValue(`${path}[${index}]`, value[index], { min: 0, max: 1e7, exclusiveMin: true })) {
        valid = false;
      }
    }
    return valid;
  }

  relativePath(path, value) {
    if (!this.stringValue(path, value, { minLength: 1, maxLength: 512 })) {
      return false;
    }
    try {
      const normalised = toSafeRelativePosixPath(value);
      if (normalised !== value) {
        this.fail(path, 'path must already be a normalised repository-relative POSIX path', 'PATH_NOT_NORMALISED');
        return false;
      }
      return true;
    } catch (error) {
      this.fail(path, error.message, error.code ?? 'INVALID_RELATIVE_PATH');
      return false;
    }
  }

  hashValue(path, value, { nullable = false } = {}) {
    if (value === null) {
      if (!nullable) {
        this.fail(path, 'hash must be a lowercase SHA-256 hex digest', 'HASH_REQUIRED');
        return false;
      }
      return true;
    }
    if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
      this.fail(path, 'hash must be a 64-character lowercase SHA-256 hex digest', 'HASH_FORMAT');
      return false;
    }
    if (value === '0'.repeat(64)) {
      this.fail(path, 'hash must not be a zero placeholder', 'HASH_PLACEHOLDER');
      return false;
    }
    return true;
  }

  /** Free-form JSON payload: plain objects/arrays, finite numbers, no cycles. */
  jsonValue(path, value, depth = 0, ancestors = new Set()) {
    if (depth > 10) {
      this.fail(path, 'payload nesting exceeds 10 levels', 'PAYLOAD_TOO_DEEP');
      return false;
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      if (typeof value === 'string' && containsMachinePath(value)) {
        this.fail(path, 'payload string must not contain a machine-specific absolute path', 'MACHINE_PATH_DETECTED');
        return false;
      }
      return true;
    }
    if (typeof value === 'number') {
      return this.numberValue(path, value);
    }
    if (Array.isArray(value)) {
      if (ancestors.has(value)) {
        this.fail(path, 'payload must not be cyclic', 'CYCLIC_VALUE');
        return false;
      }
      ancestors.add(value);
      let valid = true;
      for (let index = 0; index < value.length; index += 1) {
        if (!this.jsonValue(`${path}[${index}]`, value[index], depth + 1, ancestors)) {
          valid = false;
        }
      }
      ancestors.delete(value);
      return valid;
    }
    if (isPlainObject(value)) {
      if (ancestors.has(value)) {
        this.fail(path, 'payload must not be cyclic', 'CYCLIC_VALUE');
        return false;
      }
      ancestors.add(value);
      let valid = true;
      for (const key of Object.keys(value)) {
        if (containsMachinePath(key)) {
          this.fail(`${path}.${key}`, 'payload key must not contain a machine-specific absolute path', 'MACHINE_PATH_DETECTED');
          valid = false;
          continue;
        }
        if (!this.jsonValue(`${path}.${key}`, value[key], depth + 1, ancestors)) {
          valid = false;
        }
      }
      ancestors.delete(value);
      return valid;
    }
    this.fail(path, `payload must be plain JSON, received ${this.describe(value)}`, 'TYPE_JSON');
    return false;
  }

  numericRecord(path, value, { nullable = false } = {}) {
    if (nullable && value === null) {
      return true;
    }
    if (!isPlainObject(value)) {
      this.fail(path, `expected object of finite numbers, received ${this.describe(value)}`, 'TYPE_OBJECT');
      return false;
    }
    let valid = true;
    for (const key of Object.keys(value)) {
      if (containsMachinePath(key)) {
        this.fail(`${path}.${key}`, 'key must not contain a machine-specific absolute path', 'MACHINE_PATH_DETECTED');
        valid = false;
        continue;
      }
      if (!this.numberValue(`${path}.${key}`, value[key], { min: -1e7, max: 1e7 })) {
        valid = false;
      }
    }
    return valid;
  }
}

/* ------------------------------------------------------------------------- */
/* Shared sub-validators                                                      */
/* ------------------------------------------------------------------------- */

function validateFiniteVectorRecord(check, path, record) {
  if (!isPlainObject(record)) {
    check.fail(path, 'expected object', 'TYPE_OBJECT');
    return;
  }
  for (const key of Object.keys(record)) {
    check.vector(`${path}.${key}`, record[key], 4);
  }
}

function validateTextureBindings(check, path, textures) {
  if (!isPlainObject(textures)) {
    check.fail(path, 'expected object', 'TYPE_OBJECT');
    return;
  }
  for (const key of Object.keys(textures)) {
    if (!TEXTURE_SLOT_TYPES.includes(key)) {
      check.fail(
        `${path}.${key}`,
        `texture slot "${key}" is not in the frozen enumeration [${TEXTURE_SLOT_TYPES.join(', ')}]`,
        'ENUM_OUT_OF_RANGE',
      );
      continue;
    }
    check.relativePath(`${path}.${key}`, textures[key]);
  }
}

function validateVertexStreamSet(check, path, value, { requirePosition = true } = {}) {
  if (!check.arrayValue(path, value, { minLength: 1, maxLength: VERTEX_STREAM_TYPES.length })) {
    return false;
  }
  let valid = true;
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!check.enumValue(`${path}[${index}]`, entry, VERTEX_STREAM_TYPES, 'vertex stream type')) {
      valid = false;
      continue;
    }
    if (seen.has(entry)) {
      check.fail(`${path}[${index}]`, `duplicate vertex stream "${entry}"`, 'DUPLICATE_ENTRY');
      valid = false;
    }
    seen.add(entry);
  }
  if (requirePosition && !seen.has('Position')) {
    check.fail(path, 'vertex stream set must include Position', 'MISSING_POSITION_STREAM');
    valid = false;
  }
  if (!seen.has('Normal')) {
    check.fail(path, 'vertex stream set must include Normal', 'MISSING_NORMAL_STREAM');
    valid = false;
  }
  return valid;
}

function validateTextureInputSet(check, path, value, { allowEmpty = true } = {}) {
  if (!check.arrayValue(path, value, { minLength: allowEmpty ? 0 : 1, maxLength: TEXTURE_INPUT_TYPES.length })) {
    return false;
  }
  let valid = true;
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!check.enumValue(`${path}[${index}]`, entry, TEXTURE_INPUT_TYPES, 'texture input type')) {
      valid = false;
      continue;
    }
    if (seen.has(entry)) {
      check.fail(`${path}[${index}]`, `duplicate texture input "${entry}"`, 'DUPLICATE_ENTRY');
      valid = false;
    }
    seen.add(entry);
  }
  return valid;
}

function validateSpatialFootprint(check, path, footprint) {
  if (
    !check.objectExact(path, footprint, [
      'shapeType',
      'centerXZ',
      'radiusMeters',
      'polygonXZ',
      'boxHalfExtentsXZ',
      'blendBufferMeters',
    ])
  ) {
    return;
  }
  const shapeType = footprint.shapeType;
  check.enumValue(`${path}.shapeType`, shapeType, FOOTPRINT_SHAPE_TYPES, 'footprint shape type');
  check.vector(`${path}.centerXZ`, footprint.centerXZ, 2);
  check.numberValue(`${path}.blendBufferMeters`, footprint.blendBufferMeters, {
    min: 0,
    max: 500,
    exclusiveMin: true,
  });

  if (shapeType === 'Circle2D') {
    check.numberValue(`${path}.radiusMeters`, footprint.radiusMeters, {
      min: 0,
      max: 100000,
      exclusiveMin: true,
    });
    if (footprint.polygonXZ !== null) {
      check.fail(`${path}.polygonXZ`, 'Circle2D footprint must set polygonXZ to null', 'SHAPE_FIELD_NOT_NULL');
    }
    if (footprint.boxHalfExtentsXZ !== null) {
      check.fail(`${path}.boxHalfExtentsXZ`, 'Circle2D footprint must set boxHalfExtentsXZ to null', 'SHAPE_FIELD_NOT_NULL');
    }
    return;
  }

  if (shapeType === 'Box2D') {
    if (check.positiveVector(`${path}.boxHalfExtentsXZ`, footprint.boxHalfExtentsXZ, 2)) {
      if (footprint.radiusMeters !== null) {
        check.fail(`${path}.radiusMeters`, 'Box2D footprint must set radiusMeters to null', 'SHAPE_FIELD_NOT_NULL');
      }
      if (footprint.polygonXZ !== null) {
        check.fail(`${path}.polygonXZ`, 'Box2D footprint must set polygonXZ to null', 'SHAPE_FIELD_NOT_NULL');
      }
    }
    return;
  }

  // Polygon2D
  if (footprint.radiusMeters !== null) {
    check.fail(`${path}.radiusMeters`, 'Polygon2D footprint must set radiusMeters to null', 'SHAPE_FIELD_NOT_NULL');
  }
  if (footprint.boxHalfExtentsXZ !== null) {
    check.fail(
      `${path}.boxHalfExtentsXZ`,
      'Polygon2D footprint must set boxHalfExtentsXZ to null',
      'SHAPE_FIELD_NOT_NULL',
    );
  }
  if (!check.arrayValue(`${path}.polygonXZ`, footprint.polygonXZ, { minLength: 3, maxLength: 256 })) {
    return;
  }
  let valid = true;
  const points = footprint.polygonXZ;
  for (let index = 0; index < points.length; index += 1) {
    if (!check.vector(`${path}.polygonXZ[${index}]`, points[index], 2)) {
      valid = false;
    }
  }
  if (!valid) {
    return;
  }
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length];
    const current = points[index];
    if (current[0] === next[0] && current[1] === next[1]) {
      check.fail(`${path}.polygonXZ[${index}]`, 'polygon has a zero-length edge', 'DEGENERATE_POLYGON');
      return;
    }
  }
  let twiceArea = 0;
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length];
    twiceArea += points[index][0] * next[1] - next[0] * points[index][1];
  }
  if (Math.abs(twiceArea) / 2 < 1e-6) {
    check.fail(`${path}.polygonXZ`, 'polygon area must be greater than zero', 'DEGENERATE_POLYGON');
  }
}

function validateRough3cFlowIntent(check, path, intent) {
  if (!check.objectExact(path, intent, ['entryDirections', 'exitDirections', 'traversalIntentType', 'landmarkVisibilityTargets'])) {
    return;
  }
  const validateDirections = (fieldPath, values) => {
    if (!check.arrayValue(fieldPath, values, { minLength: 1, maxLength: DIRECTION_TYPES.length })) {
      return;
    }
    const seen = new Set();
    for (let index = 0; index < values.length; index += 1) {
      const entry = values[index];
      if (!check.enumValue(`${fieldPath}[${index}]`, entry, DIRECTION_TYPES, 'direction type')) {
        continue;
      }
      if (seen.has(entry)) {
        check.fail(`${fieldPath}[${index}]`, `duplicate direction "${entry}"`, 'DUPLICATE_ENTRY');
      }
      seen.add(entry);
    }
  };
  validateDirections(`${path}.entryDirections`, intent.entryDirections);
  validateDirections(`${path}.exitDirections`, intent.exitDirections);
  check.enumValue(
    `${path}.traversalIntentType`,
    intent.traversalIntentType,
    TRAVERSAL_INTENT_TYPES,
    'traversal intent type',
  );
  if (check.arrayValue(`${path}.landmarkVisibilityTargets`, intent.landmarkVisibilityTargets, { minLength: 0, maxLength: 64 })) {
    const seen = new Set();
    for (let index = 0; index < intent.landmarkVisibilityTargets.length; index += 1) {
      const entry = intent.landmarkVisibilityTargets[index];
      if (!check.identifier(`${path}.landmarkVisibilityTargets[${index}]`, entry)) {
        continue;
      }
      if (seen.has(entry)) {
        check.fail(`${path}.landmarkVisibilityTargets[${index}]`, `duplicate landmark "${entry}"`, 'DUPLICATE_ENTRY');
      }
      seen.add(entry);
    }
  }
}

function validateSunAndSky(check, path, environmentPayload) {
  const sun = environmentPayload.sun;
  const sky = environmentPayload.sky;
  if (!isPlainObject(sun)) {
    check.fail(`${path}.sun`, 'L0 environment must declare a sun', 'MISSING_SUN');
  } else {
    check.objectExact(`${path}.sun`, sun, [
      'azimuthDegrees',
      'elevationDegrees',
      'intensityLux',
      'colorTint',
      'discAngularDiameterDegrees',
    ]);
    check.numberValue(`${path}.sun.azimuthDegrees`, sun.azimuthDegrees, { min: 0, max: 360 });
    check.numberValue(`${path}.sun.elevationDegrees`, sun.elevationDegrees, { min: 0, max: 90 });
    check.numberValue(`${path}.sun.intensityLux`, sun.intensityLux, { min: 500, max: 200000, exclusiveMin: true });
    check.vector(`${path}.sun.colorTint`, sun.colorTint, 3);
    check.numberValue(`${path}.sun.discAngularDiameterDegrees`, sun.discAngularDiameterDegrees, {
      min: 0.1,
      max: 10,
    });
  }
  if (!isPlainObject(sky)) {
    check.fail(`${path}.sky`, 'L0 environment must declare a sky', 'MISSING_SKY');
  } else {
    check.objectExact(`${path}.sky`, sky, [
      'skyModelType',
      'turbidity',
      'horizonTint',
      'zenithTint',
      'groundTint',
    ]);
    check.enumValue(`${path}.sky.skyModelType`, sky.skyModelType, SKY_MODEL_TYPES, 'sky model type');
    check.numberValue(`${path}.sky.turbidity`, sky.turbidity, { min: 0, max: 20 });
    check.vector(`${path}.sky.horizonTint`, sky.horizonTint, 3);
    check.vector(`${path}.sky.zenithTint`, sky.zenithTint, 3);
    check.vector(`${path}.sky.groundTint`, sky.groundTint, 3);
  }
}

/* ------------------------------------------------------------------------- */
/* AssetIR                                                                    */
/* ------------------------------------------------------------------------- */

const ASSET_IR_KEYS = [
  'schemaType',
  'schemaVersion',
  'assetId',
  'assetName',
  'sourceType',
  'categoryType',
  'geometry',
  'vertexStreams',
  'materialSlots',
  'initialBindings',
  'lineage',
];

function validateGeometry(check, path, geometry) {
  if (
    !check.objectExact(path, geometry, [
      'meshPath',
      'boundsMin',
      'boundsMax',
      'sizeMeters',
      'frontAxisType',
      'pivotType',
      'triangleCount',
      'lodPaths',
    ])
  ) {
    return;
  }
  check.relativePath(`${path}.meshPath`, geometry.meshPath);
  const boundsValid =
    check.vector(`${path}.boundsMin`, geometry.boundsMin, 3) &&
    check.vector(`${path}.boundsMax`, geometry.boundsMax, 3);
  check.vector(`${path}.sizeMeters`, geometry.sizeMeters, 3);
  check.enumValue(`${path}.frontAxisType`, geometry.frontAxisType, FRONT_AXIS_TYPES, 'front axis type');
  check.enumValue(`${path}.pivotType`, geometry.pivotType, PIVOT_TYPES, 'pivot type');
  check.numberValue(`${path}.triangleCount`, geometry.triangleCount, { min: 0, max: 20000000, integer: true });
  if (check.arrayValue(`${path}.lodPaths`, geometry.lodPaths, { minLength: 0, maxLength: 16 })) {
    for (let index = 0; index < geometry.lodPaths.length; index += 1) {
      check.relativePath(`${path}.lodPaths[${index}]`, geometry.lodPaths[index]);
    }
  }
  if (boundsValid) {
    let ordered = true;
    for (let axis = 0; axis < 3; axis += 1) {
      if (geometry.boundsMin[axis] > geometry.boundsMax[axis]) {
        check.fail(
          `${path}.boundsMin[${axis}]`,
          'boundsMin must not exceed boundsMax on any axis',
          'BOUNDS_INVERTED',
        );
        ordered = false;
      }
      if (
        typeof geometry.sizeMeters?.[axis] === 'number' &&
        Math.abs(geometry.sizeMeters[axis] - (geometry.boundsMax[axis] - geometry.boundsMin[axis])) > 1e-4
      ) {
        check.fail(
          `${path}.sizeMeters[${axis}]`,
          'sizeMeters must equal boundsMax - boundsMin on every axis',
          'SIZE_BOUNDS_MISMATCH',
        );
        ordered = false;
      }
    }
    return ordered;
  }
  return false;
}

function validateMaterialSlot(check, path, slot) {
  if (
    !check.objectExact(path, slot, [
      'slotIndex',
      'slotName',
      'semanticSurfaceType',
      'uvLayoutType',
      'declaredMaterialArchetypeId',
      'requiredVertexStreamTypes',
      'requiredTextureInputTypes',
      'constraintStrengthType',
    ])
  ) {
    return;
  }
  check.numberValue(`${path}.slotIndex`, slot.slotIndex, { min: 0, max: 255, integer: true });
  check.stringValue(`${path}.slotName`, slot.slotName, { minLength: 1, maxLength: 120 });
  check.enumValue(`${path}.semanticSurfaceType`, slot.semanticSurfaceType, SEMANTIC_SURFACE_TYPES, 'semantic surface type');
  check.enumValue(`${path}.uvLayoutType`, slot.uvLayoutType, UV_LAYOUT_TYPES, 'UV layout type');
  if (slot.declaredMaterialArchetypeId !== null) {
    check.stringValue(`${path}.declaredMaterialArchetypeId`, slot.declaredMaterialArchetypeId, {
      minLength: 1,
      maxLength: 160,
    });
  }
  validateVertexStreamSet(check, `${path}.requiredVertexStreamTypes`, slot.requiredVertexStreamTypes);
  validateTextureInputSet(check, `${path}.requiredTextureInputTypes`, slot.requiredTextureInputTypes);
  check.enumValue(
    `${path}.constraintStrengthType`,
    slot.constraintStrengthType,
    CONSTRAINT_STRENGTH_TYPES,
    'constraint strength type',
  );
}

function validateInitialBindings(check, path, bindings) {
  if (!check.objectExact(path, bindings, ['constraintStrengthType', 'scalars', 'vectors', 'textures'])) {
    return;
  }
  check.enumValue(
    `${path}.constraintStrengthType`,
    bindings.constraintStrengthType,
    CONSTRAINT_STRENGTH_TYPES,
    'constraint strength type',
  );
  check.numericRecord(`${path}.scalars`, bindings.scalars);
  validateFiniteVectorRecord(check, `${path}.vectors`, bindings.vectors);
  validateTextureBindings(check, `${path}.textures`, bindings.textures);
  check.jsonValue(`${path}.textures`, bindings.textures);
}

export function validateAssetIR(value) {
  const check = new SchemaCheck(ASSET_IR_SCHEMA);
  if (!check.objectExact('$', value, ASSET_IR_KEYS)) {
    return check.result();
  }
  check.expectSchemaType('$.schemaType', value.schemaType, ASSET_IR_SCHEMA);
  check.schemaVersion('$.schemaVersion', value.schemaVersion);
  check.identifier('$.assetId', value.assetId);
  check.stringValue('$.assetName', value.assetName, { minLength: 1, maxLength: 160 });
  check.enumValue('$.sourceType', value.sourceType, ASSET_SOURCE_TYPES, 'asset source type');

  if (value.categoryType === 'Materials') {
    check.fail(
      '$.categoryType',
      'categoryType "Materials" is forbidden: materials are declared per asset slot, never as an asset category',
      'ASSET_CATEGORY_MATERIALS_FORBIDDEN',
    );
  } else {
    check.enumValue('$.categoryType', value.categoryType, ASSET_CATEGORY_TYPES, 'asset category type');
  }

  validateGeometry(check, '$.geometry', value.geometry);

  if (check.objectExact('$.vertexStreams', value.vertexStreams, ['presentStreamTypes', 'requiredStreamTypes', 'streamLayoutNotes'])) {
    validateVertexStreamSet(check, '$.vertexStreams.presentStreamTypes', value.vertexStreams.presentStreamTypes);
    validateVertexStreamSet(check, '$.vertexStreams.requiredStreamTypes', value.vertexStreams.requiredStreamTypes);
    check.jsonValue('$.vertexStreams.streamLayoutNotes', value.vertexStreams.streamLayoutNotes);
  }

  if (check.arrayValue('$.materialSlots', value.materialSlots, { minLength: 0, maxLength: 64 })) {
    const seenIndexes = new Set();
    for (let index = 0; index < value.materialSlots.length; index += 1) {
      const slot = value.materialSlots[index];
      validateMaterialSlot(check, `$.materialSlots[${index}]`, slot);
      if (isPlainObject(slot) && Number.isInteger(slot.slotIndex)) {
        if (seenIndexes.has(slot.slotIndex)) {
          check.fail(`$.materialSlots[${index}].slotIndex`, 'slotIndex must be unique', 'DUPLICATE_SLOT_INDEX');
        }
        seenIndexes.add(slot.slotIndex);
      }
    }
  }

  validateInitialBindings(check, '$.initialBindings', value.initialBindings);

  if (check.objectExact('$.lineage', value.lineage, ['sourceAssetId', 'operatorId', 'contentHash'])) {
    check.stringValue('$.lineage.sourceAssetId', value.lineage.sourceAssetId, { minLength: 1, maxLength: 160 });
    check.stringValue('$.lineage.operatorId', value.lineage.operatorId, {
      minLength: 1,
      maxLength: 160,
      pattern: /^pgp\.[a-z0-9_.]+$/,
      patternHint: 'operatorId must match ^pgp\\.[a-z0-9_.]+$',
    });
    check.hashValue('$.lineage.contentHash', value.lineage.contentHash);
  }

  if (isPlainObject(value.initialBindings) && isPlainObject(value.initialBindings.textures)) {
    const textureKeys = Object.keys(value.initialBindings.textures);
    if (textureKeys.length > 0 && !CONSTRAINT_STRENGTH_TYPES.includes(value.initialBindings.constraintStrengthType)) {
      check.fail(
        '$.initialBindings.constraintStrengthType',
        'initialBindings carrying source textures must declare constraintStrengthType',
        'CONSTRAINT_STRENGTH_REQUIRED',
      );
    }
  }

  return check.result();
}

export function assertValidAssetIR(value, label = 'AssetIR') {
  return assertSchemaResult(validateAssetIR(value), label);
}

/* ------------------------------------------------------------------------- */
/* AssetSourcePackage / AssetLibrary                                          */
/* ------------------------------------------------------------------------- */

const ASSET_SOURCE_PACKAGE_KEYS = [
  'schemaType',
  'schemaVersion',
  'packageId',
  'sourceType',
  'assetEntries',
];

const ASSET_SOURCE_ENTRY_KEYS = [
  'assetId',
  'assetName',
  'categoryType',
  'meshPath',
  'boundsMin',
  'boundsMax',
  'triangleCount',
  'lodPaths',
  'frontAxisType',
  'pivotType',
  'presentStreamTypes',
  'materialSlotInputs',
  'initialScalars',
  'initialVectors',
  'constraintStrengthOverrideType',
];

function validateAssetSourceEntry(check, path, entry) {
  if (!check.objectExact(path, entry, ASSET_SOURCE_ENTRY_KEYS)) {
    return;
  }
  check.identifier(`${path}.assetId`, entry.assetId);
  check.stringValue(`${path}.assetName`, entry.assetName, { minLength: 1, maxLength: 160 });
  if (entry.categoryType === 'Materials') {
    check.fail(
      `${path}.categoryType`,
      'categoryType "Materials" is forbidden: materials are declared per asset slot',
      'ASSET_CATEGORY_MATERIALS_FORBIDDEN',
    );
  } else {
    check.enumValue(`${path}.categoryType`, entry.categoryType, ASSET_CATEGORY_TYPES, 'asset category type');
  }
  check.relativePath(`${path}.meshPath`, entry.meshPath);
  const boundsValid =
    check.vector(`${path}.boundsMin`, entry.boundsMin, 3) && check.vector(`${path}.boundsMax`, entry.boundsMax, 3);
  if (boundsValid) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (entry.boundsMin[axis] > entry.boundsMax[axis]) {
        check.fail(`${path}.boundsMin[${axis}]`, 'boundsMin must not exceed boundsMax', 'BOUNDS_INVERTED');
      }
    }
  }
  check.numberValue(`${path}.triangleCount`, entry.triangleCount, { min: 1, max: 20000000, integer: true });
  if (check.arrayValue(`${path}.lodPaths`, entry.lodPaths, { minLength: 0, maxLength: 16 })) {
    for (let index = 0; index < entry.lodPaths.length; index += 1) {
      check.relativePath(`${path}.lodPaths[${index}]`, entry.lodPaths[index]);
    }
  }
  check.enumValue(`${path}.frontAxisType`, entry.frontAxisType, FRONT_AXIS_TYPES, 'front axis type');
  check.enumValue(`${path}.pivotType`, entry.pivotType, PIVOT_TYPES, 'pivot type');
  validateVertexStreamSet(check, `${path}.presentStreamTypes`, entry.presentStreamTypes);
  if (check.arrayValue(`${path}.materialSlotInputs`, entry.materialSlotInputs, { minLength: 1, maxLength: 64 })) {
    const seenIndexes = new Set();
    for (let index = 0; index < entry.materialSlotInputs.length; index += 1) {
      const slot = entry.materialSlotInputs[index];
      const slotPath = `${path}.materialSlotInputs[${index}]`;
      if (
        !check.objectExact(slotPath, slot, [
          'slotIndex',
          'slotName',
          'semanticSurfaceType',
          'uvLayoutType',
          'textures',
        ])
      ) {
        continue;
      }
      check.numberValue(`${slotPath}.slotIndex`, slot.slotIndex, { min: 0, max: 255, integer: true });
      if (Number.isInteger(slot.slotIndex)) {
        if (seenIndexes.has(slot.slotIndex)) {
          check.fail(`${slotPath}.slotIndex`, 'slotIndex must be unique', 'DUPLICATE_SLOT_INDEX');
        }
        seenIndexes.add(slot.slotIndex);
      }
      check.stringValue(`${slotPath}.slotName`, slot.slotName, { minLength: 1, maxLength: 120 });
      check.enumValue(`${slotPath}.semanticSurfaceType`, slot.semanticSurfaceType, SEMANTIC_SURFACE_TYPES, 'semantic surface type');
      check.enumValue(`${slotPath}.uvLayoutType`, slot.uvLayoutType, UV_LAYOUT_TYPES, 'UV layout type');
      validateTextureBindings(check, `${slotPath}.textures`, slot.textures);
      check.jsonValue(`${slotPath}.textures`, slot.textures);
    }
  }
  check.numericRecord(`${path}.initialScalars`, entry.initialScalars);
  validateFiniteVectorRecord(check, `${path}.initialVectors`, entry.initialVectors);
  if (entry.constraintStrengthOverrideType !== null) {
    check.enumValue(
      `${path}.constraintStrengthOverrideType`,
      entry.constraintStrengthOverrideType,
      CONSTRAINT_STRENGTH_TYPES,
      'constraint strength type',
    );
  }
}

export function validateAssetSourcePackage(value) {
  const check = new SchemaCheck(ASSET_SOURCE_PACKAGE_SCHEMA);
  if (!check.objectExact('$', value, ASSET_SOURCE_PACKAGE_KEYS)) {
    return check.result();
  }
  check.expectSchemaType('$.schemaType', value.schemaType, ASSET_SOURCE_PACKAGE_SCHEMA);
  check.schemaVersion('$.schemaVersion', value.schemaVersion);
  check.identifier('$.packageId', value.packageId);
  check.enumValue('$.sourceType', value.sourceType, ASSET_SOURCE_TYPES, 'asset source type');
  if (check.arrayValue('$.assetEntries', value.assetEntries, { minLength: 1, maxLength: MAX_LEVEL_COLLECTION_ENTRIES })) {
    const seen = new Set();
    for (let index = 0; index < value.assetEntries.length; index += 1) {
      const entry = value.assetEntries[index];
      validateAssetSourceEntry(check, `$.assetEntries[${index}]`, entry);
      if (isPlainObject(entry) && typeof entry.assetId === 'string') {
        if (seen.has(entry.assetId)) {
          check.fail(`$.assetEntries[${index}].assetId`, `duplicate assetId "${entry.assetId}"`, 'DUPLICATE_ASSET_ID');
        }
        seen.add(entry.assetId);
      }
    }
  }
  return check.result();
}

export function validateAssetLibrary(value) {
  const check = new SchemaCheck(ASSET_LIBRARY_SCHEMA);
  if (!check.objectExact('$', value, ['schemaType', 'schemaVersion', 'assets'])) {
    return check.result();
  }
  check.expectSchemaType('$.schemaType', value.schemaType, ASSET_LIBRARY_SCHEMA);
  check.schemaVersion('$.schemaVersion', value.schemaVersion);
  if (check.arrayValue('$.assets', value.assets, { minLength: 1, maxLength: MAX_LEVEL_COLLECTION_ENTRIES })) {
    const seen = new Set();
    for (let index = 0; index < value.assets.length; index += 1) {
      const asset = value.assets[index];
      const nested = validateAssetIR(asset);
      if (!nested.ok) {
        for (const error of nested.errors) {
          check.fail(`$.assets[${index}]${error.path.slice(1)}`, error.message, error.code);
        }
      }
      if (isPlainObject(asset) && typeof asset.assetId === 'string') {
        if (seen.has(asset.assetId)) {
          check.fail(`$.assets[${index}].assetId`, `duplicate assetId "${asset.assetId}"`, 'DUPLICATE_ASSET_ID');
        }
        seen.add(asset.assetId);
      }
    }
  }
  return check.result();
}

export function assertValidAssetLibrary(value, label = 'AssetLibrary') {
  return assertSchemaResult(validateAssetLibrary(value), label);
}

/* ------------------------------------------------------------------------- */
/* BlockoutGuideline                                                          */
/* ------------------------------------------------------------------------- */

const BLOCKOUT_GUIDELINE_KEYS = [
  'schemaType',
  'schemaVersion',
  'guidelineId',
  'styleType',
  'designSpineNotes',
  'worldBoundsMeters',
  'biomePlans',
  'assetLibraryAssetIds',
  'microAreaFanoutRange',
  'maxDepth',
];

function validateBiomePlan(check, path, plan) {
  if (
    !check.objectExact(path, plan, [
      'regionId',
      'regionName',
      'biomeType',
      'centerXZ',
      'radiusMeters',
      'blendBufferMeters',
      'neighborRegionIds',
      'subZoneCount',
      'rough3cFlowIntent',
    ])
  ) {
    return;
  }
  check.identifier(`${path}.regionId`, plan.regionId);
  check.stringValue(`${path}.regionName`, plan.regionName, { minLength: 1, maxLength: 120 });
  check.enumValue(`${path}.biomeType`, plan.biomeType, BIOME_TYPES, 'biome type');
  check.vector(`${path}.centerXZ`, plan.centerXZ, 2);
  check.numberValue(`${path}.radiusMeters`, plan.radiusMeters, { min: 1, max: 50000, exclusiveMin: false });
  check.numberValue(`${path}.blendBufferMeters`, plan.blendBufferMeters, {
    min: 0,
    max: 500,
    exclusiveMin: true,
  });
  if (check.arrayValue(`${path}.neighborRegionIds`, plan.neighborRegionIds, { minLength: 0, maxLength: 32 })) {
    for (let index = 0; index < plan.neighborRegionIds.length; index += 1) {
      check.identifier(`${path}.neighborRegionIds[${index}]`, plan.neighborRegionIds[index]);
    }
  }
  check.numberValue(`${path}.subZoneCount`, plan.subZoneCount, { min: 1, max: 8, integer: true });
  validateRough3cFlowIntent(check, `${path}.rough3cFlowIntent`, plan.rough3cFlowIntent);
}

export function validateBlockoutGuideline(value) {
  const check = new SchemaCheck(BLOCKOUT_GUIDELINE_SCHEMA);
  if (!check.objectExact('$', value, BLOCKOUT_GUIDELINE_KEYS)) {
    return check.result();
  }
  check.expectSchemaType('$.schemaType', value.schemaType, BLOCKOUT_GUIDELINE_SCHEMA);
  check.schemaVersion('$.schemaVersion', value.schemaVersion);
  check.identifier('$.guidelineId', value.guidelineId);
  check.enumValue('$.styleType', value.styleType, STYLE_TYPES, 'style type');
  if (check.arrayValue('$.designSpineNotes', value.designSpineNotes, { minLength: 1, maxLength: 64 })) {
    for (let index = 0; index < value.designSpineNotes.length; index += 1) {
      check.stringValue(`$.designSpineNotes[${index}]`, value.designSpineNotes[index], {
        minLength: 1,
        maxLength: 400,
      });
    }
  }
  if (check.positiveVector('$.worldBoundsMeters', value.worldBoundsMeters, 3)) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (value.worldBoundsMeters[axis] > 20000) {
        check.fail(`$.worldBoundsMeters[${axis}]`, 'world bounds must not exceed 20000 metres', 'NUMBER_OUT_OF_RANGE');
      }
    }
  }
  if (check.arrayValue('$.biomePlans', value.biomePlans, { minLength: 1, maxLength: 64 })) {
    const seen = new Set();
    for (let index = 0; index < value.biomePlans.length; index += 1) {
      const plan = value.biomePlans[index];
      validateBiomePlan(check, `$.biomePlans[${index}]`, plan);
      if (isPlainObject(plan) && typeof plan.regionId === 'string') {
        if (seen.has(plan.regionId)) {
          check.fail(`$.biomePlans[${index}].regionId`, `duplicate biome regionId "${plan.regionId}"`, 'DUPLICATE_REGION_ID');
        }
        seen.add(plan.regionId);
      }
    }
    for (let index = 0; index < value.biomePlans.length; index += 1) {
      const plan = value.biomePlans[index];
      if (!isPlainObject(plan) || !Array.isArray(plan.neighborRegionIds)) {
        continue;
      }
      for (const neighborId of plan.neighborRegionIds) {
        if (neighborId === plan.regionId) {
          check.fail(
            `$.biomePlans[${index}].neighborRegionIds`,
            'a biome plan must not list itself as a neighbour',
            'SELF_NEIGHBOUR',
          );
        } else if (!seen.has(neighborId)) {
          check.fail(
            `$.biomePlans[${index}].neighborRegionIds`,
            `neighbour "${neighborId}" is not declared in biomePlans`,
            'UNKNOWN_NEIGHBOUR',
          );
        }
      }
    }
  }
  if (check.arrayValue('$.assetLibraryAssetIds', value.assetLibraryAssetIds, { minLength: 0, maxLength: 512 })) {
    const seen = new Set();
    for (let index = 0; index < value.assetLibraryAssetIds.length; index += 1) {
      const entry = value.assetLibraryAssetIds[index];
      if (!check.identifier(`$.assetLibraryAssetIds[${index}]`, entry)) {
        continue;
      }
      if (seen.has(entry)) {
        check.fail(`$.assetLibraryAssetIds[${index}]`, `duplicate assetId "${entry}"`, 'DUPLICATE_ASSET_ID');
      }
      seen.add(entry);
    }
  }
  if (check.positiveVector('$.microAreaFanoutRange', value.microAreaFanoutRange, 2)) {
    const [minFanout, maxFanout] = value.microAreaFanoutRange;
    if (!Number.isInteger(minFanout) || !Number.isInteger(maxFanout)) {
      check.fail('$.microAreaFanoutRange', 'fanout bounds must be integers', 'TYPE_INTEGER');
    } else if (minFanout < 1 || maxFanout > 8 || minFanout > maxFanout) {
      check.fail('$.microAreaFanoutRange', 'fanout range must satisfy 1 <= min <= max <= 8', 'NUMBER_OUT_OF_RANGE');
    }
  }
  check.numberValue('$.maxDepth', value.maxDepth, { min: 1, max: 3, integer: true });
  return check.result();
}

export function assertValidBlockoutGuideline(value, label = 'BlockoutGuideline') {
  return assertSchemaResult(validateBlockoutGuideline(value), label);
}

/* ------------------------------------------------------------------------- */
/* SceneHierarchyIR                                                           */
/* ------------------------------------------------------------------------- */

const SCENE_HIERARCHY_KEYS = [
  'schemaType',
  'schemaVersion',
  'sceneId',
  'stageType',
  'styleType',
  'rootRegionId',
  'regions',
  'contentHash',
  'compileSummary',
];

const REGION_KEYS = [
  'regionId',
  'parentRegionId',
  'depth',
  'regionRoleType',
  'biomeType',
  'regionName',
  'spatialFootprint',
  'neighborRegionIds',
  'childRegionIds',
  'topDownStatusType',
  'bottomUpFusionStatusType',
  'rough3cFlowIntent',
  'environmentPayload',
  'geometryEntities',
  'materialDeclarations',
  'compiledLookDevRefs',
  'seamFusions',
];

const ENTITY_KEYS = [
  'entityId',
  'assetId',
  'regionId',
  'transform',
  'geometryOnly',
  'declaredMaterialArchetypeId',
  'vertexStreamPlan',
  'textureInputTypes',
];

const DECLARATION_KEYS = [
  'declarationId',
  'entityId',
  'slotIndex',
  'slotName',
  'semanticSurfaceType',
  'uvLayoutType',
  'materialArchetypeId',
  'requiredVertexStreamTypes',
  'requiredTextureInputTypes',
  'constraintStrengthType',
  'materialParameters',
];

const COMPILED_REF_KEYS = [
  'compiledRefId',
  'compileCacheKey',
  'declarationId',
  'entityId',
  'materialArchetypeId',
  'semanticSurfaceType',
  'constraintStrengthType',
  'materialInstanceId',
  'vertexStreamCompletionPlan',
  'textureCompilationPlan',
  'compiledTexturePaths',
];

const SEAM_FUSION_KEYS = [
  'seamId',
  'seamDomainType',
  'layerDepth',
  'regionIds',
  'blendBufferMeters',
  'blendWidthMeters',
  'boundarySampleCount',
  'sharedArchetypeIds',
  'metrics',
];

function validateTransform(check, path, transform) {
  if (!check.objectExact(path, transform, ['translateMeters', 'rotateDegrees', 'scaleMeters'])) {
    return;
  }
  check.vector(`${path}.translateMeters`, transform.translateMeters, 3);
  check.vector(`${path}.rotateDegrees`, transform.rotateDegrees, 3);
  check.positiveVector(`${path}.scaleMeters`, transform.scaleMeters, 3);
}

function validateGeometryEntity(check, path, entity) {
  if (!check.objectExact(path, entity, ENTITY_KEYS)) {
    return null;
  }
  check.identifier(`${path}.entityId`, entity.entityId);
  check.identifier(`${path}.assetId`, entity.assetId);
  check.identifier(`${path}.regionId`, entity.regionId);
  validateTransform(check, `${path}.transform`, entity.transform);
  if (check.booleanValue(`${path}.geometryOnly`, entity.geometryOnly) && entity.geometryOnly !== true) {
    check.fail(
      `${path}.geometryOnly`,
      'geometry entities must stay geometry-only: materials and textures are never baked into the geometry layer',
      'GEOMETRY_ONLY_VIOLATED',
    );
  }
  if (entity.declaredMaterialArchetypeId !== null) {
    check.stringValue(`${path}.declaredMaterialArchetypeId`, entity.declaredMaterialArchetypeId, {
      minLength: 1,
      maxLength: 160,
    });
  }
  if (check.objectExact(`${path}.vertexStreamPlan`, entity.vertexStreamPlan, ['presentStreamTypes', 'requiredStreamTypes'])) {
    validateVertexStreamSet(check, `${path}.vertexStreamPlan.presentStreamTypes`, entity.vertexStreamPlan.presentStreamTypes);
    validateVertexStreamSet(check, `${path}.vertexStreamPlan.requiredStreamTypes`, entity.vertexStreamPlan.requiredStreamTypes);
  }
  validateTextureInputSet(check, `${path}.textureInputTypes`, entity.textureInputTypes);
  return isPlainObject(entity) ? entity : null;
}

function validateMaterialDeclaration(check, path, declaration) {
  if (!check.objectExact(path, declaration, DECLARATION_KEYS)) {
    return null;
  }
  check.identifier(`${path}.declarationId`, declaration.declarationId);
  check.identifier(`${path}.entityId`, declaration.entityId);
  check.numberValue(`${path}.slotIndex`, declaration.slotIndex, { min: 0, max: 255, integer: true });
  check.stringValue(`${path}.slotName`, declaration.slotName, { minLength: 1, maxLength: 120 });
  check.enumValue(
    `${path}.semanticSurfaceType`,
    declaration.semanticSurfaceType,
    SEMANTIC_SURFACE_TYPES,
    'semantic surface type',
  );
  check.enumValue(`${path}.uvLayoutType`, declaration.uvLayoutType, UV_LAYOUT_TYPES, 'UV layout type');
  if (declaration.materialArchetypeId === null) {
    check.fail(
      `${path}.materialArchetypeId`,
      'a declared material must bind a master material archetype',
      'MATERIAL_ARCHETYPE_REQUIRED',
    );
  } else {
    check.stringValue(`${path}.materialArchetypeId`, declaration.materialArchetypeId, {
      minLength: 1,
      maxLength: 160,
    });
  }
  validateVertexStreamSet(check, `${path}.requiredVertexStreamTypes`, declaration.requiredVertexStreamTypes);
  validateTextureInputSet(check, `${path}.requiredTextureInputTypes`, declaration.requiredTextureInputTypes, {
    allowEmpty: false,
  });
  check.enumValue(
    `${path}.constraintStrengthType`,
    declaration.constraintStrengthType,
    CONSTRAINT_STRENGTH_TYPES,
    'constraint strength type',
  );
  if (check.objectExact(`${path}.materialParameters`, declaration.materialParameters, ['scalars', 'vectors'])) {
    check.numericRecord(`${path}.materialParameters.scalars`, declaration.materialParameters.scalars);
    validateFiniteVectorRecord(check, `${path}.materialParameters.vectors`, declaration.materialParameters.vectors);
  }
  return isPlainObject(declaration) ? declaration : null;
}

function validateVertexStreamCompletionPlan(check, path, plan) {
  if (
    !check.objectExact(path, plan, [
      'presentStreamTypes',
      'requiredStreamTypes',
      'missingStreamTypes',
      'completionSteps',
      'satisfied',
    ])
  ) {
    return;
  }
  validateVertexStreamSet(check, `${path}.presentStreamTypes`, plan.presentStreamTypes);
  validateVertexStreamSet(check, `${path}.requiredStreamTypes`, plan.requiredStreamTypes);
  if (check.arrayValue(`${path}.missingStreamTypes`, plan.missingStreamTypes, { minLength: 0, maxLength: 8 })) {
    const seen = new Set();
    for (let index = 0; index < plan.missingStreamTypes.length; index += 1) {
      check.enumValue(
        `${path}.missingStreamTypes[${index}]`,
        plan.missingStreamTypes[index],
        VERTEX_STREAM_TYPES,
        'vertex stream type',
      );
      if (seen.has(plan.missingStreamTypes[index])) {
        check.fail(`${path}.missingStreamTypes[${index}]`, 'duplicate missing stream', 'DUPLICATE_ENTRY');
      }
      seen.add(plan.missingStreamTypes[index]);
    }
  }
  const steps = plan.completionSteps;
  if (check.arrayValue(`${path}.completionSteps`, steps, { minLength: 0, maxLength: 8 })) {
    for (let index = 0; index < steps.length; index += 1) {
      const stepPath = `${path}.completionSteps[${index}]`;
      if (!check.objectExact(stepPath, steps[index], ['streamType', 'dccOperatorId', 'method', 'estimatedVertexWrites'])) {
        continue;
      }
      check.enumValue(`${stepPath}.streamType`, steps[index].streamType, VERTEX_STREAM_TYPES, 'vertex stream type');
      check.stringValue(`${stepPath}.dccOperatorId`, steps[index].dccOperatorId, {
        minLength: 3,
        maxLength: 160,
        pattern: /^dcc\.[a-z0-9_.]+$/,
        patternHint: 'dccOperatorId must match ^dcc\\.[a-z0-9_.]+$',
      });
      check.stringValue(`${stepPath}.method`, steps[index].method, { minLength: 1, maxLength: 200 });
      check.numberValue(`${stepPath}.estimatedVertexWrites`, steps[index].estimatedVertexWrites, {
        min: 0,
        max: 1e9,
        integer: true,
      });
    }
  }
  check.booleanValue(`${path}.satisfied`, plan.satisfied);

  if (Array.isArray(plan.presentStreamTypes) && Array.isArray(plan.requiredStreamTypes) && Array.isArray(plan.missingStreamTypes) && Array.isArray(steps)) {
    const present = new Set(plan.presentStreamTypes);
    const derivedMissing = uniqueSorted(plan.requiredStreamTypes.filter((entry) => !present.has(entry)));
    const declaredMissing = uniqueSorted(plan.missingStreamTypes);
    if (derivedMissing.join('|') !== declaredMissing.join('|')) {
      check.fail(
        `${path}.missingStreamTypes`,
        'missingStreamTypes must equal requiredStreamTypes minus presentStreamTypes',
        'STREAM_GAP_MISMATCH',
      );
    }
    if (plan.missingStreamTypes.length === 0) {
      if (plan.satisfied !== true) {
        check.fail(`${path}.satisfied`, 'satisfied must be true when no stream is missing', 'STREAM_GAP_MISMATCH');
      }
      if (steps.length !== 0) {
        check.fail(`${path}.completionSteps`, 'no completion step is allowed when no stream is missing', 'STREAM_GAP_MISMATCH');
      }
    } else {
      if (plan.satisfied !== false) {
        check.fail(`${path}.satisfied`, 'satisfied must be false when streams are missing', 'STREAM_GAP_MISMATCH');
      }
      const stepStreams = uniqueSorted(steps.map((step) => step?.streamType));
      if (stepStreams.join('|') !== declaredMissing.join('|')) {
        check.fail(
          `${path}.completionSteps`,
          'completionSteps must cover exactly the missing stream types',
          'STREAM_GAP_MISMATCH',
        );
      }
    }
  }
}

function validateTextureCompilationPlan(check, path, plan) {
  if (!check.arrayValue(path, plan, { minLength: 0, maxLength: 32 })) {
    return;
  }
  for (let index = 0; index < plan.length; index += 1) {
    const entryPath = `${path}[${index}]`;
    const entry = plan[index];
    if (
      !check.objectExact(entryPath, entry, [
        'textureInputType',
        'dccOperatorId',
        'artifactOutputType',
        'outputPath',
        'sourceRef',
        'sourceUsageType',
        'constraintStrengthType',
      ])
    ) {
      continue;
    }
    check.enumValue(`${entryPath}.textureInputType`, entry.textureInputType, TEXTURE_INPUT_TYPES, 'texture input type');
    check.stringValue(`${entryPath}.dccOperatorId`, entry.dccOperatorId, {
      minLength: 3,
      maxLength: 160,
      pattern: /^dcc\.[a-z0-9_.]+$/,
      patternHint: 'dccOperatorId must match ^dcc\\.[a-z0-9_.]+$',
    });
    check.enumValue(
      `${entryPath}.artifactOutputType`,
      entry.artifactOutputType,
      ARTIFACT_OUTPUT_TYPES,
      'artifact output type',
    );
    if (entry.artifactOutputType === 'File') {
      check.relativePath(`${entryPath}.outputPath`, entry.outputPath);
    } else if (entry.outputPath !== null) {
      check.fail(
        `${entryPath}.outputPath`,
        'an input consumed inside the bake must not name an output file',
        'INSIDE_BAKE_WITH_PATH',
      );
    }
    if (entry.sourceRef !== null) {
      check.relativePath(`${entryPath}.sourceRef`, entry.sourceRef);
    }
    check.enumValue(`${entryPath}.sourceUsageType`, entry.sourceUsageType, SOURCE_USAGE_TYPES, 'source usage type');
    check.enumValue(
      `${entryPath}.constraintStrengthType`,
      entry.constraintStrengthType,
      CONSTRAINT_STRENGTH_TYPES,
      'constraint strength type',
    );
  }
}

function validateCompiledLookDevRef(check, path, ref) {
  if (!check.objectExact(path, ref, COMPILED_REF_KEYS)) {
    return null;
  }
  check.identifier(`${path}.compiledRefId`, ref.compiledRefId);
  check.hashValue(`${path}.compileCacheKey`, ref.compileCacheKey);
  check.identifier(`${path}.declarationId`, ref.declarationId);
  check.identifier(`${path}.entityId`, ref.entityId);
  check.stringValue(`${path}.materialArchetypeId`, ref.materialArchetypeId, { minLength: 1, maxLength: 160 });
  check.enumValue(`${path}.semanticSurfaceType`, ref.semanticSurfaceType, SEMANTIC_SURFACE_TYPES, 'semantic surface type');
  check.enumValue(
    `${path}.constraintStrengthType`,
    ref.constraintStrengthType,
    CONSTRAINT_STRENGTH_TYPES,
    'constraint strength type',
  );
  check.identifier(`${path}.materialInstanceId`, ref.materialInstanceId);
  validateVertexStreamCompletionPlan(check, `${path}.vertexStreamCompletionPlan`, ref.vertexStreamCompletionPlan);
  validateTextureCompilationPlan(check, `${path}.textureCompilationPlan`, ref.textureCompilationPlan);
  if (check.arrayValue(`${path}.compiledTexturePaths`, ref.compiledTexturePaths, { minLength: 0, maxLength: 32 })) {
    const paths = [];
    for (let index = 0; index < ref.compiledTexturePaths.length; index += 1) {
      if (check.relativePath(`${path}.compiledTexturePaths[${index}]`, ref.compiledTexturePaths[index])) {
        paths.push(ref.compiledTexturePaths[index]);
      }
    }
    if (Array.isArray(ref.textureCompilationPlan)) {
      const planned = uniqueSorted(
        ref.textureCompilationPlan
          .filter((entry) => isPlainObject(entry) && entry.artifactOutputType === 'File')
          .map((entry) => entry.outputPath)
          .filter((entry) => typeof entry === 'string'),
      );
      const declared = uniqueSorted(paths);
      if (planned.join('|') !== declared.join('|')) {
        check.fail(
          `${path}.compiledTexturePaths`,
          'compiledTexturePaths must exactly match the texture compilation plan outputs',
          'COMPILED_TEXTURE_PATH_MISMATCH',
        );
      }
    }
  }
  return isPlainObject(ref) ? ref : null;
}

function validateSeamFusion(check, path, fusion) {
  if (!check.objectExact(path, fusion, SEAM_FUSION_KEYS)) {
    return;
  }
  check.identifier(`${path}.seamId`, fusion.seamId);
  check.enumValue(`${path}.seamDomainType`, fusion.seamDomainType, FUSION_DOMAIN_TYPES, 'fusion domain type');
  check.numberValue(`${path}.layerDepth`, fusion.layerDepth, { min: 0, max: MAX_SCENE_DEPTH, integer: true });
  if (check.arrayValue(`${path}.regionIds`, fusion.regionIds, { minLength: 2, maxLength: 2 })) {
    const [left, right] = fusion.regionIds;
    check.identifier(`${path}.regionIds[0]`, left);
    check.identifier(`${path}.regionIds[1]`, right);
    if (typeof left === 'string' && typeof right === 'string' && compareText(left, right) >= 0) {
      check.fail(`${path}.regionIds`, 'regionIds must be a strictly ascending unique pair', 'SEAM_PAIR_NOT_ORDERED');
    }
  }
  check.numberValue(`${path}.blendBufferMeters`, fusion.blendBufferMeters, {
    min: 0,
    max: 500,
    exclusiveMin: true,
  });
  check.numberValue(`${path}.blendWidthMeters`, fusion.blendWidthMeters, {
    min: 0,
    max: 500,
    exclusiveMin: true,
  });
  if (
    typeof fusion.blendWidthMeters === 'number' &&
    typeof fusion.blendBufferMeters === 'number' &&
    fusion.blendWidthMeters > fusion.blendBufferMeters + 1e-9
  ) {
    check.fail(
      `${path}.blendWidthMeters`,
      'fusion must write only inside the shared blend buffer',
      'BLEND_WIDTH_EXCEEDS_BUFFER',
    );
  }
  check.numberValue(`${path}.boundarySampleCount`, fusion.boundarySampleCount, {
    min: 1,
    max: 100000,
    integer: true,
  });
  if (check.arrayValue(`${path}.sharedArchetypeIds`, fusion.sharedArchetypeIds, { minLength: 0, maxLength: 64 })) {
    const seen = new Set();
    for (let index = 0; index < fusion.sharedArchetypeIds.length; index += 1) {
      const entry = fusion.sharedArchetypeIds[index];
      if (!check.stringValue(`${path}.sharedArchetypeIds[${index}]`, entry, { minLength: 1, maxLength: 160 })) {
        continue;
      }
      if (seen.has(entry)) {
        check.fail(`${path}.sharedArchetypeIds[${index}]`, `duplicate archetype "${entry}"`, 'DUPLICATE_ENTRY');
      }
      seen.add(entry);
    }
  }
  check.numericRecord(`${path}.metrics`, fusion.metrics);
}

function validateRegionNode(check, path, region) {
  if (!check.objectExact(path, region, REGION_KEYS)) {
    return null;
  }
  check.identifier(`${path}.regionId`, region.regionId);
  if (region.parentRegionId !== null) {
    check.identifier(`${path}.parentRegionId`, region.parentRegionId);
  }
  check.numberValue(`${path}.depth`, region.depth, { min: 0, max: MAX_SCENE_DEPTH, integer: true });
  check.enumValue(`${path}.regionRoleType`, region.regionRoleType, REGION_ROLE_TYPES, 'region role type');
  if (region.biomeType !== null) {
    check.enumValue(`${path}.biomeType`, region.biomeType, BIOME_TYPES, 'biome type');
  }
  check.stringValue(`${path}.regionName`, region.regionName, { minLength: 1, maxLength: 160 });
  validateSpatialFootprint(check, `${path}.spatialFootprint`, region.spatialFootprint);
  for (const field of ['neighborRegionIds', 'childRegionIds']) {
    if (check.arrayValue(`${path}.${field}`, region[field], { minLength: 0, maxLength: 256 })) {
      const seen = new Set();
      for (let index = 0; index < region[field].length; index += 1) {
        const entry = region[field][index];
        if (!check.identifier(`${path}.${field}[${index}]`, entry)) {
          continue;
        }
        if (seen.has(entry)) {
          check.fail(`${path}.${field}[${index}]`, `duplicate regionId "${entry}"`, 'DUPLICATE_ENTRY');
        }
        seen.add(entry);
      }
    }
  }
  check.enumValue(`${path}.topDownStatusType`, region.topDownStatusType, WORK_STATUS_TYPES, 'work status type');
  check.enumValue(
    `${path}.bottomUpFusionStatusType`,
    region.bottomUpFusionStatusType,
    WORK_STATUS_TYPES,
    'work status type',
  );
  if (region.rough3cFlowIntent !== null) {
    validateRough3cFlowIntent(check, `${path}.rough3cFlowIntent`, region.rough3cFlowIntent);
  }
  check.jsonValue(`${path}.environmentPayload`, region.environmentPayload);

  const facts = {
    region,
    path,
    entityIds: new Set(),
    entities: [],
    declarations: [],
    declarationById: new Map(),
    refs: [],
  };

  if (check.arrayValue(`${path}.geometryEntities`, region.geometryEntities, { minLength: 0, maxLength: MAX_LEVEL_COLLECTION_ENTRIES })) {
    for (let index = 0; index < region.geometryEntities.length; index += 1) {
      const entityPath = `${path}.geometryEntities[${index}]`;
      const entity = validateGeometryEntity(check, entityPath, region.geometryEntities[index]);
      if (!entity) {
        continue;
      }
      facts.entityIds.add(entity.entityId);
      facts.entities.push(entity);
      if (typeof entity.regionId === 'string' && typeof region.regionId === 'string' && entity.regionId !== region.regionId) {
        check.fail(
          `${entityPath}.regionId`,
          `entity regionId must match its owning region "${region.regionId}"`,
          'ENTITY_REGION_MISMATCH',
        );
      }
    }
    const seenEntityIds = new Set();
    for (const entity of facts.entities) {
      if (seenEntityIds.has(entity.entityId)) {
        check.fail(`${path}.geometryEntities`, `duplicate entityId "${entity.entityId}"`, 'DUPLICATE_ENTITY_ID');
      }
      seenEntityIds.add(entity.entityId);
    }
  }

  if (check.arrayValue(`${path}.materialDeclarations`, region.materialDeclarations, { minLength: 0, maxLength: MAX_LEVEL_COLLECTION_ENTRIES })) {
    for (let index = 0; index < region.materialDeclarations.length; index += 1) {
      const declarationPath = `${path}.materialDeclarations[${index}]`;
      const declaration = validateMaterialDeclaration(check, declarationPath, region.materialDeclarations[index]);
      if (!declaration) {
        continue;
      }
      facts.declarations.push(declaration);
      facts.declarationById.set(declaration.declarationId, declaration);
      if (!facts.entityIds.has(declaration.entityId)) {
        check.fail(
          `${declarationPath}.entityId`,
          `declaration references entity "${declaration.entityId}" that is not owned by region "${region.regionId}"`,
          'DECLARATION_ENTITY_UNKNOWN',
        );
      }
    }
    const seenDeclarationIds = new Set();
    for (const declaration of facts.declarations) {
      if (seenDeclarationIds.has(declaration.declarationId)) {
        check.fail(`${path}.materialDeclarations`, `duplicate declarationId "${declaration.declarationId}"`, 'DUPLICATE_DECLARATION_ID');
      }
      seenDeclarationIds.add(declaration.declarationId);
    }
  }

  if (check.arrayValue(`${path}.compiledLookDevRefs`, region.compiledLookDevRefs, { minLength: 0, maxLength: MAX_LEVEL_COLLECTION_ENTRIES })) {
    for (let index = 0; index < region.compiledLookDevRefs.length; index += 1) {
      const ref = validateCompiledLookDevRef(check, `${path}.compiledLookDevRefs[${index}]`, region.compiledLookDevRefs[index]);
      if (!ref) {
        continue;
      }
      facts.refs.push(ref);
      const declaration = facts.declarationById.get(ref.declarationId);
      if (!declaration) {
        check.fail(
          `${path}.compiledLookDevRefs[${index}].declarationId`,
          `compiled ref references unknown declaration "${ref.declarationId}"`,
          'COMPILED_REF_DECLARATION_UNKNOWN',
        );
      } else {
        if (ref.entityId !== declaration.entityId) {
          check.fail(
            `${path}.compiledLookDevRefs[${index}].entityId`,
            'compiled ref entityId must match its declaration',
            'COMPILED_REF_ENTITY_MISMATCH',
          );
        }
        if (ref.materialArchetypeId !== declaration.materialArchetypeId) {
          check.fail(
            `${path}.compiledLookDevRefs[${index}].materialArchetypeId`,
            'compiled ref archetype must match its declaration',
            'COMPILED_REF_ARCHETYPE_MISMATCH',
          );
        }
        if (ref.constraintStrengthType !== declaration.constraintStrengthType) {
          check.fail(
            `${path}.compiledLookDevRefs[${index}].constraintStrengthType`,
            'compiled ref constraint strength must match its declaration',
            'COMPILED_REF_CONSTRAINT_MISMATCH',
          );
        }
      }
    }
    const seenRefIds = new Set();
    const seenDeclarationRefs = new Set();
    for (const ref of facts.refs) {
      if (seenRefIds.has(ref.compiledRefId)) {
        check.fail(`${path}.compiledLookDevRefs`, `duplicate compiledRefId "${ref.compiledRefId}"`, 'DUPLICATE_COMPILED_REF');
      }
      seenRefIds.add(ref.compiledRefId);
      if (seenDeclarationRefs.has(ref.declarationId)) {
        check.fail(
          `${path}.compiledLookDevRefs`,
          `declaration "${ref.declarationId}" has more than one compiled ref`,
          'DUPLICATE_COMPILED_REF',
        );
      }
      seenDeclarationRefs.add(ref.declarationId);
    }
  }

  if (check.arrayValue(`${path}.seamFusions`, region.seamFusions, { minLength: 0, maxLength: MAX_LEVEL_COLLECTION_ENTRIES })) {
    const seenSeamIds = new Set();
    for (let index = 0; index < region.seamFusions.length; index += 1) {
      const fusionPath = `${path}.seamFusions[${index}]`;
      const fusion = region.seamFusions[index];
      validateSeamFusion(check, fusionPath, fusion);
      if (!isPlainObject(fusion) || typeof fusion.seamId !== 'string') {
        continue;
      }
      if (seenSeamIds.has(fusion.seamId)) {
        check.fail(`${fusionPath}.seamId`, `duplicate seamId "${fusion.seamId}"`, 'DUPLICATE_SEAM_ID');
      }
      seenSeamIds.add(fusion.seamId);
      if (Array.isArray(fusion.regionIds) && typeof region.regionId === 'string' && !fusion.regionIds.includes(region.regionId)) {
        check.fail(
          `${fusionPath}.regionIds`,
          `seam fusion must reference its owning region "${region.regionId}"`,
          'SEAM_REGION_MISMATCH',
        );
      }
    }
  }

  return facts;
}

function validateCompileSummary(check, path, summary) {
  if (summary === null) {
    return;
  }
  if (
    !check.objectExact(path, summary, [
      'totalCompilationRequests',
      'compileCacheHits',
      'uniqueCompilationCount',
      'compiledTextureCount',
      'vertexStreamCompletionCount',
    ])
  ) {
    return;
  }
  for (const field of [
    'totalCompilationRequests',
    'compileCacheHits',
    'uniqueCompilationCount',
    'compiledTextureCount',
    'vertexStreamCompletionCount',
  ]) {
    check.numberValue(`${path}.${field}`, summary[field], { min: 0, max: 10000000, integer: true });
  }
  if (
    Number.isInteger(summary.totalCompilationRequests) &&
    Number.isInteger(summary.compileCacheHits) &&
    Number.isInteger(summary.uniqueCompilationCount) &&
    summary.compileCacheHits + summary.uniqueCompilationCount !== summary.totalCompilationRequests
  ) {
    check.fail(
      `${path}.compileCacheHits`,
      'compileCacheHits + uniqueCompilationCount must equal totalCompilationRequests',
      'COMPILE_CACHE_ACCOUNTING_MISMATCH',
    );
  }
}

function crossCheckRegionGraph(check, regions, rootRegionId) {
  const byId = new Map();
  for (const region of regions) {
    if (!isPlainObject(region) || typeof region.regionId !== 'string') {
      continue;
    }
    if (byId.has(region.regionId)) {
      check.fail('$.regions', `duplicate regionId "${region.regionId}"`, 'DUPLICATE_REGION_ID');
      continue;
    }
    byId.set(region.regionId, region);
  }
  if (byId.size === 0) {
    return;
  }
  const root = byId.get(rootRegionId);
  if (!root) {
    check.fail('$.rootRegionId', `rootRegionId "${rootRegionId}" is not present in regions`, 'ROOT_REGION_MISSING');
    return;
  }
  if (root.parentRegionId !== null) {
    check.fail('$.regions', 'the root region must have parentRegionId = null', 'ROOT_PARENT_NOT_NULL');
  }
  if (root.depth !== 0) {
    check.fail('$.regions', 'the root region must sit at depth 0', 'ROOT_DEPTH_NOT_ZERO');
  }
  let rootCount = 0;
  for (const region of byId.values()) {
    if (region.parentRegionId === null) {
      rootCount += 1;
    } else if (!byId.has(region.parentRegionId)) {
      check.fail(
        `$.regions.${region.regionId}.parentRegionId`,
        `parent region "${region.parentRegionId}" does not exist`,
        'PARENT_REGION_MISSING',
      );
    }
  }
  if (rootCount !== 1) {
    check.fail('$.regions', `exactly one root region is allowed, found ${rootCount}`, 'MULTIPLE_ROOTS');
  }

  for (const region of byId.values()) {
    const parent = region.parentRegionId === null ? null : byId.get(region.parentRegionId);
    if (parent) {
      if (region.depth !== parent.depth + 1) {
        check.fail(
          `$.regions.${region.regionId}.depth`,
          `region depth must equal parent depth + 1 (${parent.depth + 1})`,
          'DEPTH_INCONSISTENT',
        );
      }
      if (!Array.isArray(parent.childRegionIds) || !parent.childRegionIds.includes(region.regionId)) {
        check.fail(
          `$.regions.${parent.regionId}.childRegionIds`,
          `parent must list child region "${region.regionId}"`,
          'CHILD_LINK_MISSING',
        );
      }
    }
    if (Array.isArray(region.childRegionIds)) {
      for (const childId of region.childRegionIds) {
        const child = byId.get(childId);
        if (!child) {
          check.fail(
            `$.regions.${region.regionId}.childRegionIds`,
            `child region "${childId}" does not exist`,
            'CHILD_REGION_MISSING',
          );
          continue;
        }
        if (child.parentRegionId !== region.regionId) {
          check.fail(
            `$.regions.${region.regionId}.childRegionIds`,
            `child region "${childId}" does not point back to its parent`,
            'CHILD_LINK_INCONSISTENT',
          );
        }
      }
    }
    if (Array.isArray(region.neighborRegionIds)) {
      for (const neighborId of region.neighborRegionIds) {
        const neighbor = byId.get(neighborId);
        if (!neighbor) {
          check.fail(
            `$.regions.${region.regionId}.neighborRegionIds`,
            `neighbour region "${neighborId}" does not exist`,
            'NEIGHBOUR_REGION_MISSING',
          );
          continue;
        }
        if (neighborId === region.regionId) {
          check.fail(
            `$.regions.${region.regionId}.neighborRegionIds`,
            'a region must not be its own neighbour',
            'SELF_NEIGHBOUR',
          );
          continue;
        }
        if (neighbor.depth !== region.depth) {
          check.fail(
            `$.regions.${region.regionId}.neighborRegionIds`,
            `neighbour "${neighborId}" must live at the same depth`,
            'NEIGHBOUR_DEPTH_MISMATCH',
          );
        }
        if (region.parentRegionId !== null && (neighborId === region.parentRegionId || region.regionId === neighbor.parentRegionId)) {
          check.fail(
            `$.regions.${region.regionId}.neighborRegionIds`,
            'parent/child regions must not be declared as neighbours',
            'NEIGHBOUR_IS_RELATIVE',
          );
        }
        if (!Array.isArray(neighbor.neighborRegionIds) || !neighbor.neighborRegionIds.includes(region.regionId)) {
          check.fail(
            `$.regions.${neighborId}.neighborRegionIds`,
            `neighbour relation must be symmetric with "${region.regionId}"`,
            'NEIGHBOUR_ASYMMETRIC',
          );
        }
      }
    }
  }

  const reachable = new Set();
  const queue = [rootRegionId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (reachable.has(current)) {
      check.fail(`$.regions.${current}`, 'region graph contains a cycle or duplicated traversal', 'REGION_GRAPH_CYCLE');
      continue;
    }
    reachable.add(current);
    const region = byId.get(current);
    if (!region || !Array.isArray(region.childRegionIds)) {
      continue;
    }
    for (const childId of region.childRegionIds) {
      queue.push(childId);
    }
  }
  if (reachable.size !== byId.size) {
    const unreachable = [...byId.keys()].filter((regionId) => !reachable.has(regionId)).sort(compareText);
    check.fail(
      '$.regions',
      `regions unreachable from the root: ${unreachable.join(', ')}`,
      'UNREACHABLE_REGION',
    );
  }
}

export function validateSceneHierarchyIR(value, options = {}) {
  const maxMasterMaterialArchetypes =
    options.maxMasterMaterialArchetypes ?? DEFAULT_MAX_MASTER_MATERIAL_ARCHETYPES;
  const check = new SchemaCheck(SCENE_HIERARCHY_IR_SCHEMA);
  if (!check.objectExact('$', value, SCENE_HIERARCHY_KEYS)) {
    return check.result();
  }
  check.expectSchemaType('$.schemaType', value.schemaType, SCENE_HIERARCHY_IR_SCHEMA);
  check.schemaVersion('$.schemaVersion', value.schemaVersion);
  check.identifier('$.sceneId', value.sceneId);
  check.enumValue('$.stageType', value.stageType, SCENE_STAGE_TYPES, 'scene stage type');
  check.enumValue('$.styleType', value.styleType, STYLE_TYPES, 'style type');
  check.identifier('$.rootRegionId', value.rootRegionId);
  check.hashValue('$.contentHash', value.contentHash, { nullable: true });
  validateCompileSummary(check, '$.compileSummary', value.compileSummary);

  // The 3C spec must never be locked in before the sculpted geometry is frozen,
  // and the non-canonical `grounded3cSpec` spelling is rejected outright.
  if (Object.prototype.hasOwnProperty.call(value, 'grounded3cSpec')) {
    check.fail(
      '$.grounded3cSpec',
      'non-canonical key: use grounded3CSpec, and only after the sculpted scene is frozen',
      'NON_CANONICAL_3C_KEY',
    );
  }
  const has3cSpec = Object.prototype.hasOwnProperty.call(value, 'grounded3CSpec');
  if (has3cSpec) {
    const allowedStages = ['Calibrated3CScene', 'CompiledLookDevScene'];
    if (!allowedStages.includes(value.stageType)) {
      check.fail(
        '$.grounded3CSpec',
        `stageType "${value.stageType}" must not lock a Grounded3CSpec: the 3C truth is calibrated only after the sculpted geometry scene is frozen`,
        'PREMATURE_3C_SPEC',
      );
    } else {
      const nested = validateGrounded3CSpec(value.grounded3CSpec);
      if (!nested.ok) {
        for (const error of nested.errors) {
          check.fail(`$.grounded3CSpec${error.path.slice(1)}`, error.message, error.code);
        }
      }
    }
  }

  if (value.stageType === 'SculptedGeometryScene' && value.contentHash === null) {
    check.fail(
      '$.contentHash',
      'a frozen SculptedGeometryScene must carry its content hash so the Grounded3CSpec can anchor to it',
      'SCULPTED_HASH_REQUIRED',
    );
  }
  if (value.compileSummary !== null && value.stageType !== 'CompiledLookDevScene') {
    check.fail(
      '$.compileSummary',
      'compileSummary is only valid on a CompiledLookDevScene',
      'COMPILE_SUMMARY_STAGE_MISMATCH',
    );
  }

  const regionFacts = [];
  if (check.arrayValue('$.regions', value.regions, { minLength: 1, maxLength: 4096 })) {
    for (let index = 0; index < value.regions.length; index += 1) {
      const facts = validateRegionNode(check, `$.regions[${index}]`, value.regions[index]);
      if (facts) {
        regionFacts.push(facts);
      }
    }
    crossCheckRegionGraph(check, value.regions, value.rootRegionId);
  }

  const rootFacts = regionFacts.find((facts) => facts.region.regionId === value.rootRegionId) ?? null;
  const stageType = value.stageType;

  // Stage 1: whitebox partitions only, soft 3C intent everywhere, no lock-in.
  if (stageType === 'BlockoutScene') {
    for (const facts of regionFacts) {
      if (facts.region.rough3cFlowIntent === null) {
        check.fail(
          `${facts.path}.rough3cFlowIntent`,
          'a BlockoutScene region must carry a soft rough3cFlowIntent (3C is only a soft constraint at this stage)',
          'ROUGH_3C_INTENT_REQUIRED',
        );
      }
      if (facts.entities.length > 0) {
        check.fail(
          `${facts.path}.geometryEntities`,
          'a BlockoutScene must not place asset instances yet',
          'BLOCKOUT_ENTITY_FORBIDDEN',
        );
      }
      if (facts.declarations.length > 0 || facts.refs.length > 0) {
        check.fail(
          `${facts.path}.materialDeclarations`,
          'a BlockoutScene must not declare materials or compiled look-dev refs',
          'BLOCKOUT_MATERIAL_FORBIDDEN',
        );
      }
    }
  }

  if (stageType === 'SculptedGeometryScene' || stageType === 'DeclaredMaterialScene' || stageType === 'CompiledLookDevScene') {
    if (!rootFacts) {
      check.fail('$.rootRegionId', 'L0 world region is required to carry the sun and sky', 'ROOT_REGION_MISSING');
    } else {
      const payload = rootFacts.region.environmentPayload;
      if (!isPlainObject(payload)) {
        check.fail(
          `${rootFacts.path}.environmentPayload`,
          'L0 world region must carry an environment payload with sun and sky',
          'L0_ENVIRONMENT_REQUIRED',
        );
      } else {
        validateSunAndSky(check, `${rootFacts.path}.environmentPayload`, payload);
      }
    }
    for (const facts of regionFacts) {
      for (let index = 0; index < facts.entities.length; index += 1) {
        const entity = facts.entities[index];
        if (entity.geometryOnly !== true) {
          check.fail(
            `${facts.path}.geometryEntities[${index}].geometryOnly`,
            'all sculpted geometry entities must remain geometry-only',
            'GEOMETRY_ONLY_VIOLATED',
          );
        }
        if (entity.textureInputTypes.length > 0) {
          check.fail(
            `${facts.path}.geometryEntities[${index}].textureInputTypes`,
            'a geometry-only entity must not hard-code texture inputs',
            'GEOMETRY_ONLY_VIOLATED',
          );
        }
      }
    }
  }

  if (stageType === 'SculptedGeometryScene') {
    for (const facts of regionFacts) {
      if (facts.declarations.length > 0) {
        check.fail(
          `${facts.path}.materialDeclarations`,
          'material declarations belong to Stage 3B and must not exist in a SculptedGeometryScene',
          'PREMATURE_MATERIAL_DECLARATION',
        );
      }
      if (facts.refs.length > 0) {
        check.fail(
          `${facts.path}.compiledLookDevRefs`,
          'compiled look-dev refs belong to Stage 4 and must not exist in a SculptedGeometryScene',
          'PREMATURE_COMPILED_REF',
        );
      }
      if (facts.entities.some((entity) => entity.declaredMaterialArchetypeId !== null)) {
        check.fail(
          `${facts.path}.geometryEntities`,
          'a SculptedGeometryScene must not bind material archetypes yet',
          'PREMATURE_MATERIAL_BINDING',
        );
      }
    }
  }

  if (stageType === 'DeclaredMaterialScene') {
    const archetypes = new Set();
    for (const facts of regionFacts) {
      if (facts.refs.length > 0) {
        check.fail(
          `${facts.path}.compiledLookDevRefs`,
          'compiled look-dev refs belong to Stage 4 and must not exist in a DeclaredMaterialScene',
          'PREMATURE_COMPILED_REF',
        );
      }
      const declarationsByEntity = new Map();
      for (const declaration of facts.declarations) {
        archetypes.add(declaration.materialArchetypeId);
        if (!declarationsByEntity.has(declaration.entityId)) {
          declarationsByEntity.set(declaration.entityId, []);
        }
        declarationsByEntity.get(declaration.entityId).push(declaration);
      }
      for (let index = 0; index < facts.entities.length; index += 1) {
        const entity = facts.entities[index];
        const declarations = declarationsByEntity.get(entity.entityId) ?? [];
        if (declarations.length === 0) {
          check.fail(
            `${facts.path}.geometryEntities[${index}]`,
            `entity "${entity.entityId}" has no material declaration: every geometry slot must be declared`,
            'MATERIAL_DECLARATION_MISSING',
          );
          continue;
        }
        if (entity.declaredMaterialArchetypeId === null) {
          check.fail(
            `${facts.path}.geometryEntities[${index}].declaredMaterialArchetypeId`,
            `entity "${entity.entityId}" must bind the archetype declared for its slots`,
            'MATERIAL_BINDING_MISSING',
          );
        } else if (!declarations.some((declaration) => declaration.materialArchetypeId === entity.declaredMaterialArchetypeId)) {
          check.fail(
            `${facts.path}.geometryEntities[${index}].declaredMaterialArchetypeId`,
            `entity "${entity.entityId}" binds an archetype that no declaration of the entity uses`,
            'MATERIAL_BINDING_MISMATCH',
          );
        }
      }
      if (facts.entities.length > 0 && facts.declarations.length === 0) {
        check.fail(
          `${facts.path}.materialDeclarations`,
          'a region with geometry entities must declare its materials',
          'MATERIAL_DECLARATION_MISSING',
        );
      }
    }
    if (archetypes.size > maxMasterMaterialArchetypes) {
      check.fail(
        '$.regions',
        `L0 master material archetypes must converge to <= ${maxMasterMaterialArchetypes}, found ${archetypes.size}`,
        'ARCHETYPE_BUDGET_EXCEEDED',
      );
    }
  }

  if (stageType === 'CompiledLookDevScene') {
    let totalDeclarations = 0;
    let totalRefs = 0;
    let vertexStreamCompletionCount = 0;
    const cacheKeys = new Map();
    const texturePaths = new Set();
    for (const facts of regionFacts) {
      totalDeclarations += facts.declarations.length;
      totalRefs += facts.refs.length;
      const declared = new Set(facts.declarations.map((declaration) => declaration.declarationId));
      const covered = new Set(facts.refs.map((ref) => ref.declarationId));
      for (const declarationId of declared) {
        if (!covered.has(declarationId)) {
          check.fail(
            `${facts.path}.compiledLookDevRefs`,
            `declaration "${declarationId}" has no compiled look-dev product`,
            'COMPILED_REF_MISSING',
          );
        }
      }
      for (const ref of facts.refs) {
        cacheKeys.set(ref.compileCacheKey, (cacheKeys.get(ref.compileCacheKey) ?? 0) + 1);
        if (ref.vertexStreamCompletionPlan.missingStreamTypes.length > 0) {
          vertexStreamCompletionCount += 1;
        }
        for (const path of ref.compiledTexturePaths) {
          texturePaths.add(path);
        }
        if (facts.entities.length === 0) {
          check.fail(
            `${facts.path}.compiledLookDevRefs`,
            'a region without geometry entities must not hold compiled refs',
            'COMPILED_REF_ORPHAN',
          );
        }
      }
      for (let index = 0; index < facts.entities.length; index += 1) {
        const entity = facts.entities[index];
        if (entity.declaredMaterialArchetypeId === null) {
          check.fail(
            `${facts.path}.geometryEntities[${index}].declaredMaterialArchetypeId`,
            'a compiled look-dev scene must bind every entity to a declared archetype',
            'MATERIAL_BINDING_MISSING',
          );
        }
      }
    }
    if (value.compileSummary !== null && isPlainObject(value.compileSummary)) {
      const summary = value.compileSummary;
      if (summary.totalCompilationRequests !== totalDeclarations) {
        check.fail(
          '$.compileSummary.totalCompilationRequests',
          `must equal the number of material declarations (${totalDeclarations})`,
          'COMPILE_CACHE_ACCOUNTING_MISMATCH',
        );
      }
      if (summary.uniqueCompilationCount !== cacheKeys.size) {
        check.fail(
          '$.compileSummary.uniqueCompilationCount',
          `must equal the number of distinct compile cache keys (${cacheKeys.size})`,
          'COMPILE_CACHE_ACCOUNTING_MISMATCH',
        );
      }
      if (summary.compileCacheHits !== totalDeclarations - cacheKeys.size) {
        check.fail(
          '$.compileSummary.compileCacheHits',
          'must equal totalCompilationRequests - uniqueCompilationCount',
          'COMPILE_CACHE_ACCOUNTING_MISMATCH',
        );
      }
      if (summary.compiledTextureCount !== texturePaths.size) {
        check.fail(
          '$.compileSummary.compiledTextureCount',
          `must equal the number of distinct compiled texture outputs (${texturePaths.size})`,
          'COMPILE_CACHE_ACCOUNTING_MISMATCH',
        );
      }
      if (summary.vertexStreamCompletionCount !== vertexStreamCompletionCount) {
        check.fail(
          '$.compileSummary.vertexStreamCompletionCount',
          `must equal the number of refs that needed vertex stream completion (${vertexStreamCompletionCount})`,
          'COMPILE_CACHE_ACCOUNTING_MISMATCH',
        );
      }
    } else {
      check.fail('$.compileSummary', 'a CompiledLookDevScene must carry its compile summary', 'COMPILE_SUMMARY_REQUIRED');
    }
    if (totalRefs !== totalDeclarations) {
      check.fail(
        '$.regions',
        'every material declaration must map to exactly one compiled look-dev ref',
        'COMPILED_REF_COVERAGE_MISMATCH',
      );
    }
  }

  return check.result();
}

export function assertValidSceneHierarchyIR(value, label = 'SceneHierarchyIR', options = {}) {
  return assertSchemaResult(validateSceneHierarchyIR(value, options), label);
}

/* ------------------------------------------------------------------------- */
/* Grounded3CSpec                                                             */
/* ------------------------------------------------------------------------- */

const GROUNDED_3C_SPEC_KEYS = [
  'schemaType',
  'schemaVersion',
  'specId',
  'sceneId',
  'sourceStageType',
  'sculptedSceneContentHash',
  'locomotion',
  'camera',
  'collision',
  'evidence',
];

export function validateGrounded3CSpec(value) {
  const check = new SchemaCheck(GROUNDED_3C_SPEC_SCHEMA);
  if (!check.objectExact('$', value, GROUNDED_3C_SPEC_KEYS)) {
    return check.result();
  }
  check.expectSchemaType('$.schemaType', value.schemaType, GROUNDED_3C_SPEC_SCHEMA);
  check.schemaVersion('$.schemaVersion', value.schemaVersion);
  check.identifier('$.specId', value.specId);
  check.identifier('$.sceneId', value.sceneId);
  check.literal('$.sourceStageType', value.sourceStageType, 'SculptedGeometryScene');

  if (typeof value.sculptedSceneContentHash !== 'string' || !HASH_PATTERN.test(value.sculptedSceneContentHash)) {
    check.fail(
      '$.sculptedSceneContentHash',
      'a Grounded3CSpec must be permanently anchored to the frozen sculpted scene content hash (64 lowercase hex)',
      'SCULPTED_HASH_ANCHOR_REQUIRED',
    );
  }
  if (value.sculptedSceneContentHash === '0'.repeat(64)) {
    check.fail('$.sculptedSceneContentHash', 'anchor hash must not be a zero placeholder', 'HASH_PLACEHOLDER');
  }

  if (
    check.objectExact('$.locomotion', value.locomotion, [
      'walkSpeedMetersPerSecond',
      'runSpeedMetersPerSecond',
      'sprintSpeedMetersPerSecond',
      'jumpApexHeightMeters',
      'jumpForwardDistanceMeters',
      'coyoteTimeSeconds',
      'airControlFactor',
      'stepHeightMeters',
      'slopeLimitDegrees',
      'groundSnapDistanceMeters',
    ])
  ) {
    const locomotion = value.locomotion;
    check.numberValue('$.locomotion.walkSpeedMetersPerSecond', locomotion.walkSpeedMetersPerSecond, { min: 0.5, max: 4 });
    check.numberValue('$.locomotion.runSpeedMetersPerSecond', locomotion.runSpeedMetersPerSecond, { min: 0.5, max: 12 });
    check.numberValue('$.locomotion.sprintSpeedMetersPerSecond', locomotion.sprintSpeedMetersPerSecond, { min: 0.5, max: 18 });
    check.numberValue('$.locomotion.jumpApexHeightMeters', locomotion.jumpApexHeightMeters, { min: 0.4, max: 4 });
    check.numberValue('$.locomotion.jumpForwardDistanceMeters', locomotion.jumpForwardDistanceMeters, { min: 1, max: 14 });
    check.numberValue('$.locomotion.coyoteTimeSeconds', locomotion.coyoteTimeSeconds, { min: 0.02, max: 0.5 });
    check.numberValue('$.locomotion.airControlFactor', locomotion.airControlFactor, { min: 0, max: 1 });
    check.numberValue('$.locomotion.stepHeightMeters', locomotion.stepHeightMeters, { min: 0.1, max: 1.2 });
    check.numberValue('$.locomotion.slopeLimitDegrees', locomotion.slopeLimitDegrees, { min: 5, max: 65 });
    check.numberValue('$.locomotion.groundSnapDistanceMeters', locomotion.groundSnapDistanceMeters, { min: 0.05, max: 1.5 });

    if (locomotion.runSpeedMetersPerSecond < locomotion.walkSpeedMetersPerSecond) {
      check.fail('$.locomotion.runSpeedMetersPerSecond', 'run speed must be >= walk speed', 'LOCOMOTION_INCONSISTENT');
    }
    if (locomotion.sprintSpeedMetersPerSecond < locomotion.runSpeedMetersPerSecond) {
      check.fail('$.locomotion.sprintSpeedMetersPerSecond', 'sprint speed must be >= run speed', 'LOCOMOTION_INCONSISTENT');
    }
    if (locomotion.jumpApexHeightMeters <= locomotion.stepHeightMeters) {
      check.fail('$.locomotion.jumpApexHeightMeters', 'jump apex must exceed step height', 'LOCOMOTION_INCONSISTENT');
    }
    if (locomotion.jumpForwardDistanceMeters < locomotion.runSpeedMetersPerSecond * 0.35) {
      check.fail(
        '$.locomotion.jumpForwardDistanceMeters',
        'jump forward distance must be consistent with run speed',
        'LOCOMOTION_INCONSISTENT',
      );
    }
  }

  if (
    check.objectExact('$.camera', value.camera, [
      'followDistanceMeters',
      'followHeightMeters',
      'pitchMinDegrees',
      'pitchMaxDegrees',
      'fieldOfViewDegrees',
      'collisionProbeRadiusMeters',
      'shoulderOffsetMeters',
      'smoothingHalfLifeSeconds',
    ])
  ) {
    const camera = value.camera;
    check.numberValue('$.camera.followDistanceMeters', camera.followDistanceMeters, { min: 1, max: 20 });
    check.numberValue('$.camera.followHeightMeters', camera.followHeightMeters, { min: 0.2, max: 10 });
    check.numberValue('$.camera.pitchMinDegrees', camera.pitchMinDegrees, { min: -89, max: 0 });
    check.numberValue('$.camera.pitchMaxDegrees', camera.pitchMaxDegrees, { min: 1, max: 89 });
    check.numberValue('$.camera.fieldOfViewDegrees', camera.fieldOfViewDegrees, { min: 40, max: 140 });
    check.numberValue('$.camera.collisionProbeRadiusMeters', camera.collisionProbeRadiusMeters, { min: 0.1, max: 2 });
    check.numberValue('$.camera.shoulderOffsetMeters', camera.shoulderOffsetMeters, { min: 0, max: 2 });
    check.numberValue('$.camera.smoothingHalfLifeSeconds', camera.smoothingHalfLifeSeconds, { min: 0.01, max: 1 });
    if (camera.pitchMinDegrees >= camera.pitchMaxDegrees) {
      check.fail('$.camera.pitchMinDegrees', 'pitchMinDegrees must be lower than pitchMaxDegrees', 'CAMERA_INCONSISTENT');
    }
  }

  if (
    check.objectExact('$.collision', value.collision, [
      'capsuleRadiusMeters',
      'capsuleHalfHeightMeters',
      'maxClimbAngleDegrees',
      'slideFrictionFactor',
      'groundFrictionFactor',
      'massKilograms',
    ])
  ) {
    const collision = value.collision;
    check.numberValue('$.collision.capsuleRadiusMeters', collision.capsuleRadiusMeters, { min: 0.1, max: 1.5 });
    check.numberValue('$.collision.capsuleHalfHeightMeters', collision.capsuleHalfHeightMeters, { min: 0.3, max: 3 });
    check.numberValue('$.collision.maxClimbAngleDegrees', collision.maxClimbAngleDegrees, { min: 5, max: 70 });
    check.numberValue('$.collision.slideFrictionFactor', collision.slideFrictionFactor, { min: 0, max: 1 });
    check.numberValue('$.collision.groundFrictionFactor', collision.groundFrictionFactor, { min: 0, max: 2 });
    check.numberValue('$.collision.massKilograms', collision.massKilograms, { min: 20, max: 500 });
    if (isPlainObject(value.locomotion)) {
      if (collision.maxClimbAngleDegrees > value.locomotion.slopeLimitDegrees) {
        check.fail(
          '$.collision.maxClimbAngleDegrees',
          'climb angle must not exceed the walkable slope limit',
          'COLLISION_INCONSISTENT',
        );
      }
      if (value.camera?.followHeightMeters < collision.capsuleHalfHeightMeters * 0.5) {
        check.fail(
          '$.camera.followHeightMeters',
          'camera follow height must clear at least half the capsule',
          'CAMERA_INCONSISTENT',
        );
      }
    }
  }

  if (
    check.objectExact('$.evidence', value.evidence, [
      'terrainSampleCount',
      'sampledSlopeDegrees',
      'maxCoverHeightMeters',
      'traversableWidthMeters',
      'landmarkSightlineCount',
      'calibratedFromHash',
    ])
  ) {
    const evidence = value.evidence;
    check.numberValue('$.evidence.terrainSampleCount', evidence.terrainSampleCount, {
      min: 1,
      max: 1000000,
      integer: true,
    });
    check.numberValue('$.evidence.sampledSlopeDegrees', evidence.sampledSlopeDegrees, { min: 0, max: 90 });
    check.numberValue('$.evidence.maxCoverHeightMeters', evidence.maxCoverHeightMeters, { min: 0, max: 5 });
    check.numberValue('$.evidence.traversableWidthMeters', evidence.traversableWidthMeters, {
      min: 0,
      max: 2000,
      exclusiveMin: true,
    });
    check.numberValue('$.evidence.landmarkSightlineCount', evidence.landmarkSightlineCount, {
      min: 0,
      max: 1000,
      integer: true,
    });
    if (evidence.calibratedFromHash !== value.sculptedSceneContentHash) {
      check.fail(
        '$.evidence.calibratedFromHash',
        'calibration evidence must come from the same frozen sculpted scene hash as the spec anchor',
        'EVIDENCE_ANCHOR_MISMATCH',
      );
    }
  }

  return check.result();
}

export function assertValidGrounded3CSpec(value, label = 'Grounded3CSpec') {
  return assertSchemaResult(validateGrounded3CSpec(value), label);
}

/* ------------------------------------------------------------------------- */
/* GameplayCalibration (Op.3A output envelope)                                */
/* ------------------------------------------------------------------------- */

const GAMEPLAY_CALIBRATION_KEYS = [
  'schemaType',
  'schemaVersion',
  'calibrationId',
  'sceneId',
  'grounded3CSpec',
  'gameplayLogicPlan',
  'calibrationMetrics',
];

export function validateGameplayCalibration(value) {
  const check = new SchemaCheck(GAMEPLAY_CALIBRATION_SCHEMA);
  if (!check.objectExact('$', value, GAMEPLAY_CALIBRATION_KEYS)) {
    return check.result();
  }
  check.expectSchemaType('$.schemaType', value.schemaType, GAMEPLAY_CALIBRATION_SCHEMA);
  check.schemaVersion('$.schemaVersion', value.schemaVersion);
  check.identifier('$.calibrationId', value.calibrationId);
  check.identifier('$.sceneId', value.sceneId);

  const specResult = validateGrounded3CSpec(value.grounded3CSpec);
  if (!specResult.ok) {
    for (const error of specResult.errors) {
      check.fail(`$.grounded3CSpec${error.path.slice(1)}`, error.message, error.code);
    }
  } else if (isPlainObject(value.grounded3CSpec) && value.grounded3CSpec.sceneId !== value.sceneId) {
    check.fail('$.grounded3CSpec.sceneId', 'spec sceneId must match the calibration sceneId', 'SCENE_ID_MISMATCH');
  }

  const plan = value.gameplayLogicPlan;
  if (
    check.objectExact('$.gameplayLogicPlan', plan, [
      'checkpoints',
      'traversalRoutes',
      'coverAnchors',
      'hazards',
    ])
  ) {
    if (check.arrayValue('$.gameplayLogicPlan.checkpoints', plan.checkpoints, { minLength: 1, maxLength: 512 })) {
      const seen = new Set();
      for (let index = 0; index < plan.checkpoints.length; index += 1) {
        const path = `$.gameplayLogicPlan.checkpoints[${index}]`;
        const checkpoint = plan.checkpoints[index];
        if (!check.objectExact(path, checkpoint, ['checkpointId', 'regionId', 'purposeType', 'positionMeters'])) {
          continue;
        }
        check.identifier(`${path}.checkpointId`, checkpoint.checkpointId);
        check.identifier(`${path}.regionId`, checkpoint.regionId);
        check.enumValue(`${path}.purposeType`, checkpoint.purposeType, CHECKPOINT_PURPOSE_TYPES, 'checkpoint purpose type');
        check.vector(`${path}.positionMeters`, checkpoint.positionMeters, 3);
        if (seen.has(checkpoint.checkpointId)) {
          check.fail(`${path}.checkpointId`, 'checkpointId must be unique', 'DUPLICATE_ENTRY');
        }
        seen.add(checkpoint.checkpointId);
      }
    }
    if (check.arrayValue('$.gameplayLogicPlan.traversalRoutes', plan.traversalRoutes, { minLength: 0, maxLength: 512 })) {
      const seen = new Set();
      for (let index = 0; index < plan.traversalRoutes.length; index += 1) {
        const path = `$.gameplayLogicPlan.traversalRoutes[${index}]`;
        const route = plan.traversalRoutes[index];
        if (!check.objectExact(path, route, ['routeId', 'fromRegionId', 'toRegionId', 'traversalIntentType', 'requiredMoveModeType'])) {
          continue;
        }
        check.identifier(`${path}.routeId`, route.routeId);
        check.identifier(`${path}.fromRegionId`, route.fromRegionId);
        check.identifier(`${path}.toRegionId`, route.toRegionId);
        check.enumValue(`${path}.traversalIntentType`, route.traversalIntentType, TRAVERSAL_INTENT_TYPES, 'traversal intent type');
        check.enumValue(`${path}.requiredMoveModeType`, route.requiredMoveModeType, MOVE_MODE_TYPES, 'move mode type');
        if (seen.has(route.routeId)) {
          check.fail(`${path}.routeId`, 'routeId must be unique', 'DUPLICATE_ENTRY');
        }
        seen.add(route.routeId);
      }
    }
    if (check.arrayValue('$.gameplayLogicPlan.coverAnchors', plan.coverAnchors, { minLength: 0, maxLength: 512 })) {
      const seen = new Set();
      for (let index = 0; index < plan.coverAnchors.length; index += 1) {
        const path = `$.gameplayLogicPlan.coverAnchors[${index}]`;
        const anchor = plan.coverAnchors[index];
        if (!check.objectExact(path, anchor, ['anchorId', 'entityId', 'coverHeightMeters', 'usableForType'])) {
          continue;
        }
        check.identifier(`${path}.anchorId`, anchor.anchorId);
        check.identifier(`${path}.entityId`, anchor.entityId);
        check.numberValue(`${path}.coverHeightMeters`, anchor.coverHeightMeters, { min: 0, max: 5 });
        check.enumValue(`${path}.usableForType`, anchor.usableForType, COVER_USAGE_TYPES, 'cover usage type');
        if (seen.has(anchor.anchorId)) {
          check.fail(`${path}.anchorId`, 'anchorId must be unique', 'DUPLICATE_ENTRY');
        }
        seen.add(anchor.anchorId);
      }
    }
    if (check.arrayValue('$.gameplayLogicPlan.hazards', plan.hazards, { minLength: 0, maxLength: 512 })) {
      for (let index = 0; index < plan.hazards.length; index += 1) {
        const path = `$.gameplayLogicPlan.hazards[${index}]`;
        const hazard = plan.hazards[index];
        if (!check.objectExact(path, hazard, ['hazardId', 'regionId', 'hazardType', 'severity'])) {
          continue;
        }
        check.identifier(`${path}.hazardId`, hazard.hazardId);
        check.identifier(`${path}.regionId`, hazard.regionId);
        check.stringValue(`${path}.hazardType`, hazard.hazardType, { minLength: 1, maxLength: 80 });
        check.numberValue(`${path}.severity`, hazard.severity, { min: 0, max: 1 });
      }
    }
  }

  if (
    check.objectExact('$.calibrationMetrics', value.calibrationMetrics, [
      'terrainSampleCount',
      'sampledSlopeDegrees',
      'maxCoverHeightMeters',
      'traversableWidthMeters',
      'landmarkSightlineCount',
    ])
  ) {
    const metrics = value.calibrationMetrics;
    const evidence = isPlainObject(value.grounded3CSpec) ? value.grounded3CSpec.evidence : null;
    for (const field of ['terrainSampleCount', 'sampledSlopeDegrees', 'maxCoverHeightMeters', 'traversableWidthMeters', 'landmarkSightlineCount']) {
      const options = field === 'terrainSampleCount'
        ? { min: 1, max: 1000000, integer: true }
        : field === 'landmarkSightlineCount'
          ? { min: 0, max: 1000, integer: true }
          : { min: 0, max: field === 'traversableWidthMeters' ? 2000 : 90 };
      check.numberValue(`$.calibrationMetrics.${field}`, metrics[field], options);
      if (evidence && metrics[field] !== evidence[field]) {
        check.fail(
          `$.calibrationMetrics.${field}`,
          'calibration metrics must mirror the Grounded3CSpec evidence',
          'METRICS_EVIDENCE_MISMATCH',
        );
      }
    }
  }

  return check.result();
}

export function assertValidGameplayCalibration(value, label = 'GameplayCalibration') {
  return assertSchemaResult(validateGameplayCalibration(value), label);
}

/* ------------------------------------------------------------------------- */
/* PipelineRunReport                                                          */
/* ------------------------------------------------------------------------- */

const PIPELINE_RUN_REPORT_KEYS = [
  'schemaType',
  'schemaVersion',
  'runId',
  'backendId',
  'engineFamilyType',
  'assetLibraryHash',
  'blockoutSceneHash',
  'sculptedSceneHash',
  'declaredMaterialSceneHash',
  'compiledLookDevSceneHash',
  'grounded3CSpecHash',
  'compiledBundleHash',
  'stageReports',
  'concurrencyPlan',
  'totals',
  'engineBundleSummary',
];

function validateStageReport(check, path, report) {
  if (
    !check.objectExact(path, report, [
      'stageId',
      'operatorId',
      'executorModeType',
      'backendType',
      'inputHash',
      'outputHash',
      'invariantGateIds',
      'diagnosticKeys',
    ])
  ) {
    return;
  }
  check.identifier(`${path}.stageId`, report.stageId);
  check.stringValue(`${path}.operatorId`, report.operatorId, {
    minLength: 1,
    maxLength: 160,
    pattern: /^pgp\.[a-z0-9_.]+$/,
    patternHint: 'operatorId must match ^pgp\\.[a-z0-9_.]+$',
  });
  check.stringValue(`${path}.executorModeType`, report.executorModeType, { minLength: 1, maxLength: 80 });
  check.stringValue(`${path}.backendType`, report.backendType, { minLength: 1, maxLength: 80 });
  check.hashValue(`${path}.inputHash`, report.inputHash);
  check.hashValue(`${path}.outputHash`, report.outputHash);
  if (check.arrayValue(`${path}.invariantGateIds`, report.invariantGateIds, { minLength: 0, maxLength: 64 })) {
    for (let index = 0; index < report.invariantGateIds.length; index += 1) {
      check.stringValue(`${path}.invariantGateIds[${index}]`, report.invariantGateIds[index], {
        minLength: 1,
        maxLength: 120,
      });
    }
  }
  if (check.arrayValue(`${path}.diagnosticKeys`, report.diagnosticKeys, { minLength: 0, maxLength: 128 })) {
    for (let index = 0; index < report.diagnosticKeys.length; index += 1) {
      check.stringValue(`${path}.diagnosticKeys[${index}]`, report.diagnosticKeys[index], {
        minLength: 1,
        maxLength: 120,
      });
    }
  }
}

export function validatePipelineRunReport(value) {
  const check = new SchemaCheck(PIPELINE_RUN_REPORT_SCHEMA);
  if (!check.objectExact('$', value, PIPELINE_RUN_REPORT_KEYS)) {
    return check.result();
  }
  check.expectSchemaType('$.schemaType', value.schemaType, PIPELINE_RUN_REPORT_SCHEMA);
  check.schemaVersion('$.schemaVersion', value.schemaVersion);
  check.identifier('$.runId', value.runId);
  check.stringValue('$.backendId', value.backendId, {
    minLength: 1,
    maxLength: 80,
    pattern: /^[a-z0-9][a-z0-9-]*$/,
    patternHint: 'backendId must match ^[a-z0-9][a-z0-9-]*$',
  });
  // The engine family taxonomy is owned by the backend contract layer; the run
// report only needs to know that the field is a well-formed family label, which
// keeps the core layer free of engine-specific vocabulary.
  check.stringValue('$.engineFamilyType', value.engineFamilyType, {
    minLength: 1,
    maxLength: 64,
    pattern: /^[A-Z][A-Za-z0-9]*$/,
    patternHint: 'engineFamilyType must be a PascalCase engine family label',
  });
  for (const field of [
    'assetLibraryHash',
    'blockoutSceneHash',
    'sculptedSceneHash',
    'declaredMaterialSceneHash',
    'compiledLookDevSceneHash',
    'grounded3CSpecHash',
    'compiledBundleHash',
  ]) {
    check.hashValue(`$.${field}`, value[field]);
  }
  if (check.arrayValue('$.stageReports', value.stageReports, { minLength: 1, maxLength: 32 })) {
    const seen = new Set();
    for (let index = 0; index < value.stageReports.length; index += 1) {
      validateStageReport(check, `$.stageReports[${index}]`, value.stageReports[index]);
      const stageId = value.stageReports[index]?.stageId;
      if (typeof stageId === 'string') {
        if (seen.has(stageId)) {
          check.fail(`$.stageReports[${index}].stageId`, `duplicate stageId "${stageId}"`, 'DUPLICATE_ENTRY');
        }
        seen.add(stageId);
      }
    }
  }
  if (
    check.objectExact('$.concurrencyPlan', value.concurrencyPlan, [
      'stage3aParallelWithMaterialChain',
      'stage3bPrecedesStage4',
      'maxParallelBranches',
    ])
  ) {
    check.booleanValue('$.concurrencyPlan.stage3aParallelWithMaterialChain', value.concurrencyPlan.stage3aParallelWithMaterialChain);
    check.booleanValue('$.concurrencyPlan.stage3bPrecedesStage4', value.concurrencyPlan.stage3bPrecedesStage4);
    check.numberValue('$.concurrencyPlan.maxParallelBranches', value.concurrencyPlan.maxParallelBranches, {
      min: 1,
      max: 8,
      integer: true,
    });
    if (value.concurrencyPlan.stage3aParallelWithMaterialChain !== true) {
      check.fail(
        '$.concurrencyPlan.stage3aParallelWithMaterialChain',
        'Stage 3A must run in parallel with the Stage 3B -> Stage 4 material chain',
        'CONCURRENCY_PLAN_VIOLATED',
      );
    }
  }
  if (
    check.objectExact('$.totals', value.totals, [
      'assetCount',
      'regionCount',
      'geometryEntityCount',
      'materialDeclarationCount',
      'compileCacheHits',
      'uniqueCompilationCount',
    ])
  ) {
    for (const field of [
      'assetCount',
      'regionCount',
      'geometryEntityCount',
      'materialDeclarationCount',
      'compileCacheHits',
      'uniqueCompilationCount',
    ]) {
      check.numberValue(`$.totals.${field}`, value.totals[field], { min: 0, max: 10000000, integer: true });
    }
    if (value.totals.compileCacheHits + value.totals.uniqueCompilationCount !== value.totals.materialDeclarationCount) {
      check.fail(
        '$.totals.compileCacheHits',
        'compileCacheHits + uniqueCompilationCount must equal materialDeclarationCount',
        'COMPILE_CACHE_ACCOUNTING_MISMATCH',
      );
    }
  }
  if (
    check.objectExact('$.engineBundleSummary', value.engineBundleSummary, [
      'bundleSchemaType',
      'bundleHash',
      'materialInstanceCount',
      'masterMaterialCount',
      'compiledTextureCount',
    ])
  ) {
    check.stringValue('$.engineBundleSummary.bundleSchemaType', value.engineBundleSummary.bundleSchemaType, {
      minLength: 1,
      maxLength: 160,
    });
    check.hashValue('$.engineBundleSummary.bundleHash', value.engineBundleSummary.bundleHash);
    for (const field of ['materialInstanceCount', 'masterMaterialCount', 'compiledTextureCount']) {
      check.numberValue(`$.engineBundleSummary.${field}`, value.engineBundleSummary[field], {
        min: 0,
        max: 10000000,
        integer: true,
      });
    }
  }
  return check.result();
}

export function assertValidPipelineRunReport(value, label = 'PipelineRunReport') {
  return assertSchemaResult(validatePipelineRunReport(value), label);
}

/* ------------------------------------------------------------------------- */
/* Validator dispatch                                                         */
/* ------------------------------------------------------------------------- */

export const SCHEMA_VALIDATORS = Object.freeze({
  [ASSET_IR_SCHEMA]: validateAssetIR,
  [ASSET_LIBRARY_SCHEMA]: validateAssetLibrary,
  [ASSET_SOURCE_PACKAGE_SCHEMA]: validateAssetSourcePackage,
  [BLOCKOUT_GUIDELINE_SCHEMA]: validateBlockoutGuideline,
  [SCENE_HIERARCHY_IR_SCHEMA]: validateSceneHierarchyIR,
  [GROUNDED_3C_SPEC_SCHEMA]: validateGrounded3CSpec,
  [GAMEPLAY_CALIBRATION_SCHEMA]: validateGameplayCalibration,
  [PIPELINE_RUN_REPORT_SCHEMA]: validatePipelineRunReport,
});

/**
 * Throw `PgpSchemaError` when `value` violates the contract registered for
 * `schemaType`. Error details carry a bounded error list for actionable logs.
 */
export function assertSchemaResult(result, label) {
  if (result.ok) {
    return result;
  }
  const preview = result.errors.slice(0, 12);
  throw new PgpSchemaError(
    `${label} violates ${result.schemaType}: ${result.errorCount} schema error(s); first: ${preview[0]?.path} ${preview[0]?.message}`,
    {
      code: 'PGP_SCHEMA_VALIDATION_FAILED',
      details: {
        label,
        schemaType: result.schemaType,
        errorCount: result.errorCount,
        errors: preview,
      },
    },
  );
}

export function getSchemaValidator(schemaType) {
  const validator = SCHEMA_VALIDATORS[schemaType];
  if (typeof validator !== 'function') {
    throw new PgpSchemaError(`no validator is registered for schema type "${schemaType}"`, {
      code: 'UNKNOWN_SCHEMA_TYPE',
      details: { schemaType, knownSchemaTypes: Object.keys(SCHEMA_VALIDATORS) },
    });
  }
  return validator;
}

export function assertValidForSchema(schemaType, value, label = schemaType) {
  return assertSchemaResult(getSchemaValidator(schemaType)(value), label);
}

export function validateForSchema(schemaType, value) {
  return getSchemaValidator(schemaType)(value);
}