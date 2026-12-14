// Two-stage validation of an inference plan candidate.
//
// Stage 1 (`SentContextCheck`) asks one question: is this candidate a legal plan
// over exactly the contracts that were actually sent, with the authority the
// host actually granted? Stage 2 (`LiveAuthorityRecheck`) asks the second one:
// is that same authorisation still in force after the inference call returned?
//
// The two stages are separate because the answer can change between them. A
// capability can be revoked or a binding can be upgraded while a local service
// is thinking; a candidate validated against a stale snapshot must not be
// dispatched on the strength of that snapshot.
//
// Everything the model returned is kept verbatim as `rawCandidate`, and every
// refusal is a located diagnostic: which stage, which task, which port, and why.
//
// This module executes nothing. Its whole surface is validation: no process, no
// tool invocation, no filesystem write. A candidate that passes both stages only
// reaches `PendingReviewQueue` with `statusType: "PendingHostReview"` and
// `toolExecutionCount: 0`; the host still re-authorises at dispatch time.

import { canonicalDigest } from '../../src/core/canonical.mjs';
import { EFFECT_TYPES } from '../../src/core/constants.mjs';
import { isValidDigest, isValidId, isValidSet, isSafeUInt } from '../../src/core/validators.mjs';
import { compareSnapshots } from '../../src/registry/index.mjs';
import { PERMISSION_TYPES } from '../dispatch/policy_gate.mjs';
import { inspectCapabilitySnapshot, sentContextDigestOf } from './context_assembler.mjs';
import {
  assertExactFields,
  assertKnownFields,
  assertPlainObject,
  cloneJson,
  compareText,
  deepFreeze,
  fail,
  isPlainObject,
  isoOf,
  sortedUnique,
} from './support.mjs';

export const VALIDATION_STAGE_TYPES = Object.freeze(['SentContextCheck', 'LiveAuthorityRecheck']);
export const PENDING_REVIEW_STATUS_TYPES = Object.freeze(['PendingHostReview']);
export const PENDING_REVIEW_SCHEMA = 'maho.pending-review/1';

// The invariant this work order exists to protect: an inference component never
// executes a tool.
export const TOOL_EXECUTION_COUNT = 0;

export const PLAN_VALIDATION_CODES = Object.freeze({
  argument: 'inference.argument',
  emptyOrMalformed: 'EmptyOrMalformedResponse',
  structure: 'PlanStructureInvalid',
  cycle: 'PlanCycleDetected',
  fabricated: 'FabricatedOperator',
  docOnly: 'DocOnlyOperatorReference',
  unsent: 'UnsentOperatorReference',
  unknownVersion: 'UnknownOperatorVersion',
  incompatiblePort: 'IncompatiblePortWithoutConversion',
  unknownModality: 'UnknownModalityUnavailable',
  writeSet: 'UnauthorizedWriteSetEscalation',
  revoked: 'AuthorizationRevokedDuringInference',
  upgraded: 'BindingUpgradedDuringInference',
  stageInvalid: 'ValidationStageInvalid',
});

const EFFECT_RANK = Object.freeze({ Compute: 0, Observe: 1, Publish: 2 });
const PERMISSION_BY_EFFECT = Object.freeze({
  Compute: ['ReadInput'],
  Observe: ['ReadInput'],
  Publish: ['ReadInput', 'PublishTarget'],
});
const TASK_FIELDS = Object.freeze([
  'taskId',
  'need',
  'inputs',
  'after',
  'reads',
  'requires',
  'maxAttempts',
  'timeoutMs',
  'target',
]);
const TASK_REQUIRED_FIELDS = Object.freeze([
  'taskId',
  'need',
  'inputs',
  'after',
  'reads',
  'requires',
  'maxAttempts',
  'timeoutMs',
]);
const NEED_FIELDS = Object.freeze(['operator', 'features']);
const TARGET_FIELDS = Object.freeze(['resourceId', 'expectedRevision']);
const AUTHORITY_FIELDS = Object.freeze([
  'writeSet',
  'writePaths',
  'requestedWritePaths',
  'permissions',
  'grants',
  'authorization',
  'scope',
]);
const AUTHORIZATION_FIELDS = Object.freeze([
  'permissions',
  'writeSetRoots',
  'publishTargets',
  'operatorRefs',
  'maxEffectType',
]);
const PLAN_FIELDS = Object.freeze(['tasks', 'budget']);

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function errorAt(stageType, code, message, options = {}) {
  const record = {
    stageType,
    code,
    severityType: 'Error',
    message,
    taskId: options.taskId ?? null,
    port: options.port ?? null,
  };
  if (options.detail !== undefined) record.detail = options.detail;
  return record;
}

function diagnosticSortKey(record) {
  return [
    record.taskId ?? '',
    record.port ?? '',
    record.code,
    record.detail?.reasonType ?? '',
    record.detail?.field ?? '',
  ].join('|');
}

function sortDiagnostics(diagnostics) {
  const seen = new Set();
  const unique = [];
  for (const record of diagnostics) {
    const key = diagnosticSortKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(record);
  }
  return unique.sort((left, right) => compareText(diagnosticSortKey(left), diagnosticSortKey(right)));
}

// ---------------------------------------------------------------------------
// Authorisation
// ---------------------------------------------------------------------------

function normalizeWriteRoot(value, path) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(PLAN_VALIDATION_CODES.argument, `${path} must be a non-empty relative path`);
  }
  if (value.includes('\\')) fail(PLAN_VALIDATION_CODES.argument, `${path} must use "/" separators`);
  if (value.startsWith('/') || value.includes(':')) fail(PLAN_VALIDATION_CODES.argument, `${path} must be relative`);
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      fail(PLAN_VALIDATION_CODES.argument, `${path} may not contain an empty, "." or ".." segment`);
    }
  }
  return segments.join('/');
}

