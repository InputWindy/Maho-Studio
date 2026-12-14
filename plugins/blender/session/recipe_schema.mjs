// Blender native scene recipe and declaration schema (version 1.0.0).
//
// A recipe is the whole declarative description of a Blender project: units, the
// coordinate convention, the render engine and the device it requires, a nested
// collection tree, parameterised primitives, collection instances, shared mesh
// data blocks, cameras and Principled materials with image textures.
//
// Nothing in this schema names a production scene. It knows only generic structure
// primitives, which is what keeps the layer reusable: a tree, a bridge and a city
// are all expressed with the same primitives, and no scene specific shortcut is
// baked in here (R0).
//
// The module is pure. It validates, normalises and digests; it never touches the
// file system. Resolving a texture location against a recipe directory is a
// separate, explicitly named step so the rules stay testable without a disk.
//
// Two documents are defined:
//
//   SceneRecipe              what to build;
//   ExpectedSceneDeclaration what an independent readback must find afterwards.
//
// Every classification field ends in `Type` (R7). Numbers are validated as finite
// binary64 and integers as safe integers, and names are byte bounded so Blender
// can never silently truncate or rename a datablock behind the declaration.
//
// Validation is idempotent: a normalised document is a valid input document. The
// resolved collection paths that normalisation adds are cross checked against the
// tree position instead of being trusted, so a tampered document is refused rather
// than quietly honoured.

import { canonicalDigest } from '../../../sdk/index.mjs';

export const RECIPE_SCHEMA_VERSION = '1.0.0';
export const DECLARATION_SCHEMA_VERSION = '1.0.0';

export const UNIT_SYSTEMS = Object.freeze(['METRIC', 'IMPERIAL', 'NONE']);
export const UP_AXIS_VALUES = Object.freeze(['Z']);
export const FORWARD_AXIS_VALUES = Object.freeze(['-Y']);
export const ENGINE_TYPES = Object.freeze(['CYCLES', 'BLENDER_EEVEE_NEXT', 'WORKBENCH']);
export const DEVICE_TYPES = Object.freeze(['CPU', 'CUDA', 'OPTIX', 'HIP', 'METAL', 'ONEAPI']);
export const PRIMITIVE_TYPES = Object.freeze(['cube', 'cylinder', 'plane', 'uv_sphere', 'empty']);
export const INSTANCE_TYPES = Object.freeze(['COLLECTION']);
export const BASELINE_TYPES = Object.freeze(['Empty', 'File']);
export const OBJECT_TYPES = Object.freeze(['MESH', 'EMPTY', 'CAMERA']);
export const COLOR_SPACE_TYPES = Object.freeze(['sRGB', 'Non-Color', 'Linear Rec.709']);
export const SENSOR_FIT_TYPES = Object.freeze(['AUTO', 'HORIZONTAL', 'VERTICAL']);

// Blender truncates a datablock name at 63 bytes without asking. A recipe that
// declares a longer name would be verified against a name Blender never used, so
// the limit is enforced here and again in the build script.
export const MAX_NAME_BYTES = 63;

const PRIMITIVE_PARAMETERS = Object.freeze({
  cube: Object.freeze({ size: { default: 1.0, minimum: 0 } }),
  cylinder: Object.freeze({
    radius: { default: 0.5, minimum: 0 },
    depth: { default: 1.0, minimum: 0 },
    vertices: { default: 32, minimum: 3, integer: true },
  }),
  plane: Object.freeze({ size: { default: 1.0, minimum: 0 } }),
  uv_sphere: Object.freeze({
    radius: { default: 0.5, minimum: 0 },
    segments: { default: 32, minimum: 3, integer: true },
    rings: { default: 16, minimum: 2, integer: true },
  }),
  empty: Object.freeze({}),
});

export class RecipeValidationError extends TypeError {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'RecipeValidationError';
    this.code = code;
    this.path = path;
    this.reason = message;
  }

  /** Protocol shaped diagnostics for the plugin's Outcome. */
  diagnostics() {
    return [{ code: this.code, severityType: 'Error', message: this.message }];
  }
}

const hasOwn = Object.prototype.hasOwnProperty;

