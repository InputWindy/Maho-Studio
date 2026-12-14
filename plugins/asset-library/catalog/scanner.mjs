// C16 — asset-library catalog: scanner, asset identity and re-read verification.
//
// The scanner walks caller-configured read-only ports and turns explicitly
// declared asset metadata into catalog entries. It never parses a format, never
// guesses a missing field and never invents a licence. Everything it reports is
// either read from the endpoint bytes or declared by the asset author.
//
// Asset identity
//   assetId = "asset:" + SHA-256 over the RFC 8785 canonical form of
//     { identitySchema, primaryContentDigest, dependencyContentDigests,
//       unresolvedDependencyReferences }
//   The endpoint, the directory depth, the file name and the declared metadata
//   are deliberately absent, so moving an unchanged asset to another endpoint or
//   another directory keeps its identity while editing tags does not change it.
//
// What is not an asset
//   Only a descriptor file named *.asset.json defines an asset. A plain file that
//   nothing declares is left alone: treating it as an asset would require
//   guessing a format, a licence and a dependency set.

import { canonicalDigest } from '../../../sdk/index.mjs';
import {
  CatalogError,
  compareText,
  dedupeDiagnostics,
  diagnostic,
  ok,
  rejected,
  rejectionOf,
  resolveDeclaredReference,
  sortDiagnostics,
} from './repository_port.mjs';

export const CATALOG_SCHEMA = 'maho.asset-library.catalog/1';
export const CATALOG_VERSION = 1;
export const IDENTITY_SCHEMA = 'maho.asset-library.asset-identity/1';
export const DESCRIPTOR_SUFFIX = '.asset.json';
export const DESCRIPTOR_VERSION = 1;
export const ASSET_ID_PATTERN = /^asset:sha256:[0-9a-f]{64}$/;
export const ASSET_NAME_LIMIT = 128;
export const TAG_LIMIT = 64;

const MAXIMUM_TRAVERSAL_DEPTH = 64;
const SKIPPED_DIRECTORY_NAMES = new Set(['.git', '.svn', 'node_modules']);
const LICENSE_FILE_PATTERN = /^licen[cs]e[^/]*\.(?:txt|json)$/i;
const LICENSE_STATUS_ORDER = Object.freeze(['Unknown', 'Conflicting', 'Declared']);

const decoder = new TextDecoder('utf-8', { fatal: true });

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function decodeUtf8(bytes) {
  return decoder.decode(bytes);
}

function baseName(logicalPath) {
  const index = logicalPath.lastIndexOf('/');
  return index === -1 ? logicalPath : logicalPath.slice(index + 1);
}

function parentDirectory(logicalPath) {
  const index = logicalPath.lastIndexOf('/');
  return index === -1 ? '' : logicalPath.slice(0, index);
}

function extensionOf(name) {
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(index + 1).toLowerCase() : '';
}

function stemOf(name) {
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(0, index) : name;
}

function isLabel(value, maximumLength = ASSET_NAME_LIMIT) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximumLength &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function metadataFailure(message) {
  return new CatalogError('MetadataMalformed', message);
}

function assertKeys(value, required, optional, path) {
  if (!isPlainObject(value)) throw metadataFailure(`${path} must be a JSON object`);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw metadataFailure(`${path} has an unknown field "${key}"`);
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw metadataFailure(`${path} is missing the required field "${key}"`);
    }
  }
}

function readBounds(value, path) {
  assertKeys(value, ['min', 'max'], [], path);
  const corners = {};
  for (const key of ['min', 'max']) {
    const corner = value[key];
    if (!Array.isArray(corner) || corner.length !== 3) throw metadataFailure(`${path}.${key} must be three numbers`);
    for (const item of corner) {
      if (typeof item !== 'number' || !Number.isFinite(item)) {
        throw metadataFailure(`${path}.${key} must contain finite numbers only`);
      }
    }
    corners[key] = [corner[0], corner[1], corner[2]];
  }
  for (let axis = 0; axis < 3; axis += 1) {
    if (corners.min[axis] > corners.max[axis]) throw metadataFailure(`${path}.min must not exceed ${path}.max`);
  }
  return corners;
}

function readDeclaredTags(value, path) {
  if (!Array.isArray(value)) throw metadataFailure(`${path} must be an array of labels`);
  const tags = [];
  for (const tag of value) {
    if (!isLabel(tag, TAG_LIMIT)) throw metadataFailure(`${path} must contain non-empty labels`);
    if (!tags.includes(tag)) tags.push(tag);
  }
  tags.sort();
  return tags;
}

function readDeclaredDependencies(value, path) {
  if (!Array.isArray(value)) throw metadataFailure(`${path} must be an array of dependency declarations`);
  return value.map((declaration, index) => {
    const itemPath = `${path}[${index}]`;
    assertKeys(declaration, ['relativePath'], ['roleType'], itemPath);
    if (!isLabel(declaration.relativePath, 512)) {
      throw metadataFailure(`${itemPath}.relativePath must be a non-empty relative reference`);
    }
    const record = { relativePath: declaration.relativePath };
    if (declaration.roleType !== undefined) {
      if (!isLabel(declaration.roleType, TAG_LIMIT)) throw metadataFailure(`${itemPath}.roleType must be a label`);
      record.roleType = declaration.roleType;
    }
    return record;
  });
}

