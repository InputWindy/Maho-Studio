// Catalog assembly for studio.operator/1.0.
//
// A catalog is the immutable snapshot a host registers: the contract set plus
// every plugin manifest and every verified provider. Assembly answers one
// question only - may this snapshot be matched against at all - and never
// decides which provider a task should use. Nothing here knows a model name, a
// vendor name or a price.

import { canonicalDigest } from '../core/canonical.mjs';
import { checkContractSet } from '../core/validators.mjs';
import { COMMIT_TYPES, REPEATABILITY_TYPES } from '../core/constants.mjs';
import { CODES } from './codes.mjs';
import {
  RegistryError,
  assertClosedObject,
  assertIdSet,
  assertIdValue,
  assertProtocols,
  assertProvider,
  assertRef,
  assertVersionValue,
  cloneData,
  compareDefinitions,
  compareProviders,
  deepFreeze,
  diagnosticOf,
  fail,
  manifestKey,
  operatorKey,
  providerIdentity,
  providerKey,
} from './model.mjs';

const hasOwn = Object.prototype.hasOwnProperty;

// assemble(catalog) -> Result<Catalog>. The returned catalog is a normalised,
// deep-frozen copy: duplicate identical registrations are collapsed, arrays are
// in one canonical order, and no object is shared with the caller.
export function assemble(catalog) {
  const diagnostics = [];
  const value = assembleCatalog(catalog, diagnostics);
  if (value === null) return { statusType: 'Rejected', diagnostics };
  return { statusType: 'Ok', value };
}

function push(diagnostics, error) {
  if (!(error instanceof RegistryError)) throw error;
  diagnostics.push(diagnosticOf(error));
}

function assembleCatalog(catalog, diagnostics) {
  try {
    assertClosedObject(catalog, ['contracts', 'manifests', 'providers'], [], '$catalog');
  } catch (error) {
    push(diagnostics, error);
    return null;
  }

  const contractResult = checkContractSet(catalog.contracts);
  if (contractResult.statusType === 'Rejected') {
    for (const diagnostic of contractResult.diagnostics) {
      diagnostics.push({
        code: diagnostic.code,
        severityType: diagnostic.severityType,
        message: diagnostic.message,
        ...(diagnostic.port !== undefined ? { port: diagnostic.port } : {}),
      });
    }
    return null;
  }
  const contractsIndex = indexContracts(catalog.contracts);

  const manifests = collectManifests(catalog.manifests, contractsIndex, diagnostics);
  if (manifests === null) return null;

  const providers = collectProviders(catalog.providers, manifests, diagnostics);
  if (providers === null) return null;

  const normalized = cloneData({
    contracts: {
      types: [...catalog.contracts.types].sort(compareDefinitions),
      operators: [...catalog.contracts.operators].sort(compareDefinitions),
    },
    manifests: [...manifests.byKey.values()].map((entry) => entry.manifest).sort(compareManifests),
    providers: [...providers.entries].sort(compareProviders),
  });
  return deepFreeze(normalized);
}

// Contract sets are validated by src/core, including conflicting duplicate
// definitions, unknown type references and type digest mismatches.
function indexContracts(contracts) {
  const operators = new Map();
  for (const definition of contracts.operators) {
    operators.set(operatorKey(definition), {
      definition,
      digest: canonicalDigest(definition),
    });
  }
  const types = new Map();
  for (const definition of contracts.types) {
    types.set(operatorKey(definition), {
      definition,
      digest: canonicalDigest(definition),
    });
  }
  return { operators, types };
}

function compareManifests(left, right) {
  return (
    (left.pluginId < right.pluginId ? -1 : left.pluginId > right.pluginId ? 1 : 0) ||
    (left.version < right.version ? -1 : left.version > right.version ? 1 : 0)
  );
}

function collectManifests(manifests, contractsIndex, diagnostics) {
  if (!Array.isArray(manifests)) {
    push(diagnostics, new RegistryError(CODES.array, '$catalog.manifests must be an array'));
    return null;
  }
  const byKey = new Map();
  const byDigest = new Map();
  let failed = false;
  for (const [position, manifest] of manifests.entries()) {
    const path = `$catalog.manifests[${position}]`;
    try {
      const offers = validateManifest(manifest, path, contractsIndex);
      const key = manifestKey(manifest);
      const digest = canonicalDigest(manifest);
      const existing = byKey.get(key);
      if (existing) {
        if (existing.digest !== digest) {
          fail(
            CODES.manifestConflict,
            `${path} repeats ${key} with a different definition; one plugin identity binds one manifest`,
          );
        }
        continue;
      }
      const entry = { manifest, digest, offers };
      byKey.set(key, entry);
      byDigest.set(digest, entry);
    } catch (error) {
      failed = true;
      push(diagnostics, error);
    }
  }
  if (failed) return null;
  return { byKey, byDigest };
}

function validateManifest(manifest, path, contractsIndex) {
  assertClosedObject(manifest, ['pluginId', 'version', 'protocols', 'offers'], [], path);
  assertIdValue(manifest.pluginId, `${path}.pluginId`);
  assertVersionValue(manifest.version, `${path}.version`);
  assertProtocols(manifest.protocols, `${path}.protocols`);
  if (!Array.isArray(manifest.offers)) fail(CODES.array, `${path}.offers must be an array`);
  if (manifest.offers.length === 0) fail(CODES.offersEmpty, `${path}.offers must not be empty`);

  const offers = new Map();
  for (const [position, offer] of manifest.offers.entries()) {
    const offerPath = `${path}.offers[${position}]`;
    const operatorDefinition = validateOffer(offer, offerPath, contractsIndex);
    if (offers.has(offer.offerId)) {
      fail(CODES.offerDuplicate, `${offerPath} repeats offerId "${offer.offerId}" inside ${manifestKey(manifest)}`);
    }
    offers.set(offer.offerId, {
      offer,
      operator: operatorDefinition.definition,
      operatorDigest: operatorDefinition.digest,
    });
  }
  return offers;
}

