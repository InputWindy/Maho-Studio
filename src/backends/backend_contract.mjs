/**
 * Maho Studio - engine-agnostic backend contract and registry.
 *
 * A backend is a plain frozen object that adapts neutral PGP IR to one concrete
 * runtime. The contract is deliberately tiny so that a reference dry-run
 * backend, the Maho Engine adapter, Unreal, Godot or any custom runtime can be
 * registered as strictly equal peers:
 *
 *   describeCapabilities()                         -> capability + protocol report
 *   translateAssetIR(assetIR)                      -> engine-specific asset descriptor
 *   compileSceneBundle({ compiledSceneIR,          -> engine-loadable world bundle
 *                        grounded3CSpec, assets })
 *
 * The contract layer knows nothing about any engine. Engine-specific protocol
 * translation lives only inside the backend implementation modules.
 */

import {
  PgpBackendError,
  assertNoMachinePath,
  canonicalStringify,
  compareText,
  isPlainObject,
  uniqueSorted,
} from '../core/canonical.mjs';

export const ENGINE_BACKEND_CONTRACT_VERSION = 1;

/**
 * Frozen engine family taxonomy. Owned by the backend layer (not the core) so
 * that the kernel, IR contracts and operators stay engine-agnostic.
 */
export const ENGINE_FAMILY_TYPES = Object.freeze([
  'DryRunReference',
  'MahoEngine',
  'UnrealEngine',
  'CustomEngine',
]);

export const BACKEND_CAPABILITY_KEYS = Object.freeze([
  'supportsAssetIngest',
  'supportsRealtimeSwarmBus',
  'supportsHeadlessCapture',
  'supportsMaterialCook',
  'supportsWorldExport',
]);

export const ENGINE_BACKEND_METHODS = Object.freeze([
  'describeCapabilities',
  'translateAssetIR',
  'compileSceneBundle',
]);

export const BACKEND_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/* ------------------------------------------------------------------------- */
/* Contract validation                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Structural validation of a backend implementation. Returns
 * `{ ok, backendId, errors }` instead of throwing so the CLI and tests can
 * report every problem at once.
 */
export function validateEngineBackend(backend) {
  const errors = [];
  const fail = (path, message, code = 'BACKEND_CONTRACT_VIOLATION') => {
    errors.push({ path, message, code });
  };

  if (!isPlainObject(backend)) {
    return {
      ok: false,
      backendId: null,
      errors: [{ path: '$', message: 'backend must be a plain object', code: 'TYPE_OBJECT' }],
    };
  }

  if (typeof backend.backendId !== 'string' || !BACKEND_ID_PATTERN.test(backend.backendId)) {
    fail('$.backendId', `backendId must match ${BACKEND_ID_PATTERN}`, 'INVALID_BACKEND_ID');
  }
  if (!ENGINE_FAMILY_TYPES.includes(backend.engineFamilyType)) {
    fail(
      '$.engineFamilyType',
      `engineFamilyType must be one of [${ENGINE_FAMILY_TYPES.join(', ')}]`,
      'INVALID_ENGINE_FAMILY',
    );
  }
  if (backend.contractVersion !== ENGINE_BACKEND_CONTRACT_VERSION) {
    fail(
      '$.contractVersion',
      `contractVersion must be ${ENGINE_BACKEND_CONTRACT_VERSION}`,
      'CONTRACT_VERSION_MISMATCH',
    );
  }
  if (typeof backend.displayName !== 'string' || backend.displayName.length === 0) {
    fail('$.displayName', 'displayName must be a non-empty string', 'INVALID_DISPLAY_NAME');
  }
  if (typeof backend.description !== 'string' || backend.description.length === 0) {
    fail('$.description', 'description must be a non-empty string', 'INVALID_DESCRIPTION');
  }

  if (!isPlainObject(backend.capabilities)) {
    fail('$.capabilities', 'capabilities must be a plain object', 'INVALID_CAPABILITIES');
  } else {
    for (const key of BACKEND_CAPABILITY_KEYS) {
      if (typeof backend.capabilities[key] !== 'boolean') {
        fail(`$.capabilities.${key}`, `capability "${key}" must be declared as a boolean`, 'INVALID_CAPABILITIES');
      }
    }
    for (const key of Object.keys(backend.capabilities)) {
      if (!BACKEND_CAPABILITY_KEYS.includes(key)) {
        fail(
          `$.capabilities.${key}`,
          `unknown capability "${key}"; the capability surface is frozen`,
          'UNKNOWN_CAPABILITY',
        );
      }
    }
  }

  for (const methodName of ENGINE_BACKEND_METHODS) {
    if (typeof backend[methodName] !== 'function') {
      fail(`$.${methodName}`, `backend must implement ${methodName}()`, 'MISSING_BACKEND_METHOD');
    }
  }

  // Optional contract smoke test: capability reporting must be a pure, canonical
  // JSON report that identifies itself.
  if (typeof backend.describeCapabilities === 'function') {
    try {
      const report = backend.describeCapabilities();
      canonicalStringify(report);
      assertNoMachinePath(report, 'backend capabilities');
      if (report.backendId !== backend.backendId) {
        fail('$.describeCapabilities().backendId', 'capability report must echo the backendId', 'CAPABILITY_REPORT_MISMATCH');
      }
      if (report.engineFamilyType !== backend.engineFamilyType) {
        fail(
          '$.describeCapabilities().engineFamilyType',
          'capability report must echo the engineFamilyType',
          'CAPABILITY_REPORT_MISMATCH',
        );
      }
      if (report.contractVersion !== ENGINE_BACKEND_CONTRACT_VERSION) {
        fail(
          '$.describeCapabilities().contractVersion',
          'capability report must echo the contract version',
          'CAPABILITY_REPORT_MISMATCH',
        );
      }
    } catch (error) {
      fail('$.describeCapabilities()', `capability report failed: ${error.message}`, 'CAPABILITY_REPORT_FAILED');
    }
  }

  return {
    ok: errors.length === 0,
    backendId: typeof backend.backendId === 'string' ? backend.backendId : null,
    errors,
  };
}

