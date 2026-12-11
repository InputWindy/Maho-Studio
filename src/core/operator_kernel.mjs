/**
 * Maho Studio - generic operator kernel.
 *
 * The kernel is engine-agnostic by construction: it knows only operator IDs,
 * schema types, executor roles and deterministic invariant gates. It never
 * imports an engine backend, and it never imports the concrete operators.
 *
 * Composition:
 *   OperatorRegistry    - frozen catalogue of operator contracts (skill binding,
 *                         input/output schema, executor role, gate list).
 *   ExecutorRegistry    - routes `(operatorId, backendType, executorModeType)`
 *                         to an execution body. The executor role is orthogonal
 *                         to the operator contract: the same operator can be
 *                         driven by AgentSwarm, DeterministicCode, DccBridge or
 *                         EngineBackend without touching the contract.
 *   InvariantGateRunner - deterministic, backend-independent acceptance gates.
 *   OperatorKernel      - schema validation in, schema validation out, gate
 *                         enforcement, lineage emission.
 *   LineageTree         - append-only, deterministically ordered provenance.
 */

import {
  PgpError,
  PgpExecutorError,
  PgpInvariantError,
  assertNoMachinePath,
  canonicalStringify,
  compareText,
  contentHash,
  hasOwn,
  isPlainObject,
  sha256Hex,
  uniqueSorted,
} from './canonical.mjs';
import { assertValidForSchema } from './ir_schemas.mjs';

export {
  PgpError,
  PgpSchemaError,
  PgpInvariantError,
  PgpExecutorError,
  PgpBackendError,
} from './canonical.mjs';

/* ------------------------------------------------------------------------- */
/* Frozen operator identity and executor taxonomy                             */
/* ------------------------------------------------------------------------- */

export const PGP_CORE_OPERATOR_IDS = Object.freeze({
  decomposeAsset: 'pgp.ingest.decompose_asset',
  stage1Blockout: 'pgp.stage1.blockout_synthesize',
  stage2Sculpt: 'pgp.stage2.sculpt_geometry_vcycle',
  stage3aCalibrate3c: 'pgp.gameplay.calibrate_3c',
  stage3bDeclareMaterials: 'pgp.stage3.declare_material_vcycle',
  stage4CompileDcc: 'pgp.stage4.compile_dcc_lookdev',
});

export const CORE_OPERATOR_ID_LIST = Object.freeze([
  PGP_CORE_OPERATOR_IDS.decomposeAsset,
  PGP_CORE_OPERATOR_IDS.stage1Blockout,
  PGP_CORE_OPERATOR_IDS.stage2Sculpt,
  PGP_CORE_OPERATOR_IDS.stage3aCalibrate3c,
  PGP_CORE_OPERATOR_IDS.stage3bDeclareMaterials,
  PGP_CORE_OPERATOR_IDS.stage4CompileDcc,
]);

export const EXECUTOR_MODE_TYPES = Object.freeze([
  'AgentSwarm',
  'DeterministicCode',
  'DccBridge',
  'EngineBackend',
]);

export const OPERATOR_SCOPE_TYPES = Object.freeze(['Ingest', 'Stage', 'Gameplay', 'Compile']);

export const OPERATOR_ID_PATTERN = /^pgp\.[a-z0-9_]+(\.[a-z0-9_]+)+$/;
export const SKILL_ID_PATTERN = /^pgp-[a-z0-9]+(-[a-z0-9]+)*$/;

/* ------------------------------------------------------------------------- */
/* OperatorRegistry                                                           */
/* ------------------------------------------------------------------------- */

const OPERATOR_DEFINITION_KEYS = [
  'operatorId',
  'operatorScopeType',
  'skillId',
  'inputSchemaType',
  'outputSchemaType',
  'executorModeType',
  'childOperatorIds',
  'invariantGateIds',
  'description',
  'stageOrdinal',
  'expectedInputStageType',
  'expectedOutputStageType',
];

function requireStringField(definition, field, label) {
  const value = definition[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new PgpError(`operator definition field "${field}" must be a non-empty string`, {
      code: 'INVALID_OPERATOR_DEFINITION',
      details: { label, field },
    });
  }
  return value;
}

