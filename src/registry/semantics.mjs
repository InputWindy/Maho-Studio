// Semantic and compatibility checks for capability discovery.
//
// The frozen protocol carries semantics as an opaque digest and provider
// qualification as an offer feature set. It therefore cannot, by itself, tell a
// record of metres from a record of centimetres, or an implementation that
// consumes images from one that does not. The host is the only party allowed to
// resolve those digests into authorised metadata, so the registry accepts that
// metadata here and compares it with deterministic rules. The registry owns no
// vocabulary of its own: no unit name, convention name, modality name, tool
// name, model name or vendor name is hard-coded, and nothing infers an implicit
// conversion from a port name or an operator name.
//
// Shapes are deliberately not part of the decision: two ports may share the
// same outward Shape and still disagree about units, conventions or modality,
// and that disagreement is reported instead of being smoothed over.

import { canonicalDigest } from '../core/canonical.mjs';
import { EFFECT_TYPES } from '../core/constants.mjs';
import { BLOCKING_VERDICT_TYPES, CODES } from './codes.mjs';
import {
  RegistryError,
  assertArray,
  assertClosedObject,
  assertDigestValue,
  assertIdValue,
  assertObject,
  assertProvider,
  assertRef,
  assertVersionValue,
  cloneData,
  deepFreeze,
  dictionary,
  exclusionOf,
  fail,
  normalizeStringSet,
  operatorKey,
  providerKey,
  refsEqual,
} from './model.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

const EFFECT_RANK = Object.freeze({ Compute: 0, Observe: 1, Publish: 2 });
const BOUND_TYPES = Object.freeze(['Maximum', 'Minimum']);

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

// Registry-local metadata has no wire form. Set-like fields are normalised to
// ASCII ascending order so that reordering the host's input arrays can never
// change a decision or a snapshot digest.
export function normalizeSemantics(raw) {
  assertClosedObject(raw, ['profile', 'task'], ['declarations'], '$options.semantics');
  const profile = normalizeProfile(raw.profile, '$options.semantics.profile');
  const task = normalizeTask(raw.task, '$options.semantics.task');
  const declarations = normalizeDeclarations(
    hasOwn.call(raw, 'declarations') ? raw.declarations : [],
    '$options.semantics.declarations',
  );

  const payload = deepFreeze(cloneData({ profile, task, declarations }));
  const byProviderKey = new Map();
  for (const declaration of payload.declarations) {
    const key = providerKey(declaration.provider);
    if (byProviderKey.has(key)) {
      fail(
        CODES.declarationDuplicate,
        `two semantic declarations describe the same provider binding ${key}; one binding has one authorised meaning`,
      );
    }
    byProviderKey.set(key, declaration);
  }
  return { payload, byProviderKey };
}

function normalizeProfile(value, path) {
  assertClosedObject(value, ['profileId', 'version', 'operators'], ['conversions'], path);
  assertIdValue(value.profileId, `${path}.profileId`);
  assertVersionValue(value.version, `${path}.version`);
  assertObject(value.operators, `${path}.operators`);

  const operators = dictionary();
  for (const [key, entry] of Object.entries(value.operators)) {
    assertOperatorKey(key, `${path}.operators key`);
    operators[key] = normalizeOperatorSemantics(entry, `${path}.operators.${key}`);
  }

  const conversions = [];
  const seenIds = new Set();
  const seenPairs = new Set();
  for (const [position, conversion] of (hasOwn.call(value, 'conversions') ? value.conversions : []).entries()) {
    const conversionPath = `${path}.conversions[${position}]`;
    assertClosedObject(conversion, ['conversionId', 'from', 'to', 'operator'], [], conversionPath);
    assertIdValue(conversion.conversionId, `${conversionPath}.conversionId`);
    if (seenIds.has(conversion.conversionId)) {
      fail(CODES.conversionDuplicate, `${conversionPath} repeats conversionId "${conversion.conversionId}"`);
    }
    seenIds.add(conversion.conversionId);
    const from = normalizeSignature(conversion.from, `${conversionPath}.from`);
    const to = normalizeSignature(conversion.to, `${conversionPath}.to`);
    const pairKey = `${canonicalDigest(from)}|${canonicalDigest(to)}`;
    if (seenPairs.has(pairKey)) {
      fail(CODES.conversionDuplicate, `${conversionPath} repeats an existing conversion from/to pair`);
    }
    seenPairs.add(pairKey);
    assertRef(conversion.operator, `${conversionPath}.operator`);
    conversions.push({
      conversionId: conversion.conversionId,
      from,
      to,
      operator: {
        id: conversion.operator.id,
        version: conversion.operator.version,
        digest: conversion.operator.digest,
      },
    });
  }
  conversions.sort((left, right) => (left.conversionId < right.conversionId ? -1 : 1));

  return { profileId: value.profileId, version: value.version, operators, conversions };
}

