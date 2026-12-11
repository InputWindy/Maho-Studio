/**
 * Maho Studio - frozen plugin protocol.
 *
 * WHY THIS LAYER EXISTS
 *   An ingest adapter's shape depends on the tool it reads: an engine export, a DCC scene, a scan
 *   pipeline. Every one of those is a SPECIALISED implementation, while the contract they must
 *   satisfy is PROPERTY OF THE CORE and must never grow a branch per tool. This module therefore
 *   owns exactly the part that is project- and vendor-agnostic:
 *
 *     - the manifest schema a plugin must declare;
 *     - the hook surface a plugin may implement;
 *     - the registry that routes a request to the one plugin that claims it;
 *     - the enforcement that a plugin's OUTPUT satisfies the frozen pipeline contract.
 *
 *   The core knows no ingest source by name. It does not contain the string of any engine format.
 *   A caller asks for a source type; if no plugin claims it, that is a normal, well-described
 *   failure rather than a silently missing feature.
 *
 * WHY THE OUTPUT IS VALIDATED HERE AND NOT IN THE PLUGIN
 *   A plugin is third-party-shaped code. Trusting it to validate itself would make the frozen
 *   `asset_source_package` contract advisory. The registry runs the same schema validator the
 *   pipeline runs, so a plugin that drifts from the contract fails at the seam instead of
 *   corrupting a downstream stage.
 *
 * WHY A PLUGIN CANNOT EXTEND THE PIPELINE'S IR
 *   Plugins produce, they do not redefine. Their declared outputs are checked against the frozen
 *   schema set; a plugin may not introduce a new schema type, a new category, or a new stage. That
 *   keeps "add an ingest adapter" from becoming "fork the pipeline".
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';

import { PgpError, assertNoMachinePath, containsMachinePath, contentHash, isPlainObject } from './canonical.mjs';
import {
  ASSET_SOURCE_PACKAGE_SCHEMA,
  BLOCKOUT_GUIDELINE_SCHEMA,
  validateAssetSourcePackage,
} from './ir_schemas.mjs';

/** The plugin protocol version. Bumped only by a breaking manifest or hook change. */
export const PGP_PLUGIN_CONTRACT_VERSION = 1;

/** Manifest schema identifier. */
export const PLUGIN_MANIFEST_SCHEMA = 'maho.pgp.plugin_manifest/v1';

/** Schema version stamped into every manifest. */
export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1;

/**
 * The closed set of plugin families. A family names the PRIMARY seam a plugin attaches to; it does
 * not cap which known hooks the plugin may also implement. The authoritative capability surface is
 * the manifest's `capabilities` lists (`ingestSourceTypes` / `publishTargetTypes`), which say what a
 * plugin actually consumes and produces.
 *
 *   IngestSourceAdapter - turns an external export into a frozen `asset_source_package`
 *   LibraryPublisher    - writes assets into a library it owns the shape of
 *   OperatorBackend     - supplies execution bodies for existing frozen operators
 *   EngineBackend       - projects a compiled world onto a concrete game engine
 */
export const PLUGIN_FAMILY_TYPES = Object.freeze([
  'IngestSourceAdapter',
  'LibraryPublisher',
  'LibraryViewer',
  'PreProductionDesk',
  'OperatorBackend',
  'EngineBackend',
]);

/** The closed set of hooks a plugin may implement. */
export const PLUGIN_HOOK_NAMES = Object.freeze([
  'resolveIngestSource',
  'publishAssets',
  'serveLibraryView',
  'runPreProductionDesk',
]);

/** The hooks a family must implement. A plugin may implement more known hooks than required. */
export const REQUIRED_HOOKS_BY_FAMILY_TYPE = Object.freeze({
  IngestSourceAdapter: Object.freeze(['resolveIngestSource']),
  LibraryPublisher: Object.freeze(['publishAssets']),
  LibraryViewer: Object.freeze(['serveLibraryView']),
  PreProductionDesk: Object.freeze(['runPreProductionDesk']),
  OperatorBackend: Object.freeze([]),
  EngineBackend: Object.freeze([]),
});

/**
 * An ingest source type is an identifier the plugin invents for its own source. The core keeps the
 * vocabulary open on purpose; what it does enforce is PascalCase so a source type can never be
 * confused with a file path or a free-text label.
 */
export const INGEST_SOURCE_TYPE_PATTERN = /^[A-Z][A-Za-z0-9]{1,63}$/;

/** Escaping above the plugin root is always a defect, never a feature. */
const RELATIVE_MODULE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

/** Raised when a manifest, a plugin, or a registry operation breaks the protocol. */
export class PgpPluginError extends PgpError {
  /**
   * @param {string} message
   * @param {{ code?: string, violations?: object[], details?: object }} [options]
   */
  constructor(message, options = {}) {
    super(message, { code: options.code ?? 'PLUGIN_PROTOCOL_VIOLATION', details: options.details ?? {} });
    this.name = 'PgpPluginError';
    this.violations = Array.isArray(options.violations) ? options.violations : [];
  }
}

