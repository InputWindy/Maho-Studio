// Blender multi-part assembly manifest (`assemblyVersion: "1.0.0"`).
//
// An `AssemblySpec` is the closed declarative description of one merge of several
// already-produced `.blend` parts: who is allowed to take part, which parts must
// survive untouched, where each part sits, which objects each part is required to
// contribute, and how the declared interface ports of different parts are meant to
// mate.
//
// Three rules shape the whole module.
//
//   1. **A part is only assemblable when it is sealed.** A producer status of
//      `Sealed` or `Confirmed` is the only accepted state; `InProgress`, `Draft`
//      and `Unsealed` are refused with `UnsealedOrInProgressPart`. The status is a
//      declaration, so the assembler additionally refuses any part whose directory
//      carries a live lock or a half-finished write marker (see `write_markers.mjs`).
//   2. **Nothing is ever invented here.** The document is closed (unknown fields are
//      refused), references must resolve, and the normalised document is
//      *canonical*: parts, ports, connections and protected parts are sorted, so two
//      callers that write the same assembly in a different order produce the same
//      digest. The module is pure: it never touches the file system and never runs
//      Blender.
//   3. **An interface that cannot be satisfied is reported, never repaired.** This
//      module computes the world pose of every declared port from the declared part
//      transform, so a position or orientation conflict is known *before* a single
//      byte is assembled. The executor must not move a part to make a connection fit;
//      that decision belongs to the main creative.
//
// Classification fields end in `Type` (R7). Numbers are finite binary64, digests are
// `sha256:` plus 64 lowercase hex digits, and names are byte bounded so Blender can
// never silently truncate or rename a datablock behind a declaration.

import { canonicalDigest } from '../../../sdk/index.mjs';

export const ASSEMBLY_SCHEMA_VERSION = '1.0.0';

/** Unit systems Blender can express on `scene.unit_settings.system`. */
export const ASSEMBLY_UNIT_SYSTEMS = Object.freeze(['METRIC', 'IMPERIAL', 'NONE']);

/**
 * Every producer status the layer knows how to name, and the sealed subset.
 *
 * The sealed subset is what the schema accepts. The full enumeration exists so a
 * half-finished part is refused with the precise code `UnsealedOrInProgressPart`
 * instead of a generic schema error: the finding has to reach the producer, and
 * "your part is still in progress" is a different message from "your document is
 * malformed".
 */
export const PRODUCER_STATUS_TYPES = Object.freeze(['Sealed', 'Confirmed', 'InProgress', 'Draft', 'Unsealed']);
export const SEALED_PRODUCER_STATUS_TYPES = Object.freeze(['Sealed', 'Confirmed']);

/** The collection every assembled part is imported into: `Assembly/<partId>`. */
export const ASSEMBLY_COLLECTION_NAME = 'Assembly';

/** Part ids become collection names, so they are restricted to a file-system safe set. */
export const PART_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** `Assembly` is the container collection; a part may not take that name. */
export const RESERVED_PART_IDS = Object.freeze([ASSEMBLY_COLLECTION_NAME]);

/**
 * A mating interface is an *alignment*: two ports that are declared to connect must
 * agree in position and in direction. An angle above 90 degrees can therefore never
 * be a tolerance, which is what makes "the two directions are opposite" a conflict
 * under every legal declaration instead of a configurable exemption.
 */
export const MAX_DIRECTION_TOLERANCE_RADIANS = Math.PI / 2;

export const CONNECTION_CONFLICT_TYPES = Object.freeze([
  'PositionMismatch',
  'DirectionMismatch',
  'OccupiedPortConflict',
]);

/** The stable identity a part's object carries into the assembly. */
export function stableIdOf(partId, sourceObjectName) {
  return `${partId}::${sourceObjectName}`;
}

/** The identity of one declared connection, derived so no caller can invent one. */
export function connectionKeyOf(connection) {
  return `${connection.fromPartId}:${connection.fromPortId}->${connection.toPartId}:${connection.toPortId}`;
}

export class AssemblyValidationError extends TypeError {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'AssemblyValidationError';
    this.code = code;
    this.path = path;
    this.reason = message;
  }

  /** Protocol shaped diagnostics for the plugin's result document. */
  diagnostics() {
    return [{ code: this.code, severityType: 'Error', message: this.message }];
  }
}