function assertOperatorKey(key, path) {
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(key);
  if (!match) fail(CODES.semanticsProfile, `${path} must be "operatorId@version"`);
  assertIdValue(match[1], `${path} operator id`);
  assertVersionValue(match[2], `${path} operator version`);
}

function normalizeOperatorSemantics(value, path) {
  assertClosedObject(value, ['semantics', 'ports'], [], path);
  assertDigestValue(value.semantics, `${path}.semantics`);
  assertObject(value.ports, `${path}.ports`);
  const ports = dictionary();
  for (const [portName, portSemantics] of Object.entries(value.ports)) {
    assertIdValue(portName, `${path}.ports key`);
    ports[portName] = normalizePortSemantics(portSemantics, `${path}.ports.${portName}`);
  }
  return { semantics: value.semantics, ports };
}

function normalizePortSemantics(value, path) {
  assertClosedObject(value, ['type'], ['unit', 'conventions', 'modalities'], path);
  assertRef(value.type, `${path}.type`);
  const result = {
    type: {
      id: value.type.id,
      version: value.type.version,
      digest: value.type.digest,
    },
  };
  if (hasOwn.call(value, 'unit')) result.unit = assertIdValue(value.unit, `${path}.unit`);
  if (hasOwn.call(value, 'conventions')) {
    result.conventions = normalizeConventions(value.conventions, `${path}.conventions`);
  }
  if (hasOwn.call(value, 'modalities')) {
    result.modalities = normalizeStringSet(value.modalities, `${path}.modalities`);
  }
  return result;
}

function normalizeSignature(value, path) {
  assertClosedObject(value, [], ['unit', 'conventions', 'modalities'], path);
  const signature = {};
  if (hasOwn.call(value, 'unit')) signature.unit = assertIdValue(value.unit, `${path}.unit`);
  if (hasOwn.call(value, 'conventions')) {
    signature.conventions = normalizeConventions(value.conventions, `${path}.conventions`);
  }
  if (hasOwn.call(value, 'modalities')) {
    signature.modalities = normalizeStringSet(value.modalities, `${path}.modalities`);
  }
  return signature;
}

function normalizeConventions(value, path) {
  assertObject(value, path);
  const conventions = dictionary();
  for (const name of Object.keys(value).sort()) {
    assertIdValue(name, `${path} key`);
    conventions[name] = assertIdValue(value[name], `${path}.${name}`);
  }
  return conventions;
}