function requireUniqueStringArray(definition, field, label) {
  const value = definition[field];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new PgpError(`operator definition field "${field}" must be an array of non-empty strings`, {
      code: 'INVALID_OPERATOR_DEFINITION',
      details: { label, field },
    });
  }
  if (new Set(value).size !== value.length) {
    throw new PgpError(`operator definition field "${field}" must not contain duplicates`, {
      code: 'INVALID_OPERATOR_DEFINITION',
      details: { label, field },
    });
  }
  return uniqueSorted(value);
}

function normalizeOperatorDefinition(definition) {
  if (!isPlainObject(definition)) {
    throw new PgpError('operator definition must be a plain object', {
      code: 'INVALID_OPERATOR_DEFINITION',
    });
  }
  for (const key of Object.keys(definition)) {
    if (!OPERATOR_DEFINITION_KEYS.includes(key)) {
      throw new PgpError(`unknown operator definition field "${key}"`, {
        code: 'INVALID_OPERATOR_DEFINITION',
        details: { field: key },
      });
    }
  }
  for (const key of OPERATOR_DEFINITION_KEYS) {
    if (!hasOwn(definition, key)) {
      throw new PgpError(`operator definition is missing field "${key}"`, {
        code: 'INVALID_OPERATOR_DEFINITION',
        details: { field: key },
      });
    }
  }

  const operatorId = requireStringField(definition, 'operatorId', 'operatorId');
  if (!OPERATOR_ID_PATTERN.test(operatorId)) {
    throw new PgpError(`operatorId "${operatorId}" must match ${OPERATOR_ID_PATTERN}`, {
      code: 'INVALID_OPERATOR_ID',
      details: { operatorId },
    });
  }
  const skillId = requireStringField(definition, 'skillId', operatorId);
  if (!SKILL_ID_PATTERN.test(skillId)) {
    throw new PgpError(`skillId "${skillId}" must match ${SKILL_ID_PATTERN}`, {
      code: 'INVALID_SKILL_ID',
      details: { skillId },
    });
  }
  const operatorScopeType = requireStringField(definition, 'operatorScopeType', operatorId);
  if (!OPERATOR_SCOPE_TYPES.includes(operatorScopeType)) {
    throw new PgpError(`operatorScopeType "${operatorScopeType}" is not in [${OPERATOR_SCOPE_TYPES.join(', ')}]`, {
      code: 'INVALID_OPERATOR_DEFINITION',
      details: { operatorId, operatorScopeType },
    });
  }
  const executorModeType = requireStringField(definition, 'executorModeType', operatorId);
  if (!EXECUTOR_MODE_TYPES.includes(executorModeType)) {
    throw new PgpError(`executorModeType "${executorModeType}" is not in [${EXECUTOR_MODE_TYPES.join(', ')}]`, {
      code: 'INVALID_OPERATOR_DEFINITION',
      details: { operatorId, executorModeType },
    });
  }
  if (!Number.isInteger(definition.stageOrdinal) || definition.stageOrdinal < 0) {
    throw new PgpError('stageOrdinal must be a non-negative integer', {
      code: 'INVALID_OPERATOR_DEFINITION',
      details: { operatorId },
    });
  }

  const normalized = {
    operatorId,
    operatorScopeType,
    skillId,
    inputSchemaType: requireStringField(definition, 'inputSchemaType', operatorId),
    outputSchemaType: requireStringField(definition, 'outputSchemaType', operatorId),
    executorModeType,
    childOperatorIds: requireUniqueStringArray(definition, 'childOperatorIds', operatorId),
    invariantGateIds: requireUniqueStringArray(definition, 'invariantGateIds', operatorId),
    description: requireStringField(definition, 'description', operatorId),
    stageOrdinal: definition.stageOrdinal,
    expectedInputStageType:
      definition.expectedInputStageType === null
        ? null
        : requireStringField(definition, 'expectedInputStageType', operatorId),
    expectedOutputStageType:
      definition.expectedOutputStageType === null
        ? null
        : requireStringField(definition, 'expectedOutputStageType', operatorId),
  };
  Object.freeze(normalized.childOperatorIds);
  Object.freeze(normalized.invariantGateIds);
  return Object.freeze(normalized);
}

export class OperatorRegistry {
  #operators = new Map();

  #frozen = false;