function validateOffer(offer, path, contractsIndex) {
  assertClosedObject(
    offer,
    ['offerId', 'operator', 'features', 'repeatabilityType', 'commitType'],
    ['checkpoint'],
    path,
  );
  assertIdValue(offer.offerId, `${path}.offerId`);
  assertRef(offer.operator, `${path}.operator`);
  assertIdSet(offer.features, `${path}.features`, CODES.featureSet);
  if (!REPEATABILITY_TYPES.includes(offer.repeatabilityType)) {
    fail(CODES.repeatabilityType, `${path}.repeatabilityType must be one of ${REPEATABILITY_TYPES.join(', ')}`);
  }
  if (!COMMIT_TYPES.includes(offer.commitType)) {
    fail(CODES.offerCommitType, `${path}.commitType must be one of ${COMMIT_TYPES.join(', ')}`);
  }

  const key = operatorKey(offer.operator);
  const known = contractsIndex.operators.get(key);
  if (!known) {
    fail(CODES.offerOperatorUnknown, `${path}.operator references unknown operator ${key}`);
  }
  if (known.digest !== offer.operator.digest) {
    fail(
      CODES.offerOperatorDigest,
      `${path}.operator digest does not match the registered definition of ${key}`,
    );
  }

  if (hasOwn.call(offer, 'checkpoint')) {
    assertRef(offer.checkpoint, `${path}.checkpoint`);
    const checkpointType = contractsIndex.types.get(operatorKey(offer.checkpoint));
    if (!checkpointType) {
      fail(CODES.checkpointType, `${path}.checkpoint references unknown type ${operatorKey(offer.checkpoint)}`);
    }
    if (checkpointType.digest !== offer.checkpoint.digest) {
      fail(CODES.checkpointType, `${path}.checkpoint digest does not match ${operatorKey(offer.checkpoint)}`);
    }
  }

  // The frozen protocol binds the branch of every offer to the effect of the
  // operator it implements. Isolation-only work cannot claim a commit.
  const expectedCommitType = known.definition.effectType === 'Publish' ? 'Conditional' : 'None';
  if (offer.commitType !== expectedCommitType) {
    fail(
      CODES.offerCommitType,
      `${path}.commitType must be ${expectedCommitType} for a ${known.definition.effectType} operator`,
    );
  }
  return known;
}

function collectProviders(providers, manifests, diagnostics) {
  if (!Array.isArray(providers)) {
    push(diagnostics, new RegistryError(CODES.array, '$catalog.providers must be an array'));
    return null;
  }
  const identities = new Map();
  const entries = [];
  let failed = false;
  for (const [position, provider] of providers.entries()) {
    const path = `$catalog.providers[${position}]`;
    try {
      validateProvider(provider, path, manifests);
      const identity = providerIdentity(provider);
      const existing = identities.get(identity);
      if (existing) {
        if (existing.packageDigest !== provider.packageDigest) {
          fail(
            CODES.providerConflict,
            `${path} registers the same offer and environment as another provider with a different packageDigest`,
          );
        }
        continue;
      }
      identities.set(identity, provider);
      entries.push(provider);
    } catch (error) {
      failed = true;
      push(diagnostics, error);
    }
  }
  if (failed) return null;
  return { entries };
}

function validateProvider(provider, path, manifests) {
  assertProvider(provider, path);
  const manifestEntry = manifests.byDigest.get(provider.manifest);
  if (!manifestEntry) {
    fail(
      CODES.providerManifest,
      `${path}.manifest is not the digest of any registered PluginManifest`,
    );
  }
  if (!manifestEntry.offers.has(provider.offerId)) {
    fail(
      CODES.providerOffer,
      `${path}.offerId "${provider.offerId}" is not declared by manifest ${manifestKey(manifestEntry.manifest)}`,
    );
  }
  return provider;
}

// Index an already assembled catalog. Resolution and the snapshot need the same
// lookups, so they build them from the normalised copy instead of re-validating.
export function indexCatalog(catalog) {
  const operators = new Map();
  for (const definition of catalog.contracts.operators) {
    operators.set(operatorKey(definition), {
      definition,
      digest: canonicalDigest(definition),
    });
  }
  const types = new Map();
  for (const definition of catalog.contracts.types) {
    types.set(operatorKey(definition), {
      definition,
      digest: canonicalDigest(definition),
    });
  }
  const manifestsByDigest = new Map();
  for (const manifest of catalog.manifests) {
    const digest = canonicalDigest(manifest);
    const offers = new Map();
    for (const offer of manifest.offers) {
      offers.set(offer.offerId, {
        offer,
        operator: operators.get(operatorKey(offer.operator))?.definition ?? null,
        operatorDigest: operators.get(operatorKey(offer.operator))?.digest ?? null,
      });
    }
    manifestsByDigest.set(digest, { manifest, digest, offers });
  }
  const providerKeys = new Set(catalog.providers.map(providerKey));
  return { operators, types, manifestsByDigest, providerKeys };
}
