// Dynamic context and reference-material assembler.
//
// The assembler is the only place that decides what an inference call may see.
// It consumes one read-only capability snapshot (C04) and produces one
// deterministic payload:
//
//   * the operator contracts inside the host-chosen task scope, with every port
//     declaration, unit, coordinate convention and modality the snapshot
//     authorised - nothing is trimmed to fit;
//   * the bindings that back those contracts, so version and package identity
//     travel with the contract instead of being guessed later;
//   * the compatibility section, so an explicit conversion is visible as an
//     authorised operator rather than as an implied unit change;
//   * reference materials, sealed as `ReadOnlyReference` with a source, an
//     applicable version and a content digest.
//
// When the required declarations do not fit the context budget the assembler
// refuses with `ContextBudgetExceeded` and sends nothing. A shortened context
// would drop a port constraint or an effect declaration, and a model that has to
// guess those is exactly what this work order forbids.
//
// The assembler reads no operator catalogue and holds no name list: an operator
// exists here only because the snapshot contains it.

import { canonicalDigest, canonicalize, sha256Utf8 } from '../../src/core/canonical.mjs';
import { EFFECT_TYPES, PROTOCOL_V1 } from '../../src/core/constants.mjs';
import { isValidDigest, isValidId } from '../../src/core/validators.mjs';
import { SNAPSHOT_SCHEMA_VERSION } from '../../src/registry/index.mjs';
import {
  assertExactFields,
  assertKnownFields,
  assertPlainObject,
  assertPositiveUInt,
  compareText,
  deepFreeze,
  fail,
  isPlainObject,
  sortedUnique,
} from './support.mjs';

export const CONTEXT_SCHEMA = 'maho.inference-context/1';
export const REFERENCE_AUTHORITY_TYPES = Object.freeze(['ReadOnlyReference']);

export const CONTEXT_ASSEMBLY_CODES = Object.freeze({
  argument: 'inference.argument',
  snapshotUnsupported: 'SnapshotSchemaUnsupported',
  snapshotHostView: 'SnapshotHostViewForbidden',
  snapshotDigest: 'SnapshotDigestMismatch',
  snapshotRecord: 'SnapshotRecordInvalid',
  scopeInvalid: 'ContextScopeInvalid',
  scopeUnsatisfied: 'ContextScopeUnsatisfied',
  budgetInvalid: 'ContextBudgetInvalid',
  budgetExceeded: 'ContextBudgetExceeded',
  referenceMissingSource: 'ReferenceMaterialMissingSource',
  referenceSourceNotPortable: 'ReferenceMaterialSourceNotPortable',
  referenceVersionConflict: 'ReferenceMaterialVersionConflict',
  referenceAuthority: 'ReferenceMaterialAuthorityForbidden',
  referenceDigest: 'ReferenceMaterialDigestMismatch',
  referenceContent: 'ReferenceMaterialContentInvalid',
});

const COMPATIBILITY_FIELDS = Object.freeze([
  'profileId',
  'profileVersion',
  'profileDigest',
  'requirementsDigest',
  'conversions',
]);
const CONTRACT_FIELDS = Object.freeze(['operator', 'semantics', 'effectType', 'inputs', 'outputs']);
const PORT_FIELDS = Object.freeze(['type', 'optional']);
const BINDING_FIELDS = Object.freeze([
  'operator',
  'operatorSemantics',
  'effectType',
  'pluginId',
  'pluginVersion',
  'offerId',
  'manifest',
  'packageDigest',
  'environment',
  'features',
  'repeatabilityType',
  'commitType',
  'semanticsDigest',
  'tools',
]);
const CONVERSION_FIELDS = Object.freeze(['conversionId', 'operator']);
const SCOPE_FIELDS = Object.freeze(['id', 'version']);
const MATERIAL_FIELDS = Object.freeze(['source', 'applicableVersion', 'content']);
const MATERIAL_OPTIONAL_FIELDS = Object.freeze([
  'contentDigest',
  'referencedOperatorIds',
  'authorityType',
]);