function fail(code, path, message) {
  throw new RecipeValidationError(code, path, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactFields(value, allowed, required, path, code = 'RecipeSchema') {
  if (!isPlainObject(value)) fail(code, path, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(code, `${path}.${key}`, `is not a member of ${path}`);
  }
  for (const key of required) {
    if (!hasOwn.call(value, key)) fail(code, `${path}.${key}`, 'is required');
  }
  return value;
}

function optionalObject(value, allowed, path, code = 'RecipeSchema') {
  if (value === undefined || value === null) return {};
  return exactFields(value, allowed, [], path, code);
}

function text(value, path, options = {}) {
  const { maximumBytes = MAX_NAME_BYTES, allowEmpty = false, code = 'RecipeSchema' } = options;
  if (typeof value !== 'string') fail(code, path, 'must be a string');
  if (!allowEmpty && value.length === 0) fail(code, path, 'must not be empty');
  if (value !== value.trim()) fail(code, path, 'must not start or end with whitespace');
  if (/[\u0000-\u001f]/.test(value)) fail(code, path, 'must not contain control characters');
  if (maximumBytes !== null && Buffer.byteLength(value, 'utf8') > maximumBytes) {
    fail(code, path, `must not be longer than ${maximumBytes} UTF-8 bytes; Blender would truncate it`);
  }
  return value;
}

function optionalText(value, path, options = {}) {
  if (value === undefined || value === null) return null;
  return text(value, path, options);
}

function datablockName(value, path) {
  const name = text(value, path);
  if (name.includes('/') || name.includes('\\')) fail('RecipeNameInvalid', path, 'must not contain a path separator');
  return name;
}

function finiteNumber(value, path, options = {}) {
  const { minimum = -Infinity, maximum = Infinity } = options;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('RecipeSchema', path, 'must be a finite number');
  if (value < minimum) fail('RecipeSchema', path, `must be at least ${minimum}`);
  if (value > maximum) fail('RecipeSchema', path, `must be at most ${maximum}`);
  return value;
}

function integer(value, path, options = {}) {
  const { minimum = 0, maximum = Number.MAX_SAFE_INTEGER } = options;
  if (!Number.isSafeInteger(value)) fail('RecipeSchema', path, 'must be a safe integer');
  if (value < minimum || value > maximum) fail('RecipeSchema', path, `must be between ${minimum} and ${maximum}`);
  return value;
}

function vector3(value, path, fallback) {
  if (value === undefined || value === null) return [...fallback];
  if (!Array.isArray(value) || value.length !== 3) fail('RecipeSchema', path, 'must be an array of three numbers');
  return value.map((entry, index) => finiteNumber(entry, `${path}[${index}]`));
}

function unitIntervalTriple(value, path, fallback) {
  if (value === undefined || value === null) return [...fallback];
  if (!Array.isArray(value) || value.length !== 3) fail('RecipeSchema', path, 'must be an array of three numbers');
  return value.map((entry, index) => finiteNumber(entry, `${path}[${index}]`, { minimum: 0, maximum: 1 }));
}

function listOf(value, path) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('RecipeSchema', path, 'must be an array');
  return value;
}

function assertUnique(entries, selector, path, code = 'RecipeNameDuplicate') {
  const seen = new Set();
  for (const entry of entries) {
    const name = selector(entry);
    if (seen.has(name)) fail(code, path, `repeats the name "${name}"`);
    seen.add(name);
  }
}

// ---------------------------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------------------------

/**
 * Resolve the declared collection tree into its path annotated form.
 *
 * The document form is a tree; the normalised form is the same tree with the
 * resolved `path`, `parentPath` and `depth` annotated on every node. Those
 * annotations are cross checked against the tree position, never trusted, so a
 * document cannot claim a hierarchy it does not describe, and a normalised
 * document validates to itself.
 */
function resolveCollectionTree(entries, path) {
  const flat = [];
  const walk = (nodes, parentPath, depth, label) => {
    return nodes.map((node, index) => {
      const where = `${label}[${index}]`;
      exactFields(node, ['name', 'children', 'path', 'parentPath', 'depth'], ['name'], where);
      const name = datablockName(node.name, `${where}.name`);
      const collectionPath = parentPath === null ? name : `${parentPath}/${name}`;
      if (node.path !== undefined && node.path !== collectionPath) {
        fail('RecipeCollectionHierarchy', `${where}.path`, `must be "${collectionPath}" for the declared tree position`);
      }
      if (node.parentPath !== undefined && node.parentPath !== parentPath) {
        fail(
          'RecipeCollectionHierarchy',
          `${where}.parentPath`,
          `must be ${parentPath === null ? 'null' : `"${parentPath}"`} for the declared tree position`,
        );
      }
      if (node.depth !== undefined && node.depth !== depth) {
        fail('RecipeCollectionHierarchy', `${where}.depth`, `must be ${depth} for the declared tree position`);
      }
      const resolved = {
        name,
        path: collectionPath,
        parentPath,
        depth,
        children: walk(listOf(node.children, `${where}.children`), collectionPath, depth + 1, `${where}.children`),
      };
      flat.push({ name, path: collectionPath, parentPath, depth });
      return resolved;
    });
  };
  const tree = walk(listOf(entries, path), null, 0, path);
  // bpy.data.collections is one flat namespace, so names (not just paths) must be
  // unique; a duplicate name makes Blender rename the second datablock silently.
  assertUnique(flat, (entry) => entry.name, path);
  flat.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { tree, flat };
}

/** Flatten a normalised collection tree into parent first path entries. */
export function flattenCollections(tree) {
  const flat = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      flat.push({ name: node.name, path: node.path, parentPath: node.parentPath, depth: node.depth });
      walk(node.children ?? []);
    }
  };
  walk(tree ?? []);
  return flat;
}

