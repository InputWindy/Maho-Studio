// Closed-object and invariant validation for studio.operator/1.0.
// Pure computation. Filesystem access in verifyProtocolLock is injected by the caller.

import { isAbsolute, join } from 'node:path';
import {
  CanonicalizationError,
  assertWellFormedString,
  canonicalDigest,
  sha256Bytes,
} from './canonical.mjs';
import {
  DIGEST_REGEX,
  EFFECT_TYPES,
  ID_REGEX,
  PROTOCOL_LOCK_PATHS,
  PROTOCOL_V1,
  SEVERITY_TYPES,
  SHAPE_TYPES,
  SOURCE_TYPES,
  STORAGE_TYPES,
  UTC_MS_TIME_REGEX,
  SEMVER_REGEX,
} from './constants.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

export class CoreError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    if (options.port !== undefined) this.port = options.port;
  }
}

function fail(code, message, options) {
  throw new CoreError(code, message, options);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function toDiagnostic(error) {
  if (!(error instanceof CoreError)) throw error;
  const diagnostic = {
    code: error.code,
    severityType: 'Error',
    message: error.message,
  };
  if (error.port !== undefined) diagnostic.port = error.port;
  return diagnostic;
}

function resultOf(run) {
  try {
    return { statusType: 'Ok', value: run() };
  } catch (error) {
    if (error instanceof CoreError) {
      return { statusType: 'Rejected', diagnostics: [toDiagnostic(error)] };
    }
    throw error;
  }
}

function rejected(code, message) {
  return { statusType: 'Rejected', diagnostics: [{ code, severityType: 'Error', message }] };
}

function assertObject(value, path) {
  if (!isPlainObject(value)) fail('core.object', `${path} must be a plain object`);
}

function assertExactFields(object, required, optional, path) {
  assertObject(object, path);
  const allowed = new Set([...required, ...optional]);
  if (Object.getOwnPropertySymbols(object).length > 0) {
    fail('core.symbol-field', `${path} has symbol-keyed properties`);
  }
  for (const key of Object.getOwnPropertyNames(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor)) {
      fail('core.accessor', `${path}.${key} uses an accessor property`);
    }
    if (!allowed.has(key)) fail('core.unknown-field', `${path} has unknown field "${key}"`);
  }
  for (const key of required) {
    if (!hasOwn.call(object, key)) fail('core.missing-field', `${path} is missing required field "${key}"`);
  }
  for (const key of optional) {
    if (hasOwn.call(object, key) && object[key] === null) {
      fail('core.null-field', `${path}.${key} must be omitted instead of null`);
    }
  }
}

function assertString(value, path, { nonEmpty = false } = {}) {
  if (typeof value !== 'string') fail('core.string', `${path} must be a string`);
  try {
    assertWellFormedString(value, path);
  } catch (error) {
    if (error instanceof CanonicalizationError) fail('core.unicode', error.message);
    throw error;
  }
  if (nonEmpty && value.length === 0) fail('core.string', `${path} must not be empty`);
  return value;
}

function assertBoolean(value, path) {
  if (typeof value !== 'boolean') fail('core.boolean', `${path} must be a boolean`);
  return value;
}

function assertArray(value, path) {
  if (!Array.isArray(value)) fail('core.array', `${path} must be an array`);
  return value;
}

export function isValidId(value) {
  return typeof value === 'string' && ID_REGEX.test(value);
}

export function isValidVersion(value) {
  return typeof value === 'string' && SEMVER_REGEX.test(value);
}

export function isValidDigest(value) {
  return typeof value === 'string' && DIGEST_REGEX.test(value);
}

export function isValidUtcTime(value) {
  if (typeof value !== 'string' || !UTC_MS_TIME_REGEX.test(value)) return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

export function isSafeUInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isValidSet(values) {
  if (!Array.isArray(values)) return false;
  let previous = null;
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0) return false;
    for (let index = 0; index < value.length; index += 1) {
      if (value.charCodeAt(index) > 0x7f) return false;
    }
    if (seen.has(value)) return false;
    if (previous !== null && !(previous < value)) return false;
    seen.add(value);
    previous = value;
  }
  return true;
}

function assertId(value, path) {
  if (!isValidId(value)) fail('core.id', `${path} must be an ASCII identifier (letters, digits, dot, underscore, hyphen)`);
  return value;
}

function assertVersion(value, path) {
  if (!isValidVersion(value)) fail('core.version', `${path} must be a version without leading zeros`);
  return value;
}

function assertDigest(value, path) {
  if (!isValidDigest(value)) fail('core.digest', `${path} must be "sha256:" followed by 64 lowercase hex digits`);
  return value;
}