// A source must be a portable logical identity (a document id, a manual
// reference, a URL), never a location on this machine: the reference index ends
// up in the evidence trail.
const MACHINE_PATH_PATTERN =
  /(?:^|[\s"'(/])(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?:Users|home)\/[^/\s]+)/;

function diagnostic(code, message, detail) {
  const record = { code, severityType: 'Error', message };
  if (detail !== undefined) record.detail = detail;
  return record;
}

function refOf(value, path) {
  assertExactFields(value, ['id', 'version', 'digest'], [], path);
  if (!isValidId(value.id)) fail('inference.id', `${path}.id must be an ASCII identifier`);
  if (typeof value.version !== 'string' || value.version.length === 0) {
    fail('inference.version', `${path}.version must be a version string`);
  }
  if (!isValidDigest(value.digest)) fail('inference.digest', `${path}.digest must be a sha256 digest`);
  return { id: value.id, version: value.version, digest: value.digest };
}

function refKey(ref) {
  return `${ref.id}@${ref.version}#${ref.digest}`;
}

function contractKey(contract) {
  return `${contract.operator.id}@${contract.operator.version}`;
}

// ---------------------------------------------------------------------------
// Snapshot guard
// ---------------------------------------------------------------------------

// Verify a capability snapshot before anyone trusts it:
//   * a known `snapshotType` and `schemaVersion` (C04 rule 5);
//   * no host-only exclusion view, which C22 may not read, forward or record
//     (C04 rule 4);
//   * a digest that recomputes from the published fields alone (C04 rule 2);
//   * closed, well-typed records for every contract, port and binding.
//
// The result is a plain object rather than an exception: a caller has to be able
// to report a refused snapshot as evidence.
export function inspectCapabilitySnapshot(snapshot) {
  if (!isPlainObject(snapshot)) {
    return rejected(
      diagnostic(CONTEXT_ASSEMBLY_CODES.snapshotRecord, 'the capability snapshot is not an object'),
    );
  }
  if (snapshot.snapshotType !== 'CapabilitySnapshot') {
    return rejected(
      diagnostic(
        CONTEXT_ASSEMBLY_CODES.snapshotRecord,
        `the snapshot names snapshotType ${JSON.stringify(snapshot.snapshotType)}; only CapabilitySnapshot is understood`,
      ),
    );
  }
  if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    return rejected(
      diagnostic(
        CONTEXT_ASSEMBLY_CODES.snapshotUnsupported,
        `the snapshot schema version ${JSON.stringify(snapshot.schemaVersion)} is not ${SNAPSHOT_SCHEMA_VERSION}`,
        { reasonType: 'SchemaVersion', expected: SNAPSHOT_SCHEMA_VERSION },
      ),
    );
  }
  if (Object.prototype.hasOwnProperty.call(snapshot, 'exclusions')) {
    return rejected(
      diagnostic(
        CONTEXT_ASSEMBLY_CODES.snapshotHostView,
        'the snapshot carries the host-only exclusion view; C22 may not read, forward or record it',
        { reasonType: 'ExclusionsPresent' },
      ),
    );
  }
  for (const section of ['types', 'contracts', 'bindings']) {
    if (!Array.isArray(snapshot[section])) {
      return rejected(
        diagnostic(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `the snapshot section "${section}" must be an array`),
      );
    }
  }
  if (!isPlainObject(snapshot.compatibility)) {
    return rejected(diagnostic(CONTEXT_ASSEMBLY_CODES.snapshotRecord, 'the snapshot compatibility section must be an object'));
  }
  if (!isValidDigest(snapshot.snapshotDigest)) {
    return rejected(diagnostic(CONTEXT_ASSEMBLY_CODES.snapshotRecord, 'the snapshot digest must be a sha256 digest'));
  }
  const recomputed = canonicalDigest({
    schemaVersion: snapshot.schemaVersion,
    compatibility: snapshot.compatibility,
    types: snapshot.types,
    contracts: snapshot.contracts,
    bindings: snapshot.bindings,
  });
  if (recomputed !== snapshot.snapshotDigest) {
    return rejected(
      diagnostic(
        CONTEXT_ASSEMBLY_CODES.snapshotDigest,
        'the snapshot digest does not recompute from its published fields; the object was edited after it was produced',
        { reasonType: 'DigestMismatch', expected: snapshot.snapshotDigest, recomputed },
      ),
    );
  }
  try {
    assertExactFields(snapshot.compatibility, COMPATIBILITY_FIELDS, [], '$snapshot.compatibility');
    for (const [index, conversion] of snapshot.compatibility.conversions.entries()) {
      assertExactFields(conversion, CONVERSION_FIELDS, [], `$snapshot.compatibility.conversions[${index}]`);
      if (!isValidId(conversion.conversionId)) {
        fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `$snapshot.compatibility.conversions[${index}].conversionId must be an identifier`);
      }
      refOf(conversion.operator, `$snapshot.compatibility.conversions[${index}].operator`);
    }
    const contractKeys = new Set();
    for (const [index, contract] of snapshot.contracts.entries()) {
      const path = `$snapshot.contracts[${index}]`;
      assertExactFields(contract, CONTRACT_FIELDS, [], path);
      refOf(contract.operator, `${path}.operator`);
      if (!isValidDigest(contract.semantics)) fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.semantics must be a digest`);
      if (!EFFECT_TYPES.includes(contract.effectType)) {
        fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.effectType must be one of ${EFFECT_TYPES.join(', ')}`);
      }
      for (const side of ['inputs', 'outputs']) {
        assertPlainObject(contract[side], `${path}.${side}`);
        for (const name of Object.keys(contract[side]).sort(compareText)) {
          if (!isValidId(name)) fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.${side} key must be an identifier`);
          const port = contract[side][name];
          assertExactFields(port, PORT_FIELDS, ['unit', 'conventions', 'modalities'], `${path}.${side}.${name}`);
          refOf(port.type, `${path}.${side}.${name}.type`);
          if (typeof port.optional !== 'boolean') {
            fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.${side}.${name}.optional must be a boolean`);
          }
        }
      }
      const key = contractKey(contract);
      if (contractKeys.has(key)) {
        fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `the snapshot repeats operator ${key}`);
      }
      contractKeys.add(key);
    }
    for (const [index, binding] of snapshot.bindings.entries()) {
      const path = `$snapshot.bindings[${index}]`;
      assertExactFields(binding, BINDING_FIELDS, [], path);
      refOf(binding.operator, `${path}.operator`);
      if (!contractKeys.has(contractKey(binding))) {
        fail(
          CONTEXT_ASSEMBLY_CODES.snapshotRecord,
          `${path} binds operator ${contractKey(binding)}, which no contract in this snapshot declares`,
        );
      }
      for (const field of ['manifest', 'packageDigest', 'environment', 'semanticsDigest']) {
        if (!isValidDigest(binding[field])) fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.${field} must be a digest`);
      }
      if (!isValidId(binding.offerId)) fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.offerId must be an identifier`);
      for (const field of ['pluginId', 'pluginVersion', 'repeatabilityType', 'commitType']) {
        if (typeof binding[field] !== 'string' || binding[field].length === 0) {
          fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.${field} must be a non-empty string`);
        }
      }
      if (!Array.isArray(binding.features)) {
        fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.features must be an array`);
      }
      if (!Array.isArray(binding.tools)) {
        fail(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `${path}.tools must be an array`);
      }
    }
    for (const [index, type] of snapshot.types.entries()) {
      const path = `$snapshot.types[${index}]`;
      assertExactFields(type, ['ref', 'storageType'], ['shapeType'], path);
      refOf(type.ref, `${path}.ref`);
    }
  } catch (error) {
    return rejected(
      diagnostic(CONTEXT_ASSEMBLY_CODES.snapshotRecord, `the snapshot records are not well formed: ${error.message}`, {
        reasonType: 'RecordShape',
      }),
    );
  }
  return { statusType: 'Ok', diagnostics: [] };
}