/** Raised when a caller asks for an ingest source no plugin claims. */
export class PgpIngestSourceUnavailableError extends PgpPluginError {
  /**
   * @param {string} ingestSourceType
   * @param {string[]} registeredSourceTypes
   */
  constructor(ingestSourceType, registeredSourceTypes) {
    super(
      `no plugin claims ingest source type "${ingestSourceType}"; registered types: ${
        registeredSourceTypes.length > 0 ? registeredSourceTypes.join(', ') : '<none>'
      }`,
      { code: 'INGEST_SOURCE_TYPE_UNAVAILABLE', details: { ingestSourceType, registeredSourceTypes } },
    );
    this.name = 'PgpIngestSourceUnavailableError';
    this.ingestSourceType = ingestSourceType;
    this.registeredSourceTypes = registeredSourceTypes;
  }
}

/* ------------------------------------------------------------------------- */
/* Manifest validation                                                        */
/* ------------------------------------------------------------------------- */

const MANIFEST_KEYS = Object.freeze([
  'schemaType',
  'schemaVersion',
  'pluginContractVersion',
  'pluginId',
  'displayName',
  'pluginFamilyType',
  'entryModule',
  'capabilities',
]);

/**
 * The frozen document schemas a plugin is allowed to declare as its own output.
 *
 * This is a CLOSED set on purpose: `emittedSchemaTypes` is a promise the pipeline will validate, so a
 * plugin that names a schema nothing here can check would be claiming an output no consumer can trust.
 * Every member is a schema this build actually ships a validator for.
 *
 *   - `asset_source_package` : an ingest adapter's output (the library's input).
 *   - `intent_contract`      : the pre-production desk's distilled intent.
 *   - `blockout_guideline`   : the pre-production desk's hand-off into Stage 1.
 */
const PLUGIN_EMITTABLE_SCHEMA_TYPES = Object.freeze([
  ASSET_SOURCE_PACKAGE_SCHEMA,
  'maho.pgp.intent_contract/v1',
  BLOCKOUT_GUIDELINE_SCHEMA,
]);

const CAPABILITY_KEYS = Object.freeze([
  'ingestSourceTypes',
  'publishTargetTypes',
  'viewTargetTypes',
  'emittedSchemaTypes',
  'requiresHostApplication',
  'hostApplicationNote',
  'isolationNote',
]);

function requireString(violations, source, key, { minLength = 1, maxLength = 200 } = {}) {
  const value = source[key];
  if (typeof value !== 'string' || value.length < minLength || value.length > maxLength) {
    violations.push({ path: key, message: `must be a string of ${minLength}..${maxLength} characters` });
    return null;
  }
  return value;
}

/**
 * Validate one plugin manifest.
 *
 * @param {unknown} manifest
 * @returns {{ valid: boolean, violations: object[] }}
 */