// ---------------------------------------------------------------------------------------------
// Recipe
// ---------------------------------------------------------------------------------------------

function normalizeUnit(value, path) {
  const unit = optionalObject(value, ['unitSystem', 'scaleLength', 'upAxis', 'forwardAxis'], path);
  const unitSystem = unit.unitSystem ?? 'METRIC';
  if (!UNIT_SYSTEMS.includes(unitSystem)) {
    fail('RecipeSchema', `${path}.unitSystem`, `must be one of ${UNIT_SYSTEMS.join(', ')}`);
  }
  const scaleLength = unit.scaleLength === undefined ? 1.0 : finiteNumber(unit.scaleLength, `${path}.scaleLength`, { minimum: 1e-6, maximum: 1e6 });
  const upAxis = unit.upAxis ?? 'Z';
  const forwardAxis = unit.forwardAxis ?? '-Y';
  // Blender's native convention is Z up and -Y forward. A recipe may not claim
  // another one: honouring it would mean rotating the whole scene, and a silent
  // rotation is exactly the hidden transformation this schema refuses.
  if (!UP_AXIS_VALUES.includes(upAxis)) {
    fail('RecipeCoordinateConvention', `${path}.upAxis`, 'must be "Z"; Blender native projects are Z up and a conversion is a separate task');
  }
  if (!FORWARD_AXIS_VALUES.includes(forwardAxis)) {
    fail('RecipeCoordinateConvention', `${path}.forwardAxis`, 'must be "-Y"; Blender native projects are -Y forward and a conversion is a separate task');
  }
  return { unitSystem, scaleLength, upAxis, forwardAxis };
}

function normalizeRender(value, path) {
  const render = optionalObject(value, ['engineType', 'deviceType', 'samples'], path);
  const engineType = render.engineType;
  if (!ENGINE_TYPES.includes(engineType)) fail('RecipeSchema', `${path}.engineType`, `must be one of ${ENGINE_TYPES.join(', ')}`);
  const deviceType = render.deviceType;
  if (!DEVICE_TYPES.includes(deviceType)) fail('RecipeSchema', `${path}.deviceType`, `must be one of ${DEVICE_TYPES.join(', ')}`);
  const samples = render.samples === undefined || render.samples === null ? null : integer(render.samples, `${path}.samples`, { minimum: 1, maximum: 65536 });
  // A declared sample count that the engine cannot honour is a silent no-op, and a
  // silent no-op in a recipe is exactly what this schema refuses.
  if (samples !== null && engineType === 'WORKBENCH') {
    fail('UnsupportedParameterForEngine', `${path}.samples`, 'has no meaning for the WORKBENCH engine');
  }
  return { engineType, deviceType, samples };
}

function normalizePrimitiveParameters(primitiveType, value, path) {
  const declared = PRIMITIVE_PARAMETERS[primitiveType];
  const parameters = value === undefined || value === null ? {} : value;
  if (!isPlainObject(parameters)) fail('RecipeSchema', path, 'must be an object');
  for (const key of Object.keys(parameters)) {
    if (!hasOwn.call(declared, key)) {
      fail('RecipeSchema', `${path}.${key}`, `is not a parameter of the "${primitiveType}" primitive`);
    }
  }
  const normalized = {};
  for (const [key, spec] of Object.entries(declared)) {
    const raw = parameters[key];
    if (raw === undefined) {
      normalized[key] = spec.default;
    } else if (spec.integer === true) {
      normalized[key] = integer(raw, `${path}.${key}`, { minimum: spec.minimum });
    } else {
      normalized[key] = finiteNumber(raw, `${path}.${key}`, { minimum: spec.minimum });
    }
  }
  return normalized;
}

function normalizeTransform(node, path) {
  return {
    location: vector3(node.location, `${path}.location`, [0, 0, 0]),
    rotationEuler: vector3(node.rotationEuler, `${path}.rotationEuler`, [0, 0, 0]),
    scale: vector3(node.scale, `${path}.scale`, [1, 1, 1]),
  };
}