function assertUInt(value, path) {
  if (!isSafeUInt(value)) fail('core.uint', `${path} must be a non-negative safe integer`);
  return value;
}

function assertPositiveUInt(value, path) {
  if (!isSafeUInt(value) || value === 0) fail('core.positive-uint', `${path} must be a positive safe integer`);
  return value;
}

function assertCanonicalStringSet(value, path) {
  if (!Array.isArray(value)) fail('core.set', `${path} must be an array`);
  if (!isValidSet(value)) {
    for (const item of value) {
      if (typeof item !== 'string') fail('core.set-item', `${path} must contain only ASCII strings`);
    }
    fail('core.set-order', `${path} must be ASCII ascending, without duplicates`);
  }
  return value;
}

function assertIdSet(value, path) {
  assertCanonicalStringSet(value, path);
  for (const [index, item] of value.entries()) assertId(item, `${path}[${index}]`);
  return value;
}

function assertDigestSet(value, path) {
  assertCanonicalStringSet(value, path);
  for (const [index, item] of value.entries()) assertDigest(item, `${path}[${index}]`);
  return value;
}

export function computeRef(definition) {
  assertObject(definition, '$definition');
  assertId(definition.id, 'definition.id');
  assertVersion(definition.version, 'definition.version');
  assertDigest(definition.semantics, 'definition.semantics');
  return {
    id: definition.id,
    version: definition.version,
    digest: canonicalDigest(definition),
  };
}

function assertRef(value, path) {
  assertExactFields(value, ['id', 'version', 'digest'], [], path);
  assertId(value.id, `${path}.id`);
  assertVersion(value.version, `${path}.version`);
  assertDigest(value.digest, `${path}.digest`);
  return value;
}

function refsEqual(left, right) {
  return left.id === right.id && left.version === right.version && left.digest === right.digest;
}

function assertProvider(value, path) {
  assertExactFields(value, ['manifest', 'packageDigest', 'offerId', 'environment'], [], path);
  assertDigest(value.manifest, `${path}.manifest`);
  assertDigest(value.packageDigest, `${path}.packageDigest`);
  assertId(value.offerId, `${path}.offerId`);
  assertDigest(value.environment, `${path}.environment`);
  return value;
}

function assertTarget(value, path) {
  assertExactFields(value, ['resourceId', 'expectedRevision'], [], path);
  assertId(value.resourceId, `${path}.resourceId`);
  if (value.expectedRevision !== null) assertId(value.expectedRevision, `${path}.expectedRevision`);
  return value;
}

export function checkShape(shape, path = '$shape') {
  return resultOf(() => {
    assertShape(shape, path);
    return shape;
  });
}

function assertShape(shape, path) {
  assertObject(shape, path);
  if (typeof shape.shapeType !== 'string' || !SHAPE_TYPES.includes(shape.shapeType)) {
    fail('shape.type', `${path}.shapeType must be one of ${SHAPE_TYPES.join(', ')}`);
  }
  switch (shape.shapeType) {
    case 'Text':
    case 'Boolean':
    case 'Integer':
    case 'Number':
      assertExactFields(shape, ['shapeType'], [], path);
      return;
    case 'Enum': {
      assertExactFields(shape, ['shapeType', 'values'], [], path);
      assertArray(shape.values, `${path}.values`);
      if (shape.values.length === 0) fail('shape.enum-empty', `${path}.values must not be empty`);
      const seen = new Set();
      for (const [index, entry] of shape.values.entries()) {
        assertString(entry, `${path}.values[${index}]`, { nonEmpty: true });
        if (seen.has(entry)) fail('shape.enum-duplicate', `${path}.values repeats "${entry}"`);
        seen.add(entry);
      }
      return;
    }
    case 'List':
      assertExactFields(shape, ['shapeType', 'item'], [], path);
      assertShape(shape.item, `${path}.item`);
      return;
    case 'Record': {
      assertExactFields(shape, ['shapeType', 'fields', 'optional'], [], path);
      assertObject(shape.fields, `${path}.fields`);
      for (const [name, field] of Object.entries(shape.fields)) {
        assertId(name, `${path}.fields key`);
        assertShape(field, `${path}.fields.${name}`);
      }
      assertIdSet(shape.optional, `${path}.optional`);
      for (const [index, name] of shape.optional.entries()) {
        if (!hasOwn.call(shape.fields, name)) {
          fail('shape.optional-unknown', `${path}.optional[${index}] names an unknown field "${name}"`);
        }
      }
      return;
    }
    default:
      fail('shape.type', `${path}.shapeType is unsupported`);
  }
}

export function checkTypeDef(definition, path = '$type') {
  return resultOf(() => {
    assertTypeDef(definition, path);
    return definition;
  });
}