// Strict, closed descriptor schema. An unknown field is a hard failure: a typo in
// "dependencies" must not silently produce an asset with no dependencies.
function validateDescriptor(value) {
  try {
    assertKeys(
      value,
      ['descriptorVersion', 'primaryPath'],
      ['assetName', 'formatType', 'tags', 'bounds', 'triangleCount', 'dependencies', 'license'],
      'descriptor',
    );
    if (value.descriptorVersion !== DESCRIPTOR_VERSION) {
      throw new CatalogError(
        'MetadataUnsupportedVersion',
        `descriptorVersion must be ${DESCRIPTOR_VERSION}`,
      );
    }
    if (!isLabel(value.primaryPath, 512)) {
      throw metadataFailure('primaryPath must be a non-empty relative reference');
    }
    const descriptor = { descriptorVersion: DESCRIPTOR_VERSION, primaryPath: value.primaryPath };
    if (value.assetName !== undefined) {
      if (!isLabel(value.assetName)) throw metadataFailure('assetName must be a non-empty label');
      descriptor.assetName = value.assetName;
    }
    if (value.formatType !== undefined) {
      if (!isLabel(value.formatType, TAG_LIMIT)) throw metadataFailure('formatType must be a label');
      descriptor.formatType = value.formatType.toLowerCase();
    }
    descriptor.tags = value.tags === undefined ? [] : readDeclaredTags(value.tags, 'tags');
    if (value.bounds !== undefined) descriptor.bounds = readBounds(value.bounds, 'bounds');
    if (value.triangleCount !== undefined) {
      if (!Number.isSafeInteger(value.triangleCount) || value.triangleCount < 0) {
        throw metadataFailure('triangleCount must be a non-negative integer');
      }
      descriptor.triangleCount = value.triangleCount;
    }
    descriptor.dependencies =
      value.dependencies === undefined ? [] : readDeclaredDependencies(value.dependencies, 'dependencies');
    if (value.license !== undefined) {
      assertKeys(value.license, ['recordPath'], [], 'license');
      if (!isLabel(value.license.recordPath, 512)) {
        throw metadataFailure('license.recordPath must be a non-empty relative reference');
      }
      descriptor.license = { recordPath: value.license.recordPath };
    }
    return ok(descriptor);
  } catch (error) {
    if (error instanceof CatalogError) {
      return {
        statusType: 'Rejected',
        diagnostics: [diagnostic(error.code, 'Error', error.message)],
      };
    }
    throw error;
  }
}

// A licence record is evidence, not a verdict. Where the record cannot state a
// machine readable grant, the asset stays Unknown and therefore Unavailable.
function readLicenseDeclaration(value) {
  if (!isPlainObject(value)) return { problemCode: 'LicenseDeclarationIncomplete' };
  if (!isLabel(value.licenseId)) return { problemCode: 'LicenseDeclarationIncomplete' };
  if (!Array.isArray(value.grantedUses) || value.grantedUses.length === 0) {
    return { problemCode: 'LicenseDeclarationIncomplete' };
  }
  const grantedUses = [];
  for (const use of value.grantedUses) {
    if (!isLabel(use)) return { problemCode: 'LicenseDeclarationIncomplete' };
    if (!grantedUses.includes(use)) grantedUses.push(use);
  }
  grantedUses.sort();
  const declaration = { licenseId: value.licenseId, grantedUses };
  if (value.spdx !== undefined) {
    if (!isLabel(value.spdx)) return { problemCode: 'LicenseDeclarationIncomplete' };
    declaration.spdx = value.spdx;
  }
  return { declaration };
}

function dependencyFailureCode(rejection) {
  const codes = (rejection.diagnostics ?? []).map((item) => item.code);
  if (codes.includes('PathNotFound') || codes.includes('NotAFile')) return 'MissingDependency';
  if (codes.includes('SymlinkEscape') || codes.includes('UnsafeRelativePath')) return 'EscapingDependency';
  return 'UnreadableDependency';
}

function resolutionTypeOf(failureCode) {
  if (failureCode === 'MissingDependency') return 'Missing';
  if (failureCode === 'EscapingDependency') return 'Escaping';
  return 'Unreadable';
}

function dependencyFailureMessage(failureCode, logicalPath, descriptorPath, endpointId) {
  if (failureCode === 'MissingDependency') {
    return `the dependency "${logicalPath}" of descriptor "${descriptorPath}" under endpoint "${endpointId}" is missing`;
  }
  if (failureCode === 'EscapingDependency') {
    return `the dependency "${logicalPath}" of descriptor "${descriptorPath}" under endpoint "${endpointId}" escapes the endpoint root`;
  }
  return `the dependency "${logicalPath}" of descriptor "${descriptorPath}" under endpoint "${endpointId}" is unreadable`;
}

// One cached reader per endpoint. A build reads a descriptor, its primary file,
// its dependencies and its licence records; caching keeps that to one read each
// while the cache dies with the call, so nothing stale can leak into a later scan.
function createEndpointReader(port) {
  const directories = new Map();
  const files = new Map();
  return {
    async listDirectory(logicalPath) {
      if (!directories.has(logicalPath)) directories.set(logicalPath, await port.listDirectory(logicalPath));
      return directories.get(logicalPath);
    },
    async readFile(logicalPath) {
      if (!files.has(logicalPath)) files.set(logicalPath, await port.readFile(logicalPath));
      return files.get(logicalPath);
    },
  };
}