function normalizeTask(value, path) {
  assertClosedObject(
    value,
    [],
    ['maxEffectType', 'inputs', 'assumptions', 'tools', 'parameters'],
    path,
  );
  const task = {};
  if (hasOwn.call(value, 'maxEffectType')) {
    if (!EFFECT_TYPES.includes(value.maxEffectType)) {
      fail(CODES.semanticsContext, `${path}.maxEffectType must be one of ${EFFECT_TYPES.join(', ')}`);
    }
    task.maxEffectType = value.maxEffectType;
  }
  if (hasOwn.call(value, 'inputs')) {
    assertObject(value.inputs, `${path}.inputs`);
    task.inputs = dictionary();
    for (const portName of Object.keys(value.inputs).sort()) {
      assertIdValue(portName, `${path}.inputs key`);
      task.inputs[portName] = normalizeSignature(value.inputs[portName], `${path}.inputs.${portName}`);
    }
  }
  if (hasOwn.call(value, 'assumptions')) {
    task.assumptions = normalizeStringSet(value.assumptions, `${path}.assumptions`);
  }
  if (hasOwn.call(value, 'tools')) {
    assertObject(value.tools, `${path}.tools`);
    task.tools = dictionary();
    for (const toolId of Object.keys(value.tools).sort()) {
      assertIdValue(toolId, `${path}.tools key`);
      const tool = value.tools[toolId];
      const toolPath = `${path}.tools.${toolId}`;
      assertClosedObject(tool, ['version'], ['digest'], toolPath);
      assertVersionValue(tool.version, `${toolPath}.version`);
      task.tools[toolId] = { version: tool.version };
      if (hasOwn.call(tool, 'digest')) {
        assertDigestValue(tool.digest, `${toolPath}.digest`);
        task.tools[toolId].digest = tool.digest;
      }
    }
  }
  if (hasOwn.call(value, 'parameters')) {
    assertObject(value.parameters, `${path}.parameters`);
    task.parameters = dictionary();
    for (const parameterId of Object.keys(value.parameters).sort()) {
      assertIdValue(parameterId, `${path}.parameters key`);
      const parameter = value.parameters[parameterId];
      const parameterPath = `${path}.parameters.${parameterId}`;
      assertClosedObject(parameter, ['boundType', 'value'], [], parameterPath);
      if (!BOUND_TYPES.includes(parameter.boundType)) {
        fail(CODES.semanticsContext, `${parameterPath}.boundType must be one of ${BOUND_TYPES.join(', ')}`);
      }
      if (typeof parameter.value !== 'number' || !Number.isFinite(parameter.value)) {
        fail(CODES.semanticsContext, `${parameterPath}.value must be a finite number`);
      }
      task.parameters[parameterId] = { boundType: parameter.boundType, value: parameter.value };
    }
  }
  return task;
}

function normalizeDeclarations(value, path) {
  assertArray(value, path);
  const declarations = [];
  for (const [position, declaration] of value.entries()) {
    const declarationPath = `${path}[${position}]`;
    assertClosedObject(
      declaration,
      ['provider', 'contract', 'ports'],
      ['assumptions', 'tools', 'parameters'],
      declarationPath,
    );
    assertProvider(declaration.provider, `${declarationPath}.provider`);
    assertRef(declaration.contract, `${declarationPath}.contract`);
    assertObject(declaration.ports, `${declarationPath}.ports`);
    const ports = dictionary();
    for (const portName of Object.keys(declaration.ports).sort()) {
      assertIdValue(portName, `${declarationPath}.ports key`);
      ports[portName] = normalizeSignature(
        declaration.ports[portName],
        `${declarationPath}.ports.${portName}`,
      );
    }
    const normalized = {
      provider: {
        manifest: declaration.provider.manifest,
        packageDigest: declaration.provider.packageDigest,
        offerId: declaration.provider.offerId,
        environment: declaration.provider.environment,
      },
      contract: {
        id: declaration.contract.id,
        version: declaration.contract.version,
        digest: declaration.contract.digest,
      },
      ports,
      assumptions: hasOwn.call(declaration, 'assumptions')
        ? normalizeStringSet(declaration.assumptions, `${declarationPath}.assumptions`)
        : [],
      tools: dictionary(),
      parameters: dictionary(),
    };
    if (hasOwn.call(declaration, 'tools')) {
      assertObject(declaration.tools, `${declarationPath}.tools`);
      for (const toolId of Object.keys(declaration.tools).sort()) {
        assertIdValue(toolId, `${declarationPath}.tools key`);
        const tool = declaration.tools[toolId];
        const toolPath = `${declarationPath}.tools.${toolId}`;
        assertClosedObject(tool, ['version'], ['digest'], toolPath);
        assertVersionValue(tool.version, `${toolPath}.version`);
        normalized.tools[toolId] = { version: tool.version };
        if (hasOwn.call(tool, 'digest')) {
          assertDigestValue(tool.digest, `${toolPath}.digest`);
          normalized.tools[toolId].digest = tool.digest;
        }
      }
    }
    if (hasOwn.call(declaration, 'parameters')) {
      assertObject(declaration.parameters, `${declarationPath}.parameters`);
      for (const parameterId of Object.keys(declaration.parameters).sort()) {
        assertIdValue(parameterId, `${declarationPath}.parameters key`);
        const value = declaration.parameters[parameterId];
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          fail(
            CODES.semanticsContext,
            `${declarationPath}.parameters.${parameterId} must be a finite number`,
          );
        }
        normalized.parameters[parameterId] = value;
      }
    }
    declarations.push(normalized);
  }
  return declarations;
}