export function assertValidEngineBackend(backend, label = 'EngineBackend') {
  const result = validateEngineBackend(backend);
  if (!result.ok) {
    throw new PgpBackendError(
      `${label} violates the engine backend contract: ${result.errors.length} error(s); first: ${result.errors[0].path} ${result.errors[0].message}`,
      {
        code: 'PGP_BACKEND_CONTRACT_FAILED',
        details: { label, errors: result.errors.slice(0, 12) },
      },
    );
  }
  return result;
}

/**
 * Freeze a backend definition after contract validation.
 */
export function defineEngineBackend(definition) {
  assertValidEngineBackend(definition, definition?.backendId ?? 'EngineBackend');
  return Object.freeze(definition);
}

/* ------------------------------------------------------------------------- */
/* EngineBackendContract (documentation + shared helper surface)              */
/* ------------------------------------------------------------------------- */

/**
 * The neutral contract implemented by every backend. Backends are duck-typed
 * plain objects; this class only documents the shape and offers a single place
 * for the shared capability vocabulary.
 */
export class EngineBackendContract {
  static get contractVersion() {
    return ENGINE_BACKEND_CONTRACT_VERSION;
  }

  static get engineFamilyTypes() {
    return ENGINE_FAMILY_TYPES;
  }

  static get capabilityKeys() {
    return BACKEND_CAPABILITY_KEYS;
  }

  static get methodNames() {
    return ENGINE_BACKEND_METHODS;
  }

  static validate(backend) {
    return validateEngineBackend(backend);
  }
}

/**
 * Build the canonical, engine-neutral descriptor of a backend for the CLI and
 * for run reports.
 */
export function describeBackend(backend) {
  assertValidEngineBackend(backend, backend?.backendId ?? 'EngineBackend');
  const report = backend.describeCapabilities();
  return {
    backendId: backend.backendId,
    engineFamilyType: backend.engineFamilyType,
    contractVersion: backend.contractVersion,
    displayName: backend.displayName,
    description: backend.description,
    capabilities: Object.fromEntries(BACKEND_CAPABILITY_KEYS.map((key) => [key, backend.capabilities[key]])),
    protocolVersion: typeof report.protocolVersion === 'string' ? report.protocolVersion : 'unspecified',
    supportedMethodIds: uniqueSorted(ENGINE_BACKEND_METHODS),
  };
}

/* ------------------------------------------------------------------------- */
/* BackendRegistry                                                            */
/* ------------------------------------------------------------------------- */

export class BackendRegistry {
  #backends = new Map();

  register(backend) {
    assertValidEngineBackend(backend, backend?.backendId ?? 'EngineBackend');
    if (this.#backends.has(backend.backendId)) {
      throw new PgpBackendError(`backend "${backend.backendId}" is already registered`, {
        code: 'DUPLICATE_BACKEND',
        details: { backendId: backend.backendId },
      });
    }
    this.#backends.set(backend.backendId, backend);
    return backend;
  }

  has(backendId) {
    return this.#backends.has(backendId);
  }

  get(backendId) {
    const backend = this.#backends.get(backendId);
    if (!backend) {
      throw new PgpBackendError(`backend "${backendId}" is not registered`, {
        code: 'UNKNOWN_BACKEND',
        details: { backendId, registeredBackendIds: this.listIds() },
      });
    }
    return backend;
  }

  listIds() {
    return [...this.#backends.keys()].sort(compareText);
  }

  list() {
    return this.listIds().map((backendId) => this.#backends.get(backendId));
  }

  describeAll() {
    return this.list().map((backend) => describeBackend(backend));
  }

  /**
   * Resolve an explicitly requested backend, or fall back to the neutral
   * dry-run reference backend, which is always registered as an equal peer.
   */
  resolve(preferredBackendId = null) {
    if (preferredBackendId !== null) {
      return this.get(preferredBackendId);
    }
    if (this.#backends.has('dryrun-reference')) {
      return this.#backends.get('dryrun-reference');
    }
    const first = this.listIds()[0];
    if (!first) {
      throw new PgpBackendError('no engine backend is registered', { code: 'NO_BACKEND' });
    }
    return this.#backends.get(first);
  }
}