  register(definition) {
    if (this.#frozen) {
      throw new PgpError('operator registry is frozen and no longer accepts registrations', {
        code: 'REGISTRY_FROZEN',
      });
    }
    const normalized = normalizeOperatorDefinition(definition);
    if (this.#operators.has(normalized.operatorId)) {
      throw new PgpError(`operator "${normalized.operatorId}" is already registered`, {
        code: 'DUPLICATE_OPERATOR',
        details: { operatorId: normalized.operatorId },
      });
    }
    this.#operators.set(normalized.operatorId, normalized);
    return normalized;
  }

  freeze() {
    this.#frozen = true;
    return this;
  }

  get isFrozen() {
    return this.#frozen;
  }

  has(operatorId) {
    return this.#operators.has(operatorId);
  }

  get(operatorId) {
    const definition = this.#operators.get(operatorId);
    if (!definition) {
      throw new PgpError(`operator "${operatorId}" is not registered`, {
        code: 'UNKNOWN_OPERATOR',
        details: { operatorId, registeredOperatorIds: this.listIds() },
      });
    }
    return definition;
  }

  list() {
    return [...this.#operators.values()].sort(
      (left, right) => left.stageOrdinal - right.stageOrdinal || compareText(left.operatorId, right.operatorId),
    );
  }

  listIds() {
    return this.list().map((definition) => definition.operatorId);
  }

  skillIds() {
    return this.list().map((definition) => definition.skillId);
  }

  toDescriptorList() {
    return this.list().map((definition) => ({
      operatorId: definition.operatorId,
      operatorScopeType: definition.operatorScopeType,
      skillId: definition.skillId,
      inputSchemaType: definition.inputSchemaType,
      outputSchemaType: definition.outputSchemaType,
      executorModeType: definition.executorModeType,
      childOperatorIds: [...definition.childOperatorIds],
      invariantGateIds: [...definition.invariantGateIds],
      description: definition.description,
      stageOrdinal: definition.stageOrdinal,
      expectedInputStageType: definition.expectedInputStageType,
      expectedOutputStageType: definition.expectedOutputStageType,
    }));
  }
}

/* ------------------------------------------------------------------------- */
/* ExecutorRegistry                                                           */
/* ------------------------------------------------------------------------- */

export class ExecutorRegistry {
  #entries = new Map();

  #frozen = false;

  /**
   * Register an execution body for `(operatorId, executorModeType, backendType)`.
   * `backendTypes: ['*']` means "the default executor for this operator".
   */
  register(registration) {
    if (this.#frozen) {
      throw new PgpError('executor registry is frozen and no longer accepts registrations', {
        code: 'REGISTRY_FROZEN',
      });
    }
    if (!isPlainObject(registration)) {
      throw new PgpExecutorError('executor registration must be a plain object', {
        code: 'INVALID_EXECUTOR_REGISTRATION',
      });
    }
    const { operatorId, executorModeType, handler } = registration;
    const backendTypes = registration.backendTypes ?? ['*'];
    const label = registration.label ?? executorModeType;
    if (typeof operatorId !== 'string' || !OPERATOR_ID_PATTERN.test(operatorId)) {
      throw new PgpExecutorError(`executor registration has an invalid operatorId "${operatorId}"`, {
        code: 'INVALID_EXECUTOR_REGISTRATION',
      });
    }
    if (!EXECUTOR_MODE_TYPES.includes(executorModeType)) {
      throw new PgpExecutorError(`executor registration has an invalid executorModeType "${executorModeType}"`, {
        code: 'INVALID_EXECUTOR_REGISTRATION',
      });
    }
    if (typeof handler !== 'function') {
      throw new PgpExecutorError('executor registration requires a handler function', {
        code: 'INVALID_EXECUTOR_REGISTRATION',
      });
    }
    if (!Array.isArray(backendTypes) || backendTypes.length === 0) {
      throw new PgpExecutorError('executor registration requires a non-empty backendTypes array', {
        code: 'INVALID_EXECUTOR_REGISTRATION',
      });
    }
    const entry = Object.freeze({
      operatorId,
      executorModeType,
      handler,
      backendTypes: Object.freeze(uniqueSorted(backendTypes)),
      label,
    });
    for (const backendType of entry.backendTypes) {
      if (typeof backendType !== 'string' || backendType.length === 0) {
        throw new PgpExecutorError('backendTypes entries must be non-empty strings', {
          code: 'INVALID_EXECUTOR_REGISTRATION',
        });
      }
      const key = `${operatorId}::${executorModeType}::${backendType}`;
      if (this.#entries.has(key)) {
        throw new PgpExecutorError(
          `an executor for (${operatorId}, ${executorModeType}, ${backendType}) is already registered`,
          { code: 'DUPLICATE_EXECUTOR', details: { operatorId, executorModeType, backendType } },
        );
      }
      this.#entries.set(key, entry);
    }
    return entry;
  }