async function collectEndpoint(port) {
  const reader = createEndpointReader(port);
  const filePaths = [];
  const diagnostics = [];
  const pending = [{ path: '', depth: 0 }];
  while (pending.length > 0) {
    const current = pending.shift();
    const listed = await reader.listDirectory(current.path);
    if (listed.statusType !== 'Ok') {
      diagnostics.push(...listed.diagnostics);
      continue;
    }
    const entries = listed.value.entries ?? [];
    diagnostics.push(...(listed.value.diagnostics ?? []));
    for (const entry of entries) {
      if (entry.entryType === 'Directory') {
        const name = baseName(entry.relativePath);
        if (SKIPPED_DIRECTORY_NAMES.has(name)) {
          diagnostics.push(
            diagnostic(
              'DirectorySkipped',
              'Info',
              `the directory "${entry.relativePath}" under endpoint "${port.endpointId}" is not traversed`,
            ),
          );
          continue;
        }
        if (current.depth + 1 > MAXIMUM_TRAVERSAL_DEPTH) {
          diagnostics.push(
            diagnostic(
              'TraversalDepthExceeded',
              'Warning',
              `the directory "${entry.relativePath}" under endpoint "${port.endpointId}" exceeds the traversal depth limit`,
            ),
          );
          continue;
        }
        pending.push({ path: entry.relativePath, depth: current.depth + 1 });
        continue;
      }
      filePaths.push(entry.relativePath);
    }
  }
  filePaths.sort((left, right) => compareText(left, right));
  return { reader, filePaths, diagnostics };
}

async function resolveLicense(endpointId, reader, descriptorDirectory, declaration, descriptorPath) {
  const evidence = [];
  const diagnostics = [];
  const declarations = [];
  const unknowns = [];
  const candidates = [];

  if (declaration !== undefined) {
    try {
      candidates.push(resolveDeclaredReference(descriptorDirectory, declaration.recordPath));
    } catch {
      diagnostics.push(
        diagnostic(
          'LicenseReferenceUnsafe',
          'Error',
          `the declared licence record of descriptor "${descriptorPath}" under endpoint "${endpointId}" escapes the endpoint root`,
        ),
      );
      unknowns.push({ unknownType: 'License', code: 'LicenseReferenceUnsafe' });
      return { licenseStatusType: 'Unknown', licenseEvidence: evidence, licenseDeclarations: declarations, diagnostics, unknowns };
    }
  } else {
    const listed = await reader.listDirectory(descriptorDirectory);
    if (listed.statusType !== 'Ok') {
      diagnostics.push(
        diagnostic(
          'LicenseDirectoryUnreadable',
          'Warning',
          `the directory of descriptor "${descriptorPath}" under endpoint "${endpointId}" could not be listed for licence records`,
        ),
      );
    } else {
      for (const entry of listed.value.entries ?? []) {
        if (entry.entryType !== 'File') continue;
        if (!LICENSE_FILE_PATTERN.test(baseName(entry.relativePath))) continue;
        candidates.push(entry.relativePath);
      }
      candidates.sort((left, right) => compareText(left, right));
    }
  }

  if (candidates.length === 0) {
    diagnostics.push(
      diagnostic(
        'LicenseRecordMissing',
        'Warning',
        `descriptor "${descriptorPath}" under endpoint "${endpointId}" has no declared licence record and no sibling license file`,
      ),
    );
    unknowns.push({ unknownType: 'License', code: 'LicenseRecordMissing' });
    return { licenseStatusType: 'Unknown', licenseEvidence: evidence, licenseDeclarations: declarations, diagnostics, unknowns };
  }

  let readableRecordCount = 0;
  let jsonRecordCount = 0;
  let jsonProblemCode = null;
  let textProblemCode = null;
  for (const candidate of candidates) {
    const isJson = candidate.toLowerCase().endsWith('.json');
    const recordRead = await reader.readFile(candidate);
    if (recordRead.statusType !== 'Ok') {
      const failureCode = dependencyFailureCode(recordRead);
      const missing = failureCode === 'MissingDependency';
      const problemCode = missing ? 'LicenseRecordMissing' : 'LicenseUnreadable';
      if (isJson) jsonProblemCode = jsonProblemCode ?? problemCode;
      else textProblemCode = textProblemCode ?? problemCode;
      diagnostics.push(
        diagnostic(
          problemCode,
          'Warning',
          `the licence record "${candidate}" of descriptor "${descriptorPath}" under endpoint "${endpointId}" is ${missing ? 'missing' : 'unreadable'}`,
        ),
      );
      continue;
    }
    readableRecordCount += 1;
    const recordType = isJson ? 'Json' : 'Text';
    evidence.push({
      endpointId,
      relativePath: candidate,
      contentDigest: recordRead.value.contentDigest,
      recordType,
    });
    if (!isJson) continue;
    jsonRecordCount += 1;
    let parsed;
    try {
      parsed = JSON.parse(decodeUtf8(recordRead.value.bytes));
    } catch {
      jsonProblemCode = jsonProblemCode ?? 'LicenseMalformed';
      diagnostics.push(
        diagnostic(
          'LicenseMalformed',
          'Warning',
          `the licence record "${candidate}" of descriptor "${descriptorPath}" under endpoint "${endpointId}" is not valid UTF-8 JSON`,
        ),
      );
      continue;
    }
    const declaredLicense = readLicenseDeclaration(parsed);
    if (declaredLicense.declaration === undefined) {
      jsonProblemCode = jsonProblemCode ?? declaredLicense.problemCode;
      diagnostics.push(
        diagnostic(
          declaredLicense.problemCode,
          'Warning',
          `the licence record "${candidate}" of descriptor "${descriptorPath}" under endpoint "${endpointId}" does not declare both a licence identifier and its granted uses`,
        ),
      );
      continue;
    }
    declarations.push(declaredLicense.declaration);
  }

  evidence.sort((left, right) =>
    compareText(`${left.endpointId}\u0000${left.relativePath}`, `${right.endpointId}\u0000${right.relativePath}`),
  );

  const uniqueDeclarations = new Map();
  for (const declarationRecord of declarations) {
    uniqueDeclarations.set(canonicalDigest(declarationRecord), declarationRecord);
  }
  const orderedDeclarations = [...uniqueDeclarations.entries()]
    .sort((left, right) => compareText(left[0], right[0]))
    .map((entry) => entry[1]);

  if (orderedDeclarations.length > 1 || (orderedDeclarations.length === 1 && jsonProblemCode !== null)) {
    const conflicting = orderedDeclarations.length > 1;
    const code = conflicting ? 'LicenseConflicting' : jsonProblemCode;
    diagnostics.push(
      diagnostic(
        code,
        'Error',
        conflicting
          ? `descriptor "${descriptorPath}" under endpoint "${endpointId}" carries ${orderedDeclarations.length} licence records that declare different grants`
          : `descriptor "${descriptorPath}" under endpoint "${endpointId}" carries a licence declaration together with an unusable licence record`,
      ),
    );
    unknowns.push({ unknownType: 'License', code });
    return {
      licenseStatusType: 'Conflicting',
      licenseEvidence: evidence,
      licenseDeclarations: orderedDeclarations,
      diagnostics,
      unknowns,
    };
  }

  if (orderedDeclarations.length === 1) {
    return {
      licenseStatusType: 'Declared',
      licenseEvidence: evidence,
      licenseDeclarations: orderedDeclarations,
      diagnostics,
      unknowns,
    };
  }

  let reasonCode = jsonProblemCode ?? textProblemCode;
  if (reasonCode === null) {
    if (readableRecordCount === 0) reasonCode = 'LicenseUnreadable';
    else if (jsonRecordCount === 0) reasonCode = 'LicenseNotMachineReadable';
    else reasonCode = 'LicenseDeclarationIncomplete';
  }
  if (!diagnostics.some((item) => item.code === reasonCode)) {
    diagnostics.push(
      diagnostic(
        reasonCode,
        'Warning',
        `descriptor "${descriptorPath}" under endpoint "${endpointId}" has no machine readable licence grant`,
      ),
    );
  }
  unknowns.push({ unknownType: 'License', code: reasonCode });
  return {
    licenseStatusType: 'Unknown',
    licenseEvidence: evidence,
    licenseDeclarations: orderedDeclarations,
    diagnostics,
    unknowns,
  };
}