function rejected(...diagnostics) {
  return { statusType: 'Rejected', diagnostics };
}

// ---------------------------------------------------------------------------
// Budget and scope
// ---------------------------------------------------------------------------

function normalizeBudget(raw) {
  assertExactFields(raw, ['maxBytes'], ['maxTokens', 'bytesPerToken'], '$options.contextBudget');
  const maxBytes = assertPositiveUInt(raw.maxBytes, '$options.contextBudget.maxBytes');
  const hasTokenCap = Object.prototype.hasOwnProperty.call(raw, 'maxTokens');
  const hasRatio = Object.prototype.hasOwnProperty.call(raw, 'bytesPerToken');
  const maxTokens = hasTokenCap ? assertPositiveUInt(raw.maxTokens, '$options.contextBudget.maxTokens') : null;
  const bytesPerToken = hasRatio ? assertPositiveUInt(raw.bytesPerToken, '$options.contextBudget.bytesPerToken') : null;
  if (hasTokenCap && !hasRatio) {
    fail(
      CONTEXT_ASSEMBLY_CODES.budgetInvalid,
      '$options.contextBudget.maxTokens needs an explicit bytesPerToken; this module never assumes a tokenizer ratio',
    );
  }
  return { maxBytes, maxTokens, bytesPerToken };
}