function normalizeMaterials(value, path) {
  const entries = listOf(value, path);
  const materials = entries.map((entry, index) => {
    const where = `${path}[${index}]`;
    exactFields(
      entry,
      ['name', 'baseColor', 'metallic', 'roughness', 'emissionColor', 'emissionStrength', 'textures'],
      ['name'],
      where,
    );
    const textures = listOf(entry.textures, `${where}.textures`).map((texture, textureIndex) => {
      const texturePath = `${where}.textures[${textureIndex}]`;
      exactFields(texture, ['imageName', 'filePath', 'packImages', 'colorSpaceType'], ['imageName', 'filePath'], texturePath);
      const packImages = texture.packImages === undefined ? false : texture.packImages;
      if (typeof packImages !== 'boolean') fail('RecipeSchema', `${texturePath}.packImages`, 'must be a boolean');
      const colorSpaceType = texture.colorSpaceType ?? 'sRGB';
      if (!COLOR_SPACE_TYPES.includes(colorSpaceType)) {
        fail('RecipeSchema', `${texturePath}.colorSpaceType`, `must be one of ${COLOR_SPACE_TYPES.join(', ')}`);
      }
      return {
        imageName: datablockName(texture.imageName, `${texturePath}.imageName`),
        filePath: text(texture.filePath, `${texturePath}.filePath`, { maximumBytes: 1024, code: 'RecipeTexturePath' }),
        packImages,
        colorSpaceType,
      };
    });
    return {
      name: datablockName(entry.name, `${where}.name`),
      baseColor: unitIntervalTriple(entry.baseColor, `${where}.baseColor`, [0.8, 0.8, 0.8]),
      metallic: entry.metallic === undefined ? 0.0 : finiteNumber(entry.metallic, `${where}.metallic`, { minimum: 0, maximum: 1 }),
      roughness: entry.roughness === undefined ? 0.5 : finiteNumber(entry.roughness, `${where}.roughness`, { minimum: 0, maximum: 1 }),
      emissionColor: unitIntervalTriple(entry.emissionColor, `${where}.emissionColor`, [0, 0, 0]),
      emissionStrength:
        entry.emissionStrength === undefined ? 0.0 : finiteNumber(entry.emissionStrength, `${where}.emissionStrength`, { minimum: 0, maximum: 1e6 }),
      textures,
    };
  });
  assertUnique(materials, (entry) => entry.name, path);
  const imageNames = new Set();
  for (const material of materials) {
    for (const texture of material.textures) {
      // Two image datablocks with one name cannot exist; two materials may of
      // course share one image, which is why the same name may repeat across
      // materials but not twice inside one material.
      if (imageNames.has(`${material.name}\u0000${texture.imageName}`)) {
        fail('RecipeNameDuplicate', path, `binds the image "${texture.imageName}" twice inside the material "${material.name}"`);
      }
      imageNames.add(`${material.name}\u0000${texture.imageName}`);
    }
  }
  return materials;
}

/**
 * Validate and normalise a scene recipe.
 *
 * Returns a fresh document with every default filled in, every cross reference
 * resolved (collection paths, material names, shared data blocks) and every name
 * proved unique. Throws `RecipeValidationError` on the first violation, because a
 * partially valid recipe must never reach a build process.
 */