// ---------------------------------------------------------------------------
// Contract-level gates
// ---------------------------------------------------------------------------

export function profileDigestOf(semantics) {
  return semantics ? canonicalDigest(semantics.payload.profile) : null;
}

export function taskDigestOf(semantics) {
  return semantics ? canonicalDigest(semantics.payload.task) : null;
}

export function declarationDigestOf(declaration) {
  return declaration ? canonicalDigest(declaration) : null;
}

// Evaluate the authorised metadata against one operator definition. The result
// is a list of gates in a fixed order; any gate whose verdict is one of
// NotApplicable / Missing / Unknown stops the resolution before candidates.
export function evaluateContractSemantics(operatorDef, semantics, operatorIndex) {
  const gates = [];
  const conversions = [];
  const finish = (entry, blocked) => ({ entry, gates, blocked, conversions });
  if (!semantics) return finish(null, false);

  const key = operatorKey(operatorDef);
  const entry = hasOwn.call(semantics.payload.profile.operators, key)
    ? semantics.payload.profile.operators[key]
    : null;
  if (!entry) {
    gates.push(
      gate(CODES.profileIncomplete, 'Unknown', `the authorised semantic profile has no entry for ${key}`),
    );
    return finish(entry, true);
  }
  if (entry.semantics !== operatorDef.semantics) {
    gates.push(
      gate(
        CODES.profileStale,
        'Unknown',
        `the semantic profile describes ${key} with a different semantics digest; the profile must be re-authorised for the registered definition`,
      ),
    );
    return finish(entry, true);
  }

  let coherent = true;
  for (const portName of Object.keys(entry.ports).sort()) {
    const portSemantics = entry.ports[portName];
    const port = operatorDef.inputs[portName] ?? operatorDef.outputs[portName];
    if (!port) {
      gates.push(
        gate(
          CODES.portMismatch,
          'Unknown',
          `the semantic profile names port "${portName}", which ${key} does not declare`,
          { port: portName, requirementId: portName },
        ),
      );
      coherent = false;
      continue;
    }
    if (!refsEqual(portSemantics.type, port.type)) {
      gates.push(
        gate(
          CODES.portMismatch,
          'Unknown',
          `the semantic profile for port "${portName}" was authored against a different type than ${key} declares`,
          { port: portName, requirementId: portName },
        ),
      );
      coherent = false;
    }
  }
  if (!coherent) return finish(entry, true);

  const task = semantics.payload.task;
  const ceiling = task.maxEffectType;
  if (ceiling && EFFECT_RANK[operatorDef.effectType] > EFFECT_RANK[ceiling]) {
    gates.push(
      gate(
        CODES.effectExceeded,
        'NotApplicable',
        `${key} has effect ${operatorDef.effectType}, which exceeds the authorised ceiling ${ceiling}`,
      ),
    );
  }

  for (const portName of Object.keys(task.inputs ?? {}).sort()) {
    if (!operatorDef.inputs[portName]) {
      gates.push(
        gate(
          CODES.portMismatch,
          'Unknown',
          `the task declares input semantics for port "${portName}", which ${key} does not declare as an input`,
          { port: portName, requirementId: portName },
        ),
      );
      continue;
    }
    const portSemantics = entry.ports[portName];
    if (!portSemantics) {
      gates.push(
        gate(
          CODES.profileIncomplete,
          'Unknown',
          `the task declares input semantics for port "${portName}", which the authorised profile does not describe`,
          { port: portName, requirementId: portName },
        ),
      );
      continue;
    }
    const supplied = signatureOf(task.inputs[portName]);
    const required = signatureOf(portSemantics);
    const differences = [];
    if (required.unit !== undefined) {
      if (supplied.unit === undefined) {
        gates.push(
          gate(
            CODES.inputUnitUndeclared,
            'Missing',
            `the task does not declare the unit of input port "${portName}", but the contract port means "${required.unit}"`,
            { port: portName, requirementId: portName },
          ),
        );
      } else if (supplied.unit !== required.unit) {
        differences.push({
          code: CODES.inputUnit,
          message: `input port "${portName}" is supplied in "${supplied.unit}" but the contract port means "${required.unit}"`,
        });
      }
    }
    for (const name of Object.keys(required.conventions ?? {}).sort()) {
      const value = required.conventions[name];
      const suppliedValue = supplied.conventions?.[name];
      if (suppliedValue === undefined) {
        gates.push(
          gate(
            CODES.inputConventionUndeclared,
            'Missing',
            `the task does not declare convention "${name}" for input port "${portName}", but the contract port requires "${value}"`,
            { port: portName, requirementId: portName },
          ),
        );
      } else if (suppliedValue !== value) {
        differences.push({
          code: CODES.inputConvention,
          message: `input port "${portName}" declares convention "${name}" as "${suppliedValue}" but the contract port requires "${value}"`,
        });
      }
    }
    if (required.modalities?.length && supplied.modalities?.length) {
      const accepted = new Set(required.modalities);
      const rejected = supplied.modalities.filter((item) => !accepted.has(item));
      if (rejected.length > 0) {
        differences.push({
          code: CODES.inputModality,
          message: `input port "${portName}" is supplied with modality ${rejected.map((item) => `"${item}"`).join(', ')} but the contract port accepts ${required.modalities.map((item) => `"${item}"`).join(', ')}`,
        });
      }
    }

    if (differences.length === 0) continue;
    const conversion = findConversion(semantics, supplied, required, operatorIndex);
    if (conversion) {
      conversions.push({ conversionId: conversion.conversionId, operator: conversion.operator });
      gates.push(
        gate(
          CODES.conversionRequired,
          'Satisfied',
          `port "${portName}" needs explicit conversion "${conversion.conversionId}" through ${operatorKey(conversion.operator)}`,
          { port: portName, requirementId: conversion.conversionId, severityType: 'Info' },
        ),
      );
      continue;
    }
    for (const difference of differences) {
      gates.push(
        gate(
          difference.code,
          'NotApplicable',
          `${difference.message}; no registered conversion operator performs this change`,
          { port: portName, requirementId: portName },
        ),
      );
    }
  }

  const blocked = gates.some((item) => BLOCKING_VERDICT_TYPES.includes(item.verdictType));
  return finish(entry, blocked);
}