const hasOwn = Object.prototype.hasOwnProperty;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function fail(code, path, message) {
  throw new AssemblyValidationError(code, path, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactFields(value, allowed, required, path, code = 'AssemblySchema') {
  if (!isPlainObject(value)) fail(code, path, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(code, `${path}.${key}`, `is not a member of ${path}`);
  }
  for (const key of required) {
    if (!hasOwn.call(value, key)) fail(code, `${path}.${key}`, 'is required');
  }
  return value;
}

function optionalObject(value, allowed, path, code = 'AssemblySchema') {
  if (value === undefined || value === null) return {};
  return exactFields(value, allowed, [], path, code);
}

function text(value, path, options = {}) {
  const { maximumBytes = 63, code = 'AssemblySchema' } = options;
  if (typeof value !== 'string') fail(code, path, 'must be a string');
  if (value.length === 0) fail(code, path, 'must not be empty');
  if (value !== value.trim()) fail(code, path, 'must not start or end with whitespace');
  if (/[\u0000-\u001f]/.test(value)) fail(code, path, 'must not contain control characters');
  if (Buffer.byteLength(value, 'utf8') > maximumBytes) {
    fail(code, path, `must not be longer than ${maximumBytes} UTF-8 bytes`);
  }
  return value;
}

function datablockName(value, path, code = 'AssemblySchema') {
  const name = text(value, path, { maximumBytes: 63, code });
  if (name.includes('/') || name.includes('\\')) fail(code, path, 'must not contain a path separator');
  return name;
}

function digest(value, path) {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) {
    fail('AssemblyDigest', path, 'must be "sha256:" followed by 64 lowercase hex digits');
  }
  return value;
}

function finiteNumber(value, path, options = {}) {
  const { minimum = -Infinity, maximum = Infinity, code = 'AssemblySchema' } = options;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(code, path, 'must be a finite number');
  if (value < minimum) fail(code, path, `must be at least ${minimum}`);
  if (value > maximum) fail(code, path, `must be at most ${maximum}`);
  return value;
}

function vector3(value, path, fallback, code = 'AssemblySchema') {
  if (value === undefined || value === null) return [...fallback];
  if (!Array.isArray(value) || value.length !== 3) fail(code, path, 'must be an array of three numbers');
  return value.map((entry, index) => finiteNumber(entry, `${path}[${index}]`, { code }));
}

function listOf(value, path) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('AssemblySchema', path, 'must be an array');
  return value;
}

function assertUnique(entries, selector, path, code = 'AssemblyNameDuplicate') {
  const seen = new Set();
  for (const entry of entries) {
    const key = selector(entry);
    if (seen.has(key)) fail(code, path, `repeats "${key}"`);
    seen.add(key);
  }
}

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// Transform
// ---------------------------------------------------------------------------------------------

/**
 * A part transform is the pose of the container empty the part is parented to.
 *
 * The rotation is an XYZ Euler triple, which is Blender's own default order
 * (`rotation_mode == "XYZ"`). Declaring the order is not enough — the *composition*
 * order has to match, so `rotationMatrix` below is the single authority both the
 * interface evaluation and the tests use, and the real-Blender suite pins it against
 * `mathutils` by comparing a declared port against the port empty Blender wrote.
 */
function normalizeTransform(node, path) {
  const transform = optionalObject(node, ['location', 'rotationEuler', 'scale'], path);
  const scale = vector3(transform.scale, `${path}.scale`, [1, 1, 1]);
  for (const [index, component] of scale.entries()) {
    if (component === 0) {
      fail('AssemblyTransform', `${path}.scale[${index}]`, 'must not be zero; a zero scale silently deletes geometry');
    }
  }
  return {
    location: vector3(transform.location, `${path}.location`, [0, 0, 0]),
    rotationEuler: vector3(transform.rotationEuler, `${path}.rotationEuler`, [0, 0, 0]),
    scale,
  };
}