export function validateRecipe(value, label = 'recipe') {
  exactFields(
    value,
    ['recipeVersion', 'sceneName', 'unit', 'baseline', 'render', 'collections', 'primitives', 'collectionInstances', 'cameras', 'materials'],
    ['recipeVersion', 'render', 'collections'],
    label,
  );
  if (value.recipeVersion !== RECIPE_SCHEMA_VERSION) {
    fail('RecipeVersion', `${label}.recipeVersion`, `must be "${RECIPE_SCHEMA_VERSION}"`);
  }
  const sceneName = optionalText(value.sceneName, `${label}.sceneName`);

  const baselineNode = optionalObject(value.baseline, ['baselineType', 'filePath'], `${label}.baseline`);
  const baselineType = baselineNode.baselineType ?? 'Empty';
  if (!BASELINE_TYPES.includes(baselineType)) {
    fail('RecipeSchema', `${label}.baseline.baselineType`, `must be one of ${BASELINE_TYPES.join(', ')}`);
  }
  const baselineFilePath =
    baselineType === 'File' ? text(baselineNode.filePath, `${label}.baseline.filePath`, { maximumBytes: 1024, code: 'RecipeBaselinePath' }) : null;

  const unit = normalizeUnit(value.unit, `${label}.unit`);
  const render = normalizeRender(value.render, `${label}.render`);
  const collectionTree = resolveCollectionTree(value.collections, `${label}.collections`);
  if (collectionTree.flat.length === 0) fail('RecipeSchema', `${label}.collections`, 'must declare at least one collection');
  const knownCollections = new Set(collectionTree.flat.map((entry) => entry.path));

  const materials = normalizeMaterials(value.materials, `${label}.materials`);
  const materialNames = new Set(materials.map((entry) => entry.name));

  const primitives = listOf(value.primitives, `${label}.primitives`).map((entry, index) => {
    const where = `${label}.primitives[${index}]`;
    exactFields(
      entry,
      ['name', 'primitiveType', 'collection', 'parameters', 'location', 'rotationEuler', 'scale', 'dataName', 'sharedDataFrom', 'materialNames'],
      ['name', 'primitiveType', 'collection'],
      where,
    );
    const primitiveType = entry.primitiveType;
    if (!PRIMITIVE_TYPES.includes(primitiveType)) {
      fail('RecipeSchema', `${where}.primitiveType`, `must be one of ${PRIMITIVE_TYPES.join(', ')}`);
    }
    const collection = text(entry.collection, `${where}.collection`, { maximumBytes: 1024, code: 'RecipeCollectionReference' });
    if (!knownCollections.has(collection)) {
      fail('RecipeCollectionReference', `${where}.collection`, `names the undeclared collection "${collection}"`);
    }
    const sharedDataFrom = optionalText(entry.sharedDataFrom, `${where}.sharedDataFrom`);
    if (sharedDataFrom !== null) datablockName(sharedDataFrom, `${where}.sharedDataFrom`);
    if (sharedDataFrom !== null && primitiveType === 'empty') {
      fail('RecipeSchema', `${where}.sharedDataFrom`, 'an empty object carries no mesh data block to share');
    }
    const dataName = optionalText(entry.dataName, `${where}.dataName`);
    if (sharedDataFrom !== null && dataName !== null) {
      fail('RecipeSchema', `${where}.dataName`, "must be omitted when the object links another object's data block");
    }
    const requestedMaterials = listOf(entry.materialNames, `${where}.materialNames`).map((name, materialIndex) => {
      const materialName = datablockName(name, `${where}.materialNames[${materialIndex}]`);
      if (!materialNames.has(materialName)) {
        fail('RecipeMaterialReference', `${where}.materialNames[${materialIndex}]`, `names the undeclared material "${materialName}"`);
      }
      return materialName;
    });
    return {
      name: datablockName(entry.name, `${where}.name`),
      primitiveType,
      collection,
      parameters: normalizePrimitiveParameters(primitiveType, entry.parameters, `${where}.parameters`),
      ...normalizeTransform(entry, where),
      dataName,
      sharedDataFrom,
      materialNames: requestedMaterials,
    };
  });

  const collectionInstances = listOf(value.collectionInstances, `${label}.collectionInstances`).map((entry, index) => {
    const where = `${label}.collectionInstances[${index}]`;
    exactFields(
      entry,
      ['name', 'instanceType', 'collection', 'sourceCollection', 'location', 'rotationEuler', 'scale'],
      ['name', 'sourceCollection', 'collection'],
      where,
    );
    const instanceType = entry.instanceType ?? 'COLLECTION';
    if (!INSTANCE_TYPES.includes(instanceType)) {
      fail('RecipeSchema', `${where}.instanceType`, `must be one of ${INSTANCE_TYPES.join(', ')}`);
    }
    const owner = text(entry.collection, `${where}.collection`, { maximumBytes: 1024, code: 'RecipeCollectionReference' });
    if (!knownCollections.has(owner)) fail('RecipeCollectionReference', `${where}.collection`, `names the undeclared collection "${owner}"`);
    const sourceCollection = text(entry.sourceCollection, `${where}.sourceCollection`, { maximumBytes: 1024, code: 'RecipeCollectionReference' });
    if (!knownCollections.has(sourceCollection)) {
      fail('RecipeCollectionReference', `${where}.sourceCollection`, `names the undeclared collection "${sourceCollection}"`);
    }
    return {
      name: datablockName(entry.name, `${where}.name`),
      instanceType,
      collection: owner,
      sourceCollection,
      ...normalizeTransform(entry, where),
    };
  });

  const cameras = listOf(value.cameras, `${label}.cameras`).map((entry, index) => {
    const where = `${label}.cameras[${index}]`;
    exactFields(
      entry,
      ['name', 'collection', 'location', 'rotationEuler', 'lensMm', 'sensorWidthMm', 'sensorFitType', 'clipStart', 'clipEnd'],
      ['name', 'collection'],
      where,
    );
    const collection = text(entry.collection, `${where}.collection`, { maximumBytes: 1024, code: 'RecipeCollectionReference' });
    if (!knownCollections.has(collection)) fail('RecipeCollectionReference', `${where}.collection`, `names the undeclared collection "${collection}"`);
    const sensorFitType = entry.sensorFitType ?? 'AUTO';
    if (!SENSOR_FIT_TYPES.includes(sensorFitType)) {
      fail('RecipeSchema', `${where}.sensorFitType`, `must be one of ${SENSOR_FIT_TYPES.join(', ')}`);
    }
    const clipStart = entry.clipStart === undefined ? 0.1 : finiteNumber(entry.clipStart, `${where}.clipStart`, { minimum: 1e-5, maximum: 1e6 });
    const clipEnd = entry.clipEnd === undefined ? 1000 : finiteNumber(entry.clipEnd, `${where}.clipEnd`, { minimum: 1e-4, maximum: 1e9 });
    if (clipEnd <= clipStart) fail('RecipeSchema', `${where}.clipEnd`, 'must be greater than clipStart');
    return {
      name: datablockName(entry.name, `${where}.name`),
      collection,
      location: vector3(entry.location, `${where}.location`, [7.3589, -6.9258, 4.9583]),
      rotationEuler: vector3(entry.rotationEuler, `${where}.rotationEuler`, [1.1093, 0, 0.8149]),
      lensMm: entry.lensMm === undefined ? 50 : finiteNumber(entry.lensMm, `${where}.lensMm`, { minimum: 1, maximum: 1000 }),
      sensorWidthMm: entry.sensorWidthMm === undefined ? 36 : finiteNumber(entry.sensorWidthMm, `${where}.sensorWidthMm`, { minimum: 1, maximum: 1000 }),
      sensorFitType,
      clipStart,
      clipEnd,
    };
  });

  assertUnique([...primitives, ...collectionInstances, ...cameras], (entry) => entry.name, label);

  const primitiveNames = new Set(primitives.map((entry) => entry.name));
  const meshDataNames = new Set();
  for (const [index, primitive] of primitives.entries()) {
    const where = `${label}.primitives[${index}]`;
    if (primitive.sharedDataFrom !== null) {
      if (!primitiveNames.has(primitive.sharedDataFrom)) {
        fail('RecipeDataReference', `${where}.sharedDataFrom`, `names the undeclared primitive "${primitive.sharedDataFrom}"`);
      }
      if (primitive.sharedDataFrom === primitive.name) {
        fail('RecipeDataReference', `${where}.sharedDataFrom`, 'may not reference the object itself');
      }
      const source = primitives.find((entry) => entry.name === primitive.sharedDataFrom);
      if (source.sharedDataFrom !== null) {
        fail('RecipeDataReference', `${where}.sharedDataFrom`, 'must reference an object that owns its own data block');
      }
      if (source.primitiveType !== primitive.primitiveType) {
        fail(
          'RecipeDataReference',
          `${where}.sharedDataFrom`,
          `links a "${source.primitiveType}" data block into a "${primitive.primitiveType}" object`,
        );
      }
      if (JSON.stringify(source.parameters) !== JSON.stringify(primitive.parameters)) {
        fail(
          'RecipeDataReference',
          `${where}.parameters`,
          'must match the parameters of the data block it links; shared data cannot carry two geometries',
        );
      }
      continue;
    }
    if (primitive.primitiveType === 'empty') continue;
    const dataName = primitive.dataName ?? `${primitive.name}Mesh`;
    if (meshDataNames.has(dataName)) {
      fail('RecipeNameDuplicate', `${where}.dataName`, `repeats the mesh data block name "${dataName}"`);
    }
    meshDataNames.add(dataName);
  }

  return {
    recipeVersion: RECIPE_SCHEMA_VERSION,
    sceneName,
    unit,
    baseline: { baselineType, filePath: baselineFilePath },
    render,
    collections: collectionTree.tree,
    primitives,
    collectionInstances,
    cameras,
    materials,
  };
}