function signatureOf(value) {
  const signature = {};
  if (value.unit !== undefined) signature.unit = value.unit;
  if (value.conventions !== undefined) signature.conventions = value.conventions;
  if (value.modalities !== undefined) signature.modalities = value.modalities;
  return signature;
}

function findConversion(semantics, from, to, operatorIndex) {
  const fromDigest = canonicalDigest(from);
  const toDigest = canonicalDigest(to);
  const matches = semantics.payload.profile.conversions.filter(
    (conversion) =>
      canonicalDigest(signatureOf(conversion.from)) === fromDigest &&
      canonicalDigest(signatureOf(conversion.to)) === toDigest,
  );
  for (const conversion of matches) {
    const known = operatorIndex.get(operatorKey(conversion.operator));
    if (!known) continue;
    if (known.digest !== conversion.operator.digest) continue;
    return conversion;
  }
  return null;
}

function gate(code, verdictType, message, options = {}) {
  const record = {
    stageType: 'Semantics',
    code,
    verdictType,
    severityType: options.severityType ?? 'Error',
    message,
  };
  if (options.port !== undefined) record.port = options.port;
  if (options.requirementId !== undefined) record.requirementId = options.requirementId;
  return record;
}

// ---------------------------------------------------------------------------
// Provider-level compatibility
// ---------------------------------------------------------------------------