function normalizeScope(raw, snapshot) {
  if (raw === undefined) {
    return {
      statusType: 'Ok',
      contracts: [...snapshot.contracts].sort((left, right) => compareText(contractKey(left), contractKey(right))),
      diagnostics: [],
    };
  }
  if (!Array.isArray(raw)) fail('inference.argument', '$options.taskScope must be an array of operator refs');
  if (raw.length === 0) {
    return rejected(
      diagnostic(CONTEXT_ASSEMBLY_CODES.scopeInvalid, '$options.taskScope is empty; an empty scope sends nothing', {
        reasonType: 'EmptyScope',
      }),
    );
  }
  const byKey = new Map(snapshot.contracts.map((contract) => [contractKey(contract), contract]));
  const selected = new Map();
  for (const [index, entry] of raw.entries()) {
    const path = `$options.taskScope[${index}]`;
    if (!isPlainObject(entry)) fail('inference.argument', `${path} must be an operator reference object`);
    assertExactFields(entry, SCOPE_FIELDS, ['digest'], path);
    if (!isValidId(entry.id)) fail('inference.argument', `${path}.id must be an ASCII identifier`);
    if (typeof entry.version !== 'string' || entry.version.length === 0) {
      fail('inference.argument', `${path}.version must be a version string`);
    }
    if (entry.digest !== undefined && !isValidDigest(entry.digest)) {
      fail('inference.argument', `${path}.digest must be a sha256 digest when present`);
    }
    const key = `${entry.id}@${entry.version}`;
    const contract = byKey.get(key);
    if (contract === undefined) {
      const knownVersions = snapshot.contracts
        .filter((candidate) => candidate.operator.id === entry.id)
        .map((candidate) => candidate.operator.version)
        .sort(compareText);
      return rejected(
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.scopeUnsatisfied,
          `the task scope names ${key}, which this authorised snapshot does not contain`,
          {
            reasonType: knownVersions.length === 0 ? 'OperatorNotAuthorized' : 'VersionNotAuthorized',
            operatorId: entry.id,
            version: entry.version,
            authorizedVersions: knownVersions,
          },
        ),
      );
    }
    if (entry.digest !== undefined && entry.digest !== contract.operator.digest) {
      return rejected(
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.scopeUnsatisfied,
          `the task scope names ${key} with a different digest than the authorised contract`,
          {
            reasonType: 'DigestMismatch',
            operatorId: entry.id,
            version: entry.version,
            authorizedDigest: contract.operator.digest,
            requestedDigest: entry.digest,
          },
        ),
      );
    }
    if (selected.has(key)) {
      return rejected(
        diagnostic(CONTEXT_ASSEMBLY_CODES.scopeInvalid, `the task scope repeats ${key}`, {
          reasonType: 'DuplicateOperator',
          operatorId: entry.id,
          version: entry.version,
        }),
      );
    }
    selected.set(key, contract);
  }
  return {
    statusType: 'Ok',
    contracts: [...selected.values()].sort((left, right) => compareText(contractKey(left), contractKey(right))),
    diagnostics: [],
  };
}

// ---------------------------------------------------------------------------
// Reference materials
// ---------------------------------------------------------------------------