export function validatePluginManifest(manifest) {
  const violations = [];
  if (!isPlainObject(manifest)) {
    return { valid: false, violations: [{ path: '$', message: 'manifest must be a plain object' }] };
  }
  for (const key of Object.keys(manifest)) {
    if (!MANIFEST_KEYS.includes(key)) {
      violations.push({ path: key, message: 'unknown manifest key' });
    }
  }
  for (const key of MANIFEST_KEYS) {
    if (!Object.hasOwn(manifest, key)) {
      violations.push({ path: key, message: 'missing required key' });
    }
  }
  if (manifest.schemaType !== PLUGIN_MANIFEST_SCHEMA) {
    violations.push({ path: 'schemaType', message: `must be "${PLUGIN_MANIFEST_SCHEMA}"` });
  }
  if (manifest.schemaVersion !== PLUGIN_MANIFEST_SCHEMA_VERSION) {
    violations.push({ path: 'schemaVersion', message: `must be ${PLUGIN_MANIFEST_SCHEMA_VERSION}` });
  }
  if (manifest.pluginContractVersion !== PGP_PLUGIN_CONTRACT_VERSION) {
    violations.push({
      path: 'pluginContractVersion',
      message: `must be ${PGP_PLUGIN_CONTRACT_VERSION} (this build speaks no other version)`,
    });
  }
  const pluginId = requireString(violations, manifest, 'pluginId', { maxLength: 64 });
  if (pluginId !== null && !/^[a-z][a-z0-9-]*$/.test(pluginId)) {
    violations.push({ path: 'pluginId', message: 'must be lower kebab case, e.g. "my-adapter"' });
  }
  requireString(violations, manifest, 'displayName', { maxLength: 160 });
  if (!PLUGIN_FAMILY_TYPES.includes(manifest.pluginFamilyType)) {
    violations.push({
      path: 'pluginFamilyType',
      message: `must be one of ${PLUGIN_FAMILY_TYPES.join('|')}`,
    });
  }
  const entryModule = requireString(violations, manifest, 'entryModule', { maxLength: 200 });
  if (entryModule !== null) {
    if (!RELATIVE_MODULE_PATTERN.test(entryModule) || entryModule.includes('..') || path.isAbsolute(entryModule)) {
      violations.push({ path: 'entryModule', message: 'must be a relative module path inside the plugin directory' });
    } else if (!entryModule.endsWith('.mjs')) {
      violations.push({ path: 'entryModule', message: 'must end with .mjs' });
    }
  }

  const capabilities = manifest.capabilities;
  if (!isPlainObject(capabilities)) {
    violations.push({ path: 'capabilities', message: 'must be a plain object' });
    return { valid: violations.length === 0, violations };
  }
  for (const key of Object.keys(capabilities)) {
    if (!CAPABILITY_KEYS.includes(key)) {
      violations.push({ path: `capabilities.${key}`, message: 'unknown capability key' });
    }
  }
  for (const key of CAPABILITY_KEYS) {
    if (!Object.hasOwn(capabilities, key)) {
      violations.push({ path: `capabilities.${key}`, message: 'missing required key' });
    }
  }

  const sourceTypes = capabilities.ingestSourceTypes;
  if (!Array.isArray(sourceTypes)) {
    violations.push({ path: 'capabilities.ingestSourceTypes', message: 'must be an array of strings' });
  } else {
    if (new Set(sourceTypes).size !== sourceTypes.length) {
      violations.push({ path: 'capabilities.ingestSourceTypes', message: 'must not repeat a source type' });
    }
    for (const sourceType of sourceTypes) {
      if (typeof sourceType !== 'string' || !INGEST_SOURCE_TYPE_PATTERN.test(sourceType)) {
        violations.push({
          path: 'capabilities.ingestSourceTypes',
          message: `"${String(sourceType)}" must be PascalCase (e.g. "MyExportSource")`,
        });
      }
    }
  }

  const emitted = capabilities.emittedSchemaTypes;
  if (!Array.isArray(emitted)) {
    violations.push({ path: 'capabilities.emittedSchemaTypes', message: 'must be an array of schema types' });
  } else {
    for (const schemaType of emitted) {
      if (!PLUGIN_EMITTABLE_SCHEMA_TYPES.includes(schemaType)) {
        violations.push({
          path: 'capabilities.emittedSchemaTypes',
          message: `"${String(schemaType)}" is not a frozen pipeline schema this build accepts (${PLUGIN_EMITTABLE_SCHEMA_TYPES.join(', ')})`,
        });
      }
    }
  }

  // A plugin that consumes an ingest source must declare the schema it emits; a pure publisher
  // emits nothing into the pipeline and therefore declares an empty list.
  const publishes = capabilities.publishTargetTypes;
  const isIngestAdapter = manifest.pluginFamilyType === 'IngestSourceAdapter';
  if (!Array.isArray(publishes)) {
    violations.push({ path: 'capabilities.publishTargetTypes', message: 'must be an array of target types' });
  } else {
    if (new Set(publishes).size !== publishes.length) {
      violations.push({ path: 'capabilities.publishTargetTypes', message: 'must not repeat a target type' });
    }
    for (const targetType of publishes) {
      if (typeof targetType !== 'string' || !INGEST_SOURCE_TYPE_PATTERN.test(targetType)) {
        violations.push({
          path: 'capabilities.publishTargetTypes',
          message: `"${String(targetType)}" must be PascalCase (e.g. "MyLibraryTarget")`,
        });
      }
    }
  }
  // A viewer claims the library formats it can present. The claim is exclusive for the same reason a
  // publisher's is: two servers answering the same target would be one of them answering wrongly.
  const views = capabilities.viewTargetTypes;
  if (!Array.isArray(views)) {
    violations.push({ path: 'capabilities.viewTargetTypes', message: 'must be an array of target types' });
  } else {
    if (new Set(views).size !== views.length) {
      violations.push({ path: 'capabilities.viewTargetTypes', message: 'must not repeat a target type' });
    }
    for (const targetType of views) {
      if (typeof targetType !== 'string' || !INGEST_SOURCE_TYPE_PATTERN.test(targetType)) {
        violations.push({
          path: 'capabilities.viewTargetTypes',
          message: `"${String(targetType)}" must be PascalCase (e.g. "MyLibraryTarget")`,
        });
      }
    }
  }
  if (isIngestAdapter && emitted.length === 0) {
    violations.push({
      path: 'capabilities.emittedSchemaTypes',
      message: 'an ingest adapter must declare the schema it emits',
    });
  }

  if (typeof capabilities.requiresHostApplication !== 'boolean') {
    violations.push({ path: 'capabilities.requiresHostApplication', message: 'must be a boolean' });
  }
  if (typeof capabilities.hostApplicationNote !== 'string') {
    violations.push({ path: 'capabilities.hostApplicationNote', message: 'must be a string' });
  }
  if (typeof capabilities.isolationNote !== 'string' || capabilities.isolationNote.length < 10) {
    violations.push({
      path: 'capabilities.isolationNote',
      message: 'must state in one sentence what this plugin is NOT allowed to do',
    });
  }
  for (const key of ['hostApplicationNote', 'isolationNote']) {
    const text = capabilities[key];
    if (typeof text === 'string' && containsMachinePath(text)) {
      violations.push({ path: `capabilities.${key}`, message: 'must not contain a machine-specific path' });
    }
  }

  return { valid: violations.length === 0, violations };
}