function assertTypeDef(definition, path) {
  assertObject(definition, path);
  if (typeof definition.storageType !== 'string' || !STORAGE_TYPES.includes(definition.storageType)) {
    fail('type.storage', `${path}.storageType must be one of ${STORAGE_TYPES.join(', ')}`);
  }
  if (definition.storageType === 'Inline') {
    assertExactFields(definition, ['id', 'version', 'semantics', 'storageType', 'shape'], [], path);
    assertShape(definition.shape, `${path}.shape`);
  } else {
    assertExactFields(definition, ['id', 'version', 'semantics', 'storageType'], [], path);
  }
  assertId(definition.id, `${path}.id`);
  assertVersion(definition.version, `${path}.version`);
  assertDigest(definition.semantics, `${path}.semantics`);
  return definition;
}

export function checkPort(port, path = '$port') {
  return resultOf(() => {
    assertPort(port, path);
    return port;
  });
}

function assertPort(port, path) {
  assertExactFields(port, ['type', 'optional'], [], path);
  assertRef(port.type, `${path}.type`);
  assertBoolean(port.optional, `${path}.optional`);
  return port;
}

export function checkOperatorDef(definition, path = '$operator') {
  return resultOf(() => {
    assertOperatorDef(definition, path);
    return definition;
  });
}

function assertOperatorDef(definition, path) {
  assertExactFields(definition, ['id', 'version', 'semantics', 'inputs', 'outputs', 'effectType'], [], path);
  assertId(definition.id, `${path}.id`);
  assertVersion(definition.version, `${path}.version`);
  assertDigest(definition.semantics, `${path}.semantics`);
  if (typeof definition.effectType !== 'string' || !EFFECT_TYPES.includes(definition.effectType)) {
    fail('operator.effect', `${path}.effectType must be one of ${EFFECT_TYPES.join(', ')}`);
  }
  for (const side of ['inputs', 'outputs']) {
    assertObject(definition[side], `${path}.${side}`);
    for (const [name, port] of Object.entries(definition[side])) {
      assertId(name, `${path}.${side} key`);
      assertPort(port, `${path}.${side}.${name}`);
    }
  }
  return definition;
}

function definitionKey(definition) {
  return `${definition.id}@${definition.version}`;
}

function indexContracts(contracts) {
  assertExactFields(contracts, ['types', 'operators'], [], '$contracts');
  assertArray(contracts.types, '$contracts.types');
  assertArray(contracts.operators, '$contracts.operators');

  const typeIndex = new Map();
  for (const [index, definition] of contracts.types.entries()) {
    assertTypeDef(definition, `$contracts.types[${index}]`);
    const key = definitionKey(definition);
    const digest = canonicalDigest(definition);
    const existing = typeIndex.get(key);
    if (existing) {
      if (existing.digest !== digest) {
        fail('contracts.conflicting-definition', `$contracts.types repeats ${key} with a different definition`);
      }
      continue;
    }
    typeIndex.set(key, { definition, digest });
  }

  const operatorIndex = new Map();
  for (const [index, definition] of contracts.operators.entries()) {
    assertOperatorDef(definition, `$contracts.operators[${index}]`);
    const key = definitionKey(definition);
    const digest = canonicalDigest(definition);
    const existing = operatorIndex.get(key);
    if (existing) {
      if (existing.digest !== digest) {
        fail('contracts.conflicting-definition', `$contracts.operators repeats ${key} with a different definition`);
      }
      continue;
    }
    operatorIndex.set(key, { definition, digest });
  }

  for (const [key, entry] of operatorIndex) {
    for (const side of ['inputs', 'outputs']) {
      for (const [name, port] of Object.entries(entry.definition[side])) {
        const typeKey = definitionKey(port.type);
        const known = typeIndex.get(typeKey);
        if (!known) {
          fail('contracts.unknown-type', `${key}.${side}.${name} references unknown type ${typeKey}`);
        }
        if (known.digest !== port.type.digest) {
          fail('contracts.type-digest', `${key}.${side}.${name} type digest does not match the definition of ${typeKey}`);
        }
      }
    }
  }

  return { contracts, typeIndex, operatorIndex };
}

export function checkContractSet(contracts) {
  return resultOf(() => {
    indexContracts(contracts);
    return contracts;
  });
}

function resolveValueType(index, ref, path) {
  const key = definitionKey(ref);
  const known = index.typeIndex.get(key);
  if (!known) fail('value.unknown-type', `${path} references unknown type ${key}`);
  if (known.digest !== ref.digest) fail('value.type-digest', `${path} type digest does not match ${key}`);
  return known.definition;
}

export function checkArtifactRef(artifact, path = '$artifact') {
  return resultOf(() => {
    assertArtifactRef(artifact, path);
    return artifact;
  });
}