export function declarationFor(semantics, provider) {
  if (!semantics) return null;
  return semantics.byProviderKey.get(providerKey(provider)) ?? null;
}

// Check the authorised declaration of one candidate against the profile entry
// and the task constraints. Every failure is a locatable exclusion; the caller
// reports all of them for the candidate.
export function checkProviderSemantics(params) {
  const { operatorDef, entry, semantics, provider, offer } = params;
  if (!semantics) return [];
  const exclusions = [];
  const declaration = declarationFor(semantics, provider);
  if (!declaration) {
    exclusions.push(
      refusal(
        CODES.declarationMissing,
        'Missing',
        `provider "${provider.offerId}" has no authorised semantic declaration; compatibility cannot be established`,
        provider,
      ),
    );
    return exclusions;
  }
  if (!refsEqual(declaration.contract, offer.operator)) {
    exclusions.push(
      refusal(
        CODES.declarationStale,
        'Unknown',
        `the semantic declaration of provider "${provider.offerId}" was authored against a different operator definition than it implements`,
        provider,
      ),
    );
    return exclusions;
  }
  if (!entry) return exclusions;

  for (const portName of Object.keys(declaration.ports).sort()) {
    if (operatorDef.inputs[portName] || operatorDef.outputs[portName]) continue;
    exclusions.push(
      refusal(
        CODES.portMismatch,
        'Unknown',
        `the semantic declaration of provider "${provider.offerId}" names port "${portName}", which ${operatorKey(operatorDef)} does not declare`,
        provider,
        { port: portName, requirementId: portName },
      ),
    );
  }

  for (const portName of Object.keys(entry.ports).sort()) {
    const portSemantics = entry.ports[portName];
    const claim = declaration.ports[portName];
    if (!claim) {
      exclusions.push(
        refusal(
          CODES.portUndeclared,
          'Missing',
          `provider "${provider.offerId}" declares no semantics for port "${portName}"`,
          provider,
          { port: portName, requirementId: portName },
        ),
      );
      continue;
    }
    if (portSemantics.unit !== undefined) {
      if (claim.unit === undefined) {
        exclusions.push(
          refusal(
            CODES.unitUndeclared,
            'Missing',
            `provider "${provider.offerId}" declares no unit for port "${portName}"; the contract port means "${portSemantics.unit}"`,
            provider,
            { port: portName, requirementId: portName },
          ),
        );
      } else if (claim.unit !== portSemantics.unit) {
        exclusions.push(
          refusal(
            CODES.unitMismatch,
            'NotApplicable',
            `provider "${provider.offerId}" implements port "${portName}" in "${claim.unit}" but the contract port means "${portSemantics.unit}"`,
            provider,
            { port: portName, requirementId: portName },
          ),
        );
      }
    }
    for (const name of Object.keys(portSemantics.conventions ?? {}).sort()) {
      const required = portSemantics.conventions[name];
      if (claim.conventions === undefined || claim.conventions[name] === undefined) {
        exclusions.push(
          refusal(
            CODES.conventionUndeclared,
            'Missing',
            `provider "${provider.offerId}" does not declare convention "${name}" for port "${portName}"; the contract port requires "${required}"`,
            provider,
            { port: portName, requirementId: name },
          ),
        );
      } else if (claim.conventions[name] !== required) {
        exclusions.push(
          refusal(
            CODES.conventionMismatch,
            'NotApplicable',
            `provider "${provider.offerId}" declares convention "${name}" as "${claim.conventions[name]}" for port "${portName}" but the contract port requires "${required}"`,
            provider,
            { port: portName, requirementId: name },
          ),
        );
      }
    }
    const requiredModalities = semantics.payload.task.inputs?.[portName]?.modalities ?? [];
    if (requiredModalities.length > 0) {
      if (!claim.modalities || claim.modalities.length === 0) {
        exclusions.push(
          refusal(
            CODES.modalityUndeclared,
            'Missing',
            `provider "${provider.offerId}" declares no input modality for port "${portName}"; the task supplies ${requiredModalities.map((item) => `"${item}"`).join(', ')}`,
            provider,
            { port: portName, requirementId: portName },
          ),
        );
      } else {
        const missing = requiredModalities.filter((item) => !claim.modalities.includes(item));
        if (missing.length > 0) {
          exclusions.push(
            refusal(
              CODES.modalityMismatch,
              'NotApplicable',
              `provider "${provider.offerId}" does not accept modality ${missing.map((item) => `"${item}"`).join(', ')} on port "${portName}"`,
              provider,
              { port: portName, requirementId: portName },
            ),
          );
        }
      }
    }
  }

  for (const assumption of semantics.payload.task.assumptions ?? []) {
    if (declaration.assumptions.includes(assumption)) continue;
    exclusions.push(
      refusal(
        CODES.assumptionUndeclared,
        'Missing',
        `provider "${provider.offerId}" does not declare assumption "${assumption}"`,
        provider,
        { requirementId: assumption },
      ),
    );
  }

  for (const toolId of Object.keys(semantics.payload.task.tools ?? {}).sort()) {
    const required = semantics.payload.task.tools[toolId];
    const declared = declaration.tools[toolId];
    if (!declared) {
      exclusions.push(
        refusal(
          CODES.toolUndeclared,
          'Missing',
          `provider "${provider.offerId}" declares no version for tool "${toolId}"`,
          provider,
          { requirementId: toolId },
        ),
      );
      continue;
    }
    if (declared.version !== required.version) {
      exclusions.push(
        refusal(
          CODES.toolVersion,
          'NotApplicable',
          `provider "${provider.offerId}" declares tool "${toolId}" at ${declared.version} but the task requires ${required.version}`,
          provider,
          { requirementId: toolId },
        ),
      );
    }
    if (required.digest !== undefined && declared.digest !== required.digest) {
      exclusions.push(
        refusal(
          CODES.toolDigest,
          'NotApplicable',
          `provider "${provider.offerId}" declares a different digest for tool "${toolId}" than the task requires`,
          provider,
          { requirementId: toolId },
        ),
      );
    }
  }

  for (const parameterId of Object.keys(semantics.payload.task.parameters ?? {}).sort()) {
    const required = semantics.payload.task.parameters[parameterId];
    const declared = declaration.parameters[parameterId];
    if (declared === undefined) {
      exclusions.push(
        refusal(
          CODES.parameterUndeclared,
          'Missing',
          `provider "${provider.offerId}" declares no bound for parameter "${parameterId}"`,
          provider,
          { requirementId: parameterId },
        ),
      );
      continue;
    }
    const violated =
      required.boundType === 'Maximum' ? declared > required.value : declared < required.value;
    if (violated) {
      exclusions.push(
        refusal(
          CODES.parameterBound,
          'NotApplicable',
          `provider "${provider.offerId}" declares parameter "${parameterId}" as ${declared}, beyond the authorised ${required.boundType.toLowerCase()} of ${required.value}`,
          provider,
          { requirementId: parameterId },
        ),
      );
    }
  }

  return exclusions.sort(
    (left, right) =>
      (left.code < right.code ? -1 : left.code > right.code ? 1 : 0) ||
      ((left.port ?? '') < (right.port ?? '') ? -1 : (left.port ?? '') > (right.port ?? '') ? 1 : 0),
  );
}

function refusal(code, verdictType, message, provider, options = {}) {
  return exclusionOf(
    new RegistryError(code, message, {
      verdictType,
      port: options.port,
      requirementId: options.requirementId,
    }),
    provider,
    'Compatibility',
  );
}