/* ------------------------------------------------------------------------- */
/* Plugin definition                                                          */
/* ------------------------------------------------------------------------- */

/**
 * Define and freeze one plugin. This is the only constructor a plugin author calls.
 *
 * @param {{ manifest: object, hooks: Record<string, Function> }} definition
 * @returns {{ manifest: object, hooks: object }}
 */
export function definePgpPlugin(definition) {
  if (!isPlainObject(definition)) {
    throw new PgpPluginError('definePgpPlugin requires a definition object');
  }
  const { manifest, hooks } = definition;
  const check = validatePluginManifest(manifest);
  if (!check.valid) {
    throw new PgpPluginError(
      `plugin manifest "${String(manifest?.pluginId ?? '<unknown>')}" is invalid: ${check.violations
        .map((violation) => `${violation.path}: ${violation.message}`)
        .join('; ')}`,
      { code: 'INVALID_PLUGIN_MANIFEST', violations: check.violations },
    );
  }
  if (!isPlainObject(hooks)) {
    throw new PgpPluginError('definePgpPlugin requires a hooks object', { code: 'INVALID_PLUGIN_HOOKS' });
  }
  for (const hookName of Object.keys(hooks)) {
    if (!PLUGIN_HOOK_NAMES.includes(hookName)) {
      throw new PgpPluginError(
        `plugin "${manifest.pluginId}" implements unknown hook "${hookName}"; allowed: ${PLUGIN_HOOK_NAMES.join(', ')}`,
        { code: 'UNKNOWN_PLUGIN_HOOK', details: { hookName } },
      );
    }
    if (typeof hooks[hookName] !== 'function') {
      throw new PgpPluginError(`plugin "${manifest.pluginId}" hook "${hookName}" must be a function`, {
        code: 'INVALID_PLUGIN_HOOK',
        details: { hookName },
      });
    }
  }
  const required = REQUIRED_HOOKS_BY_FAMILY_TYPE[manifest.pluginFamilyType] ?? [];
  for (const hookName of required) {
    if (typeof hooks[hookName] !== 'function') {
      throw new PgpPluginError(
        `plugin "${manifest.pluginId}" is a ${manifest.pluginFamilyType} and must implement "${hookName}"`,
        { code: 'MISSING_PLUGIN_HOOK', details: { hookName } },
      );
    }
  }
  // A declared capability without its hook would let a caller route a request to a plugin that
  // cannot serve it, which is exactly the failure mode the manifest exists to prevent.
  const claimedHookPairs = [
    ['ingestSourceTypes', 'resolveIngestSource'],
    ['publishTargetTypes', 'publishAssets'],
    ['viewTargetTypes', 'serveLibraryView'],
  ];
  for (const [capabilityKey, hookName] of claimedHookPairs) {
    const claimed = manifest.capabilities?.[capabilityKey];
    if (Array.isArray(claimed) && claimed.length > 0 && typeof hooks[hookName] !== 'function') {
      throw new PgpPluginError(
        `plugin "${manifest.pluginId}" claims ${capabilityKey} but implements no "${hookName}"`,
        { code: 'CLAIMED_CAPABILITY_WITHOUT_HOOK', details: { capabilityKey, hookName } },
      );
    }
  }
  assertNoMachinePath(manifest, `plugin manifest ${manifest.pluginId}`);
  return Object.freeze({ manifest: structuredClone(manifest), hooks: Object.freeze({ ...hooks }) });
}

/* ------------------------------------------------------------------------- */
/* Registry                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Routes pipeline requests to plugins and enforces the frozen output contract.
 *
 * The registry is frozen once the pipeline starts, so no plugin can appear mid-run and change the
 * meaning of a request that has already been resolved.
 */
export class PluginRegistry {
  constructor() {
    /** @type {Map<string, object>} */
    this.#plugins = new Map();
    /** @type {Map<string, string>} */
    this.#sourceTypeToPluginId = new Map();
    /** @type {Map<string, string>} */
    this.#targetTypeToPluginId = new Map();
    /** @type {Map<string, string>} */
    this.#viewTargetTypeToPluginId = new Map();
    this.#frozen = false;
  }