function assertArtifactRef(artifact, path) {
  assertExactFields(artifact, ['content', 'bytes', 'dependencies'], [], path);
  assertDigest(artifact.content, `${path}.content`);
  assertUInt(artifact.bytes, `${path}.bytes`);
  assertDigestSet(artifact.dependencies, `${path}.dependencies`);
  return artifact;
}

export function checkValue(contracts, value, path = '$value') {
  return resultOf(() => {
    const index = indexContracts(contracts);
    assertValue(index, value, path);
    return value;
  });
}

function assertValue(index, value, path, expectedType) {
  assertObject(value, path);
  if (typeof value.storageType !== 'string' || !STORAGE_TYPES.includes(value.storageType)) {
    fail('value.storage', `${path}.storageType must be one of ${STORAGE_TYPES.join(', ')}`);
  }
  if (value.storageType === 'Inline') {
    assertExactFields(value, ['type', 'storageType', 'value'], [], path);
  } else {
    assertExactFields(value, ['type', 'storageType', 'artifact'], [], path);
  }
  assertRef(value.type, `${path}.type`);
  const definition = resolveValueType(index, value.type, `${path}.type`);
  if (definition.storageType !== value.storageType) {
    fail('value.storage-mismatch', `${path}.storageType is ${value.storageType} but ${definitionKey(definition)} is ${definition.storageType}`);
  }
  if (expectedType && !refsEqual(value.type, expectedType)) {
    fail('value.type-mismatch', `${path}.type does not exactly match the declared port type ${definitionKey(expectedType)}`);
  }
  if (value.storageType === 'Inline') {
    assertShapeValue(definition.shape, value.value, `${path}.value`);
  } else {
    assertArtifactRef(value.artifact, `${path}.artifact`);
  }
  return value;
}

function assertShapeValue(shape, value, path) {
  switch (shape.shapeType) {
    case 'Text':
      assertString(value, path);
      return;
    case 'Boolean':
      assertBoolean(value, path);
      return;
    case 'Integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        fail('value.integer', `${path} must be a safe integer`);
      }
      return;
    case 'Number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail('value.number', `${path} must be a finite number`);
      }
      return;
    case 'Enum':
      if (typeof value !== 'string' || !shape.values.includes(value)) {
        fail('value.enum', `${path} must be one of the enum values`);
      }
      return;
    case 'List':
      assertArray(value, path);
      if (Object.getOwnPropertySymbols(value).length > 0) {
        fail('core.symbol-field', `${path} has symbol-keyed properties`);
      }
      for (const name of Object.getOwnPropertyNames(value)) {
        if (name === 'length') continue;
        if (!/^(?:0|[1-9]\d*)$/.test(name) || Number(name) >= value.length) {
          fail('value.array-property', `${path} has a non-index property "${name}"`);
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor || !('value' in descriptor)) {
          fail('core.accessor', `${path}[${name}] uses an accessor property`);
        }
      }
      for (let position = 0; position < value.length; position += 1) {
        if (!hasOwn.call(value, String(position))) fail('value.array-hole', `${path} has a hole at index ${position}`);
        assertShapeValue(shape.item, value[position], `${path}[${position}]`);
      }
      return;
    case 'Record': {
      assertObject(value, path);
      if (Object.getOwnPropertySymbols(value).length > 0) {
        fail('core.symbol-field', `${path} has symbol-keyed properties`);
      }
      for (const key of Object.getOwnPropertyNames(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor)) {
          fail('core.accessor', `${path}.${key} uses an accessor property`);
        }
        if (!hasOwn.call(shape.fields, key)) fail('value.unknown-field', `${path} has unknown field "${key}"`);
      }
      for (const [name, field] of Object.entries(shape.fields)) {
        const optional = shape.optional.includes(name);
        if (!hasOwn.call(value, name)) {
          if (!optional) fail('value.missing-field', `${path} is missing required field "${name}"`);
          continue;
        }
        assertShapeValue(field, value[name], `${path}.${name}`);
      }
      return;
    }
    default:
      fail('value.shape', `${path} uses an unsupported shape`);
  }
}

export function validate(contracts, value) {
  return resultOf(() => {
    const index = indexContracts(contracts);
    assertValue(index, value, '$value');
    return value;
  });
}