function compareBindings(left, right) {
  const leftKey = `${left.relativePath ?? '#' + left.dependencyIndex}\u0000${left.resolutionType}`;
  const rightKey = `${right.relativePath ?? '#' + right.dependencyIndex}\u0000${right.resolutionType}`;
  return compareText(leftKey, rightKey);
}

// Resolves exactly one descriptor into one origin record. A descriptor whose
// primary file cannot be read produces a scan diagnostic instead of an entry:
// without the bytes there is no content identity, and inventing one would create
// an unverifiable asset.
async function resolveOrigin(endpointId, reader, descriptorPath) {
  const descriptorRead = await reader.readFile(descriptorPath);
  if (descriptorRead.statusType !== 'Ok') {
    return {
      origin: null,
      assetId: null,
      diagnostics: [
        diagnostic(
          'MetadataUnreadable',
          'Error',
          `the descriptor "${descriptorPath}" under endpoint "${endpointId}" could not be read`,
        ),
      ],
    };
  }
  const descriptorDigest = descriptorRead.value.contentDigest;
  let raw;
  try {
    raw = JSON.parse(decodeUtf8(descriptorRead.value.bytes));
  } catch {
    return {
      origin: null,
      assetId: null,
      diagnostics: [
        diagnostic(
          'MetadataMalformed',
          'Error',
          `the descriptor "${descriptorPath}" under endpoint "${endpointId}" is not valid UTF-8 JSON`,
        ),
      ],
    };
  }

  const validated = validateDescriptor(raw);
  if (validated.statusType !== 'Ok') {
    return {
      origin: null,
      assetId: null,
      diagnostics: [
        diagnostic(
          validated.diagnostics[0].code,
          'Error',
          `the descriptor "${descriptorPath}" under endpoint "${endpointId}" is rejected: ${validated.diagnostics[0].message}`,
        ),
      ],
    };
  }
  const descriptor = validated.value;
  const descriptorDirectory = parentDirectory(descriptorPath);

  let primaryPath;
  try {
    primaryPath = resolveDeclaredReference(descriptorDirectory, descriptor.primaryPath);
  } catch {
    return {
      origin: null,
      assetId: null,
      diagnostics: [
        diagnostic(
          'PrimaryReferenceUnsafe',
          'Error',
          `the primary reference of descriptor "${descriptorPath}" under endpoint "${endpointId}" escapes the endpoint root`,
        ),
      ],
    };
  }

  const primaryRead = await reader.readFile(primaryPath);
  if (primaryRead.statusType !== 'Ok') {
    return {
      origin: null,
      assetId: null,
      diagnostics: [
        diagnostic(
          'PrimaryUnreadable',
          'Error',
          `the primary file "${primaryPath}" of descriptor "${descriptorPath}" under endpoint "${endpointId}" could not be read`,
        ),
      ],
    };
  }

  const originDiagnostics = [];
  const originUnknowns = [];
  const bindings = [];
  const dependencyDigests = [];
  const unresolvedReferences = [];

  for (const [index, declared] of descriptor.dependencies.entries()) {
    let resolvedPath = null;
    try {
      resolvedPath = resolveDeclaredReference(descriptorDirectory, declared.relativePath);
    } catch {
      unresolvedReferences.push(`declared:${declared.relativePath}`);
      bindings.push({
        dependencyIndex: index,
        ...(declared.roleType === undefined ? {} : { roleType: declared.roleType }),
        resolutionType: 'Escaping',
      });
      originDiagnostics.push(
        diagnostic(
          'EscapingDependency',
          'Error',
          `dependency #${index + 1} of descriptor "${descriptorPath}" under endpoint "${endpointId}" escapes the endpoint root`,
        ),
      );
      originUnknowns.push({
        unknownType: 'Dependency',
        code: 'EscapingDependency',
        descriptorRelativePath: descriptorPath,
        dependencyIndex: index,
      });
      continue;
    }
    const dependencyRead = await reader.readFile(resolvedPath);
    if (dependencyRead.statusType !== 'Ok') {
      const failureCode = dependencyFailureCode(dependencyRead);
      unresolvedReferences.push(resolvedPath);
      bindings.push({
        relativePath: resolvedPath,
        ...(declared.roleType === undefined ? {} : { roleType: declared.roleType }),
        resolutionType: resolutionTypeOf(failureCode),
      });
      originDiagnostics.push(
        diagnostic(
          failureCode,
          'Error',
          dependencyFailureMessage(failureCode, resolvedPath, descriptorPath, endpointId),
        ),
      );
      originUnknowns.push({
        unknownType: 'Dependency',
        code: failureCode,
        descriptorRelativePath: descriptorPath,
        relativePath: resolvedPath,
      });
      continue;
    }
    bindings.push({
      relativePath: resolvedPath,
      ...(declared.roleType === undefined ? {} : { roleType: declared.roleType }),
      contentDigest: dependencyRead.value.contentDigest,
      resolutionType: 'Read',
    });
    dependencyDigests.push(dependencyRead.value.contentDigest);
  }
  bindings.sort(compareBindings);
  const dependencyStatusType = bindings.every((item) => item.resolutionType === 'Read') ? 'Complete' : 'Incomplete';

  const license = await resolveLicense(endpointId, reader, descriptorDirectory, descriptor.license, descriptorPath);
  originDiagnostics.push(...license.diagnostics);
  originUnknowns.push(...license.unknowns);

  const primaryName = baseName(primaryPath);
  const displayName = descriptor.assetName ?? stemOf(primaryName);
  const formatType = descriptor.formatType ?? (extensionOf(primaryName) || 'unknown');
  const assetId = computeAssetId({
    primaryContentDigest: primaryRead.value.contentDigest,
    dependencyContentDigests: dependencyDigests,
    unresolvedDependencyReferences: unresolvedReferences,
  });

  const origin = {
    endpointId,
    relativePath: primaryPath,
    descriptorRelativePath: descriptorPath,
    descriptorDigest,
    contentDigest: primaryRead.value.contentDigest,
    byteLength: primaryRead.value.byteLength,
    formatType,
    displayName,
    tags: descriptor.tags,
    ...(descriptor.bounds === undefined ? {} : { bounds: descriptor.bounds }),
    ...(descriptor.triangleCount === undefined ? {} : { triangleCount: descriptor.triangleCount }),
    dependencyBindings: bindings,
    dependencyStatusType,
    licenseStatusType: license.licenseStatusType,
    licenseEvidence: license.licenseEvidence,
    licenseDeclarations: license.licenseDeclarations,
    diagnostics: dedupeDiagnostics(originDiagnostics),
    unknowns: dedupeUnknowns(originUnknowns),
  };

  return { origin, assetId, diagnostics: [] };
}