function normalizeReferenceMaterials(raw, context) {
  if (raw === undefined) return { statusType: 'Ok', materials: [], index: [] };
  if (!Array.isArray(raw)) fail('inference.argument', '$options.referenceMaterials must be an array');
  const applicable = new Set([context.protocolVersion, ...context.contractKeys]);
  const materials = [];
  const index = [];
  const bySource = new Map();
  for (const [position, entry] of raw.entries()) {
    const path = `$options.referenceMaterials[${position}]`;
    if (!isPlainObject(entry)) fail('inference.argument', `${path} must be an object`);
    // Source, version and content are checked one at a time so a missing source
    // gets its own refusal instead of a generic missing-field error.
    assertExactFields(entry, [], [...MATERIAL_FIELDS, ...MATERIAL_OPTIONAL_FIELDS], path);

    const source = entry.source;
    if (typeof source !== 'string' || source.trim().length === 0) {
      return rejected(
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.referenceMissingSource,
          `${path} carries no source, so the material cannot be cited as evidence`,
          { reasonType: 'MissingSource', materialIndex: position },
        ),
      );
    }
    if (MACHINE_PATH_PATTERN.test(source)) {
      return rejected(
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.referenceSourceNotPortable,
          `${path}.source looks like a location on this machine; a reference source must be a portable identity`,
          { reasonType: 'NotPortableSource', materialIndex: position },
        ),
      );
    }
    if (typeof entry.applicableVersion !== 'string' || entry.applicableVersion.length === 0) {
      return rejected(
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.referenceVersionConflict,
          `${path} carries no applicableVersion, so there is no way to tell which contract it describes`,
          { reasonType: 'MissingApplicableVersion', materialIndex: position, source },
        ),
      );
    }
    if (!applicable.has(entry.applicableVersion)) {
      return rejected(
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.referenceVersionConflict,
          `${path}.applicableVersion "${entry.applicableVersion}" matches neither the protocol version nor any operator sent in this context`,
          {
            reasonType: 'VersionNotSent',
            materialIndex: position,
            source,
            applicableVersions: [...applicable].sort(compareText),
          },
        ),
      );
    }
    if (typeof entry.content !== 'string' || entry.content.length === 0) {
      return rejected(
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.referenceContent,
          `${path}.content is empty, so the material carries nothing to cite`,
          { reasonType: 'EmptyContent', materialIndex: position, source },
        ),
      );
    }
    let authorityType = 'ReadOnlyReference';
    if (entry.authorityType !== undefined) {
      if (!REFERENCE_AUTHORITY_TYPES.includes(entry.authorityType)) {
        return rejected(
          diagnostic(
            CONTEXT_ASSEMBLY_CODES.referenceAuthority,
            `${path}.authorityType must be ReadOnlyReference; reference material can never carry authority`,
            { reasonType: 'AuthorityForbidden', materialIndex: position, source },
          ),
        );
      }
      authorityType = entry.authorityType;
    }
    const computedDigest = sha256Utf8(entry.content);
    let contentDigest = computedDigest;
    if (entry.contentDigest !== undefined) {
      if (!isValidDigest(entry.contentDigest)) {
        return rejected(
          diagnostic(
            CONTEXT_ASSEMBLY_CODES.referenceDigest,
            `${path}.contentDigest must be a sha256 digest`,
            { reasonType: 'DigestInvalid', materialIndex: position, source },
          ),
        );
      }
      if (entry.contentDigest !== computedDigest) {
        return rejected(
          diagnostic(
            CONTEXT_ASSEMBLY_CODES.referenceDigest,
            `${path}.contentDigest does not match its content`,
            {
              reasonType: 'DigestMismatch',
              materialIndex: position,
              source,
              declared: entry.contentDigest,
              computed: computedDigest,
            },
          ),
        );
      }
      contentDigest = entry.contentDigest;
    }
    if (entry.referencedOperatorIds !== undefined) {
      if (!Array.isArray(entry.referencedOperatorIds)) {
        fail('inference.argument', `${path}.referencedOperatorIds must be an array of operator ids`);
      }
      for (const [refIndex, operatorId] of entry.referencedOperatorIds.entries()) {
        if (!isValidId(operatorId)) {
          fail('inference.argument', `${path}.referencedOperatorIds[${refIndex}] must be an ASCII identifier`);
        }
      }
    }
    const digests = bySource.get(source) ?? new Set();
    digests.add(contentDigest);
    bySource.set(source, digests);
    materials.push({ source, applicableVersion: entry.applicableVersion, contentDigest, content: entry.content, authorityType });
    const hostRecord = { source, applicableVersion: entry.applicableVersion, contentDigest, authorityType };
    if (entry.referencedOperatorIds !== undefined) {
      hostRecord.referencedOperatorIds = sortedUnique(entry.referencedOperatorIds);
    } else {
      hostRecord.referencedOperatorIds = [];
    }
    index.push(hostRecord);
  }
  for (const [source, digests] of bySource) {
    if (digests.size > 1) {
      return rejected(
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.referenceVersionConflict,
          `source "${source}" appears with ${digests.size} different contents; a reference set can never disagree with itself`,
          { reasonType: 'SourceConflict', source, contentDigests: [...digests].sort(compareText) },
        ),
      );
    }
  }
  const order = (left, right) =>
    compareText(left.source, right.source) ||
    compareText(left.applicableVersion, right.applicableVersion) ||
    compareText(left.contentDigest, right.contentDigest);
  materials.sort(order);
  index.sort(order);
  return { statusType: 'Ok', materials, index };
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