function assertDiagnostic(diagnostic, path) {
  assertExactFields(diagnostic, ['code', 'severityType', 'message'], ['port', 'resourceId', 'evidence'], path);
  assertId(diagnostic.code, `${path}.code`);
  if (typeof diagnostic.severityType !== 'string' || !SEVERITY_TYPES.includes(diagnostic.severityType)) {
    fail('diagnostic.severity', `${path}.severityType must be one of ${SEVERITY_TYPES.join(', ')}`);
  }
  assertString(diagnostic.message, `${path}.message`);
  if (hasOwn.call(diagnostic, 'port')) assertId(diagnostic.port, `${path}.port`);
  if (hasOwn.call(diagnostic, 'resourceId')) assertId(diagnostic.resourceId, `${path}.resourceId`);
  if (hasOwn.call(diagnostic, 'evidence')) {
    assertArray(diagnostic.evidence, `${path}.evidence`);
    for (const [index, artifact] of diagnostic.evidence.entries()) {
      assertArtifactRef(artifact, `${path}.evidence[${index}]`);
    }
  }
  return diagnostic;
}

function assertProposal(proposal, path) {
  assertExactFields(proposal, ['runId', 'baseRevision', 'add', 'supersede', 'rationale', 'evidence'], [], path);
  assertId(proposal.runId, `${path}.runId`);
  assertUInt(proposal.baseRevision, `${path}.baseRevision`);
  assertArray(proposal.add, `${path}.add`);
  for (const [index, task] of proposal.add.entries()) {
    assertObject(task, `${path}.add[${index}]`);
    assertId(task.taskId, `${path}.add[${index}].taskId`);
  }
  assertIdSet(proposal.supersede, `${path}.supersede`);
  assertString(proposal.rationale, `${path}.rationale`);
  assertArray(proposal.evidence, `${path}.evidence`);
  for (const [index, artifact] of proposal.evidence.entries()) {
    assertArtifactRef(artifact, `${path}.evidence[${index}]`);
  }
  return proposal;
}

function assertBinding(index, binding, path, expectedType) {
  assertObject(binding, path);
  assertExactFields(binding, ['sourceType'], ['value', 'taskId', 'port'], path);
  if (typeof binding.sourceType !== 'string' || !SOURCE_TYPES.includes(binding.sourceType)) {
    fail('binding.source', `${path}.sourceType must be one of ${SOURCE_TYPES.join(', ')}`);
  }
  if (binding.sourceType === 'Value') {
    if (!hasOwn.call(binding, 'value') || hasOwn.call(binding, 'taskId') || hasOwn.call(binding, 'port')) {
      fail('binding.value-fields', `${path} with sourceType Value must carry only "value"`);
    }
    assertValue(index, binding.value, `${path}.value`, expectedType);
    return;
  }
  if (hasOwn.call(binding, 'value') || !hasOwn.call(binding, 'taskId') || !hasOwn.call(binding, 'port')) {
    fail('binding.output-fields', `${path} with sourceType Output must carry only "taskId" and "port"`);
  }
  assertId(binding.taskId, `${path}.taskId`);
  assertId(binding.port, `${path}.port`);
}