/** Canonical digest of a validated recipe document. */
export function recipeDigestOf(recipe) {
  return canonicalDigest(validateRecipe(recipe));
}

/**
 * Resolve every declared texture and baseline location against a base directory.
 *
 * A declared absolute location is kept as is; a relative one is resolved against
 * the recipe directory. This is the only step that turns recipe text into a
 * machine location, and it is deliberately separate from validation.
 */
export function resolveRecipePaths(recipe, options = {}) {
  const baseDirectory = options.baseDirectory ?? process.cwd();
  const resolve = options.resolve ?? ((target) => target);
  const resolved = {
    ...recipe,
    baseline: { ...recipe.baseline },
    materials: recipe.materials.map((material) => ({
      ...material,
      textures: material.textures.map((texture) => ({
        ...texture,
        absolutePath: resolve(texture.filePath, baseDirectory),
      })),
    })),
  };
  resolved.baseline.absolutePath =
    recipe.baseline.baselineType === 'File' ? resolve(recipe.baseline.filePath, baseDirectory) : null;
  return resolved;
}

// ---------------------------------------------------------------------------------------------
// Expected declaration
// ---------------------------------------------------------------------------------------------

/**
 * Validate an expected declaration.
 *
 * Every list is optional so a caller can assert only the part it cares about, but
 * a member that is present is checked strictly. A list that is absent is reported
 * as unasserted by the comparator instead of quietly passing.
 */