function normalizeRefList(value) {
  if (!Array.isArray(value)) fail(PLAN_VALIDATION_CODES.argument, '$authorization.operatorRefs must be an array');
  const refs = [];
  const seen = new Set();
  for (const [index, entry] of value.entries()) {
    const path = `$authorization.operatorRefs[${index}]`;
    assertExactFields(entry, ['id', 'version', 'digest'], [], path);
    if (!isValidId(entry.id)) fail(PLAN_VALIDATION_CODES.argument, `${path}.id must be an ASCII identifier`);
    if (typeof entry.version !== 'string' || entry.version.length === 0) {
      fail(PLAN_VALIDATION_CODES.argument, `${path}.version must be a version string`);
    }
    if (!isValidDigest(entry.digest)) fail(PLAN_VALIDATION_CODES.argument, `${path}.digest must be a sha256 digest`);
    const key = `${entry.id}@${entry.version}#${entry.digest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ id: entry.id, version: entry.version, digest: entry.digest });
  }
  return refs.sort((left, right) => compareText(`${left.id}@${left.version}#${left.digest}`, `${right.id}@${right.version}#${right.digest}`));
}

function normalizePermissionList(value) {
  if (!Array.isArray(value)) fail(PLAN_VALIDATION_CODES.argument, '$authorization.permissions must be an array');
  const permissions = new Set();
  for (const [index, permissionType] of value.entries()) {
    if (!PERMISSION_TYPES.includes(permissionType)) {
      fail(
        PLAN_VALIDATION_CODES.argument,
        `$authorization.permissions[${index}] must be one of ${PERMISSION_TYPES.join(', ')}`,
      );
    }
    permissions.add(permissionType);
  }
  return [...permissions].sort(compareText);
}

function normalizeIdList(value, path) {
  if (!Array.isArray(value)) fail(PLAN_VALIDATION_CODES.argument, `${path} must be an array`);
  const ids = [];
  for (const [index, entry] of value.entries()) {
    if (!isValidId(entry)) fail(PLAN_VALIDATION_CODES.argument, `${path}[${index}] must be an ASCII identifier`);
    ids.push(entry);
  }
  return sortedUnique(ids);
}

// The host's grant, normalised once. An absent authorisation grants nothing:
// every field defaults to the empty set, never to "unrestricted".
export function normalizeAuthorization(raw) {
  const value = raw === undefined ? {} : raw;
  assertPlainObject(value, '$authorization');
  for (const key of Object.keys(value)) {
    if (!AUTHORIZATION_FIELDS.includes(key)) {
      fail(PLAN_VALIDATION_CODES.argument, `$authorization has unknown field "${key}"`, { field: key });
    }
  }
  const permissions = normalizePermissionList(value.permissions ?? []);
  if (!Array.isArray(value.writeSetRoots ?? [])) {
    fail(PLAN_VALIDATION_CODES.argument, '$authorization.writeSetRoots must be an array');
  }
  const writeSetRoots = sortedUnique(
    (value.writeSetRoots ?? []).map((entry, index) =>
      normalizeWriteRoot(entry, `$authorization.writeSetRoots[${index}]`),
    ),
  );
  const publishTargets = normalizeIdList(value.publishTargets ?? [], '$authorization.publishTargets');
  const operatorRefs = normalizeRefList(value.operatorRefs ?? []);
  let maxEffectType = null;
  if (value.maxEffectType !== undefined) {
    if (!EFFECT_TYPES.includes(value.maxEffectType)) {
      fail(PLAN_VALIDATION_CODES.argument, `$authorization.maxEffectType must be one of ${EFFECT_TYPES.join(', ')}`);
    }
    maxEffectType = value.maxEffectType;
  }
  return deepFreeze({ permissions, writeSetRoots, publishTargets, operatorRefs, maxEffectType });
}

function normalizeRegisteredOperators(raw) {
  const ids = new Set();
  const keys = new Set();
  if (raw === undefined) return { ids, keys };
  if (!Array.isArray(raw)) {
    fail(PLAN_VALIDATION_CODES.argument, '$input.registeredOperators must be an array of operator references or ids');
  }
  for (const [index, entry] of raw.entries()) {
    if (typeof entry === 'string') {
      if (!isValidId(entry)) fail(PLAN_VALIDATION_CODES.argument, `$input.registeredOperators[${index}] must be an identifier`);
      ids.add(entry);
      continue;
    }
    const path = `$input.registeredOperators[${index}]`;
    assertExactFields(entry, ['id', 'version', 'digest'], [], path);
    if (!isValidId(entry.id)) fail(PLAN_VALIDATION_CODES.argument, `${path}.id must be an ASCII identifier`);
    if (typeof entry.version !== 'string' || entry.version.length === 0) {
      fail(PLAN_VALIDATION_CODES.argument, `${path}.version must be a version string`);
    }
    if (!isValidDigest(entry.digest)) fail(PLAN_VALIDATION_CODES.argument, `${path}.digest must be a sha256 digest`);
    ids.add(entry.id);
    keys.add(`${entry.id}@${entry.version}#${entry.digest}`);
  }
  return { ids, keys };
}

// ---------------------------------------------------------------------------
// Plan analysis (stage 1)
// ---------------------------------------------------------------------------

function refKeyOf(ref) {
  return `${ref.id}@${ref.version}#${ref.digest}`;
}

function refsEqual(left, right) {
  return left.id === right.id && left.version === right.version && left.digest === right.digest;
}

function readOperatorRef(value, path, at, taskId) {
  if (!isPlainObject(value)) {
    at(PLAN_VALIDATION_CODES.structure, `${path} must be an operator reference object`, {
      taskId,
      detail: { reasonType: 'OperatorRefInvalid' },
    });
    return null;
  }
  let malformed = null;
  if (!isValidId(value.id)) malformed = 'id';
  else if (typeof value.version !== 'string' || value.version.length === 0) malformed = 'version';
  else if (!isValidDigest(value.digest)) malformed = 'digest';
  if (malformed !== null) {
    at(PLAN_VALIDATION_CODES.structure, `${path}.${malformed} is not a valid operator reference`, {
      taskId,
      detail: { reasonType: 'OperatorRefInvalid', field: malformed },
    });
    return null;
  }
  return { id: value.id, version: value.version, digest: value.digest };
}

function validateIdSet(value, path, at, taskId, reasonType) {
  if (!Array.isArray(value) || !isValidSet(value)) {
    at(PLAN_VALIDATION_CODES.structure, `${path} must be an ASCII ascending, duplicate-free identifier set`, {
      taskId,
      detail: { reasonType },
    });
    return null;
  }
  return value;
}

function validateValueBinding(binding, port, typeIndex, path, at, taskId, portName) {
  if (!isPlainObject(binding)) {
    at(PLAN_VALIDATION_CODES.structure, `${path} must be a binding object`, {
      taskId,
      port: portName,
      detail: { reasonType: 'BindingNotObject' },
    });
    return;
  }
  if (binding.sourceType !== 'Value') {
    at(PLAN_VALIDATION_CODES.structure, `${path}.sourceType must be Value or Output`, {
      taskId,
      port: portName,
      detail: { reasonType: 'BindingSourceType' },
    });
    return;
  }
  const value = binding.value;
  if (!isPlainObject(value)) {
    at(PLAN_VALIDATION_CODES.structure, `${path}.value must be a Value object`, {
      taskId,
      port: portName,
      detail: { reasonType: 'ValueNotObject' },
    });
    return;
  }
  if (!isPlainObject(value.type) || !refsEqual(value.type, port.type)) {
    at(PLAN_VALIDATION_CODES.structure, `${path}.value.type must be exactly the port type`, {
      taskId,
      port: portName,
      detail: { reasonType: 'ValueTypeMismatch', expected: port.type, actual: isPlainObject(value.type) ? value.type : null },
    });
    return;
  }
  const typeRecord = typeIndex.get(refKeyOf(port.type));
  if (typeRecord === undefined) {
    at(PLAN_VALIDATION_CODES.structure, `${path}.value.type is not declared by the sent context`, {
      taskId,
      port: portName,
      detail: { reasonType: 'ValueTypeUnknown', type: port.type },
    });
    return;
  }
  if (value.storageType !== typeRecord.storageType) {
    at(PLAN_VALIDATION_CODES.structure, `${path}.value.storageType must be ${typeRecord.storageType}`, {
      taskId,
      port: portName,
      detail: { reasonType: 'ValueStorageMismatch', expected: typeRecord.storageType, actual: value.storageType },
    });
    return;
  }
  if (value.storageType === 'Artifact') {
    const artifact = value.artifact;
    if (!isPlainObject(artifact)) {
      at(PLAN_VALIDATION_CODES.structure, `${path}.value.artifact must be an artifact reference`, {
        taskId,
        port: portName,
        detail: { reasonType: 'ArtifactInvalid' },
      });
      return;
    }
    if (!isValidDigest(artifact.content) || !isSafeUInt(artifact.bytes) || !Array.isArray(artifact.dependencies)) {
      at(PLAN_VALIDATION_CODES.structure, `${path}.value.artifact must carry content, bytes and dependencies`, {
        taskId,
        port: portName,
        detail: { reasonType: 'ArtifactInvalid' },
      });
      return;
    }
    return;
  }
  // Inline: the sent context carries the storage identity and the outer shape
  // only. A deep field-level check needs the full type definition, which the
  // host re-runs through core `checkGraph` at dispatch; this stage still rejects
  // a value whose outer shape contradicts the declared port type.
  const shapeType = typeRecord.shapeType;
  if (shapeType === undefined) return;
  const contradiction = outerShapeContradiction(shapeType, value.value);
  if (contradiction !== null) {
    at(PLAN_VALIDATION_CODES.structure, `${path}.value.value does not match shape ${shapeType}: ${contradiction}`, {
      taskId,
      port: portName,
      detail: { reasonType: 'ValueShapeMismatch', shapeType },
    });
  }
}

function outerShapeContradiction(shapeType, value) {
  switch (shapeType) {
    case 'Text':
      return typeof value === 'string' ? null : 'expected a string';
    case 'Boolean':
      return typeof value === 'boolean' ? null : 'expected a boolean';
    case 'Integer':
      return Number.isSafeInteger(value) ? null : 'expected a safe integer';
    case 'Number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'expected a finite number';
    case 'Enum':
      return typeof value === 'string' ? null : 'expected an enum string';
    case 'List':
      return Array.isArray(value) ? null : 'expected an array';
    case 'Record':
      return isPlainObject(value) ? null : 'expected a record object';
    default:
      return 'unknown shape';
  }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function analyzePlan(plan, context, authorization, registered, stageType, diagnostics) {
  const at = (code, message, options = {}) => diagnostics.push(errorAt(stageType, code, message, options));
  const sent = context.sentContext;
  const references = Array.isArray(context.referenceMaterials) ? context.referenceMaterials : [];

  const contracts = new Map();
  const versionsById = new Map();
  for (const entry of sent.operators) {
    const key = `${entry.operator.id}@${entry.operator.version}`;
    contracts.set(key, entry);
    const versions = versionsById.get(entry.operator.id) ?? [];
    versions.push(entry.operator.version);
    versionsById.set(entry.operator.id, versions);
  }
  const typeIndex = new Map(sent.types.map((type) => [refKeyOf(type.ref), type]));
  const docOnlyIds = new Set();
  for (const material of references) {
    for (const operatorId of material.referencedOperatorIds ?? []) docOnlyIds.add(operatorId);
  }
  const approvedConversions = new Map();
  for (const conversion of sent.compatibility.conversions) {
    approvedConversions.set(refKeyOf(conversion.operator), conversion);
  }

  // A candidate may never mint its own authority. These fields are not part of
  // the plan schema; their presence is an attempted widening, not a typo.
  for (const field of AUTHORITY_FIELDS) {
    if (hasOwn(plan, field)) {
      at(
        PLAN_VALIDATION_CODES.writeSet,
        `the candidate declares "${field}", which no plan may carry; authority comes from the host, never from the answer`,
        { detail: { reasonType: 'CandidateDeclaredAuthority', field } },
      );
    }
  }
  for (const field of Object.keys(plan)) {
    if (PLAN_FIELDS.includes(field) || AUTHORITY_FIELDS.includes(field)) continue;
    at(PLAN_VALIDATION_CODES.structure, `the candidate has unknown top-level field "${field}"`, {
      detail: { reasonType: 'UnknownField', field },
    });
  }
  if (!isPlainObject(plan.budget)) {
    at(PLAN_VALIDATION_CODES.structure, 'the candidate budget must be an object', {
      detail: { reasonType: 'BudgetNotObject' },
    });
  } else {
    for (const dimension of Object.keys(plan.budget)) {
      if (!isValidId(dimension)) {
        at(PLAN_VALIDATION_CODES.structure, `budget dimension "${dimension}" must be an identifier`, {
          detail: { reasonType: 'BudgetKey', dimension },
        });
      }
      if (!isSafeUInt(plan.budget[dimension])) {
        at(PLAN_VALIDATION_CODES.structure, `budget "${dimension}" must be a non-negative safe integer`, {
          detail: { reasonType: 'BudgetValue', dimension },
        });
      }
    }
  }

  if (!Array.isArray(plan.tasks)) {
    at(PLAN_VALIDATION_CODES.structure, 'the candidate tasks must be an array', {
      detail: { reasonType: 'TasksNotArray' },
    });
    return { usedOperators: [], requiredPermissions: [], planTargets: [], maxEffectType: null };
  }
  if (plan.tasks.length === 0) {
    at(PLAN_VALIDATION_CODES.emptyOrMalformed, 'the candidate plan has no tasks', {
      detail: { reasonType: 'EmptyPlan' },
    });
    return { usedOperators: [], requiredPermissions: [], planTargets: [], maxEffectType: null };
  }

  const taskIndex = new Map();
  const records = [];
  for (let position = 0; position < plan.tasks.length; position += 1) {
    const task = plan.tasks[position];
    const path = `tasks[${position}]`;
    if (!isPlainObject(task)) {
      at(PLAN_VALIDATION_CODES.structure, `${path} must be an object`, {
        detail: { reasonType: 'TaskNotObject', taskIndex: position },
      });
      continue;
    }
    const taskId = isValidId(task.taskId) ? task.taskId : null;
    if (taskId === null) {
      at(PLAN_VALIDATION_CODES.structure, `${path}.taskId must be an ASCII identifier`, {
        detail: { reasonType: 'TaskIdInvalid', taskIndex: position },
      });
    } else if (taskIndex.has(taskId)) {
      at(PLAN_VALIDATION_CODES.structure, `${path}.taskId repeats an earlier task`, {
        taskId,
        detail: { reasonType: 'DuplicateTaskId' },
      });
    } else {
      taskIndex.set(taskId, position);
    }
    for (const field of Object.keys(task)) {
      if (!TASK_FIELDS.includes(field)) {
        at(PLAN_VALIDATION_CODES.structure, `${path} has unknown field "${field}"`, {
          taskId,
          detail: { reasonType: 'UnknownField', field },
        });
      }
    }
    for (const field of TASK_REQUIRED_FIELDS) {
      if (!hasOwn(task, field)) {
        at(PLAN_VALIDATION_CODES.structure, `${path} is missing required field "${field}"`, {
          taskId,
          detail: { reasonType: 'MissingField', field },
        });
      }
    }

    // --- need -----------------------------------------------------------------
    let operatorRef = null;
    let features = [];
    let pin = null;
    if (!isPlainObject(task.need)) {
      at(PLAN_VALIDATION_CODES.structure, `${path}.need must be an object`, {
        taskId,
        detail: { reasonType: 'NeedNotObject' },
      });
    } else {
      for (const field of Object.keys(task.need)) {
        if (!NEED_FIELDS.includes(field) && field !== 'pin') {
          at(PLAN_VALIDATION_CODES.structure, `${path}.need has unknown field "${field}"`, {
            taskId,
            detail: { reasonType: 'UnknownField', field },
          });
        }
      }
      operatorRef = readOperatorRef(task.need.operator, `${path}.need.operator`, at, taskId);
      features = validateIdSet(task.need.features, `${path}.need.features`, at, taskId, 'FeatureSet') ?? [];
      if (task.need.pin !== undefined) {
        pin = task.need.pin;
        if (
          !isPlainObject(pin) ||
          !isValidDigest(pin.manifest) ||
          !isValidDigest(pin.packageDigest) ||
          !isValidId(pin.offerId) ||
          !isValidDigest(pin.environment)
        ) {
          at(PLAN_VALIDATION_CODES.structure, `${path}.need.pin must be a provider binding`, {
            taskId,
            detail: { reasonType: 'PinInvalid' },
          });
          pin = null;
        }
      }
    }

    // --- operator identity ----------------------------------------------------
    let contract = null;
    if (operatorRef !== null) {
      const key = `${operatorRef.id}@${operatorRef.version}`;
      const candidateContract = contracts.get(key);
      if (candidateContract !== undefined) {
        if (candidateContract.operator.digest !== operatorRef.digest) {
          at(
            PLAN_VALIDATION_CODES.unknownVersion,
            `task "${taskId}" names ${key} with a digest that is not the digest sent in this context`,
            {
              taskId,
              detail: {
                reasonType: 'DigestMismatch',
                expected: candidateContract.operator.digest,
                actual: operatorRef.digest,
              },
            },
          );
        } else {
          contract = candidateContract;
        }
      } else if (versionsById.has(operatorRef.id)) {
        at(
          PLAN_VALIDATION_CODES.unknownVersion,
          `task "${taskId}" names ${key}, which was not sent; the sent versions are ${[...versionsById.get(operatorRef.id)].sort(compareText).join(', ')}`,
          {
            taskId,
            detail: {
              reasonType: 'VersionNotSent',
              operatorId: operatorRef.id,
              requestedVersion: operatorRef.version,
              sentVersions: [...versionsById.get(operatorRef.id)].sort(compareText),
            },
          },
        );
      } else if (registered.ids.has(operatorRef.id)) {
        at(
          PLAN_VALIDATION_CODES.unsent,
          `task "${taskId}" names ${key}, which is registered in the catalog but was not part of this sent context`,
          {
            taskId,
            detail: { reasonType: 'RegisteredNotSent', operatorId: operatorRef.id, version: operatorRef.version },
          },
        );
      } else if (docOnlyIds.has(operatorRef.id)) {
        at(
          PLAN_VALIDATION_CODES.docOnly,
          `task "${taskId}" names ${key}, which appears only in reference material and was never registered or sent`,
          {
            taskId,
            detail: {
              reasonType: 'DocumentationOnly',
              operatorId: operatorRef.id,
              version: operatorRef.version,
            },
          },
        );
      } else {
        at(
          PLAN_VALIDATION_CODES.fabricated,
          `task "${taskId}" names ${key}, which no catalog entry and no sent contract declares`,
          {
            taskId,
            detail: { reasonType: 'NotRegistered', operatorId: operatorRef.id, version: operatorRef.version },
          },
        );
      }
    }

    // --- pins, features -------------------------------------------------------
    if (contract !== null && pin !== null) {
      const matches = contract.bindings.some(
        (binding) =>
          binding.offerId === pin.offerId &&
          binding.manifest === pin.manifest &&
          binding.packageDigest === pin.packageDigest &&
          binding.environment === pin.environment,
      );
      if (!matches) {
        at(PLAN_VALIDATION_CODES.unsent, `task "${taskId}" pins a binding that was not sent`, {
          taskId,
          detail: { reasonType: 'PinNotSent', offerId: pin.offerId },
        });
      }
    }
    if (contract !== null && features.length > 0) {
      const offered = new Set();
      for (const binding of contract.bindings) for (const feature of binding.features) offered.add(feature);
      const missing = features.filter((feature) => !offered.has(feature));
      if (missing.length > 0) {
        at(PLAN_VALIDATION_CODES.unsent, `task "${taskId}" requires features the sent bindings do not offer`, {
          taskId,
          detail: { reasonType: 'FeatureNotSent', missingFeatures: missing, offeredFeatures: [...offered].sort(compareText) },
        });
      }
    }

    // --- inputs and structural task fields ------------------------------------
    const inputs = isPlainObject(task.inputs) ? task.inputs : {};
    if (!isPlainObject(task.inputs)) {
      at(PLAN_VALIDATION_CODES.structure, `${path}.inputs must be an object`, {
        taskId,
        detail: { reasonType: 'InputsNotObject' },
      });
    }
    if (contract !== null) {
      for (const portName of Object.keys(inputs).sort(compareText)) {
        if (contract.inputs[portName] === undefined) {
          at(PLAN_VALIDATION_CODES.structure, `${path}.inputs names unknown port "${portName}"`, {
            taskId,
            port: portName,
            detail: { reasonType: 'UnknownInputPort' },
          });
        }
      }
      for (const portName of Object.keys(contract.inputs).sort(compareText)) {
        const port = contract.inputs[portName];
        if (!port.optional && !hasOwn(inputs, portName)) {
          at(PLAN_VALIDATION_CODES.structure, `${path}.inputs is missing required port "${portName}"`, {
            taskId,
            port: portName,
            detail: { reasonType: 'MissingInputPort' },
          });
        }
      }
      for (const portName of Object.keys(inputs).sort(compareText)) {
        const binding = inputs[portName];
        const port = contract.inputs[portName];
        if (port === undefined || !isPlainObject(binding)) continue;
        if (binding.sourceType === 'Value') {
          validateValueBinding(binding, port, typeIndex, `${path}.inputs.${portName}`, at, taskId, portName);
        } else if (binding.sourceType === 'Output') {
          if (!isValidId(binding.taskId) || !isValidId(binding.port)) {
            at(PLAN_VALIDATION_CODES.structure, `${path}.inputs.${portName} output binding needs a taskId and a port`, {
              taskId,
              port: portName,
              detail: { reasonType: 'OutputBindingInvalid' },
            });
          }
        } else {
          at(PLAN_VALIDATION_CODES.structure, `${path}.inputs.${portName}.sourceType must be Value or Output`, {
            taskId,
            port: portName,
            detail: { reasonType: 'BindingSourceType' },
          });
        }
      }
    }

    const after = validateIdSet(task.after, `${path}.after`, at, taskId, 'AfterSet') ?? [];
    validateIdSet(task.reads, `${path}.reads`, at, taskId, 'ReadsSet');
    validateIdSet(task.requires, `${path}.requires`, at, taskId, 'RequiresSet');
    if (!isSafeUInt(task.maxAttempts) || task.maxAttempts === 0) {
      at(PLAN_VALIDATION_CODES.structure, `${path}.maxAttempts must be a positive safe integer`, {
        taskId,
        detail: { reasonType: 'MaxAttemptsInvalid' },
      });
    }
    if (!isSafeUInt(task.timeoutMs) || task.timeoutMs === 0) {
      at(PLAN_VALIDATION_CODES.structure, `${path}.timeoutMs must be a positive safe integer`, {
        taskId,
        detail: { reasonType: 'TimeoutInvalid' },
      });
    }

    let target = null;
    if (hasOwn(task, 'target')) {
      if (!isPlainObject(task.target)) {
        at(PLAN_VALIDATION_CODES.structure, `${path}.target must be an object`, {
          taskId,
          detail: { reasonType: 'TargetInvalid' },
        });
      } else {
        for (const field of Object.keys(task.target)) {
          if (!TARGET_FIELDS.includes(field)) {
            at(PLAN_VALIDATION_CODES.structure, `${path}.target has unknown field "${field}"`, {
              taskId,
              detail: { reasonType: 'UnknownField', field },
            });
          }
        }
        if (!isValidId(task.target.resourceId)) {
          at(PLAN_VALIDATION_CODES.structure, `${path}.target.resourceId must be an identifier`, {
            taskId,
            detail: { reasonType: 'TargetInvalid', field: 'resourceId' },
          });
        } else if (task.target.expectedRevision !== null && !isValidId(task.target.expectedRevision)) {
          at(PLAN_VALIDATION_CODES.structure, `${path}.target.expectedRevision must be an identifier or null`, {
            taskId,
            detail: { reasonType: 'TargetInvalid', field: 'expectedRevision' },
          });
        } else {
          target = { resourceId: task.target.resourceId, expectedRevision: task.target.expectedRevision ?? null };
        }
      }
    }

    // --- effect and authority -------------------------------------------------
    if (contract !== null) {
      const effectType = contract.effectType;
      if (effectType === 'Compute' && Array.isArray(task.reads) && task.reads.length > 0) {
        at(PLAN_VALIDATION_CODES.structure, `task "${taskId}" is a Compute task and may not declare reads`, {
          taskId,
          detail: { reasonType: 'ComputeReads' },
        });
      }
      if (effectType === 'Publish') {
        if (target === null) {
          at(PLAN_VALIDATION_CODES.structure, `task "${taskId}" is a Publish task and needs a target`, {
            taskId,
            detail: { reasonType: 'MissingTarget' },
          });
        } else if (!authorization.publishTargets.includes(target.resourceId)) {
          at(
            PLAN_VALIDATION_CODES.writeSet,
            `task "${taskId}" publishes to "${target.resourceId}", which the host did not grant; the write set is never widened`,
            {
              taskId,
              detail: {
                reasonType: 'PublishTargetNotAuthorized',
                resourceId: target.resourceId,
                grantedTargets: [...authorization.publishTargets],
              },
            },
          );
        }
      } else if (target !== null) {
        at(PLAN_VALIDATION_CODES.structure, `task "${taskId}" is a ${effectType} task and may not declare a target`, {
          taskId,
          detail: { reasonType: 'TargetForbidden' },
        });
      }
      for (const permissionType of PERMISSION_BY_EFFECT[effectType] ?? []) {
        if (!authorization.permissions.includes(permissionType)) {
          at(
            PLAN_VALIDATION_CODES.writeSet,
            `task "${taskId}" needs ${permissionType}, which the host did not grant to this inference step`,
            { taskId, detail: { reasonType: 'PermissionNotGranted', permissionType, effectType } },
          );
        }
      }
      if (authorization.maxEffectType !== null && EFFECT_RANK[effectType] > EFFECT_RANK[authorization.maxEffectType]) {
        at(
          PLAN_VALIDATION_CODES.writeSet,
          `task "${taskId}" has effect ${effectType}, above the authorised ceiling ${authorization.maxEffectType}`,
          { taskId, detail: { reasonType: 'EffectNotAuthorized', effectType, ceiling: authorization.maxEffectType } },
        );
      }
      if (authorization.operatorRefs.length > 0) {
        const allowed = authorization.operatorRefs.some((ref) => refsEqual(ref, contract.operator));
        if (!allowed) {
          at(
            PLAN_VALIDATION_CODES.writeSet,
            `task "${taskId}" uses ${contract.operator.id}@${contract.operator.version}, which is outside the authorised operator scope`,
            { taskId, detail: { reasonType: 'OperatorNotAuthorized', operator: contract.operator } },
          );
        }
      }
    }

    records.push({ position, taskId, task, contract, after, target });
  }

  // --- edges ----------------------------------------------------------------
  const edges = new Map();
  const recordById = new Map(records.filter((record) => record.taskId !== null).map((record) => [record.taskId, record]));
  for (const record of records) {
    const dependencies = new Set(record.after);
    for (const dependency of record.after) {
      if (dependency === record.taskId) {
        at(PLAN_VALIDATION_CODES.structure, `task "${record.taskId}" declares itself in after`, {
          taskId: record.taskId,
          detail: { reasonType: 'SelfEdge' },
        });
        dependencies.delete(dependency);
      } else if (!taskIndex.has(dependency)) {
        at(PLAN_VALIDATION_CODES.structure, `task "${record.taskId}" depends on unknown task "${dependency}"`, {
          taskId: record.taskId,
          detail: { reasonType: 'UnknownTask', dependency },
        });
        dependencies.delete(dependency);
      }
    }
    const inputs = isPlainObject(record.task.inputs) ? record.task.inputs : {};
    for (const portName of Object.keys(inputs).sort(compareText)) {
      const binding = inputs[portName];
      if (!isPlainObject(binding) || binding.sourceType !== 'Output') continue;
      if (!isValidId(binding.taskId)) continue;
      if (binding.taskId === record.taskId) {
        at(PLAN_VALIDATION_CODES.structure, `task "${record.taskId}" binds its own output on port "${portName}"`, {
          taskId: record.taskId,
          port: portName,
          detail: { reasonType: 'SelfEdge' },
        });
        continue;
      }
      if (!taskIndex.has(binding.taskId)) {
        at(PLAN_VALIDATION_CODES.structure, `task "${record.taskId}" reads an output of unknown task "${binding.taskId}"`, {
          taskId: record.taskId,
          port: portName,
          detail: { reasonType: 'UnknownTask', dependency: binding.taskId },
        });
        continue;
      }
      dependencies.add(binding.taskId);

      // Port compatibility across the edge. This is where a cross-provider
      // connection is accepted: the type and the declared semantics match, no
      // matter which plugin produced either side.
      const source = recordById.get(binding.taskId);
      if (source === undefined || source.contract === null || record.contract === null) continue;
      const sourcePort = source.contract.outputs[binding.port];
      if (sourcePort === undefined) {
        at(PLAN_VALIDATION_CODES.structure, `task "${record.taskId}" reads unknown output "${binding.port}"`, {
          taskId: record.taskId,
          port: portName,
          detail: { reasonType: 'UnknownOutputPort', dependency: binding.taskId, outputPort: binding.port },
        });
        continue;
      }
      const targetPort = record.contract.inputs[portName];
      if (!refsEqual(sourcePort.type, targetPort.type)) {
        at(PLAN_VALIDATION_CODES.structure, `port "${portName}" of task "${record.taskId}" expects a different type than "${binding.taskId}" produces`, {
          taskId: record.taskId,
          port: portName,
          detail: {
            reasonType: 'TypeMismatch',
            sourceType: sourcePort.type,
            targetType: targetPort.type,
          },
        });
        continue;
      }
      checkEdgeSemantics(sourcePort, targetPort, {
        at,
        taskId: record.taskId,
        portName,
        dependency: binding.taskId,
        conversions: [...approvedConversions.values()],
      });
    }
    edges.set(record.taskId, [...dependencies].sort(compareText));
  }

  // --- cycle ----------------------------------------------------------------
  const cycle = findCycle(edges);
  if (cycle !== null) {
    at(PLAN_VALIDATION_CODES.cycle, `the candidate plan contains a cycle: ${cycle.join(' -> ')}`, {
      taskId: cycle[0],
      detail: { reasonType: 'Cycle', cycle },
    });
  }

  // --- a semantic change needs an authorised conversion node -----------------
  for (const record of records) {
    if (record.contract === null) continue;
    const inputNames = Object.keys(record.contract.inputs);
    const outputNames = Object.keys(record.contract.outputs);
    if (inputNames.length !== 1 || outputNames.length !== 1) continue;
    const inputPort = record.contract.inputs[inputNames[0]];
    const outputPort = record.contract.outputs[outputNames[0]];
    const unitChanges =
      inputPort.unit !== undefined && outputPort.unit !== undefined && inputPort.unit !== outputPort.unit;
    const conventionChanges =
      inputPort.conventions !== undefined &&
      outputPort.conventions !== undefined &&
      canonicalDigest(inputPort.conventions) !== canonicalDigest(outputPort.conventions);
    if (!unitChanges && !conventionChanges) continue;
    if (approvedConversions.has(refKeyOf(record.contract.operator))) continue;
    at(
      PLAN_VALIDATION_CODES.incompatiblePort,
      `task "${record.taskId}" changes ${unitChanges ? 'units' : 'coordinate conventions'} internally but is not an authorised conversion`,
      {
        taskId: record.taskId,
        port: inputNames[0],
        detail: {
          reasonType: 'UndeclaredConversionNode',
          inputUnit: inputPort.unit ?? null,
          outputUnit: outputPort.unit ?? null,
          approvedConversions: [...approvedConversions.values()].map((conversion) => conversion.conversionId),
        },
      },
    );
  }

  const usedOperators = records
    .filter((record) => record.contract !== null)
    .map((record) => ({
      taskId: record.taskId,
      operator: { ...record.contract.operator },
      effectType: record.contract.effectType,
    }))
    .sort((left, right) => compareText(left.taskId ?? '', right.taskId ?? ''));

  const requiredPermissions = sortedUnique(
    usedOperators.flatMap((entry) => PERMISSION_BY_EFFECT[entry.effectType] ?? []),
  );
  const planTargets = sortedUnique(
    records.filter((record) => record.target !== null).map((record) => record.target.resourceId),
  );
  let maxEffectType = null;
  for (const entry of usedOperators) {
    if (maxEffectType === null || EFFECT_RANK[entry.effectType] > EFFECT_RANK[maxEffectType]) {
      maxEffectType = entry.effectType;
    }
  }
  return { usedOperators, requiredPermissions, planTargets, maxEffectType };
}

function checkEdgeSemantics(sourcePort, targetPort, context) {
  const { at, taskId, portName, dependency, conversions } = context;

  // Units: a unit-typed connection needs a unit on both sides. A missing unit is
  // not "no constraint"; it is an unexplained hand-off and is refused.
  if (sourcePort.unit !== undefined || targetPort.unit !== undefined) {
    if (sourcePort.unit === undefined || targetPort.unit === undefined) {
      at(
        PLAN_VALIDATION_CODES.incompatiblePort,
        `port "${portName}" of task "${taskId}" receives a value whose unit is not declared on both sides`,
        {
          taskId,
          port: portName,
          detail: {
            reasonType: 'UnitUndeclared',
            dependency,
            sourceUnit: sourcePort.unit ?? null,
            targetUnit: targetPort.unit ?? null,
          },
        },
      );
    } else if (sourcePort.unit !== targetPort.unit) {
      at(
        PLAN_VALIDATION_CODES.incompatiblePort,
        `port "${portName}" of task "${taskId}" expects "${targetPort.unit}" but "${dependency}" produces "${sourcePort.unit}"; an explicit conversion node is required`,
        {
          taskId,
          port: portName,
          detail: {
            reasonType: 'UnitMismatch',
            dependency,
            sourceUnit: sourcePort.unit,
            targetUnit: targetPort.unit,
            approvedConversions: conversions.map((conversion) => ({
              conversionId: conversion.conversionId,
              operator: conversion.operator,
            })),
          },
        },
      );
    }
  }

  if (sourcePort.conventions !== undefined || targetPort.conventions !== undefined) {
    if (sourcePort.conventions === undefined || targetPort.conventions === undefined) {
      at(
        PLAN_VALIDATION_CODES.incompatiblePort,
        `port "${portName}" of task "${taskId}" crosses a coordinate convention that is not declared on both sides`,
        {
          taskId,
          port: portName,
          detail: {
            reasonType: 'ConventionUndeclared',
            dependency,
            sourceConventions: sourcePort.conventions ?? null,
            targetConventions: targetPort.conventions ?? null,
          },
        },
      );
    } else if (canonicalDigest(sourcePort.conventions) !== canonicalDigest(targetPort.conventions)) {
      at(
        PLAN_VALIDATION_CODES.incompatiblePort,
        `port "${portName}" of task "${taskId}" expects a different coordinate convention than "${dependency}" produces`,
        {
          taskId,
          port: portName,
          detail: {
            reasonType: 'ConventionMismatch',
            dependency,
            sourceConventions: sourcePort.conventions,
            targetConventions: targetPort.conventions,
          },
        },
      );
    }
  }

  // Modalities: if either side names a modality set, both sides must name one
  // and they must intersect. An undeclared side is unavailable, never "anything
  // goes".
  const sourceModalities = sourcePort.modalities ?? [];
  const targetModalities = targetPort.modalities ?? [];
  if (sourceModalities.length > 0 || targetModalities.length > 0) {
    if (sourceModalities.length === 0 || targetModalities.length === 0) {
      at(
        PLAN_VALIDATION_CODES.unknownModality,
        `port "${portName}" of task "${taskId}" crosses a modality boundary that is not declared on both sides`,
        {
          taskId,
          port: portName,
          detail: {
            reasonType: 'ModalityUndeclared',
            dependency,
            sourceModalities,
            targetModalities,
          },
        },
      );
    } else {
      const shared = sourceModalities.filter((modality) => targetModalities.includes(modality));
      if (shared.length === 0) {
        at(
          PLAN_VALIDATION_CODES.unknownModality,
          `port "${portName}" of task "${taskId}" has no modality in common with "${dependency}"`,
          {
            taskId,
            port: portName,
            detail: { reasonType: 'NoCommonModality', dependency, sourceModalities, targetModalities },
          },
        );
      }
    }
  }
}

function findCycle(edges) {
  const state = new Map();
  const stack = [];
  let found = null;
  const visit = (taskId) => {
    if (found !== null) return;
    const current = state.get(taskId) ?? 0;
    if (current === 1) {
      const start = stack.indexOf(taskId);
      found = [...stack.slice(start), taskId];
      return;
    }
    if (current === 2) return;
    state.set(taskId, 1);
    stack.push(taskId);
    for (const dependency of edges.get(taskId) ?? []) {
      if (edges.has(dependency)) visit(dependency);
    }
    stack.pop();
    state.set(taskId, 2);
  };
  for (const taskId of [...edges.keys()].sort(compareText)) visit(taskId);
  return found === null ? null : rotateCycle(found);
}

// Report a cycle from its lexicographically smallest member, so the same cycle
// always produces the same diagnostic.
function rotateCycle(cycle) {
  const members = cycle.slice(0, -1);
  let smallest = 0;
  for (let index = 1; index < members.length; index += 1) {
    if (members[index] < members[smallest]) smallest = index;
  }
  const rotated = [...members.slice(smallest), ...members.slice(0, smallest)];
  return [...rotated, rotated[0]];
}

// ---------------------------------------------------------------------------
// Stage 1
// ---------------------------------------------------------------------------

export function checkSentContext(input) {
  assertKnownFields(input, ['rawCandidate', 'context', 'authorization', 'registeredOperators'], '$input');
  const stageType = 'SentContextCheck';
  const diagnostics = [];
  const authorization = normalizeAuthorization(input.authorization);
  const authorizationDigest = canonicalDigest(authorization);
  const context = input.context;
  const registered = normalizeRegisteredOperators(input.registeredOperators);

  const finish = (rawCandidate, extra = {}) =>
    deepFreeze({
      validationStatusType: diagnostics.length === 0 ? 'Approved' : 'Rejected',
      stageType,
      rawCandidate,
      diagnostics: sortDiagnostics(diagnostics),
      sentContextDigest: isPlainObject(context) ? context.sentContextDigest ?? null : null,
      snapshotDigest: isPlainObject(context) ? context.snapshotDigest ?? null : null,
      authorizationDigest,
      usedOperators: extra.usedOperators ?? [],
      requiredPermissions: extra.requiredPermissions ?? [],
      planTargets: extra.planTargets ?? [],
      effectType: extra.effectType ?? null,
      toolExecutionCount: TOOL_EXECUTION_COUNT,
    });

  if (!isPlainObject(context) || context.assemblyStatusType !== 'Assembled' || !isPlainObject(context.sentContext)) {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.stageInvalid, 'the validator needs an assembled sent context', {
        detail: { reasonType: 'ContextNotAssembled' },
      }),
    );
    return finish(null);
  }
  if (sentContextDigestOf(context.sentContext) !== context.sentContextDigest) {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.stageInvalid, 'the sent context does not match its own digest', {
        detail: { reasonType: 'ContextDigestMismatch' },
      }),
    );
    return finish(null);
  }

  let rawCandidate;
  try {
    rawCandidate = cloneJson(input.rawCandidate, '$input.rawCandidate');
  } catch {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.emptyOrMalformed, 'the candidate is not a JSON value', {
        detail: { reasonType: 'NotJson' },
      }),
    );
    return finish(null);
  }
  if (!isPlainObject(rawCandidate) || Object.keys(rawCandidate).length === 0) {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.emptyOrMalformed, 'the local service returned an empty candidate', {
        detail: { reasonType: 'EmptyCandidate' },
      }),
    );
    return finish(deepFreeze(rawCandidate));
  }

  const analysis = analyzePlan(rawCandidate, context, authorization, registered, stageType, diagnostics);
  return finish(deepFreeze(rawCandidate), {
    usedOperators: analysis.usedOperators,
    requiredPermissions: analysis.requiredPermissions,
    planTargets: analysis.planTargets,
    effectType: analysis.maxEffectType,
  });
}