/** Blender's XYZ Euler convention: `R = Rz * Ry * Rx`. */
export function rotationMatrix(rotationEuler) {
  const [x, y, z] = rotationEuler;
  const cx = Math.cos(x);
  const sx = Math.sin(x);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  const cz = Math.cos(z);
  const sz = Math.sin(z);
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

/** The 3x3 part of `T * R * S`, which is what maps a local point or direction to world space. */
export function partLinearMatrix(transform) {
  const rotation = rotationMatrix(transform.rotationEuler);
  const [sx, sy, sz] = transform.scale;
  return rotation.map((row) => [row[0] * sx, row[1] * sy, row[2] * sz]);
}

function applyLinear(matrix, vector) {
  return [
    matrix[0][0] * vector[0] + matrix[0][1] * vector[1] + matrix[0][2] * vector[2],
    matrix[1][0] * vector[0] + matrix[1][1] * vector[1] + matrix[1][2] * vector[2],
    matrix[2][0] * vector[0] + matrix[2][1] * vector[1] + matrix[2][2] * vector[2],
  ];
}

function lengthOf(vector) {
  return Math.hypot(vector[0], vector[1], vector[2]);
}

function normalizeVector(vector, path) {
  const length = lengthOf(vector);
  if (!(length > 0)) fail('AssemblyPortDirection', path, 'must not be the zero vector');
  return [vector[0] / length, vector[1] / length, vector[2] / length];
}

/**
 * Where a declared interface port really is, in assembly space.
 *
 * This is a pure prediction from the declaration. The assembler uses it to refuse an
 * unsatisfiable interface before it starts; the verifier recomputes the same questions
 * from the *observed* port empties instead, so a part that was moved during assembly
 * is caught rather than excused.
 */
export function portWorldPose(transform, port) {
  const linear = partLinearMatrix(transform);
  const rotated = applyLinear(linear, port.position);
  return {
    position: [transform.location[0] + rotated[0], transform.location[1] + rotated[1], transform.location[2] + rotated[2]],
    direction: normalizeVector(applyLinear(linear, port.direction), 'port.direction'),
  };
}

// ---------------------------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------------------------

function normalizeProducerStatus(value, path) {
  if (typeof value !== 'string') fail('AssemblySchema', path, 'must be a string');
  if (SEALED_PRODUCER_STATUS_TYPES.includes(value)) return value;
  if (PRODUCER_STATUS_TYPES.includes(value)) {
    fail(
      'UnsealedOrInProgressPart',
      path,
      `is "${value}"; only ${SEALED_PRODUCER_STATUS_TYPES.join(' or ')} parts may be assembled`,
    );
  }
  fail('AssemblySchema', path, `must be one of ${PRODUCER_STATUS_TYPES.join(', ')}`);
}

function normalizePort(entry, index, path) {
  const where = `${path}[${index}]`;
  exactFields(entry, ['portId', 'position', 'direction'], ['portId', 'position', 'direction'], where);
  const portId = text(entry.portId, `${where}.portId`, { maximumBytes: 63, code: 'AssemblyPortId' });
  if (/[:/\\]/.test(portId)) fail('AssemblyPortId', `${where}.portId`, 'must not contain ":", "/" or "\\"');
  return {
    portId,
    position: vector3(entry.position, `${where}.position`, [0, 0, 0]),
    direction: normalizeVector(vector3(entry.direction, `${where}.direction`, [0, 0, 1]), `${where}.direction`),
  };
}

function normalizePart(entry, index, label) {
  const path = `${label}.parts[${index}]`;
  exactFields(
    entry,
    [
      'partId',
      'producerStatusType',
      'blendPath',
      'expectedSha256',
      'sealDigest',
      'expectedUnitSystem',
      'expectedScaleLength',
      'transform',
      'requiredObjects',
      'interfacePorts',
      'allowDuplicateNames',
    ],
    [
      'partId',
      'producerStatusType',
      'blendPath',
      'expectedSha256',
      'sealDigest',
      'expectedUnitSystem',
      'expectedScaleLength',
      'allowDuplicateNames',
    ],
    path,
  );
  const partId = text(entry.partId, `${path}.partId`, { maximumBytes: 64, code: 'AssemblyPartId' });
  if (!PART_ID_PATTERN.test(partId)) {
    fail('AssemblyPartId', `${path}.partId`, 'must match [A-Za-z0-9][A-Za-z0-9._-]* and be at most 64 bytes');
  }
  if (RESERVED_PART_IDS.includes(partId)) {
    fail('AssemblyPartId', `${path}.partId`, `"${partId}" is reserved for the assembly container collection`);
  }
  const producerStatusType = normalizeProducerStatus(entry.producerStatusType, `${path}.producerStatusType`);
  const blendPath = text(entry.blendPath, `${path}.blendPath`, { maximumBytes: 1024, code: 'AssemblyPartPath' });
  if (!blendPath.toLowerCase().endsWith('.blend')) fail('AssemblyPartPath', `${path}.blendPath`, 'must end with ".blend"');
  const expectedSha256 = digest(entry.expectedSha256, `${path}.expectedSha256`);
  const sealDigest = entry.sealDigest === null || entry.sealDigest === undefined ? null : digest(entry.sealDigest, `${path}.sealDigest`);
  const expectedUnitSystem = entry.expectedUnitSystem;
  if (!ASSEMBLY_UNIT_SYSTEMS.includes(expectedUnitSystem)) {
    fail('AssemblySchema', `${path}.expectedUnitSystem`, `must be one of ${ASSEMBLY_UNIT_SYSTEMS.join(', ')}`);
  }
  const expectedScaleLength = finiteNumber(entry.expectedScaleLength, `${path}.expectedScaleLength`, {
    minimum: 1e-6,
    maximum: 1e6,
  });
  if (typeof entry.allowDuplicateNames !== 'boolean') {
    fail('AssemblySchema', `${path}.allowDuplicateNames`, 'must be a boolean and must be stated explicitly');
  }
  const requiredObjects = listOf(entry.requiredObjects, `${path}.requiredObjects`).map((name, nameIndex) =>
    datablockName(name, `${path}.requiredObjects[${nameIndex}]`, 'AssemblyRequiredObject'),
  );
  assertUnique(requiredObjects, (name) => name, `${path}.requiredObjects`, 'AssemblyNameDuplicate');
  const ports = listOf(entry.interfacePorts, `${path}.interfacePorts`).map((port, portIndex) =>
    normalizePort(port, portIndex, `${path}.interfacePorts`),
  );
  ports.sort((left, right) => compareText(left.portId, right.portId));
  assertUnique(ports, (port) => port.portId, `${path}.interfacePorts`, 'AssemblyPortId');
  return {
    partId,
    producerStatusType,
    blendPath,
    expectedSha256,
    sealDigest,
    expectedUnitSystem,
    expectedScaleLength,
    transform: normalizeTransform(entry.transform, `${path}.transform`),
    requiredObjects: [...requiredObjects].sort(compareText),
    interfacePorts: ports,
    allowDuplicateNames: entry.allowDuplicateNames,
  };
}

// ---------------------------------------------------------------------------------------------
// Authorization, connections, protected parts
// ---------------------------------------------------------------------------------------------

function idList(value, path, code) {
  const entries = listOf(value, path).map((entry, index) => text(entry, `${path}[${index}]`, { maximumBytes: 64, code }));
  assertUnique(entries, (entry) => entry, path, code);
  return [...entries].sort(compareText);
}

function normalizeAuthorization(node, path) {
  const authorization = optionalObject(
    node,
    ['grantId', 'allowedPartIds', 'protectedPartIds', 'allowOverwriteProtected'],
    path,
    'AssemblyAuthorization',
  );
  if (!hasOwn.call(authorization, 'allowOverwriteProtected')) {
    fail('AssemblyAuthorization', `${path}.allowOverwriteProtected`, 'must be stated explicitly');
  }
  if (authorization.allowOverwriteProtected !== false) {
    fail(
      'AssemblyAuthorization',
      `${path}.allowOverwriteProtected`,
      'must be false; overwriting a protected part is not a capability this layer has',
    );
  }
  const grantId = text(authorization.grantId, `${path}.grantId`, { maximumBytes: 256, code: 'AssemblyAuthorization' });
  const allowedPartIds = idList(authorization.allowedPartIds, `${path}.allowedPartIds`, 'AssemblyAuthorization');
  if (allowedPartIds.length === 0) fail('AssemblyAuthorization', `${path}.allowedPartIds`, 'must authorize at least one part');
  const protectedPartIds = idList(authorization.protectedPartIds, `${path}.protectedPartIds`, 'AssemblyAuthorization');
  for (const partId of protectedPartIds) {
    if (!allowedPartIds.includes(partId)) {
      fail('AssemblyAuthorization', `${path}.protectedPartIds`, `protects "${partId}", which is not authorized for assembly`);
    }
  }
  return { grantId, allowedPartIds, protectedPartIds, allowOverwriteProtected: false };
}

function normalizeConnection(entry, index, label) {
  const path = `${label}.connections[${index}]`;
  exactFields(
    entry,
    ['fromPartId', 'fromPortId', 'toPartId', 'toPortId', 'positionTolerance', 'directionTolerance'],
    ['fromPartId', 'fromPortId', 'toPartId', 'toPortId', 'positionTolerance', 'directionTolerance'],
    path,
  );
  const connection = {
    fromPartId: text(entry.fromPartId, `${path}.fromPartId`, { maximumBytes: 64, code: 'AssemblyConnection' }),
    fromPortId: text(entry.fromPortId, `${path}.fromPortId`, { maximumBytes: 63, code: 'AssemblyConnection' }),
    toPartId: text(entry.toPartId, `${path}.toPartId`, { maximumBytes: 64, code: 'AssemblyConnection' }),
    toPortId: text(entry.toPortId, `${path}.toPortId`, { maximumBytes: 63, code: 'AssemblyConnection' }),
    positionTolerance: finiteNumber(entry.positionTolerance, `${path}.positionTolerance`, {
      minimum: 0,
      maximum: 1e6,
      code: 'AssemblyConnection',
    }),
    directionTolerance: finiteNumber(entry.directionTolerance, `${path}.directionTolerance`, {
      minimum: 0,
      maximum: MAX_DIRECTION_TOLERANCE_RADIANS,
      code: 'AssemblyConnection',
    }),
  };
  if (connection.fromPartId === connection.toPartId) {
    fail('AssemblyConnection', path, 'may not connect a part to itself');
  }
  return connection;
}

function normalizeProtectedPart(entry, index, label) {
  const path = `${label}.protectedParts[${index}]`;
  exactFields(entry, ['partId', 'baselineRevisionDigest', 'baselineSha256'], ['partId', 'baselineRevisionDigest', 'baselineSha256'], path);
  return {
    partId: text(entry.partId, `${path}.partId`, { maximumBytes: 64, code: 'AssemblyProtectedPart' }),
    baselineRevisionDigest: digest(entry.baselineRevisionDigest, `${path}.baselineRevisionDigest`),
    baselineSha256: digest(entry.baselineSha256, `${path}.baselineSha256`),
  };
}

// ---------------------------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------------------------

/**
 * Validate and canonically normalise an assembly manifest.
 *
 * Returns a fresh document: parts sorted by `partId`, ports by `portId`, connections by
 * their derived key, protected parts by `partId`, id lists sorted. That canonical form
 * is what makes `assemblySpecDigestOf` independent of the order a caller happened to
 * write the declaration in, and it is what the assembler dispatches, so the import
 * order is decided here once instead of inside a process.
 */
export function validateAssemblySpec(value, label = 'assembly') {
  exactFields(
    value,
    ['assemblyVersion', 'assemblyId', 'unitSystem', 'scaleLength', 'authorization', 'parts', 'connections', 'protectedParts'],
    ['assemblyVersion', 'assemblyId', 'unitSystem', 'scaleLength', 'authorization', 'parts'],
    label,
  );
  if (value.assemblyVersion !== ASSEMBLY_SCHEMA_VERSION) {
    fail('AssemblyVersion', `${label}.assemblyVersion`, `must be "${ASSEMBLY_SCHEMA_VERSION}"`);
  }
  const assemblyId = text(value.assemblyId, `${label}.assemblyId`, { maximumBytes: 128, code: 'AssemblyId' });
  const unitSystem = value.unitSystem;
  if (!ASSEMBLY_UNIT_SYSTEMS.includes(unitSystem)) {
    fail('AssemblySchema', `${label}.unitSystem`, `must be one of ${ASSEMBLY_UNIT_SYSTEMS.join(', ')}`);
  }
  const scaleLength = finiteNumber(value.scaleLength, `${label}.scaleLength`, { minimum: 1e-6, maximum: 1e6 });
  const authorization = normalizeAuthorization(value.authorization, `${label}.authorization`);

  const parts = listOf(value.parts, `${label}.parts`).map((entry, index) => normalizePart(entry, index, label));
  if (parts.length === 0) fail('AssemblySchema', `${label}.parts`, 'must declare at least one part');
  parts.sort((left, right) => compareText(left.partId, right.partId));
  assertUnique(parts, (part) => part.partId, `${label}.parts`, 'AssemblyPartId');
  assertUnique(parts, (part) => part.blendPath, `${label}.parts`, 'AssemblyPartPath');
  const byPartId = new Map(parts.map((part) => [part.partId, part]));

  const connections = listOf(value.connections, `${label}.connections`).map((entry, index) =>
    normalizeConnection(entry, index, label),
  );
  connections.sort((left, right) => compareText(connectionKeyOf(left), connectionKeyOf(right)));
  assertUnique(connections, (connection) => connectionKeyOf(connection), `${label}.connections`, 'AssemblyConnection');
  for (const [index, connection] of connections.entries()) {
    const path = `${label}.connections[${index}]`;
    for (const [side, partId, portId] of [
      ['from', connection.fromPartId, connection.fromPortId],
      ['to', connection.toPartId, connection.toPortId],
    ]) {
      const part = byPartId.get(partId);
      if (part === undefined) fail('AssemblyConnection', `${path}.${side}PartId`, `names the undeclared part "${partId}"`);
      if (!part.interfacePorts.some((port) => port.portId === portId)) {
        fail('AssemblyConnection', `${path}.${side}PortId`, `names the undeclared port "${portId}" of part "${partId}"`);
      }
    }
  }

  const protectedParts = listOf(value.protectedParts, `${label}.protectedParts`).map((entry, index) =>
    normalizeProtectedPart(entry, index, label),
  );
  protectedParts.sort((left, right) => compareText(left.partId, right.partId));
  assertUnique(protectedParts, (entry) => entry.partId, `${label}.protectedParts`, 'AssemblyProtectedPart');
  const declaredProtected = new Set(protectedParts.map((entry) => entry.partId));
  for (const partId of authorization.protectedPartIds) {
    if (!declaredProtected.has(partId)) {
      fail(
        'AssemblyAuthorization',
        `${label}.protectedParts`,
        `is missing the protected part "${partId}": a protected part must be declared, or its baseline cannot be compared`,
      );
    }
  }
  for (const entry of protectedParts) {
    if (!authorization.protectedPartIds.includes(entry.partId)) {
      fail('AssemblyAuthorization', `${label}.protectedParts`, `declares "${entry.partId}" as protected without authorizing it in protectedPartIds`);
    }
    if (!byPartId.has(entry.partId)) {
      fail('AssemblyProtectedPart', `${label}.protectedParts`, `names the undeclared part "${entry.partId}"`);
    }
  }

  return {
    assemblyVersion: ASSEMBLY_SCHEMA_VERSION,
    assemblyId,
    unitSystem,
    scaleLength,
    authorization,
    parts,
    connections,
    protectedParts,
  };
}

/** Canonical digest of a validated manifest; independent of declaration order. */
export function assemblySpecDigestOf(spec) {
  return canonicalDigest(validateAssemblySpec(spec));
}

/**
 * Resolve every declared part location against a directory.
 *
 * A declared absolute location is kept; a relative one is resolved against the
 * manifest directory. This is the only step that turns manifest text into a machine
 * location, which is why it is separate from validation.
 */
export function resolveAssemblyPaths(spec, options = {}) {
  const baseDirectory = options.baseDirectory ?? process.cwd();
  const resolve = options.resolve ?? ((target) => target);
  return {
    ...spec,
    parts: spec.parts.map((part) => ({ ...part, absolutePath: resolve(part.blendPath, baseDirectory) })),
  };
}

/** Look one part up by id. */
export function partById(spec, partId) {
  return spec.parts.find((part) => part.partId === partId) ?? null;
}

/** Look one declared port up by part and port id. */
export function portById(part, portId) {
  return part.interfacePorts.find((port) => port.portId === portId) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Interface evaluation
// ---------------------------------------------------------------------------------------------

function rounded(value, digits = 9) {
  const factor = 10 ** digits;
  const result = Math.round(value * factor) / factor;
  return result === 0 ? 0 : result;
}

function roundedVector(vector, digits = 9) {
  return vector.map((entry) => rounded(entry, digits));
}

/**
 * Compare every declared connection against the declared part transforms.
 *
 * The answer is a decision, not a suggestion: `statusType: "Conflicted"` means the
 * assembly cannot be produced without moving a part, and moving a part is the main
 * creative's call. Nothing in this function mutates the manifest.
 */
export function evaluateInterfaceConnections(spec) {
  const resolved = [];
  const conflicts = [];
  const occupancy = new Map();
  for (const connection of spec.connections) {
    const key = connectionKeyOf(connection);
    for (const [partId, portId] of [
      [connection.fromPartId, connection.fromPortId],
      [connection.toPartId, connection.toPortId],
    ]) {
      const portKey = `${partId}:${portId}`;
      const holders = occupancy.get(portKey) ?? [];
      holders.push(key);
      occupancy.set(portKey, holders);
    }
    const fromPart = partById(spec, connection.fromPartId);
    const toPart = partById(spec, connection.toPartId);
    const fromPort = portById(fromPart, connection.fromPortId);
    const toPort = portById(toPart, connection.toPortId);
    const fromPose = portWorldPose(fromPart.transform, fromPort);
    const toPose = portWorldPose(toPart.transform, toPort);
    const delta = [
      fromPose.position[0] - toPose.position[0],
      fromPose.position[1] - toPose.position[1],
      fromPose.position[2] - toPose.position[2],
    ];
    const positionDelta = lengthOf(delta);
    const dot = Math.max(
      -1,
      Math.min(
        1,
        fromPose.direction[0] * toPose.direction[0] +
          fromPose.direction[1] * toPose.direction[1] +
          fromPose.direction[2] * toPose.direction[2],
      ),
    );
    const directionAngle = Math.acos(dot);
    const entry = {
      connectionKey: key,
      fromPartId: connection.fromPartId,
      fromPortId: connection.fromPortId,
      toPartId: connection.toPartId,
      toPortId: connection.toPortId,
      fromWorldPosition: roundedVector(fromPose.position),
      toWorldPosition: roundedVector(toPose.position),
      positionDelta: rounded(positionDelta),
      directionDot: rounded(dot),
      directionAngle: rounded(directionAngle),
      positionTolerance: connection.positionTolerance,
      directionTolerance: connection.directionTolerance,
    };
    resolved.push(entry);
    if (positionDelta > connection.positionTolerance) {
      conflicts.push({
        code: 'InterfaceConflict',
        conflictType: 'PositionMismatch',
        severityType: 'Error',
        subjectType: 'AssemblyConnection',
        subject: key,
        connectionKey: key,
        partIds: [connection.fromPartId, connection.toPartId],
        message: `the interface ${key} is ${rounded(positionDelta, 6)} apart in assembly space, beyond the declared position tolerance ${connection.positionTolerance}`,
        measured: { positionDelta: rounded(positionDelta, 6) },
        tolerance: { positionTolerance: connection.positionTolerance },
      });
    }
    if (directionAngle > connection.directionTolerance) {
      conflicts.push({
        code: 'InterfaceConflict',
        conflictType: 'DirectionMismatch',
        severityType: 'Error',
        subjectType: 'AssemblyConnection',
        subject: key,
        connectionKey: key,
        partIds: [connection.fromPartId, connection.toPartId],
        message: `the interface ${key} differs by ${rounded(directionAngle, 6)} rad in direction, beyond the declared direction tolerance ${connection.directionTolerance}`,
        measured: { directionAngle: rounded(directionAngle, 6), directionDot: rounded(dot, 6) },
        tolerance: { directionTolerance: connection.directionTolerance },
      });
    }
  }
  const sortedPortKeys = [...occupancy.keys()].sort(compareText);
  for (const portKey of sortedPortKeys) {
    const holders = occupancy.get(portKey);
    if (holders.length < 2) continue;
    const [partId, portId] = portKey.split(':');
    conflicts.push({
      code: 'InterfaceConflict',
      conflictType: 'OccupiedPortConflict',
      severityType: 'Error',
      subjectType: 'InterfacePort',
      subject: portKey,
      partId,
      portId,
      connectionKeys: holders,
      message: `the port ${portKey} is claimed by ${holders.length} connections (${holders.join(', ')}); an interface port mates with one and only one counterpart`,
      measured: { connectionCount: holders.length },
      tolerance: null,
    });
  }
  conflicts.sort((left, right) => compareText(connectionKeyOfConflict(left), connectionKeyOfConflict(right)) || compareText(left.conflictType, right.conflictType));
  return {
    statusType: conflicts.length === 0 ? 'Satisfied' : 'Conflicted',
    resolved,
    conflicts,
  };
}

function connectionKeyOfConflict(conflict) {
  return conflict.connectionKey ?? (conflict.connectionKeys ?? []).join(',');
}

export { compareText as compareAssemblyText };