export function validateExpectedDeclaration(value, label = 'expected') {
  exactFields(
    value,
    ['declarationVersion', 'recipeDigest', 'unit', 'render', 'collections', 'objects', 'instances', 'cameras', 'materials'],
    ['declarationVersion'],
    label,
  );
  if (value.declarationVersion !== DECLARATION_SCHEMA_VERSION) {
    fail('DeclarationVersion', `${label}.declarationVersion`, `must be "${DECLARATION_SCHEMA_VERSION}"`);
  }
  let recipeDigest = null;
  if (value.recipeDigest !== undefined && value.recipeDigest !== null) {
    if (typeof value.recipeDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.recipeDigest)) {
      fail('DeclarationDigest', `${label}.recipeDigest`, 'must be "sha256:" followed by 64 lowercase hex digits');
    }
    recipeDigest = value.recipeDigest;
  }
  const unit =
    value.unit === undefined || value.unit === null
      ? null
      : (() => {
          const node = exactFields(value.unit, ['unitSystem', 'scaleLength', 'upAxis', 'forwardAxis'], [], `${label}.unit`);
          return {
            unitSystem: optionalText(node.unitSystem, `${label}.unit.unitSystem`, { maximumBytes: 32 }),
            scaleLength: node.scaleLength === undefined || node.scaleLength === null ? null : finiteNumber(node.scaleLength, `${label}.unit.scaleLength`, { minimum: 0 }),
            upAxis: optionalText(node.upAxis, `${label}.unit.upAxis`, { maximumBytes: 8 }),
            forwardAxis: optionalText(node.forwardAxis, `${label}.unit.forwardAxis`, { maximumBytes: 8 }),
          };
        })();
  const render =
    value.render === undefined || value.render === null
      ? null
      : (() => {
          const node = exactFields(value.render, ['engineType', 'deviceType'], [], `${label}.render`);
          return {
            engineType: optionalText(node.engineType, `${label}.render.engineType`, { maximumBytes: 32 }),
            deviceType: optionalText(node.deviceType, `${label}.render.deviceType`, { maximumBytes: 32 }),
          };
        })();
  const collections = listOf(value.collections, `${label}.collections`).map((entry, index) => {
    const where = `${label}.collections[${index}]`;
    exactFields(entry, ['path', 'parentPath', 'objectNames'], ['path'], where);
    return {
      path: text(entry.path, `${where}.path`, { maximumBytes: 1024 }),
      parentPath: optionalText(entry.parentPath, `${where}.parentPath`, { maximumBytes: 1024 }),
      objectNames: listOf(entry.objectNames, `${where}.objectNames`).map((name, nameIndex) => text(name, `${where}.objectNames[${nameIndex}]`)),
    };
  });
  const objects = listOf(value.objects, `${label}.objects`).map((entry, index) => {
    const where = `${label}.objects[${index}]`;
    exactFields(entry, ['name', 'objectType', 'materialNames', 'sharedDataWith'], ['name'], where);
    const objectType = optionalText(entry.objectType, `${where}.objectType`, { maximumBytes: 32 });
    if (objectType !== null && !OBJECT_TYPES.includes(objectType)) {
      fail('RecipeSchema', `${where}.objectType`, `must be one of ${OBJECT_TYPES.join(', ')}`);
    }
    return {
      name: text(entry.name, `${where}.name`),
      objectType,
      materialNames: listOf(entry.materialNames, `${where}.materialNames`).map((name, nameIndex) =>
        text(name, `${where}.materialNames[${nameIndex}]`),
      ),
      sharedDataWith: listOf(entry.sharedDataWith, `${where}.sharedDataWith`).map((name, nameIndex) =>
        text(name, `${where}.sharedDataWith[${nameIndex}]`),
      ),
    };
  });
  const instances = listOf(value.instances, `${label}.instances`).map((entry, index) => {
    const where = `${label}.instances[${index}]`;
    exactFields(entry, ['name', 'sourceCollection', 'instanceType'], ['name', 'sourceCollection'], where);
    const instanceType = entry.instanceType ?? 'COLLECTION';
    if (!INSTANCE_TYPES.includes(instanceType)) fail('RecipeSchema', `${where}.instanceType`, `must be one of ${INSTANCE_TYPES.join(', ')}`);
    return {
      name: text(entry.name, `${where}.name`),
      sourceCollection: text(entry.sourceCollection, `${where}.sourceCollection`, { maximumBytes: 1024 }),
      instanceType,
    };
  });
  const cameras = listOf(value.cameras, `${label}.cameras`).map((entry, index) => {
    const where = `${label}.cameras[${index}]`;
    exactFields(entry, ['name', 'lensMm', 'clipStart', 'clipEnd'], ['name'], where);
    return {
      name: text(entry.name, `${where}.name`),
      lensMm: entry.lensMm === undefined || entry.lensMm === null ? null : finiteNumber(entry.lensMm, `${where}.lensMm`, { minimum: 0 }),
      clipStart: entry.clipStart === undefined || entry.clipStart === null ? null : finiteNumber(entry.clipStart, `${where}.clipStart`, { minimum: 0 }),
      clipEnd: entry.clipEnd === undefined || entry.clipEnd === null ? null : finiteNumber(entry.clipEnd, `${where}.clipEnd`, { minimum: 0 }),
    };
  });
  const materials = listOf(value.materials, `${label}.materials`).map((entry, index) => {
    const where = `${label}.materials[${index}]`;
    exactFields(entry, ['name', 'textures'], ['name'], where);
    const textures = listOf(entry.textures, `${where}.textures`).map((texture, textureIndex) => {
      const texturePath = `${where}.textures[${textureIndex}]`;
      exactFields(texture, ['imageName', 'packImages', 'sha256'], ['imageName'], texturePath);
      if (texture.packImages !== undefined && texture.packImages !== null && typeof texture.packImages !== 'boolean') {
        fail('RecipeSchema', `${texturePath}.packImages`, 'must be a boolean');
      }
      let sha256 = null;
      if (texture.sha256 !== undefined && texture.sha256 !== null) {
        if (typeof texture.sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(texture.sha256)) {
          fail('DeclarationDigest', `${texturePath}.sha256`, 'must be "sha256:" followed by 64 lowercase hex digits');
        }
        sha256 = texture.sha256;
      }
      return {
        imageName: text(texture.imageName, `${texturePath}.imageName`),
        packImages: texture.packImages === undefined ? null : texture.packImages,
        sha256,
      };
    });
    return { name: text(entry.name, `${where}.name`), textures };
  });
  return { declarationVersion: DECLARATION_SCHEMA_VERSION, recipeDigest, unit, render, collections, objects, instances, cameras, materials };
}