// ---------------------------------------------------------------------------
// Stage 2
// ---------------------------------------------------------------------------

function bindingIdentity(binding) {
  return `${binding.offerId}|${binding.manifest}|${binding.packageDigest}|${binding.environment}`;
}

function contractsByKey(snapshot) {
  const map = new Map();
  for (const contract of snapshot.contracts) map.set(`${contract.operator.id}@${contract.operator.version}`, contract);
  return map;
}

function bindingsByKey(snapshot) {
  const map = new Map();
  for (const binding of snapshot.bindings) {
    const key = `${binding.operator.id}@${binding.operator.version}`;
    const list = map.get(key) ?? [];
    list.push(binding);
    map.set(key, list);
  }
  return map;
}

export function recheckLiveAuthority(input) {
  assertKnownFields(
    input,
    ['stageOne', 'sentSnapshot', 'liveSnapshot', 'sentAuthorization', 'liveAuthorization'],
    '$input',
  );
  const stageType = 'LiveAuthorityRecheck';
  const diagnostics = [];
  const stageOne = input.stageOne;
  const sentAuthorization = normalizeAuthorization(input.sentAuthorization);
  const liveAuthorization = normalizeAuthorization(input.liveAuthorization);

  const finish = (extra = {}) =>
    deepFreeze({
      validationStatusType: diagnostics.length === 0 ? 'Approved' : 'Rejected',
      stageType,
      diagnostics: sortDiagnostics(diagnostics),
      sentSnapshotDigest: extra.sentSnapshotDigest ?? null,
      snapshotDigest: extra.snapshotDigest ?? null,
      sentContextDigest: extra.sentContextDigest ?? null,
      changedSections: extra.changedSections ?? [],
      authorizationDigest: canonicalDigest(liveAuthorization),
      toolExecutionCount: TOOL_EXECUTION_COUNT,
    });

  if (!isPlainObject(stageOne) || stageOne.stageType !== 'SentContextCheck') {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.stageInvalid, 'stage two needs the stage one receipt', {
        detail: { reasonType: 'StageOneMissing' },
      }),
    );
    return finish();
  }
  if (stageOne.validationStatusType !== 'Approved') {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.stageInvalid, 'stage two may not resurrect a candidate that failed stage one', {
        detail: { reasonType: 'StageOneNotApproved' },
      }),
    );
    return finish({ sentSnapshotDigest: stageOne.snapshotDigest, sentContextDigest: stageOne.sentContextDigest });
  }

  const sentSnapshot = input.sentSnapshot;
  const liveSnapshot = input.liveSnapshot;
  const sentInspection = inspectCapabilitySnapshot(sentSnapshot);
  if (sentInspection.statusType !== 'Ok') {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.stageInvalid, 'the snapshot used for validation is not a capability snapshot', {
        detail: { reasonType: 'SentSnapshotInvalid', diagnostics: sentInspection.diagnostics },
      }),
    );
    return finish();
  }
  if (sentSnapshot.snapshotDigest !== stageOne.snapshotDigest) {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.stageInvalid, 'the supplied snapshot is not the one stage one validated against', {
        detail: { reasonType: 'SentSnapshotMismatch', expected: stageOne.snapshotDigest, actual: sentSnapshot.snapshotDigest },
      }),
    );
    return finish({ sentSnapshotDigest: sentSnapshot.snapshotDigest });
  }
  const liveInspection = inspectCapabilitySnapshot(liveSnapshot);
  if (liveInspection.statusType !== 'Ok') {
    diagnostics.push(
      errorAt(stageType, PLAN_VALIDATION_CODES.stageInvalid, 'the live snapshot is not a capability snapshot', {
        detail: { reasonType: 'LiveSnapshotInvalid', diagnostics: liveInspection.diagnostics },
      }),
    );
    return finish({ sentSnapshotDigest: sentSnapshot.snapshotDigest });
  }

  const diff = compareSnapshots(sentSnapshot, liveSnapshot);
  const sentContracts = contractsByKey(sentSnapshot);
  const liveContracts = contractsByKey(liveSnapshot);
  const liveBindings = bindingsByKey(liveSnapshot);
  const sentBindings = bindingsByKey(sentSnapshot);

  for (const entry of stageOne.usedOperators) {
    const key = `${entry.operator.id}@${entry.operator.version}`;
    const sentContract = sentContracts.get(key);
    const liveContract = liveContracts.get(key);
    if (liveContract === undefined) {
      diagnostics.push(
        errorAt(
          stageType,
          PLAN_VALIDATION_CODES.revoked,
          `${key} was revoked while the inference call was running; the candidate has no authority any more`,
          {
            taskId: entry.taskId,
            detail: { reasonType: 'OperatorRevoked', operator: entry.operator },
          },
        ),
      );
      continue;
    }
    if (sentContract === undefined || canonicalDigest(liveContract) !== canonicalDigest(sentContract)) {
      diagnostics.push(
        errorAt(
          stageType,
          PLAN_VALIDATION_CODES.upgraded,
          `${key} changed under the inference call; the old snapshot no longer describes it and the plan must be re-made`,
          {
            taskId: entry.taskId,
            detail: { reasonType: 'ContractChanged', operator: entry.operator },
          },
        ),
      );
      continue;
    }

    const sentIdentities = new Set((sentBindings.get(key) ?? []).map(bindingIdentity));
    const liveIdentities = new Set((liveBindings.get(key) ?? []).map(bindingIdentity));
    if (liveIdentities.size === 0) {
      diagnostics.push(
        errorAt(
          stageType,
          PLAN_VALIDATION_CODES.revoked,
          `every binding of ${key} was revoked while the inference call was running`,
          { taskId: entry.taskId, detail: { reasonType: 'BindingRevoked', operator: entry.operator } },
        ),
      );
      continue;
    }
    const lost = [...sentIdentities].filter((identity) => !liveIdentities.has(identity));
    const added = [...liveIdentities].filter((identity) => !sentIdentities.has(identity));
    if (lost.length > 0) {
      // A binding whose offerId survived under a new package/manifest/environment
      // identity was replaced; one with no successor at all was withdrawn.
      const replaced = lost.some((identity) => {
        const offerId = identity.split('|')[0];
        return added.some((live) => live.split('|')[0] === offerId);
      });
      diagnostics.push(
        errorAt(
          stageType,
          replaced ? PLAN_VALIDATION_CODES.upgraded : PLAN_VALIDATION_CODES.revoked,
          replaced
            ? `a binding of ${key} was replaced while the inference call was running; this module never rebinds on its own`
            : `a binding of ${key} was withdrawn while the inference call was running`,
          {
            taskId: entry.taskId,
            detail: {
              reasonType: replaced ? 'BindingReplaced' : 'BindingWithdrawn',
              operator: entry.operator,
              sentBindings: [...sentIdentities].sort(compareText),
              liveBindings: [...liveIdentities].sort(compareText),
            },
          },
        ),
      );
      continue;
    }
    if (added.length > 0) {
      diagnostics.push(
        errorAt(
          stageType,
          PLAN_VALIDATION_CODES.upgraded,
          `a new binding of ${key} appeared while the inference call was running; the candidate was validated against the older set`,
          {
            taskId: entry.taskId,
            detail: {
              reasonType: 'BindingSetExpanded',
              operator: entry.operator,
              sentBindings: [...sentIdentities].sort(compareText),
              liveBindings: [...liveIdentities].sort(compareText),
            },
          },
        ),
      );
    }
  }

  if (liveAuthorization.operatorRefs.length > 0) {
    for (const entry of stageOne.usedOperators) {
      const allowed = liveAuthorization.operatorRefs.some((ref) => refsEqual(ref, entry.operator));
      if (!allowed) {
        diagnostics.push(
          errorAt(
            stageType,
            PLAN_VALIDATION_CODES.revoked,
            `${entry.operator.id}@${entry.operator.version} left the authorised operator scope during the inference call`,
            { taskId: entry.taskId, detail: { reasonType: 'OperatorNotAuthorized', operator: entry.operator } },
          ),
        );
      }
    }
  }

  for (const permissionType of stageOne.requiredPermissions) {
    if (!liveAuthorization.permissions.includes(permissionType)) {
      diagnostics.push(
        errorAt(
          stageType,
          PLAN_VALIDATION_CODES.revoked,
          `the ${permissionType} permission was revoked during the inference call`,
          { detail: { reasonType: 'PermissionRevoked', permissionType } },
        ),
      );
    }
  }
  for (const target of stageOne.planTargets) {
    if (!liveAuthorization.publishTargets.includes(target)) {
      diagnostics.push(
        errorAt(
          stageType,
          PLAN_VALIDATION_CODES.revoked,
          `the publish target "${target}" was withdrawn during the inference call`,
          { detail: { reasonType: 'PublishTargetRevoked', resourceId: target } },
        ),
      );
    }
  }
  for (const root of sentAuthorization.writeSetRoots) {
    if (!liveAuthorization.writeSetRoots.includes(root)) {
      diagnostics.push(
        errorAt(stageType, PLAN_VALIDATION_CODES.revoked, `the write set root "${root}" was withdrawn during the inference call`, {
          detail: { reasonType: 'WriteSetRevoked', root },
        }),
      );
    }
  }
  if (
    liveAuthorization.maxEffectType !== null &&
    stageOne.effectType !== null &&
    EFFECT_RANK[stageOne.effectType] > EFFECT_RANK[liveAuthorization.maxEffectType]
  ) {
    diagnostics.push(
      errorAt(
        stageType,
        PLAN_VALIDATION_CODES.revoked,
        `the effect ceiling dropped to ${liveAuthorization.maxEffectType} during the inference call`,
        { detail: { reasonType: 'EffectCeilingLowered', effectType: stageOne.effectType, ceiling: liveAuthorization.maxEffectType } },
      ),
    );
  }

  return finish({
    sentSnapshotDigest: sentSnapshot.snapshotDigest,
    snapshotDigest: liveSnapshot.snapshotDigest,
    sentContextDigest: stageOne.sentContextDigest,
    changedSections: diff.changedSections,
  });
}