function assertPlan(index, plan) {
  assertExactFields(plan, ['tasks', 'budget'], [], '$plan');
  assertObject(plan.budget, '$plan.budget');
  for (const [dimension, amount] of Object.entries(plan.budget)) {
    assertId(dimension, `$plan.budget key`);
    assertUInt(amount, `$plan.budget.${dimension}`);
  }
  assertArray(plan.tasks, '$plan.tasks');

  const tasks = new Map();
  const resolved = new Map();
  for (const [position, task] of plan.tasks.entries()) {
    const path = `$plan.tasks[${position}]`;
    assertExactFields(task, ['taskId', 'need', 'inputs', 'after', 'reads', 'requires', 'maxAttempts', 'timeoutMs'], ['target'], path);
    assertId(task.taskId, `${path}.taskId`);
    if (tasks.has(task.taskId)) fail('graph.duplicate-task', `$plan repeats taskId ${task.taskId}`);
    tasks.set(task.taskId, task);

    assertExactFields(task.need, ['operator', 'features'], ['pin'], `${path}.need`);
    assertRef(task.need.operator, `${path}.need.operator`);
    assertIdSet(task.need.features, `${path}.need.features`);
    if (hasOwn.call(task.need, 'pin')) assertProvider(task.need.pin, `${path}.need.pin`);

    const key = definitionKey(task.need.operator);
    const known = index.operatorIndex.get(key);
    if (!known) fail('graph.unknown-operator', `${path}.need.operator references unknown operator ${key}`);
    if (known.digest !== task.need.operator.digest) {
      fail('graph.operator-digest', `${path}.need.operator digest does not match ${key}`);
    }
    const operator = known.definition;

    assertObject(task.inputs, `${path}.inputs`);
    for (const [name, binding] of Object.entries(task.inputs)) {
      assertId(name, `${path}.inputs key`);
      const port = operator.inputs[name];
      if (!port) fail('graph.unknown-input', `${path}.inputs has unknown port "${name}"`);
      try {
        assertBinding(index, binding, `${path}.inputs.${name}`, port.type);
      } catch (error) {
        if (error instanceof CoreError && error.port === undefined) error.port = name;
        throw error;
      }
    }
    for (const [name, port] of Object.entries(operator.inputs)) {
      if (!port.optional && !hasOwn.call(task.inputs, name)) {
        fail('graph.missing-input', `${path}.inputs is missing required port "${name}"`, { port: name });
      }
    }

    assertIdSet(task.after, `${path}.after`);
    assertIdSet(task.reads, `${path}.reads`);
    assertIdSet(task.requires, `${path}.requires`);
    assertPositiveUInt(task.maxAttempts, `${path}.maxAttempts`);
    assertPositiveUInt(task.timeoutMs, `${path}.timeoutMs`);
    if (hasOwn.call(task, 'target')) assertTarget(task.target, `${path}.target`);

    if (operator.effectType === 'Compute') {
      if (task.reads.length > 0) fail('graph.compute-reads', `${path}.reads must be empty for a Compute operator`);
      if (hasOwn.call(task, 'target')) fail('graph.compute-target', `${path}.target is forbidden for a Compute operator`);
    } else if (operator.effectType === 'Observe') {
      if (hasOwn.call(task, 'target')) fail('graph.observe-target', `${path}.target is forbidden for an Observe operator`);
    } else if (!hasOwn.call(task, 'target')) {
      fail('graph.publish-target', `${path}.target is required for a Publish operator`);
    }

    resolved.set(task.taskId, { task, operator, path });
  }

  for (const [taskId, { task, operator, path }] of resolved) {
    for (const dependency of task.after) {
      if (dependency === taskId) fail('graph.self-edge', `${path}.after references its own taskId`);
      if (!tasks.has(dependency)) fail('graph.unknown-task', `${path}.after references unknown taskId ${dependency}`);
    }
    for (const [name, binding] of Object.entries(task.inputs)) {
      if (binding.sourceType !== 'Output') continue;
      if (binding.taskId === taskId) fail('graph.self-edge', `${path}.inputs.${name} references its own taskId`);
      const source = resolved.get(binding.taskId);
      if (!source) fail('graph.unknown-task', `${path}.inputs.${name} references unknown taskId ${binding.taskId}`);
      const sourcePort = source.operator.outputs[binding.port];
      if (!sourcePort) fail('graph.unknown-output', `${path}.inputs.${name} references unknown output "${binding.port}"`);
      if (sourcePort.optional && !operator.inputs[name].optional) {
        fail('graph.optional-output', `${path}.inputs.${name} connects an optional output to a required input`, { port: name });
      }
      if (!refsEqual(sourcePort.type, operator.inputs[name].type)) {
        fail('graph.type-mismatch', `${path}.inputs.${name} port types do not exactly match`);
      }
    }
  }

  detectCycle(resolved);
  return plan;
}

function detectCycle(resolved) {
  const edges = new Map();
  for (const taskId of resolved.keys()) edges.set(taskId, []);
  for (const [taskId, { task }] of resolved) {
    for (const dependency of task.after) edges.get(taskId).push(dependency);
    for (const binding of Object.values(task.inputs)) {
      if (binding.sourceType === 'Output') edges.get(taskId).push(binding.taskId);
    }
  }
  const state = new Map();
  const stack = [];
  const visit = (taskId) => {
    const current = state.get(taskId) ?? 0;
    if (current === 1) {
      const start = stack.indexOf(taskId);
      const cycle = [...stack.slice(start), taskId].join(' -> ');
      fail('graph.cycle', `The task graph contains a cycle: ${cycle}`);
    }
    if (current === 2) return;
    state.set(taskId, 1);
    stack.push(taskId);
    for (const dependency of edges.get(taskId)) {
      if (resolved.has(dependency)) visit(dependency);
    }
    stack.pop();
    state.set(taskId, 2);
  };
  for (const taskId of resolved.keys()) visit(taskId);
}

export function checkGraph(contracts, plan) {
  return resultOf(() => {
    const index = indexContracts(contracts);
    assertPlan(index, plan);
    return plan;
  });
}