/**
 * Derive the declaration a recipe implies.
 *
 * This is the default when a caller does not supply its own declaration. It is
 * *not* a substitute for an independent declaration: a caller that wants to prove
 * a build is complete states what it expects separately, which is why the
 * comparator accepts a declaration that differs from the recipe.
 */
export function deriveExpectedDeclaration(recipe, options = {}) {
  const normalized = validateRecipe(recipe);
  const flat = flattenCollections(normalized.collections);
  const objects = [
    ...normalized.primitives.map((entry) => ({
      name: entry.name,
      objectType: entry.primitiveType === 'empty' ? 'EMPTY' : 'MESH',
      materialNames: [...entry.materialNames],
      sharedDataWith: normalized.primitives
        .filter((candidate) => candidate !== entry && (candidate.sharedDataFrom === entry.name || candidate.name === entry.sharedDataFrom))
        .map((candidate) => candidate.name),
    })),
    ...normalized.collectionInstances.map((entry) => ({ name: entry.name, objectType: 'EMPTY', materialNames: [], sharedDataWith: [] })),
    ...normalized.cameras.map((entry) => ({ name: entry.name, objectType: 'CAMERA', materialNames: [], sharedDataWith: [] })),
  ];
  return validateExpectedDeclaration({
    declarationVersion: DECLARATION_SCHEMA_VERSION,
    recipeDigest: options.recipeDigest ?? null,
    unit: { ...normalized.unit },
    render: { engineType: normalized.render.engineType, deviceType: normalized.render.deviceType },
    collections: flat.map((entry) => ({
      path: entry.path,
      parentPath: entry.parentPath,
      objectNames: [
        ...normalized.primitives.filter((primitive) => primitive.collection === entry.path).map((primitive) => primitive.name),
        ...normalized.collectionInstances.filter((instance) => instance.collection === entry.path).map((instance) => instance.name),
        ...normalized.cameras.filter((camera) => camera.collection === entry.path).map((camera) => camera.name),
      ],
    })),
    objects,
    instances: normalized.collectionInstances.map((entry) => ({
      name: entry.name,
      sourceCollection: entry.sourceCollection,
      instanceType: entry.instanceType,
    })),
    cameras: normalized.cameras.map((entry) => ({
      name: entry.name,
      lensMm: entry.lensMm,
      clipStart: entry.clipStart,
      clipEnd: entry.clipEnd,
    })),
    materials: normalized.materials.map((material) => ({
      name: material.name,
      textures: material.textures.map((texture) => ({
        imageName: texture.imageName,
        packImages: texture.packImages,
        sha256: null,
      })),
    })),
  });
}

export { PRIMITIVE_PARAMETERS };