function bytesOf(value) {
  return new TextEncoder().encode(value).length;
}

function portsOf(contract, side) {
  const result = {};
  for (const name of Object.keys(contract[side]).sort(compareText)) {
    const port = contract[side][name];
    const record = { type: { ...port.type }, optional: port.optional };
    if (port.unit !== undefined) record.unit = port.unit;
    if (port.conventions !== undefined) record.conventions = { ...port.conventions };
    if (port.modalities !== undefined) record.modalities = [...port.modalities];
    result[name] = record;
  }
  return result;
}

// Only the types the selected contracts actually reach are published. A type
// record carries storage identity, which a value binding has to agree with; the
// type's own shape stays host side.
function selectedTypes(snapshot, contracts) {
  const wanted = new Set();
  for (const contract of contracts) {
    for (const side of ['inputs', 'outputs']) {
      for (const port of Object.values(contract[side])) {
        wanted.add(`${port.type.id}@${port.type.version}#${port.type.digest}`);
      }
    }
  }
  return snapshot.types
    .filter((type) => wanted.has(`${type.ref.id}@${type.ref.version}#${type.ref.digest}`))
    .map((type) => {
      const record = { ref: { ...type.ref }, storageType: type.storageType };
      if (type.shapeType !== undefined) record.shapeType = type.shapeType;
      return record;
    })
    .sort((left, right) =>
      compareText(`${left.ref.id}@${left.ref.version}`, `${right.ref.id}@${right.ref.version}`) ||
      compareText(left.ref.digest, right.ref.digest),
    );
}