  freeze() {
    this.#frozen = true;
    return this;
  }

  get isFrozen() {
    return this.#frozen;
  }

  list() {
    const seen = new Set();
    const entries = [];
    for (const entry of this.#entries.values()) {
      const key = `${entry.operatorId}::${entry.executorModeType}::${entry.backendTypes.join(',')}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      entries.push({
        operatorId: entry.operatorId,
        executorModeType: entry.executorModeType,
        backendTypes: [...entry.backendTypes],
        label: entry.label,
      });
    }
    return entries.sort(
      (left, right) =>
        compareText(left.operatorId, right.operatorId) ||
        compareText(left.executorModeType, right.executorModeType) ||
        compareText(left.backendTypes.join(','), right.backendTypes.join(',')),
    );
  }

  has(operatorId) {
    return [...this.#entries.values()].some((entry) => entry.operatorId === operatorId);
  }

  /**
   * Resolve the executor for an invocation. Exact backend matches win over the
   * wildcard default; an explicit executorModeType narrows the candidate set
   * first, which is what makes execution bodies orthogonal to operators.
   */
  resolve(operatorId, { backendType = '*', executorModeType = null } = {}) {
    const registered = [...this.#entries.values()].filter((entry) => entry.operatorId === operatorId);
    if (registered.length === 0) {
      throw new PgpExecutorError(`no executor is registered for operator "${operatorId}"`, {
        code: 'EXECUTOR_NOT_FOUND',
        details: { operatorId },
      });
    }
    let candidates = registered;
    if (executorModeType) {
      candidates = registered.filter((entry) => entry.executorModeType === executorModeType);
      if (candidates.length === 0) {
        throw new PgpExecutorError(
          `no "${executorModeType}" executor is registered for operator "${operatorId}"`,
          {
            code: 'EXECUTOR_NOT_FOUND',
            details: {
              operatorId,
              executorModeType,
              availableExecutorModeTypes: uniqueSorted(registered.map((entry) => entry.executorModeType)),
            },
          },
        );
      }
    }
    const exact = candidates.filter((entry) => entry.backendTypes.includes(backendType));
    if (exact.length === 1) {
      return exact[0];
    }
    if (exact.length > 1) {
      throw new PgpExecutorError(
        `executor routing for (${operatorId}, backendType=${backendType}) is ambiguous`,
        {
          code: 'AMBIGUOUS_EXECUTOR',
          details: { operatorId, backendType, matches: exact.map((entry) => entry.executorModeType) },
        },
      );
    }
    const wildcard = candidates.filter((entry) => entry.backendTypes.includes('*'));
    if (wildcard.length === 1) {
      return wildcard[0];
    }
    if (wildcard.length > 1) {
      throw new PgpExecutorError(`executor routing for "${operatorId}" has multiple wildcard defaults`, {
        code: 'AMBIGUOUS_EXECUTOR',
        details: { operatorId, matches: wildcard.map((entry) => entry.executorModeType) },
      });
    }
    throw new PgpExecutorError(
      `no executor is registered for operator "${operatorId}" on backendType "${backendType}"`,
      {
        code: 'EXECUTOR_NOT_FOUND',
        details: {
          operatorId,
          backendType,
          availableBackendTypes: uniqueSorted(registered.flatMap((entry) => [...entry.backendTypes])),
        },
      },
    );
  }
}

/* ------------------------------------------------------------------------- */
/* InvariantGateRunner                                                        */
/* ------------------------------------------------------------------------- */

export class InvariantGateRunner {
  #gates = new Map();

  #frozen = false;

  register(gateId, gate) {
    if (this.#frozen) {
      throw new PgpError('invariant gate runner is frozen and no longer accepts registrations', {
        code: 'REGISTRY_FROZEN',
      });
    }
    if (typeof gateId !== 'string' || gateId.length === 0) {
      throw new PgpInvariantError('gateId must be a non-empty string', { code: 'INVALID_GATE' });
    }
    if (!isPlainObject(gate) || typeof gate.check !== 'function') {
      throw new PgpInvariantError(`gate "${gateId}" requires a check function`, { code: 'INVALID_GATE' });
    }
    if (this.#gates.has(gateId)) {
      throw new PgpInvariantError(`gate "${gateId}" is already registered`, {
        code: 'DUPLICATE_GATE',
        details: { gateId },
      });
    }
    this.#gates.set(
      gateId,
      Object.freeze({
        gateId,
        description: typeof gate.description === 'string' ? gate.description : gateId,
        severity: gate.severity ?? 'error',
        check: gate.check,
      }),
    );
    return gateId;
  }

  freeze() {
    this.#frozen = true;
    return this;
  }

  get isFrozen() {
    return this.#frozen;
  }

  has(gateId) {
    return this.#gates.has(gateId);
  }

  get(gateId) {
    const gate = this.#gates.get(gateId);
    if (!gate) {
      throw new PgpInvariantError(`invariant gate "${gateId}" is not registered`, {
        code: 'UNKNOWN_GATE',
        details: { gateId, registeredGateIds: this.listIds() },
      });
    }
    return gate;
  }

  listIds() {
    return [...this.#gates.keys()].sort(compareText);
  }

  list() {
    return this.listIds().map((gateId) => {
      const gate = this.#gates.get(gateId);
      return { gateId, description: gate.description, severity: gate.severity };
    });
  }

  /**
   * Run the requested gates in sorted order. Every gate sees the same context;
   * a gate may return a boolean or `{ passed, message, metrics }`.
   */
  async run(gateIds, context) {
    if (!Array.isArray(gateIds)) {
      throw new PgpInvariantError('gateIds must be an array', { code: 'INVALID_GATE_LIST' });
    }
    const ordered = uniqueSorted(gateIds);
    const results = [];
    for (const gateId of ordered) {
      const gate = this.get(gateId);
      let outcome;
      try {
        outcome = await gate.check(context);
      } catch (error) {
        if (error instanceof PgpError) {
          throw error;
        }
        throw new PgpInvariantError(`invariant gate "${gateId}" threw: ${error.message}`, {
          code: 'GATE_EVALUATION_FAILED',
          details: { gateId, operatorId: context?.operatorId ?? null },
          cause: error,
        });
      }
      const passed = outcome === true || (isPlainObject(outcome) && outcome.passed === true);
      const message =
        isPlainObject(outcome) && typeof outcome.message === 'string'
          ? outcome.message
          : passed
            ? null
            : `gate "${gateId}" rejected the output`;
      results.push({
        gateId,
        description: gate.description,
        severity: gate.severity,
        passed,
        message,
      });
    }
    const failed = results.filter((entry) => !entry.passed && entry.severity === 'error');
    return { passed: failed.length === 0, results, failed };
  }

  async assertPass(gateIds, context) {
    const outcome = await this.run(gateIds, context);
    if (!outcome.passed) {
      const first = outcome.failed[0];
      throw new PgpInvariantError(
        `operator "${context?.operatorId ?? 'unknown'}" failed invariant gate "${first.gateId}": ${first.message}`,
        {
          code: 'INVARIANT_GATE_FAILED',
          details: {
            operatorId: context?.operatorId ?? null,
            failedGates: outcome.failed.map((entry) => ({ gateId: entry.gateId, message: entry.message })),
          },
        },
      );
    }
    return outcome;
  }
}

/* ------------------------------------------------------------------------- */
/* Default engine-agnostic gates                                              */
/* ------------------------------------------------------------------------- */

const ENGINE_COUPLING_PATTERNS = Object.freeze([
  { patternType: 'EngineBinary', expression: /\.(?:exe|dll|dylib)\b/i },
  { patternType: 'EngineBinariesFolder', expression: /(?:^|[\\/])Engine[\\/]Binaries(?:[\\/]|$)/i },
  // Any foreign engine source tree layout, matched generically so that the core
  // layer never needs to name a specific engine.
  {
    patternType: 'ForeignEngineSourceTree',
    expression: /(?:^|[\\/])[A-Za-z][A-Za-z0-9_]*Engine[\\/](?:Source|Engine|Content|Plugins)[\\/]/,
  },
]);

function findEngineCoupling(value, path, ancestors) {
  if (typeof value === 'string') {
    for (const { patternType, expression } of ENGINE_COUPLING_PATTERNS) {
      if (expression.test(value)) {
        return { path, patternType, content: value };
      }
    }
    return null;
  }
  if (value === null || typeof value !== 'object' || ancestors.has(value)) {
    return null;
  }
  ancestors.add(value);
  const entries = Array.isArray(value) ? value.map((entry, index) => [String(index), entry]) : Object.entries(value);
  for (const [key, entry] of entries) {
    const found = findEngineCoupling(entry, `${path}.${key}`, ancestors);
    if (found) {
      ancestors.delete(value);
      return found;
    }
  }
  ancestors.delete(value);
  return null;
}

export function createDefaultInvariantGateRunner() {
  const runner = new InvariantGateRunner();

  runner.register('gate.output.canonical-json', {
    description: 'operator output must be an acyclic canonical JSON value with finite numbers only',
    check: ({ outputIR }) => {
      canonicalStringify(outputIR);
      return { passed: true, message: 'output is canonical JSON' };
    },
  });

  runner.register('gate.output.no-machine-path', {
    description: 'operator output must not embed a machine-specific absolute path',
    check: ({ outputIR }) => {
      assertNoMachinePath(outputIR, 'operator output');
      return { passed: true, message: 'no machine path found' };
    },
  });

  runner.register('gate.output.engine-agnostic', {
    description: 'operator output must not reference engine binaries or a foreign engine source tree',
    check: ({ outputIR }) => {
      const finding = findEngineCoupling(outputIR, '$', new Set());
      if (finding) {
        return {
          passed: false,
          message: `engine coupling (${finding.patternType}) found at ${finding.path}`,
        };
      }
      return { passed: true, message: 'output stays engine-agnostic' };
    },
  });

  runner.register('gate.output.content-hash-integrity', {
    description: 'when an output carries contentHash, it must match a fresh canonical hash of the payload',
    check: ({ outputIR }) => {
      if (!isPlainObject(outputIR) || !hasOwn(outputIR, 'contentHash')) {
        return { passed: true, message: 'output carries no content hash to verify' };
      }
      if (outputIR.contentHash === null) {
        return { passed: true, message: 'output content hash not yet frozen' };
      }
      const recomputed = contentHash(outputIR);
      if (recomputed !== outputIR.contentHash) {
        return {
          passed: false,
          message: `stored contentHash ${outputIR.contentHash} does not match recomputed ${recomputed}`,
        };
      }
      return { passed: true, message: 'content hash verified' };
    },
  });

  runner.register('gate.scene.stage-transition', {
    description: 'input and output scene stages must match the operator contract and advance monotonically',
    check: ({ definition, inputIR, outputIR }) => {
      if (!isPlainObject(outputIR) || typeof outputIR.stageType !== 'string') {
        return { passed: true, message: 'output does not carry a scene stage' };
      }
      if (definition.expectedOutputStageType && outputIR.stageType !== definition.expectedOutputStageType) {
        return {
          passed: false,
          message: `expected output stage ${definition.expectedOutputStageType}, received ${outputIR.stageType}`,
        };
      }
      if (
        definition.expectedInputStageType &&
        isPlainObject(inputIR) &&
        typeof inputIR.stageType === 'string' &&
        inputIR.stageType !== definition.expectedInputStageType
      ) {
        return {
          passed: false,
          message: `expected input stage ${definition.expectedInputStageType}, received ${inputIR.stageType}`,
        };
      }
      return { passed: true, message: 'stage transition verified' };
    },
  });

  runner.register('gate.lineage.hashes', {
    description: 'lineage must carry canonical SHA-256 hashes for input, params and output',
    check: ({ lineageRecord }) => {
      const hashPattern = /^[0-9a-f]{64}$/;
      for (const field of ['inputHash', 'paramsHash', 'outputHash']) {
        if (typeof lineageRecord?.[field] !== 'string' || !hashPattern.test(lineageRecord[field])) {
          return { passed: false, message: `lineage field ${field} is not a SHA-256 hex digest` };
        }
      }
      return { passed: true, message: 'lineage hashes present' };
    },
  });

  return runner;
}

/* ------------------------------------------------------------------------- */
/* LineageTree                                                                */
/* ------------------------------------------------------------------------- */

export class LineageTree {
  #records = [];

  append(record) {
    if (!isPlainObject(record) || typeof record.lineId !== 'string') {
      throw new PgpError('lineage record must be a plain object with a lineId', {
        code: 'INVALID_LINEAGE_RECORD',
      });
    }
    const existing = this.#records.find((entry) => entry.lineId === record.lineId);
    if (existing) {
      const identical =
        existing.operatorId === record.operatorId &&
        existing.inputHash === record.inputHash &&
        existing.paramsHash === record.paramsHash &&
        existing.outputHash === record.outputHash &&
        existing.parentLineageIds.join('|') === [...(record.parentLineageIds ?? [])].sort(compareText).join('|');
      if (identical) {
        // Deterministic reruns of the same operator/input/params produce the same
        // provenance record; coalescing keeps the tree idempotent instead of
        // exploding on legitimate identical invocations.
        return record.lineId;
      }
      throw new PgpError(`lineage record "${record.lineId}" conflicts with an existing record`, {
        code: 'DUPLICATE_LINEAGE_RECORD',
        details: { lineId: record.lineId },
      });
    }
    this.#records.push(Object.freeze({ ...record }));
    return record.lineId;
  }

  get size() {
    return this.#records.length;
  }

  find(lineId) {
    return this.#records.find((entry) => entry.lineId === lineId) ?? null;
  }

  childrenOf(lineId) {
    return this.list().filter((entry) => entry.parentLineageIds.includes(lineId));
  }

  list() {
    return [...this.#records].sort(
      (left, right) =>
        left.stageOrdinal - right.stageOrdinal ||
        compareText(left.operatorId, right.operatorId) ||
        compareText(left.lineId, right.lineId),
    );
  }

  roots() {
    const known = new Set(this.#records.map((entry) => entry.lineId));
    return this.list().filter((entry) => entry.parentLineageIds.length === 0 || !entry.parentLineageIds.every((id) => known.has(id)));
  }

  toJson() {
    const records = this.list().map((entry) => ({
      ...entry,
      parentLineageIds: [...entry.parentLineageIds],
    }));
    return {
      schemaType: 'maho.pgp.lineage_tree/v1',
      schemaVersion: 1,
      recordCount: records.length,
      rootLineageIds: this.roots().map((entry) => entry.lineId),
      records,
    };
  }

  hash() {
    return contentHash(this.toJson());
  }
}

/* ------------------------------------------------------------------------- */
/* OperatorKernel                                                             */
/* ------------------------------------------------------------------------- */

function buildLineageRecord({
  definition,
  executorModeType,
  backendType,
  inputHash,
  paramsHash,
  outputHash,
  parentLineageIds,
}) {
  const parents = uniqueSorted(parentLineageIds);
  const lineId = `lin_${sha256Hex(
    canonicalStringify({
      operatorId: definition.operatorId,
      inputHash,
      paramsHash,
      outputHash,
      parentLineageIds: parents,
    }),
  ).slice(0, 24)}`;
  return Object.freeze({
    lineId,
    operatorId: definition.operatorId,
    skillId: definition.skillId,
    stageOrdinal: definition.stageOrdinal,
    executorModeType,
    backendType,
    inputSchemaType: definition.inputSchemaType,
    outputSchemaType: definition.outputSchemaType,
    inputHash,
    paramsHash,
    outputHash,
    invariantGateIds: [...definition.invariantGateIds],
    parentLineageIds: parents,
  });
}

export class OperatorKernel {
  constructor({ operatorRegistry, executorRegistry, invariantGateRunner, lineageTree = new LineageTree() }) {
    if (!(operatorRegistry instanceof OperatorRegistry)) {
      throw new PgpError('OperatorKernel requires an OperatorRegistry', { code: 'INVALID_KERNEL_COMPOSITION' });
    }
    if (!(executorRegistry instanceof ExecutorRegistry)) {
      throw new PgpError('OperatorKernel requires an ExecutorRegistry', { code: 'INVALID_KERNEL_COMPOSITION' });
    }
    if (!(invariantGateRunner instanceof InvariantGateRunner)) {
      throw new PgpError('OperatorKernel requires an InvariantGateRunner', { code: 'INVALID_KERNEL_COMPOSITION' });
    }
    this.operatorRegistry = operatorRegistry;
    this.executorRegistry = executorRegistry;
    this.invariantGateRunner = invariantGateRunner;
    this.lineageTree = lineageTree;
  }

  /**
   * Invoke one operator end-to-end:
   *   validate input schema -> route executor -> run executor -> validate output
   *   schema -> run invariant gates -> emit lineage.
   */
  async invoke(operatorId, inputIR, options = {}) {
    const definition = this.operatorRegistry.get(operatorId);
    const params = options.params ?? {};
    const constraints = options.constraints ?? {};
    const context = options.context ?? {};
    const parentLineageIds = options.parentLineageIds ?? [];
    const backendType = options.backendPreference ?? context.backendId ?? '*';
    const executorModePreference = options.executorModePreference ?? null;

    if (!isPlainObject(params)) {
      throw new PgpError(`params for "${operatorId}" must be a plain object`, { code: 'INVALID_PARAMS' });
    }
    if (!Array.isArray(parentLineageIds)) {
      throw new PgpError('parentLineageIds must be an array', { code: 'INVALID_PARENT_LINEAGE' });
    }

    if (options.validateInput !== false) {
      assertValidForSchema(definition.inputSchemaType, inputIR, `input of ${operatorId}`);
    }

    const resolved = this.executorRegistry.resolve(operatorId, {
      backendType,
      executorModeType: executorModePreference,
    });

    let executionResult;
    try {
      executionResult = await resolved.handler({
        operatorId,
        definition,
        inputIR,
        params,
        constraints,
        context,
        backendType,
        executorModeType: resolved.executorModeType,
      });
    } catch (error) {
      if (error instanceof PgpError) {
        throw error;
      }
      throw new PgpExecutorError(`executor for "${operatorId}" failed: ${error.message}`, {
        code: 'EXECUTOR_THROWN',
        details: { operatorId, executorModeType: resolved.executorModeType, backendType },
        cause: error,
      });
    }

    if (!isPlainObject(executionResult) || !hasOwn(executionResult, 'outputIR')) {
      throw new PgpExecutorError(`executor for "${operatorId}" must return { outputIR }`, {
        code: 'INVALID_EXECUTOR_RESULT',
        details: { operatorId, executorModeType: resolved.executorModeType },
      });
    }
    const outputIR = executionResult.outputIR;
    assertValidForSchema(definition.outputSchemaType, outputIR, `output of ${operatorId}`);

    const inputHash = contentHash(inputIR);
    const paramsHash = contentHash(params);
    const outputHash = contentHash(outputIR);
    const lineageRecord = buildLineageRecord({
      definition,
      executorModeType: resolved.executorModeType,
      backendType,
      inputHash,
      paramsHash,
      outputHash,
      parentLineageIds,
    });

    const diagnostics = isPlainObject(executionResult.diagnostics) ? executionResult.diagnostics : {};
    const metrics = isPlainObject(executionResult.metrics) ? executionResult.metrics : {};

    const gateOutcome = await this.invariantGateRunner.assertPass(definition.invariantGateIds, {
      operatorId,
      definition,
      inputIR,
      outputIR,
      params,
      constraints,
      diagnostics,
      metrics,
      backendType,
      executorModeType: resolved.executorModeType,
      lineageRecord,
    });

    this.lineageTree.append(lineageRecord);

    return Object.freeze({
      operatorId,
      skillId: definition.skillId,
      executorModeType: resolved.executorModeType,
      backendType,
      outputIR,
      diagnostics,
      metrics,
      invariantGateResults: gateOutcome.results,
      lineageRecord,
    });
  }

  async invokeMany(invocations) {
    const results = [];
    for (const invocation of invocations) {
      results.push(
        await this.invoke(invocation.operatorId, invocation.inputIR, {
          params: invocation.params,
          constraints: invocation.constraints,
          context: invocation.context,
          backendPreference: invocation.backendPreference,
          executorModePreference: invocation.executorModePreference,
          parentLineageIds: invocation.parentLineageIds,
        }),
      );
    }
    return results;
  }
}