// Stable asset identity: content plus dependency closure digest set plus the
// declared references that could not be resolved. Endpoint, path, file name and
// descriptive metadata are absent on purpose.
export function computeAssetId(input) {
  const dependencyContentDigests = [...new Set(input.dependencyContentDigests ?? [])];
  dependencyContentDigests.sort((left, right) => compareText(left, right));
  const unresolvedDependencyReferences = [...new Set(input.unresolvedDependencyReferences ?? [])];
  unresolvedDependencyReferences.sort((left, right) => compareText(left, right));
  const payload = {
    identitySchema: IDENTITY_SCHEMA,
    primaryContentDigest: input.primaryContentDigest,
    dependencyContentDigests,
    unresolvedDependencyReferences,
  };
  return `asset:${canonicalDigest(payload)}`;
}

function dedupeUnknowns(list) {
  const seen = new Map();
  for (const item of list) {
    const key = canonicalDigest(item);
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.entries()].sort((left, right) => compareText(left[0], right[0])).map((entry) => entry[1]);
}

function compareOrigins(left, right) {
  const byEndpoint = compareText(left.endpointId, right.endpointId);
  if (byEndpoint !== 0) return byEndpoint;
  const byPath = compareText(left.relativePath, right.relativePath);
  if (byPath !== 0) return byPath;
  return compareText(left.descriptorRelativePath, right.descriptorRelativePath);
}