export function assembleContext(snapshot, options = {}) {
  assertKnownFields(options, ['taskScope', 'contextBudget', 'referenceMaterials', 'protocolVersion'], '$options');
  const inspection = inspectCapabilitySnapshot(snapshot);
  if (inspection.statusType !== 'Ok') {
    return deepFreeze({
      assemblyStatusType: 'Rejected',
      diagnostics: inspection.diagnostics,
      sentContracts: [],
      sentContext: null,
      sentContextDigest: null,
    });
  }

  const protocolVersion = options.protocolVersion === undefined ? PROTOCOL_V1 : options.protocolVersion;
  if (typeof protocolVersion !== 'string' || protocolVersion.length === 0) {
    fail('inference.argument', '$options.protocolVersion must be a non-empty string');
  }
  if (options.contextBudget === undefined) {
    fail(CONTEXT_ASSEMBLY_CODES.budgetInvalid, '$options.contextBudget is required; a context is never assembled without a budget');
  }
  const budget = normalizeBudget(options.contextBudget);
  const scope = normalizeScope(options.taskScope, snapshot);
  if (scope.statusType !== 'Ok') {
    return deepFreeze({
      assemblyStatusType: 'Rejected',
      diagnostics: scope.diagnostics,
      sentContracts: [],
      sentContext: null,
      sentContextDigest: null,
    });
  }

  const selected = scope.contracts;
  const contractKeys = selected.map(contractKey);
  const references = normalizeReferenceMaterials(options.referenceMaterials, { protocolVersion, contractKeys });
  if (references.statusType !== 'Ok') {
    return deepFreeze({
      assemblyStatusType: 'Rejected',
      diagnostics: references.diagnostics,
      sentContracts: [],
      sentContext: null,
      sentContextDigest: null,
    });
  }

  const bindingIndex = new Map();
  for (const binding of snapshot.bindings) {
    const key = contractKey(binding);
    const list = bindingIndex.get(key) ?? [];
    list.push(binding);
    bindingIndex.set(key, list);
  }

  const operators = selected.map((contract) => {
    const key = contractKey(contract);
    const bindings = (bindingIndex.get(key) ?? [])
      .map((binding) => {
        const record = {
          offerId: binding.offerId,
          pluginId: binding.pluginId,
          pluginVersion: binding.pluginVersion,
          manifest: binding.manifest,
          packageDigest: binding.packageDigest,
          environment: binding.environment,
          features: [...binding.features],
          repeatabilityType: binding.repeatabilityType,
          commitType: binding.commitType,
          semanticsDigest: binding.semanticsDigest,
          tools: binding.tools.map((tool) => ({ ...tool })),
        };
        return record;
      })
      .sort((left, right) =>
        compareText(left.offerId, right.offerId) ||
        compareText(left.manifest, right.manifest) ||
        compareText(left.environment, right.environment) ||
        compareText(left.packageDigest, right.packageDigest),
      );
    return {
      operator: { ...contract.operator },
      semantics: contract.semantics,
      effectType: contract.effectType,
      inputs: portsOf(contract, 'inputs'),
      outputs: portsOf(contract, 'outputs'),
      bindings,
    };
  });

  const sentContext = {
    contextSchema: CONTEXT_SCHEMA,
    protocolVersion,
    snapshotSchemaVersion: snapshot.schemaVersion,
    snapshotDigest: snapshot.snapshotDigest,
    compatibility: {
      profileId: snapshot.compatibility.profileId,
      profileVersion: snapshot.compatibility.profileVersion,
      profileDigest: snapshot.compatibility.profileDigest,
      requirementsDigest: snapshot.compatibility.requirementsDigest,
      conversions: snapshot.compatibility.conversions.map((conversion) => ({
        conversionId: conversion.conversionId,
        operator: { ...conversion.operator },
      })),
    },
    types: selectedTypes(snapshot, selected),
    operators,
    referenceMaterials: references.materials.map((material) => ({
      source: material.source,
      applicableVersion: material.applicableVersion,
      contentDigest: material.contentDigest,
      content: material.content,
      authorityType: material.authorityType,
    })),
  };

  const canonicalText = canonicalize(sentContext);
  const contextBytes = bytesOf(canonicalText);
  const contextTokens =
    budget.bytesPerToken === null ? null : Math.ceil(contextBytes / budget.bytesPerToken);
  const overBytes = contextBytes > budget.maxBytes;
  const overTokens = budget.maxTokens !== null && contextTokens !== null && contextTokens > budget.maxTokens;
  if (overBytes || overTokens) {
    // Nothing is sent. The host has to narrow the task scope and ask again; a
    // shortened context would silently drop a constraint.
    const perOperator = operators.map((entry) => ({
      operator: entry.operator,
      contractBytes: bytesOf(canonicalize(entry)),
    }));
    return deepFreeze({
      assemblyStatusType: 'Rejected',
      diagnostics: [
        diagnostic(
          CONTEXT_ASSEMBLY_CODES.budgetExceeded,
          overBytes
            ? `the required declarations need ${contextBytes} bytes but the budget is ${budget.maxBytes}; narrow the task scope instead of trimming port constraints`
            : `the required declarations need ${contextTokens} tokens but the budget is ${budget.maxTokens}; narrow the task scope instead of trimming port constraints`,
          {
            reasonType: overBytes ? 'ByteBudget' : 'TokenBudget',
            requiredBytes: contextBytes,
            maxBytes: budget.maxBytes,
            requiredTokens: contextTokens,
            maxTokens: budget.maxTokens,
            bytesPerToken: budget.bytesPerToken,
            operatorBytes: perOperator,
          },
        ),
      ],
      sentContracts: [],
      sentContext: null,
      sentContextDigest: null,
      contextBytes,
      contextTokens,
      contextBudget: budget,
    });
  }

  const sentContextDigest = canonicalDigest(sentContext);
  return deepFreeze({
    assemblyStatusType: 'Assembled',
    contextSchema: CONTEXT_SCHEMA,
    protocolVersion,
    snapshotSchemaVersion: snapshot.schemaVersion,
    snapshotDigest: snapshot.snapshotDigest,
    compatibility: sentContext.compatibility,
    sentContracts: operators,
    sentContext,
    sentContextDigest,
    contextBytes,
    contextTokens,
    contextBudget: budget,
    referenceMaterials: references.index,
    diagnostics: [],
  });
}

// Convert an assembly receipt back into the digest input. Used by the validator
// to prove that the context it was handed is the one that was assembled.
export function sentContextDigestOf(sentContext) {
  return canonicalDigest(sentContext);
}