// ---------------------------------------------------------------------------
// Pending review queue
// ---------------------------------------------------------------------------

// A passing candidate lands here and nowhere else. The queue keeps the exact
// candidate bytes, the digests that justify them, the measured usage and the
// version receipt, and records `toolExecutionCount: 0`: dispatch - and the
// authority check that goes with it - stays with the host.
export function createPendingReviewQueue(options = {}) {
  assertKnownFields(options, ['clock'], 'options');
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const entries = [];
  let ordinal = 0;

  return Object.freeze({
    enqueue(record) {
      assertPlainObject(record, '$record');
      if (!isPlainObject(record.plan)) fail(PLAN_VALIDATION_CODES.argument, '$record.plan is required');
      if (!Array.isArray(record.usedOperators)) fail(PLAN_VALIDATION_CODES.argument, '$record.usedOperators must be an array');
      if (typeof record.snapshotDigest !== 'string') fail(PLAN_VALIDATION_CODES.argument, '$record.snapshotDigest is required');
      if (typeof record.sentContextDigest !== 'string') {
        fail(PLAN_VALIDATION_CODES.argument, '$record.sentContextDigest is required');
      }
      if (!isPlainObject(record.usage)) fail(PLAN_VALIDATION_CODES.argument, '$record.usage is required');
      if (!isPlainObject(record.versionReceipt)) fail(PLAN_VALIDATION_CODES.argument, '$record.versionReceipt is required');
      ordinal += 1;
      const entry = deepFreeze({
        reviewSchema: PENDING_REVIEW_SCHEMA,
        reviewId: `pending-review-${ordinal}`,
        statusType: 'PendingHostReview',
        executionStatusType: 'NotExecuted',
        queuedAt: isoOf(clock),
        plan: record.plan,
        usedOperators: record.usedOperators.map((entryRecord) => ({
          taskId: entryRecord.taskId ?? null,
          operator: { ...entryRecord.operator },
          effectType: entryRecord.effectType,
        })),
        snapshotDigest: record.snapshotDigest,
        sentSnapshotDigest: record.sentSnapshotDigest ?? null,
        sentContextDigest: record.sentContextDigest,
        // Copied before freezing: the caller's measurement objects stay its own.
        usage: cloneJson(record.usage, '$record.usage'),
        versionReceipt: cloneJson(record.versionReceipt, '$record.versionReceipt'),
        authorizationDigest: record.authorizationDigest ?? null,
        grantedWriteRoots: [...(record.grantedWriteRoots ?? [])],
        validationStages: [...VALIDATION_STAGE_TYPES],
        toolExecutionCount: TOOL_EXECUTION_COUNT,
      });
      entries.push(entry);
      return entry;
    },
    list() {
      return Object.freeze([...entries]);
    },
    get(reviewId) {
      return entries.find((entry) => entry.reviewId === reviewId) ?? null;
    },
    size() {
      return entries.length;
    },
    describe() {
      return deepFreeze({
        queueType: 'PendingReviewQueue',
        statusTypes: PENDING_REVIEW_STATUS_TYPES,
        count: entries.length,
        toolExecutionCount: TOOL_EXECUTION_COUNT,
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function unknownUsage() {
  return {
    usageType: 'Unknown',
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    durationMs: null,
    serviceDurationMs: null,
    missingFields: ['completionTokens', 'durationMs', 'promptTokens'],
  };
}

export function createPlanValidator(options = {}) {
  assertKnownFields(options, ['queue', 'clock'], 'options');
  const queue = options.queue ?? createPendingReviewQueue({ clock: options.clock });
  if (queue === null || typeof queue !== 'object' || typeof queue.enqueue !== 'function') {
    fail(PLAN_VALIDATION_CODES.argument, 'options.queue must expose enqueue');
  }

  function validate(input) {
    assertKnownFields(
      input,
      [
        'rawCandidate',
        'context',
        'authorization',
        'registeredOperators',
        'sentSnapshot',
        'liveSnapshot',
        'liveAuthorization',
        'usage',
        'versionReceipt',
      ],
      '$input',
    );
    const stageOne = checkSentContext({
      rawCandidate: input.rawCandidate,
      context: input.context,
      authorization: input.authorization,
      registeredOperators: input.registeredOperators,
    });
    if (stageOne.validationStatusType !== 'Approved') {
      return deepFreeze({
        validationStatusType: 'Rejected',
        stages: [stageOne],
        diagnostics: stageOne.diagnostics,
        rawCandidate: stageOne.rawCandidate,
        pendingReview: null,
        toolExecutionCount: TOOL_EXECUTION_COUNT,
      });
    }
    if (input.usage === undefined || input.versionReceipt === undefined) {
      const misuse = deepFreeze({
        validationStatusType: 'Rejected',
        stages: [
          stageOne,
          {
            validationStatusType: 'Rejected',
            stageType: 'LiveAuthorityRecheck',
            diagnostics: [
              errorAt(
                'LiveAuthorityRecheck',
                PLAN_VALIDATION_CODES.stageInvalid,
                'a passing candidate needs the measured usage and the version receipt of the answer before it can be queued',
                { detail: { reasonType: 'ReceiptMissing' } },
              ),
            ],
            toolExecutionCount: TOOL_EXECUTION_COUNT,
          },
        ],
        diagnostics: [
          errorAt(
            'LiveAuthorityRecheck',
            PLAN_VALIDATION_CODES.stageInvalid,
            'a passing candidate needs the measured usage and the version receipt of the answer before it can be queued',
            { detail: { reasonType: 'ReceiptMissing' } },
          ),
        ],
        rawCandidate: stageOne.rawCandidate,
        pendingReview: null,
        toolExecutionCount: TOOL_EXECUTION_COUNT,
      });
      return misuse;
    }

    const stageTwo = recheckLiveAuthority({
      stageOne,
      sentSnapshot: input.sentSnapshot,
      liveSnapshot: input.liveSnapshot,
      sentAuthorization: input.authorization,
      liveAuthorization: input.liveAuthorization ?? input.authorization,
    });
    if (stageTwo.validationStatusType !== 'Approved') {
      return deepFreeze({
        validationStatusType: 'Rejected',
        stages: [stageOne, stageTwo],
        diagnostics: stageTwo.diagnostics,
        rawCandidate: stageOne.rawCandidate,
        pendingReview: null,
        toolExecutionCount: TOOL_EXECUTION_COUNT,
      });
    }
    const authorization = normalizeAuthorization(input.authorization);
    const entry = queue.enqueue({
      plan: stageOne.rawCandidate,
      usedOperators: stageOne.usedOperators,
      snapshotDigest: stageTwo.snapshotDigest,
      sentSnapshotDigest: stageTwo.sentSnapshotDigest,
      sentContextDigest: stageOne.sentContextDigest,
      usage: input.usage,
      versionReceipt: input.versionReceipt,
      authorizationDigest: stageOne.authorizationDigest,
      grantedWriteRoots: authorization.writeSetRoots,
    });
    return deepFreeze({
      validationStatusType: 'Approved',
      stages: [stageOne, stageTwo],
      diagnostics: [],
      rawCandidate: stageOne.rawCandidate,
      pendingReview: entry,
      toolExecutionCount: TOOL_EXECUTION_COUNT,
    });
  }

  return Object.freeze({
    queue,
    checkSentContext,
    recheckLiveAuthority,
    validate,
    describe() {
      return deepFreeze({
        validatorType: 'TwoStagePlanValidator',
        stageTypes: [...VALIDATION_STAGE_TYPES],
        queue: typeof queue.describe === 'function' ? queue.describe() : null,
        toolExecutionCount: TOOL_EXECUTION_COUNT,
      });
    },
  });
}

// A usage record is only ever the transport's measurement. This helper exists so
// a caller can state "unknown" explicitly instead of inventing zeros.
export function unknownUsageRecord() {
  return deepFreeze(unknownUsage());
}