  #plugins;

  #sourceTypeToPluginId;

  #targetTypeToPluginId;

  #viewTargetTypeToPluginId;

  #deskPluginId = null;

  #frozen;

  /**
   * @param {{ manifest: object, hooks: object }} plugin a value returned by `definePgpPlugin`
   * @returns {PluginRegistry}
   */
  register(plugin) {
    if (this.#frozen) {
      throw new PgpPluginError('the plugin registry is frozen; register every plugin before running', {
        code: 'PLUGIN_REGISTRY_FROZEN',
      });
    }
    if (!isPlainObject(plugin) || !isPlainObject(plugin.manifest) || !isPlainObject(plugin.hooks)) {
      throw new PgpPluginError('register requires a plugin produced by definePgpPlugin', {
        code: 'INVALID_PLUGIN',
      });
    }
    const { pluginId } = plugin.manifest;
    if (this.#plugins.has(pluginId)) {
      throw new PgpPluginError(`plugin "${pluginId}" is already registered`, {
        code: 'DUPLICATE_PLUGIN_ID',
        details: { pluginId },
      });
    }
    for (const sourceType of plugin.manifest.capabilities.ingestSourceTypes) {
      const owner = this.#sourceTypeToPluginId.get(sourceType);
      if (owner !== undefined) {
        throw new PgpPluginError(
          `ingest source type "${sourceType}" is already claimed by plugin "${owner}"`,
          { code: 'DUPLICATE_INGEST_SOURCE_TYPE', details: { sourceType, owner, claimant: pluginId } },
        );
      }
    }
    // Two plugins writing into the same class of library would race on the same files. The claim is
    // therefore exclusive, exactly like an ingest source.
    for (const targetType of plugin.manifest.capabilities.publishTargetTypes) {
      const owner = this.#targetTypeToPluginId.get(targetType);
      if (owner !== undefined) {
        throw new PgpPluginError(
          `publish target type "${targetType}" is already claimed by plugin "${owner}"`,
          { code: 'DUPLICATE_PUBLISH_TARGET_TYPE', details: { targetType, owner, claimant: pluginId } },
        );
      }
    }
    for (const targetType of plugin.manifest.capabilities.viewTargetTypes) {
      const owner = this.#viewTargetTypeToPluginId.get(targetType);
      if (owner !== undefined) {
        throw new PgpPluginError(
          `view target type "${targetType}" is already claimed by plugin "${owner}"`,
          { code: 'DUPLICATE_VIEW_TARGET_TYPE', details: { targetType, owner, claimant: pluginId } },
        );
      }
    }
    // A pre-production desk is the ONE place a project's intent is authored, so two of them would be
    // two answers to the same question. The claim is exclusive by family rather than by a capability
    // list: the family itself says what it is, and there is no target type to disagree about.
    if (plugin.manifest.pluginFamilyType === 'PreProductionDesk' && this.#deskPluginId !== null) {
      throw new PgpPluginError(
        `plugin "${this.#deskPluginId}" already provides the pre-production desk`,
        { code: 'DUPLICATE_PREPRODUCTION_DESK', details: { owner: this.#deskPluginId, claimant: pluginId } },
      );
    }
    this.#plugins.set(pluginId, plugin);
    if (plugin.manifest.pluginFamilyType === 'PreProductionDesk') {
      this.#deskPluginId = pluginId;
    }
    for (const sourceType of plugin.manifest.capabilities.ingestSourceTypes) {
      this.#sourceTypeToPluginId.set(sourceType, pluginId);
    }
    for (const targetType of plugin.manifest.capabilities.publishTargetTypes) {
      this.#targetTypeToPluginId.set(targetType, pluginId);
    }
    for (const targetType of plugin.manifest.capabilities.viewTargetTypes) {
      this.#viewTargetTypeToPluginId.set(targetType, pluginId);
    }
    return this;
  }

  /** @returns {PluginRegistry} */
  freeze() {
    this.#frozen = true;
    return this;
  }

  /** @returns {boolean} */
  get isFrozen() {
    return this.#frozen;
  }

  /** @param {string} pluginId @returns {object | null} */
  get(pluginId) {
    return this.#plugins.get(pluginId) ?? null;
  }

  /** @returns {object[]} */
  list() {
    return [...this.#plugins.values()]
      .slice()
      .sort((left, right) => (left.manifest.pluginId < right.manifest.pluginId ? -1 : 1));
  }

  /** @returns {string[]} */
  listIngestSourceTypes() {
    return [...this.#sourceTypeToPluginId.keys()].sort();
  }

  /** @param {string} ingestSourceType @returns {boolean} */
  hasIngestSource(ingestSourceType) {
    return this.#sourceTypeToPluginId.has(ingestSourceType);
  }

  /** @returns {string[]} */
  listPublishTargetTypes() {
    return [...this.#targetTypeToPluginId.keys()].sort();
  }

  /** @param {string} publishTargetType @returns {boolean} */
  hasPublishTarget(publishTargetType) {
    return this.#targetTypeToPluginId.has(publishTargetType);
  }

  /** @returns {string[]} */
  listViewTargetTypes() {
    return [...this.#viewTargetTypeToPluginId.keys()].sort();
  }

  /** @param {string} viewTargetType @returns {boolean} */
  hasViewer(viewTargetType) {
    return this.#viewTargetTypeToPluginId.has(viewTargetType);
  }

  /**
   * Start the viewer that presents `viewTargetType`.
   *
   * A viewer is the one hook that does not transform data - it serves it - so the registry passes the
   * request through and hands back whatever the plugin returned, including the handle a caller needs
   * to stop it. The registry never starts a server on its own.
   *
   * @param {{ viewTargetType: string, rootDirectory: string, port?: number, host?: string }} request
   * @returns {Promise<object>}
   */
  async serveLibraryView(request) {
    const viewTargetType = request?.viewTargetType;
    const owner = this.#viewTargetTypeToPluginId.get(viewTargetType);
    if (owner === undefined) {
      throw new PgpPluginError(
        `no plugin claims view target type "${String(viewTargetType)}"; known: ${this.listViewTargetTypes().join(', ') || '<none>'}`,
        { code: 'UNCLAIMED_VIEW_TARGET', details: { viewTargetType: viewTargetType ?? null } },
      );
    }
    const plugin = this.#plugins.get(owner);
    return plugin.hooks.serveLibraryView({ ...request, pluginId: owner });
  }

  /** @returns {string | null} the plugin that owns pre-production, or `null` when none is installed. */
  get preProductionDeskPluginId() {
    return this.#deskPluginId;
  }

  /** @param {string} pluginId @returns {boolean} */
  isPreProductionDesk(pluginId) {
    return this.#deskPluginId === pluginId;
  }

  /**
   * Advance the pre-production desk by one action.
   *
   * The desk is the one hook whose subject is a HUMAN decision rather than an external format, so the
   * registry neither validates the document nor interprets the action: it routes to the single plugin
   * that claimed the family and hands the result back untouched. A build with no desk installed is a
   * supported build, and says so instead of failing on a missing route.
   *
   * @param {object} request `{ desk, action }`
   * @returns {Promise<object>}
   */
  async runPreProductionDesk(request) {
    if (this.#deskPluginId === null) {
      throw new PgpPluginError(
        'no plugin provides a pre-production desk; install one to author intent from a discussion',
        { code: 'NO_PREPRODUCTION_DESK', details: {} },
      );
    }
    const plugin = this.#plugins.get(this.#deskPluginId);
    return plugin.hooks.runPreProductionDesk({ ...request, pluginId: this.#deskPluginId });
  }

  /**
   * Report what the loaded plugin set can do. Used by the CLI and by run reports; it never claims a
   * capability no plugin declared.
   *
   * @returns {object}
   */
  describeCapabilities() {
    return {
      pluginContractVersion: PGP_PLUGIN_CONTRACT_VERSION,
      pluginCount: this.#plugins.size,
      plugins: this.list().map((plugin) => ({
        pluginId: plugin.manifest.pluginId,
        displayName: plugin.manifest.displayName,
        pluginFamilyType: plugin.manifest.pluginFamilyType,
        ingestSourceTypes: [...plugin.manifest.capabilities.ingestSourceTypes].sort(),
        publishTargetTypes: [...plugin.manifest.capabilities.publishTargetTypes].sort(),
        viewTargetTypes: [...plugin.manifest.capabilities.viewTargetTypes].sort(),
        emittedSchemaTypes: [...plugin.manifest.capabilities.emittedSchemaTypes].sort(),
        requiresHostApplication: plugin.manifest.capabilities.requiresHostApplication,
        hostApplicationNote: plugin.manifest.capabilities.hostApplicationNote,
        hooks: Object.keys(plugin.hooks).sort(),
      })),
      ingestSourceTypes: this.listIngestSourceTypes(),
      publishTargetTypes: this.listPublishTargetTypes(),
      viewTargetTypes: this.listViewTargetTypes(),
    };
  }

  /**
   * Resolve an ingest request into a frozen `asset_source_package`.
   *
   * The returned package has already passed the same schema validator the pipeline uses, so a
   * caller may hand it to `Op.0` without a second trust decision.
   *
   * @param {{ ingestSourceType: string }} request
   * @returns {Promise<{ assetSourcePackage: object, packageHash: string, pluginId: string, diagnostics: object }>}
   */
  async resolveIngestSource(request) {
    if (!isPlainObject(request)) {
      throw new PgpPluginError('resolveIngestSource requires a request object', {
        code: 'INVALID_INGEST_REQUEST',
      });
    }
    const { ingestSourceType } = request;
    if (typeof ingestSourceType !== 'string' || !INGEST_SOURCE_TYPE_PATTERN.test(ingestSourceType)) {
      throw new PgpPluginError(
        `ingestSourceType must be PascalCase, received "${String(ingestSourceType)}"`,
        { code: 'INVALID_INGEST_SOURCE_TYPE' },
      );
    }
    const pluginId = this.#sourceTypeToPluginId.get(ingestSourceType);
    if (pluginId === undefined) {
      throw new PgpIngestSourceUnavailableError(ingestSourceType, this.listIngestSourceTypes());
    }
    const plugin = this.#plugins.get(pluginId);
    const hook = plugin.hooks.resolveIngestSource;
    if (typeof hook !== 'function') {
      throw new PgpPluginError(`plugin "${pluginId}" claims "${ingestSourceType}" but implements no hook`, {
        code: 'MISSING_PLUGIN_HOOK',
        details: { pluginId, ingestSourceType },
      });
    }

    let produced;
    try {
      produced = await hook({ ...request, ingestSourceType });
    } catch (error) {
      if (error instanceof PgpError) {
        throw error;
      }
      throw new PgpPluginError(
        `plugin "${pluginId}" failed to resolve "${ingestSourceType}": ${error?.message ?? String(error)}`,
        { code: 'INGEST_RESOLUTION_FAILED', details: { pluginId, ingestSourceType } },
      );
    }
    if (!isPlainObject(produced) || !isPlainObject(produced.assetSourcePackage)) {
      throw new PgpPluginError(
        `plugin "${pluginId}" returned no assetSourcePackage for "${ingestSourceType}"`,
        { code: 'INVALID_PLUGIN_OUTPUT', details: { pluginId, ingestSourceType } },
      );
    }

    const declared = plugin.manifest.capabilities.emittedSchemaTypes;
    const { assetSourcePackage } = produced;
    if (!declared.includes(assetSourcePackage.schemaType)) {
      throw new PgpPluginError(
        `plugin "${pluginId}" emitted "${String(assetSourcePackage.schemaType)}", which it did not declare`,
        { code: 'UNDECLARED_PLUGIN_OUTPUT', details: { pluginId, declared, emitted: assetSourcePackage.schemaType } },
      );
    }
    const check = validateAssetSourcePackage(assetSourcePackage);
    if (!check.ok) {
      throw new PgpPluginError(
        `plugin "${pluginId}" produced an asset source package that violates ${assetSourcePackage.schemaType}`,
        { code: 'INVALID_PLUGIN_OUTPUT_SCHEMA', details: { pluginId, errors: check.errors.slice(0, 12) } },
      );
    }

    // A package's paths are relative, so the publisher needs to know the directory they resolve
    // against. The plugin that produced the package is the only party that knows it - an adapter that
    // converts a bundle resolves paths against the tree it just wrote, not against its input.
    const payloadRootDirectory = produced.payloadRootDirectory ?? null;
    if (payloadRootDirectory !== null && typeof payloadRootDirectory !== 'string') {
      throw new PgpPluginError(
        `plugin "${pluginId}" reported a payloadRootDirectory that is not a string`,
        { code: 'INVALID_PLUGIN_OUTPUT', details: { pluginId } },
      );
    }

    return {
      assetSourcePackage,
      packageHash: contentHash(assetSourcePackage),
      pluginId,
      payloadRootDirectory,
      diagnostics: isPlainObject(produced.diagnostics) ? produced.diagnostics : {},
    };
  }

  /**
   * Route a publish request to the plugin that owns that target shape.
   *
   * The core deliberately cannot inspect WHAT a publisher wrote: it knows only that the plugin
   * claimed the target type and that the plugin reports what it did. Verifying a written library is
   * the publisher's own obligation (it re-reads what it wrote through its reader), because only the
   * plugin knows the format well enough to prove the round trip.
   *
   * @param {{ publishTargetType: string }} request
   * @returns {Promise<{ publishTargetType: string, pluginId: string, report: object }>}
   */
  async publishAssets(request) {
    if (!isPlainObject(request)) {
      throw new PgpPluginError('publishAssets requires a request object', { code: 'INVALID_PUBLISH_REQUEST' });
    }
    const { publishTargetType } = request;
    if (typeof publishTargetType !== 'string' || !INGEST_SOURCE_TYPE_PATTERN.test(publishTargetType)) {
      throw new PgpPluginError(
        `publishTargetType must be PascalCase, received "${String(publishTargetType)}"`,
        { code: 'INVALID_PUBLISH_TARGET_TYPE' },
      );
    }
    const pluginId = this.#targetTypeToPluginId.get(publishTargetType);
    if (pluginId === undefined) {
      throw new PgpPluginError(
        `no plugin claims publish target type "${publishTargetType}"; registered targets: ${
          this.listPublishTargetTypes().join(', ') || '<none>'
        }`,
        { code: 'PUBLISH_TARGET_TYPE_UNAVAILABLE', details: { publishTargetType } },
      );
    }
    const plugin = this.#plugins.get(pluginId);
    const hook = plugin.hooks.publishAssets;
    if (typeof hook !== 'function') {
      throw new PgpPluginError(`plugin "${pluginId}" claims "${publishTargetType}" but implements no hook`, {
        code: 'MISSING_PLUGIN_HOOK',
        details: { pluginId, publishTargetType },
      });
    }

    let produced;
    try {
      produced = await hook({ ...request, publishTargetType });
    } catch (error) {
      if (error instanceof PgpError) {
        throw error;
      }
      throw new PgpPluginError(
        `plugin "${pluginId}" failed to publish into "${publishTargetType}": ${error?.message ?? String(error)}`,
        { code: 'PUBLISH_FAILED', details: { pluginId, publishTargetType } },
      );
    }
    if (!isPlainObject(produced) || !isPlainObject(produced.report)) {
      throw new PgpPluginError(
        `plugin "${pluginId}" returned no publish report for "${publishTargetType}"`,
        { code: 'INVALID_PLUGIN_OUTPUT', details: { pluginId, publishTargetType } },
      );
    }
    return { publishTargetType, pluginId, report: produced.report };
  }
}

/* ------------------------------------------------------------------------- */
/* Directory loading                                                          */
/* ------------------------------------------------------------------------- */

/**
 * Load every plugin under `<rootDirectory>/*\/plugin.json`.
 *
 * A plugin directory that fails to load is a hard error: quietly skipping it would make the
 * pipeline behave differently depending on which plugin happened to be importable, and an ingest
 * request would then fail with a confusing "no plugin claims this type".
 *
 * @param {{
 *   rootDirectory: string,
 *   registry?: PluginRegistry,
 *   logger?: { warn?: (message: string) => void },
 * }} input
 * @returns {Promise<PluginRegistry>}
 */
export async function loadPluginsFromDirectory(input) {
  const { rootDirectory } = input;
  if (typeof rootDirectory !== 'string' || rootDirectory.length === 0) {
    throw new PgpPluginError('loadPluginsFromDirectory requires a rootDirectory', {
      code: 'INVALID_PLUGIN_ROOT',
    });
  }
  const registry = input.registry ?? new PluginRegistry();
  const root = path.resolve(rootDirectory);
  if (!existsSync(root)) {
    return registry;
  }
  if (!statSync(root).isDirectory()) {
    throw new PgpPluginError('the plugin root must be a directory', { code: 'INVALID_PLUGIN_ROOT' });
  }
  const entries = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  for (const directoryName of entries) {
    const pluginDirectory = path.join(root, directoryName);
    const manifestPath = path.join(pluginDirectory, 'plugin.json');
    if (!existsSync(manifestPath)) {
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      throw new PgpPluginError(`plugin "${directoryName}" has an unreadable plugin.json: ${error.message}`, {
        code: 'INVALID_PLUGIN_MANIFEST',
      });
    }
    const check = validatePluginManifest(manifest);
    if (!check.valid) {
      throw new PgpPluginError(
        `plugin "${directoryName}" has an invalid manifest: ${check.violations
          .map((violation) => `${violation.path}: ${violation.message}`)
          .join('; ')}`,
        { code: 'INVALID_PLUGIN_MANIFEST', violations: check.violations },
      );
    }
    const modulePath = path.join(pluginDirectory, ...manifest.entryModule.split('/'));
    if (!existsSync(modulePath)) {
      throw new PgpPluginError(
        `plugin "${manifest.pluginId}" declares entryModule "${manifest.entryModule}", which does not exist`,
        { code: 'PLUGIN_ENTRY_MISSING' },
      );
    }
    const moduleNamespace = await import(new URL(`file://${modulePath.replace(/\\/g, '/')}`).href);
    const factory = moduleNamespace.default;
    if (typeof factory !== 'function') {
      throw new PgpPluginError(
        `plugin "${manifest.pluginId}" must default-export a factory returning definePgpPlugin(...)`,
        { code: 'INVALID_PLUGIN_ENTRY' },
      );
    }
    const plugin = await factory({ manifest });
    registry.register(plugin);
  }
  registry.freeze();
  return registry;
}

/** Build a registry from already-defined plugins (used by tests and embedders). */
export function createPluginRegistry(plugins = []) {
  const registry = new PluginRegistry();
  for (const plugin of plugins) {
    registry.register(plugin);
  }
  registry.freeze();
  return registry;
}