function combineLicenseStatus(statusList) {
  if (statusList.length > 0 && statusList.every((item) => item === 'Declared')) return 'Declared';
  let best = 0;
  for (const status of statusList) {
    const index = LICENSE_STATUS_ORDER.indexOf(status);
    if (index > best) best = index;
  }
  return LICENSE_STATUS_ORDER[best];
}

function dedupeLicenseEvidence(list) {
  const seen = new Map();
  for (const item of list) {
    const key = `${item.endpointId}\u0000${item.relativePath}\u0000${item.contentDigest}\u0000${item.recordType}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.entries()].sort((left, right) => compareText(left[0], right[0])).map((entry) => entry[1]);
}

function dedupeLicenseDeclarations(list) {
  const seen = new Map();
  for (const item of list) seen.set(canonicalDigest(item), item);
  return [...seen.entries()].sort((left, right) => compareText(left[0], right[0])).map((entry) => entry[1]);
}

// Merges every origin that shares one identity. Availability is aggregated
// conservatively: an asset is Ready only when every origin has a complete
// dependency closure and an explicit machine readable licence declaration.
function dedupeBindings(list) {
  const seen = new Map();
  for (const item of [...list].sort(compareBindings)) {
    const key = canonicalDigest(item);
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

function buildEntry(assetId, origins) {
  const sortedOrigins = [...origins].sort(compareOrigins);
  const first = sortedOrigins[0];
  const diagnosticList = [];
  for (const origin of sortedOrigins) diagnosticList.push(...(origin.diagnostics ?? []));

  const metadataSignatures = new Set(
    sortedOrigins.map((origin) =>
      canonicalDigest({
        displayName: origin.displayName,
        formatType: origin.formatType,
        bounds: origin.bounds ?? null,
        triangleCount: origin.triangleCount ?? null,
      }),
    ),
  );
  if (metadataSignatures.size > 1) {
    diagnosticList.push(
      diagnostic(
        'DeclaredMetadataConflict',
        'Warning',
        `the origins of an asset declare different descriptive metadata; the first origin in canonical order is reported`,
      ),
    );
  }

  const tags = [...new Set(sortedOrigins.flatMap((origin) => origin.tags))].sort((left, right) => compareText(left, right));
  const dependencyStatusType = sortedOrigins.every((origin) => origin.dependencyStatusType === 'Complete')
    ? 'Complete'
    : 'Incomplete';
  const licenseStatusType = combineLicenseStatus(sortedOrigins.map((origin) => origin.licenseStatusType));
  const usabilityType = dependencyStatusType === 'Complete' && licenseStatusType === 'Declared' ? 'Ready' : 'Unavailable';
  const dependencyDigests = [
    ...new Set(
      sortedOrigins.flatMap((origin) =>
        origin.dependencyBindings.filter((item) => item.resolutionType === 'Read').map((item) => item.contentDigest),
      ),
    ),
  ].sort((left, right) => compareText(left, right));

  const dependencyBindings = dedupeBindings(sortedOrigins.flatMap((origin) => origin.dependencyBindings ?? []));
  const unknowns = dedupeUnknowns(sortedOrigins.flatMap((origin) => origin.unknowns ?? []));
  const licenseEvidence = dedupeLicenseEvidence(sortedOrigins.flatMap((origin) => origin.licenseEvidence ?? []));
  const licenseDeclarations = dedupeLicenseDeclarations(
    sortedOrigins.flatMap((origin) => origin.licenseDeclarations ?? []),
  );

  return {
    assetId,
    displayName: first.displayName,
    formatType: first.formatType,
    contentDigest: first.contentDigest,
    byteLength: first.byteLength,
    artifactRef: {
      content: first.contentDigest,
      bytes: first.byteLength,
      dependencies: dependencyDigests,
    },
    tags,
    dependencyBindings,
    ...(first.bounds === undefined ? {} : { bounds: first.bounds }),
    ...(first.triangleCount === undefined ? {} : { triangleCount: first.triangleCount }),
    dependencyStatusType,
    licenseStatusType,
    usabilityType,
    licenseEvidence,
    licenseDeclarations,
    origins: sortedOrigins,
    diagnostics: dedupeDiagnostics(diagnosticList),
    unknowns,
  };
}

function comparableOrigin(origin) {
  return {
    endpointId: origin.endpointId,
    relativePath: origin.relativePath,
    descriptorRelativePath: origin.descriptorRelativePath,
    descriptorDigest: origin.descriptorDigest,
    contentDigest: origin.contentDigest,
    byteLength: origin.byteLength,
    formatType: origin.formatType,
    displayName: origin.displayName,
    tags: [...(origin.tags ?? [])].sort((left, right) => compareText(left, right)),
    bounds: origin.bounds ?? null,
    triangleCount: origin.triangleCount ?? null,
    dependencyBindings: [...(origin.dependencyBindings ?? [])].sort(compareBindings),
    dependencyStatusType: origin.dependencyStatusType,
    licenseStatusType: origin.licenseStatusType,
    licenseEvidence: [...(origin.licenseEvidence ?? [])],
    licenseDeclarations: [...(origin.licenseDeclarations ?? [])],
  };
}

// Content-derived projection of an entry. Diagnostics, unknowns and the name
// conflict marker are excluded because they are relational or advisory; every
// other field is a claim about the endpoint bytes and must survive a re-read.
export function comparableEntry(entry) {
  return {
    assetId: entry.assetId,
    displayName: entry.displayName,
    formatType: entry.formatType,
    contentDigest: entry.contentDigest,
    byteLength: entry.byteLength,
    artifactRef: entry.artifactRef,
    tags: [...(entry.tags ?? [])].sort((left, right) => compareText(left, right)),
    dependencyBindings: [...(entry.dependencyBindings ?? [])].sort(compareBindings),
    bounds: entry.bounds ?? null,
    triangleCount: entry.triangleCount ?? null,
    dependencyStatusType: entry.dependencyStatusType,
    licenseStatusType: entry.licenseStatusType,
    usabilityType: entry.usabilityType,
    licenseEvidence: [...(entry.licenseEvidence ?? [])],
    licenseDeclarations: [...(entry.licenseDeclarations ?? [])],
    origins: [...(entry.origins ?? [])].sort(compareOrigins).map(comparableOrigin),
  };
}

function assertRepositoryPort(port) {
  if (port === null || typeof port !== 'object') {
    throw new TypeError('buildAssetCatalog expects repository port objects');
  }
  if (typeof port.endpointId !== 'string' || port.endpointId.length === 0) {
    throw new TypeError('a repository port must expose a non-empty endpointId');
  }
  for (const method of ['probe', 'listDirectory', 'readFile']) {
    if (typeof port[method] !== 'function') {
      throw new TypeError(`repository port "${port.endpointId}" does not implement ${method}()`);
    }
  }
  return port;
}

// Builds the catalog. Deterministic by construction: ports are visited in
// endpointId order, every list is sorted, and no timestamp, random value or
// machine path can enter the result.
export async function buildAssetCatalog(repositories) {
  if (!Array.isArray(repositories)) {
    throw new TypeError('buildAssetCatalog expects an array of repository ports');
  }
  const ports = [];
  const seenEndpoints = new Set();
  for (const candidate of repositories) {
    const port = assertRepositoryPort(candidate);
    if (seenEndpoints.has(port.endpointId)) {
      return rejected('DuplicateEndpointId', `endpoint "${port.endpointId}" was configured twice`);
    }
    seenEndpoints.add(port.endpointId);
    ports.push(port);
  }
  ports.sort((left, right) => compareText(left.endpointId, right.endpointId));

  const catalogDiagnostics = [];
  const endpointRecords = [];
  const collected = [];

  for (const port of ports) {
    const probed = await port.probe();
    if (probed.statusType !== 'Ok') {
      // A missing or unreadable endpoint fails the build. Returning an empty
      // catalog here would report "no assets" for a bank nobody could read.
      return rejectionOf(sortDiagnostics([...probed.diagnostics, ...catalogDiagnostics]));
    }
    const scanned = await collectEndpoint(port);
    catalogDiagnostics.push(...scanned.diagnostics);
    endpointRecords.push({
      endpointId: port.endpointId,
      fileCount: scanned.filePaths.length,
      originCount: 0,
      assetCount: 0,
    });
    for (const descriptorPath of scanned.filePaths) {
      if (!descriptorPath.endsWith(DESCRIPTOR_SUFFIX)) continue;
      const resolved = await resolveOrigin(port.endpointId, scanned.reader, descriptorPath);
      if (resolved.origin === null) {
        catalogDiagnostics.push(...resolved.diagnostics);
        continue;
      }
      collected.push({ assetId: resolved.assetId, origin: resolved.origin });
    }
  }

  const groups = new Map();
  for (const item of collected) {
    if (!groups.has(item.assetId)) groups.set(item.assetId, []);
    groups.get(item.assetId).push(item);
  }

  const assets = [];
  for (const [assetId, items] of groups) {
    const ordered = [...items].sort((left, right) =>
      compareText(left.origin.descriptorRelativePath, right.origin.descriptorRelativePath),
    );
    const byLocation = new Map();
    for (const item of ordered) {
      const location = `${item.origin.endpointId}\u0000${item.origin.relativePath}`;
      if (byLocation.has(location)) {
        catalogDiagnostics.push(
          diagnostic(
            'DuplicateAssetDeclaration',
            'Warning',
            `descriptor "${item.origin.descriptorRelativePath}" under endpoint "${item.origin.endpointId}" declares a primary file already declared by "${byLocation.get(location).origin.descriptorRelativePath}"`,
          ),
        );
        continue;
      }
      byLocation.set(location, item);
    }
    assets.push(buildEntry(assetId, [...byLocation.values()].map((item) => item.origin)));
  }
  assets.sort((left, right) => compareText(left.assetId, right.assetId));

  const byDisplayName = new Map();
  for (const entry of assets) {
    if (!byDisplayName.has(entry.displayName)) byDisplayName.set(entry.displayName, []);
    byDisplayName.get(entry.displayName).push(entry);
  }
  const nameConflicts = [];
  for (const [displayName, group] of [...byDisplayName.entries()].sort((left, right) => compareText(left[0], right[0]))) {
    const assetIds = [...new Set(group.map((entry) => entry.assetId))].sort((left, right) => compareText(left, right));
    if (assetIds.length < 2) continue;
    nameConflicts.push({ displayName, assetIds });
    for (const entry of group) entry.nameConflictType = 'SameNameDifferentContent';
    for (const entry of group) {
      entry.diagnostics = dedupeDiagnostics([
        ...entry.diagnostics,
        diagnostic(
          'SameNameDifferentContent',
          'Warning',
          `another asset in this catalog shares the display name "${displayName}" with different content`,
        ),
      ]);
    }
  }

  const endpointById = new Map(endpointRecords.map((record) => [record.endpointId, record]));
  for (const entry of assets) {
    const perEndpoint = new Set();
    for (const origin of entry.origins) {
      const record = endpointById.get(origin.endpointId);
      record.originCount += 1;
      perEndpoint.add(origin.endpointId);
    }
    for (const endpointId of perEndpoint) endpointById.get(endpointId).assetCount += 1;
  }

  const body = {
    catalogVersion: CATALOG_VERSION,
    catalogSchema: CATALOG_SCHEMA,
    endpoints: endpointRecords,
    assets,
    nameConflicts,
    diagnostics: dedupeDiagnostics(catalogDiagnostics),
  };
  return ok({ ...body, catalogDigest: canonicalDigest(body) });
}

// Re-reads every recorded origin and rebuilds the entry from the endpoint bytes.
// Any difference between the rebuilt projection and the supplied entry is a
// rejection: an index that no longer describes the endpoint must not be trusted.
export async function verifyAssetEntry(entry, repositories = []) {
  if (!isPlainObject(entry)) return rejected('InvalidAssetEntry', 'the entry must be a catalog record object');
  if (typeof entry.assetId !== 'string' || !ASSET_ID_PATTERN.test(entry.assetId)) {
    return rejected('InvalidAssetEntry', 'the entry has no content derived asset identity');
  }
  if (!Array.isArray(entry.origins) || entry.origins.length === 0) {
    return rejected('InvalidAssetEntry', 'the entry has no origins to verify');
  }
  if (!Array.isArray(repositories)) {
    throw new TypeError('verifyAssetEntry expects an array of repository ports');
  }
  for (const field of ['displayName', 'formatType', 'contentDigest', 'dependencyStatusType', 'licenseStatusType', 'usabilityType']) {
    if (typeof entry[field] !== 'string' || entry[field].length === 0) {
      return rejected('InvalidAssetEntry', 'the entry must declare ' + field);
    }
  }
  if (!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0) {
    return rejected('InvalidAssetEntry', 'the entry must declare a byte length');
  }
  if (!isPlainObject(entry.artifactRef) || !Array.isArray(entry.tags)) {
    return rejected('InvalidAssetEntry', 'the entry must declare its artifact reference and its tags');
  }

  const portByEndpoint = new Map();
  for (const candidate of repositories) {
    if (candidate === null || typeof candidate !== 'object') {
      throw new TypeError('verifyAssetEntry expects repository port objects');
    }
    portByEndpoint.set(candidate.endpointId, assertRepositoryPort(candidate));
  }

  const resolvedOrigins = [];
  const seenLocations = new Set();
  const readers = new Map();
  for (const origin of entry.origins) {
    if (!isPlainObject(origin)) return rejected('InvalidAssetEntry', 'every origin must be an object');
    for (const field of ['endpointId', 'relativePath', 'descriptorRelativePath']) {
      if (typeof origin[field] !== 'string' || origin[field].length === 0) {
        return rejected('InvalidAssetEntry', `every origin must declare ${field}`);
      }
    }
    const location = `${origin.endpointId}\u0000${origin.relativePath}`;
    if (seenLocations.has(location)) return rejected('InvalidAssetEntry', 'the entry declares the same origin twice');
    seenLocations.add(location);

    const port = portByEndpoint.get(origin.endpointId);
    if (port === undefined) {
      return rejected(
        'EndpointNotProvided',
        `endpoint "${origin.endpointId}" was not supplied, so the entry cannot be verified`,
      );
    }
    if (!readers.has(port.endpointId)) {
      const probed = await port.probe();
      if (probed.statusType !== 'Ok') return rejectionOf(sortDiagnostics(probed.diagnostics));
      readers.set(port.endpointId, createEndpointReader(port));
    }
    const resolved = await resolveOrigin(origin.endpointId, readers.get(port.endpointId), origin.descriptorRelativePath);
    if (resolved.origin === null) return rejectionOf([...resolved.diagnostics]);
    if (resolved.origin.relativePath !== origin.relativePath) {
      return rejected(
        'AssetEntryChanged',
        `descriptor "${origin.descriptorRelativePath}" under endpoint "${origin.endpointId}" no longer declares "${origin.relativePath}" as its primary file`,
      );
    }
    if (resolved.assetId !== entry.assetId) {
      return rejected(
        'AssetEntryChanged',
        `the primary bytes or the dependency closure of "${origin.relativePath}" under endpoint "${origin.endpointId}" changed since the catalog was built`,
      );
    }
    resolvedOrigins.push(resolved.origin);
  }

  const rebuilt = buildEntry(entry.assetId, resolvedOrigins);
  if (canonicalDigest(comparableEntry(rebuilt)) !== canonicalDigest(comparableEntry(entry))) {
    return rejected(
      'AssetEntryChanged',
      `entry "${entry.assetId}" no longer matches the bytes and declarations of its origins`,
    );
  }

  return ok({
    assetId: entry.assetId,
    artifactRef: rebuilt.artifactRef,
    origins: rebuilt.origins.map((origin) => ({
      endpointId: origin.endpointId,
      relativePath: origin.relativePath,
      descriptorRelativePath: origin.descriptorRelativePath,
      contentDigest: origin.contentDigest,
      byteLength: origin.byteLength,
      descriptorDigest: origin.descriptorDigest,
      verified: true,
    })),
    diagnostics: rebuilt.diagnostics,
  });
}