export function checkOutputs(operator, output, contracts) {
  return resultOf(() => {
    const index = indexContracts(contracts);
    assertObject(operator, '$operator');
    const key = definitionKey(operator);
    const known = index.operatorIndex.get(key);
    if (!known) fail('outputs.unknown-operator', `$operator references unknown operator ${key}`);
    if (known.digest !== canonicalDigest(operator)) {
      fail('outputs.operator-digest', `$operator digest does not match ${key}`);
    }
    const definition = known.definition;

    assertExactFields(output, ['outputs', 'diagnostics'], ['proposal'], '$output');
    assertObject(output.outputs, '$output.outputs');
    assertArray(output.diagnostics, '$output.diagnostics');
    for (const [position, diagnostic] of output.diagnostics.entries()) {
      assertDiagnostic(diagnostic, `$output.diagnostics[${position}]`);
    }
    const errorDiagnostic = output.diagnostics.find((diagnostic) => diagnostic.severityType === 'Error');
    if (errorDiagnostic) {
      fail('outputs.error-diagnostic', `$output.diagnostics contains an Error diagnostic and cannot be a successful output`, {
        port: errorDiagnostic.port,
      });
    }

    for (const [name, value] of Object.entries(output.outputs)) {
      assertId(name, '$output.outputs key');
      const port = definition.outputs[name];
      if (!port) fail('outputs.unknown-port', `$output.outputs has unknown port "${name}"`);
      try {
        assertValue(index, value, `$output.outputs.${name}`, port.type);
      } catch (error) {
        if (error instanceof CoreError && error.port === undefined) error.port = name;
        throw error;
      }
    }
    for (const [name, port] of Object.entries(definition.outputs)) {
      if (!port.optional && !hasOwn.call(output.outputs, name)) {
        fail('outputs.missing-port', `$output.outputs is missing required port "${name}"`, { port: name });
      }
    }
    if (hasOwn.call(output, 'proposal')) assertProposal(output.proposal, '$output.proposal');
    return output;
  });
}

function assertIdArray(value, path) {
  assertArray(value, path);
  const seen = new Set();
  for (const [index, item] of value.entries()) {
    assertId(item, `${path}[${index}]`);
    if (seen.has(item)) fail('core.set-duplicate', `${path} repeats "${item}"`);
    seen.add(item);
  }
  return value;
}

export function computeGrantSubject(subject) {
  assertExactFields(subject, ['runId', 'task', 'provider', 'inputs', 'policy', 'decisions'], [], '$grant');
  assertId(subject.runId, '$grant.runId');
  if (typeof subject.task === 'string') assertId(subject.task, '$grant.task');
  else assertObject(subject.task, '$grant.task');
  assertProvider(subject.provider, '$grant.provider');
  assertObject(subject.inputs, '$grant.inputs');
  for (const key of Object.keys(subject.inputs)) assertId(key, '$grant.inputs key');
  assertDigest(subject.policy, '$grant.policy');
  assertIdArray(subject.decisions, '$grant.decisions');
  return canonicalDigest({
    runId: subject.runId,
    task: subject.task,
    provider: subject.provider,
    inputs: subject.inputs,
    policy: subject.policy,
    decisions: subject.decisions,
  });
}

export function computeDecisionSubject(subject) {
  assertExactFields(subject, ['runId', 'taskId', 'gateId', 'policy', 'subjects', 'evidence'], [], '$decision');
  assertId(subject.runId, '$decision.runId');
  assertId(subject.taskId, '$decision.taskId');
  assertId(subject.gateId, '$decision.gateId');
  assertDigest(subject.policy, '$decision.policy');
  assertArray(subject.subjects, '$decision.subjects');
  for (const [index, value] of subject.subjects.entries()) assertObject(value, `$decision.subjects[${index}]`);
  assertArray(subject.evidence, '$decision.evidence');
  for (const [index, artifact] of subject.evidence.entries()) {
    assertArtifactRef(artifact, `$decision.evidence[${index}]`);
  }
  return canonicalDigest({
    runId: subject.runId,
    taskId: subject.taskId,
    gateId: subject.gateId,
    policy: subject.policy,
    subjects: subject.subjects,
    evidence: subject.evidence,
  });
}

export function computeComputeKey(subject) {
  assertExactFields(subject, ['operator', 'provider', 'inputs'], [], '$computeKey');
  assertRef(subject.operator, '$computeKey.operator');
  assertProvider(subject.provider, '$computeKey.provider');
  assertObject(subject.inputs, '$computeKey.inputs');
  for (const key of Object.keys(subject.inputs)) assertId(key, '$computeKey.inputs key');
  return canonicalDigest({
    operator: subject.operator,
    provider: subject.provider,
    inputs: subject.inputs,
  });
}

export function computePublishRequestDigest(subject) {
  assertExactFields(subject, ['operator', 'provider', 'inputs', 'target', 'reads'], [], '$publish');
  assertRef(subject.operator, '$publish.operator');
  assertProvider(subject.provider, '$publish.provider');
  assertObject(subject.inputs, '$publish.inputs');
  for (const key of Object.keys(subject.inputs)) assertId(key, '$publish.inputs key');
  assertTarget(subject.target, '$publish.target');
  assertIdSet(subject.reads, '$publish.reads');
  return canonicalDigest({
    operator: subject.operator,
    provider: subject.provider,
    inputs: subject.inputs,
    target: subject.target,
    reads: subject.reads,
  });
}

function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.includes('\\') || value.includes('\0')) return false;
  if (value.startsWith('/') || isAbsolute(value)) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const segments = value.split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function decodeUtf8(bytes) {
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
  if (!(bytes instanceof Uint8Array)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function readLockFile(readFile, rootDir, relativePath) {
  const absolute = join(rootDir, ...relativePath.split('/'));
  try {
    return readFile(absolute);
  } catch (error) {
    return { error };
  }
}

export function verifyProtocolLock(rootDir, options = {}) {
  if (typeof rootDir !== 'string' || rootDir.length === 0) {
    return rejected('protocol-lock.root', 'rootDir must be a non-empty string');
  }
  const pathMap = options.pathMap ?? {};
  const readFile = options.readFile;
  if (typeof readFile !== 'function') {
    return rejected(
      'protocol-lock.reader-required',
      'verifyProtocolLock performs no file I/O; pass readFile or use the SDK lock reader',
    );
  }
  if (!isPlainObject(pathMap)) return rejected('protocol-lock.path-map', 'pathMap must be a plain object');
  for (const [key, value] of Object.entries(pathMap)) {
    if (!PROTOCOL_LOCK_PATHS.includes(key)) {
      return rejected('protocol-lock.path-map', `pathMap names an unknown lock path ${key}`);
    }
    if (!isSafeRelativePath(value)) {
      return rejected('protocol-lock.path-map', `pathMap.${key} must be a repository-relative POSIX path`);
    }
  }

  const lockPath = 'sdk/protocol-lock.json';
  const lockRead = readLockFile(readFile, rootDir, lockPath);
  if (lockRead?.error) {
    return rejected('protocol-lock.missing', `Cannot read ${lockPath}: ${lockRead.error.message}`);
  }
  const lockText = decodeUtf8(lockRead);
  if (lockText === null) return rejected('protocol-lock.encoding', `${lockPath} is not valid UTF-8`);
  let lock;
  try {
    lock = JSON.parse(lockText);
  } catch (error) {
    return rejected('protocol-lock.json', `${lockPath} is not valid JSON: ${error.message}`);
  }

  const diagnostics = [];
  try {
    assertExactFields(lock, ['protocol', 'files'], [], lockPath);
    if (lock.protocol !== PROTOCOL_V1) {
      fail('protocol-lock.protocol', `${lockPath}.protocol must be ${PROTOCOL_V1}`);
    }
    assertObject(lock.files, `${lockPath}.files`);
    for (const key of Object.keys(lock.files)) {
      if (!PROTOCOL_LOCK_PATHS.includes(key)) {
        fail('protocol-lock.structure', `${lockPath}.files has unexpected path ${key}`);
      }
    }
    for (const key of PROTOCOL_LOCK_PATHS) {
      if (!hasOwn.call(lock.files, key)) {
        fail('protocol-lock.structure', `${lockPath}.files is missing ${key}`);
      }
      assertDigest(lock.files[key], `${lockPath}.files.${key}`);
    }
  } catch (error) {
    if (error instanceof CoreError) return { statusType: 'Rejected', diagnostics: [toDiagnostic(error)] };
    throw error;
  }

  const verified = [];
  for (const path of PROTOCOL_LOCK_PATHS) {
    const resolved = hasOwn.call(pathMap, path) ? pathMap[path] : path;
    const expected = lock.files[path];
    const read = readLockFile(readFile, rootDir, resolved);
    if (read?.error) {
      diagnostics.push({
        code: 'protocol-lock.missing',
        severityType: 'Error',
        message: `${path} is missing at ${resolved}; map the frozen path to a readable reference copy explicitly`,
      });
      continue;
    }
    const actual = digestOfBytes(read);
    if (actual === null) {
      diagnostics.push({
        code: 'protocol-lock.encoding',
        severityType: 'Error',
        message: `${resolved} is not readable as UTF-8 bytes`,
      });
      continue;
    }
    if (actual !== expected) {
      diagnostics.push({
        code: 'protocol-lock.digest',
        severityType: 'Error',
        message: `${resolved} has ${actual}, but ${lockPath} pins ${expected} for ${path}`,
      });
      continue;
    }
    verified.push({ path, resolved, digest: actual });
  }

  if (diagnostics.length > 0) return { statusType: 'Rejected', diagnostics };
  return { statusType: 'Ok', value: { protocol: lock.protocol, files: verified } };
}

function digestOfBytes(bytes) {
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
  if (!(bytes instanceof Uint8Array)) return null;
  return sha256Bytes(bytes);
}
