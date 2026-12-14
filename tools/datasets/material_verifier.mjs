/**
 * Index and original-material verification.
 *
 * Two very different claims live here and must never be conflated:
 *
 *   - "the index is consistent" 閳?catalog references are well formed, rounds
 *     resolve, inventory aggregates agree, and every curated reference is
 *     declared. This needs no original bytes and is reported as
 *     `UnverifiedNoRawMaterials` whenever the raw tree is absent.
 *   - "the originals were verified" 閳?every declared reference exists inside
 *     the material root, no symbolic link escapes it, and the streamed SHA-256
 *     of each file matches the declared digest byte for byte. Only this earns
 *     `Verified`.
 *
 * A clone that only carries the catalog can therefore reach `PassIndexOnly`
 * but never pretend the bytes were checked.
 */

import path from 'node:path';

import {
  SEVERITY_TYPE,
  SHA256_HEX_PATTERN,
  addDiagnostic,
  describePath,
  readJsonlFileStrict,
  resolveContainedPath,
  resolveRealDirectory,
  sha256File,
  validateRelativePathSyntax,
  walkFiles,
} from './parsers.mjs';

/** Material tree directory name inside a group directory. */
export const RAW_DIRECTORY_NAME = 'raw';

/** Local inventory path relative to a group directory. */
export const INVENTORY_RELATIVE_PATH = 'local/inventory.jsonl';

/** Honest labels for how far a group was verified. */
export const RAW_VERIFICATION_TYPE = Object.freeze({
  UNVERIFIED: 'UnverifiedNoRawMaterials',
  VERIFIED: 'Verified',
  FAILED: 'VerificationFailed',
});

const UNVERIFIED_SCOPE_REFERENCE = 'referenceDigests';
const UNVERIFIED_SCOPE_ROUND_FRAMES = 'roundFrames';
const UNVERIFIED_SCOPE_INVENTORY_MANIFEST = 'inventoryManifest';
const UNVERIFIED_SCOPE_INVENTORY_ENTRIES = 'inventoryEntries';
const UNVERIFIED_SCOPE_RAW_FILE_SET = 'rawFileSet';

const ITEM_TYPE_RAW_REFERENCE = 'RawReference';
const ITEM_TYPE_INVENTORY_ENTRY = 'InventoryEntry';
const ITEM_TYPE_RAW_MATERIAL_TREE = 'RawMaterialTree';
const ITEM_TYPE_INVENTORY_MANIFEST = 'InventoryManifest';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function joinReference(directory, fileName) {
  const trimmed = typeof directory === 'string' ? directory.replace(/\/+$/, '') : directory;
  return `${trimmed}/${fileName}`;
}

function recordCheck(checks, checkType, statusType, itemCount, failureCount) {
  checks.push({ checkType, statusType, itemCount, failureCount });
}

function buildUnverifiedScope(flags) {
  const scope = [UNVERIFIED_SCOPE_REFERENCE, UNVERIFIED_SCOPE_ROUND_FRAMES];
  if (flags.inventoryPresent) {
    scope.push(UNVERIFIED_SCOPE_INVENTORY_MANIFEST, UNVERIFIED_SCOPE_INVENTORY_ENTRIES);
  }
  if (flags.verifyFullInventory) {
    scope.push(UNVERIFIED_SCOPE_RAW_FILE_SET);
  }
  return scope;
}

/**
 * Verify one baseline group.
 *
 * @param {object} baseline loaded baseline record
 * @param {object} context shared verification context
 * @returns {Promise<object>} the material section of the group report
 */
async function verifyBaselineGroup(baseline, context) {
  const { datasetRootReal, materialsRootReal, verifyFullInventory, diagnostics } = context;
  const groupId = baseline.directoryName;
  const groupDiagnosticStart = diagnostics.length;

  const indexChecks = [];
  const materialChecks = [];
  const missingItems = [];

  const catalog = baseline.catalogOk ? baseline.catalog : null;
  const materialsDirectory =
    materialsRootReal === null
      ? path.join(datasetRootReal, 'baselines', baseline.directoryName)
      : path.join(materialsRootReal, baseline.directoryName);
  const materialsReal = resolveRealDirectory(materialsDirectory);
  const rawDirectory = path.join(materialsDirectory, RAW_DIRECTORY_NAME);
  const rawReal = resolveRealDirectory(rawDirectory);
  const inventoryFile = path.join(materialsDirectory, INVENTORY_RELATIVE_PATH.split('/').join(path.sep));
  const inventoryInfo = describePath(inventoryFile);
  const inventoryPresent = inventoryInfo.isFile;

  if (materialsReal === null || rawReal === null) {
    addDiagnostic(diagnostics, {
      code: 'RawMaterialsAbsent',
      severityType: SEVERITY_TYPE.WARNING,
      message:
        'original material bytes are not available for this group; only the index, the splits and the curated references were verified',
      location: { groupId, path: RAW_DIRECTORY_NAME },
    });
  }

  // -------------------------------------------------------------------------
  // Index checks: everything that can be decided from the catalog alone.
  // -------------------------------------------------------------------------
  let references = null;
  let referenceKeyCount = 0;
  let referenceProblemCount = 0;

  if (catalog === null) {
    recordCheck(indexChecks, 'CatalogReferences', 'Skipped', 0, 0);
    recordCheck(indexChecks, 'CatalogRounds', 'Skipped', 0, 0);
    recordCheck(indexChecks, 'CatalogArchives', 'Skipped', 0, 0);
    recordCheck(indexChecks, 'CatalogCases', 'Skipped', 0, 0);
  } else {
    if (isPlainObject(catalog.references)) {
      references = catalog.references;
      for (const referencePath of Object.keys(references)) {
        referenceKeyCount += 1;
        const syntax = validateRelativePathSyntax(referencePath, { allowTrailingSlash: false });
        if (!syntax.ok) {
          referenceProblemCount += 1;
          addDiagnostic(diagnostics, {
            code: 'OutOfBoundsReference',
            message: `catalog reference "${referencePath}" is not a safe relative path (${syntax.reason}); ${syntax.detail}`,
            location: { groupId, file: baseline.catalogFile, path: referencePath, reason: syntax.reason },
          });
          continue;
        }
        const declaredDigest = references[referencePath];
        if (typeof declaredDigest !== 'string' || !SHA256_HEX_PATTERN.test(declaredDigest)) {
          referenceProblemCount += 1;
          addDiagnostic(diagnostics, {
            code: 'InvalidDigestFormat',
            message: `catalog reference "${referencePath}" must declare a lowercase 64-character SHA-256 digest`,
            location: { groupId, file: baseline.catalogFile, path: referencePath },
          });
        }
      }
      recordCheck(indexChecks, 'CatalogReferences', referenceProblemCount === 0 ? 'Passed' : 'Failed', referenceKeyCount, referenceProblemCount);
    } else {
      recordCheck(indexChecks, 'CatalogReferences', 'Failed', 0, 1);
      addDiagnostic(diagnostics, {
        code: 'InvalidCatalogShape',
        message: 'catalog must carry a "references" object mapping relative paths to SHA-256 digests',
        location: { groupId, file: baseline.catalogFile, fieldName: 'references' },
      });
    }

    // Rounds: every declared frame must be a reference.
    const rounds = Array.isArray(catalog.rounds) ? catalog.rounds : [];
    let frameCount = 0;
    let frameProblemCount = 0;
    if (!Array.isArray(catalog.rounds)) {
      addDiagnostic(diagnostics, {
        code: 'InvalidCatalogShape',
        message: 'catalog must carry a "rounds" array',
        location: { groupId, file: baseline.catalogFile, fieldName: 'rounds' },
      });
      recordCheck(indexChecks, 'CatalogRounds', 'Failed', 0, 1);
    } else {
      for (const round of rounds) {
        if (!isPlainObject(round)) {
          frameProblemCount += 1;
          addDiagnostic(diagnostics, {
            code: 'InvalidCatalogShape',
            message: 'each entry of "rounds" must be an object',
            location: { groupId, file: baseline.catalogFile, fieldName: 'rounds' },
          });
          continue;
        }
        const directorySyntax = validateRelativePathSyntax(round.directory, { allowTrailingSlash: true });
        if (!directorySyntax.ok) {
          frameProblemCount += 1;
          addDiagnostic(diagnostics, {
            code: 'OutOfBoundsReference',
            message: `round directory ${JSON.stringify(round.directory)} is not a safe relative path (${directorySyntax.reason})`,
            location: { groupId, file: baseline.catalogFile, path: round.directory, reason: directorySyntax.reason },
          });
          continue;
        }
        const frames = Array.isArray(round.frames) ? round.frames : [];
        for (const frame of frames) {
          frameCount += 1;
          if (!isNonEmptyString(frame)) {
            frameProblemCount += 1;
            addDiagnostic(diagnostics, {
              code: 'InvalidCatalogShape',
              message: 'each frame entry must be a non-empty string',
              location: { groupId, file: baseline.catalogFile, fieldName: 'frames' },
            });
            continue;
          }
          const frameReference = joinReference(round.directory, frame);
          const frameSyntax = validateRelativePathSyntax(frameReference, { allowTrailingSlash: false });
          if (!frameSyntax.ok) {
            frameProblemCount += 1;
            addDiagnostic(diagnostics, {
              code: 'OutOfBoundsReference',
              message: `round frame reference "${frameReference}" is not a safe relative path (${frameSyntax.reason})`,
              location: { groupId, file: baseline.catalogFile, path: frameReference, reason: frameSyntax.reason },
            });
            continue;
          }
          if (references !== null && !Object.hasOwn(references, frameReference)) {
            frameProblemCount += 1;
            addDiagnostic(diagnostics, {
              code: 'RoundFrameMissingReference',
              message: `round frame "${frameReference}" is not declared in the catalog "references" dictionary`,
              location: { groupId, file: baseline.catalogFile, path: frameReference },
            });
          }
        }
      }
      recordCheck(indexChecks, 'CatalogRounds', frameProblemCount === 0 ? 'Passed' : 'Failed', frameCount, frameProblemCount);
    }

    // Archives: aggregate accounting that the inventory must reproduce.
    let archiveFiles = 0;
    let archiveBytes = 0;
    let archiveProblemCount = 0;
    const archives = Array.isArray(catalog.archives) ? catalog.archives : [];
    if (!Array.isArray(catalog.archives)) {
      addDiagnostic(diagnostics, {
        code: 'InvalidCatalogShape',
        message: 'catalog must carry an "archives" array',
        location: { groupId, file: baseline.catalogFile, fieldName: 'archives' },
      });
      archiveProblemCount += 1;
    }
    for (const archive of archives) {
      if (!isPlainObject(archive) || !isNonNegativeInteger(archive.files) || !isNonNegativeInteger(archive.bytes)) {
        archiveProblemCount += 1;
        addDiagnostic(diagnostics, {
          code: 'InvalidCatalogShape',
          message: 'each archive entry must carry non-negative integer "files" and "bytes" values',
          location: { groupId, file: baseline.catalogFile, fieldName: 'archives' },
        });
        continue;
      }
      const directorySyntax = validateRelativePathSyntax(archive.directory, { allowTrailingSlash: true });
      if (!directorySyntax.ok) {
        archiveProblemCount += 1;
        addDiagnostic(diagnostics, {
          code: 'OutOfBoundsReference',
          message: `archive directory ${JSON.stringify(archive.directory)} is not a safe relative path (${directorySyntax.reason})`,
          location: { groupId, file: baseline.catalogFile, path: archive.directory, reason: directorySyntax.reason },
        });
        continue;
      }
      archiveFiles += archive.files;
      archiveBytes += archive.bytes;
    }
    recordCheck(indexChecks, 'CatalogArchives', archiveProblemCount === 0 ? 'Passed' : 'Failed', archives.length, archiveProblemCount);

    // Cases: unique non-empty identifiers.
    let caseProblemCount = 0;
    const caseIds = Array.isArray(catalog.cases) ? catalog.cases : [];
    if (!Array.isArray(catalog.cases)) {
      caseProblemCount += 1;
      addDiagnostic(diagnostics, {
        code: 'InvalidCatalogShape',
        message: 'catalog must carry a "cases" array',
        location: { groupId, file: baseline.catalogFile, fieldName: 'cases' },
      });
    }
    const seenCaseIds = new Set();
    for (const caseId of caseIds) {
      if (!isNonEmptyString(caseId)) {
        caseProblemCount += 1;
        addDiagnostic(diagnostics, {
          code: 'InvalidCatalogShape',
          message: 'each case identifier must be a non-empty string',
          location: { groupId, file: baseline.catalogFile, fieldName: 'cases' },
        });
        continue;
      }
      if (seenCaseIds.has(caseId)) {
        caseProblemCount += 1;
        addDiagnostic(diagnostics, {
          code: 'DuplicateCatalogCase',
          message: `case "${caseId}" is declared more than once in the catalog`,
          location: { groupId, file: baseline.catalogFile, caseId },
        });
      }
      seenCaseIds.add(caseId);
    }
    recordCheck(indexChecks, 'CatalogCases', caseProblemCount === 0 ? 'Passed' : 'Failed', caseIds.length, caseProblemCount);
  }

  // -------------------------------------------------------------------------
  // Inventory manifest: its own digest is checkable without any original byte.
  // -------------------------------------------------------------------------
  let inventoryVerified = false;
  let inventoryEntries = [];
  let inventoryEntryCount = 0;
  let inventoryManifestFailureCount = 0;
  let inventoryEntryFailureCount = 0;

  if (!inventoryPresent) {
    if (catalog !== null && isNonEmptyString(catalog.inventorySha256)) {
      addDiagnostic(diagnostics, {
        code: 'InventoryAbsent',
        severityType: SEVERITY_TYPE.WARNING,
        message: `catalog declares inventorySha256 but ${INVENTORY_RELATIVE_PATH} is not present locally; per-file accounting cannot be checked`,
        location: { groupId, path: INVENTORY_RELATIVE_PATH },
      });
      missingItems.push({ itemType: ITEM_TYPE_INVENTORY_MANIFEST, itemPath: INVENTORY_RELATIVE_PATH });
    }
  } else if (catalog !== null) {
    const declaredInventoryDigest = isNonEmptyString(catalog.inventorySha256) ? catalog.inventorySha256 : null;
    if (declaredInventoryDigest === null || !SHA256_HEX_PATTERN.test(declaredInventoryDigest)) {
      inventoryManifestFailureCount += 1;
      addDiagnostic(diagnostics, {
        code: 'InventoryDigestUndeclared',
        severityType: SEVERITY_TYPE.WARNING,
        message: 'the local inventory exists but the catalog does not declare a valid inventorySha256, so the manifest cannot be trusted',
        location: { groupId, file: inventoryFile, fieldName: 'inventorySha256' },
      });
    } else {
      const actualInventoryDigest = await sha256File(inventoryFile);
      if (actualInventoryDigest !== declaredInventoryDigest) {
        inventoryManifestFailureCount += 1;
        addDiagnostic(diagnostics, {
          code: 'InventoryDigestMismatch',
          message: `streamed SHA-256 of ${INVENTORY_RELATIVE_PATH} is ${actualInventoryDigest} but the catalog declares ${declaredInventoryDigest}`,
          location: {
            groupId,
            file: inventoryFile,
            expectedDigest: declaredInventoryDigest,
            actualDigest: actualInventoryDigest,
          },
        });
      } else {
        inventoryVerified = true;
      }
    }

    const inventoryRead = readJsonlFileStrict(inventoryFile, {
      diagnostics,
      location: { file: inventoryFile, groupId },
    });
    inventoryEntries = inventoryRead.records.map((record) => ({ value: record.value, lineNumber: record.lineNumber }));
    inventoryEntryCount = inventoryEntries.length;

    const rawPrefix = `${RAW_DIRECTORY_NAME}/`;
    let rawScopedCount = 0;
    let rawScopedBytes = 0;

    for (const entry of inventoryEntries) {
      const value = entry.value;
      const entryLocation = { file: inventoryFile, line: entry.lineNumber, groupId };

      if (!isPlainObject(value)) {
        inventoryEntryFailureCount += 1;
        addDiagnostic(diagnostics, {
          code: 'InvalidInventoryEntry',
          message: `inventory line ${entry.lineNumber} must be a JSON object`,
          location: entryLocation,
        });
        continue;
      }
      if (!isNonEmptyString(value.path)) {
        inventoryEntryFailureCount += 1;
        addDiagnostic(diagnostics, {
          code: 'InvalidInventoryEntry',
          message: `inventory line ${entry.lineNumber} must carry a non-empty "path"`,
          location: { ...entryLocation, fieldName: 'path' },
        });
        continue;
      }
      if (!isNonNegativeInteger(value.bytes)) {
        inventoryEntryFailureCount += 1;
        addDiagnostic(diagnostics, {
          code: 'InvalidInventoryEntry',
          message: `inventory line ${entry.lineNumber} must carry a non-negative integer "bytes"`,
          location: { ...entryLocation, path: value.path, fieldName: 'bytes' },
        });
        continue;
      }

      const syntax = validateRelativePathSyntax(value.path, { allowTrailingSlash: false });
      if (!syntax.ok) {
        inventoryEntryFailureCount += 1;
        addDiagnostic(diagnostics, {
          code: 'OutOfBoundsReference',
          message: `inventory path "${value.path}" is not a safe relative path (${syntax.reason}); ${syntax.detail}`,
          location: { ...entryLocation, path: value.path, reason: syntax.reason },
        });
        continue;
      }

      if (value.path.startsWith(rawPrefix)) {
        rawScopedCount += 1;
        rawScopedBytes += value.bytes;
      }

      if (materialsReal === null) {
        continue;
      }

      const contained = resolveContainedPath(materialsReal, value.path);
      if (!contained.ok) {
        inventoryEntryFailureCount += 1;
        addDiagnostic(diagnostics, {
          code: 'OutOfBoundsReference',
          message: `inventory path "${value.path}" resolves outside the group material directory (${contained.reason})`,
          location: { ...entryLocation, path: value.path, reason: contained.reason },
        });
        continue;
      }

      const entryStats = describePath(contained.absolutePath);
      if (!entryStats.exists || !entryStats.isFile) {
        inventoryEntryFailureCount += 1;
        missingItems.push({ itemType: ITEM_TYPE_INVENTORY_ENTRY, itemPath: value.path });
        addDiagnostic(diagnostics, {
          code: 'InventoryEntryMissing',
          message: `inventory path "${value.path}" does not exist as a regular file in the material directory`,
          location: { ...entryLocation, path: value.path },
        });
        continue;
      }

      if (entryStats.size !== value.bytes) {
        inventoryEntryFailureCount += 1;
        addDiagnostic(diagnostics, {
          code: 'InventoryEntryByteMismatch',
          message: `inventory declares ${value.bytes} bytes for "${value.path}" but the file holds ${entryStats.size}`,
          location: { ...entryLocation, path: value.path, expectedBytes: value.bytes, actualBytes: entryStats.size },
        });
      }

      if (verifyFullInventory) {
        if (!isNonEmptyString(value.sha256) || !SHA256_HEX_PATTERN.test(value.sha256)) {
          inventoryEntryFailureCount += 1;
          addDiagnostic(diagnostics, {
            code: 'MissingInventoryEntryDigest',
            message: `full inventory verification requires a lowercase 64-character SHA-256 for "${value.path}"`,
            location: { ...entryLocation, path: value.path, fieldName: 'sha256' },
          });
        } else {
          const actualDigest = await sha256File(contained.absolutePath);
          if (actualDigest !== value.sha256) {
            inventoryEntryFailureCount += 1;
            addDiagnostic(diagnostics, {
              code: 'InventoryEntryDigestMismatch',
              message: `streamed SHA-256 of "${value.path}" is ${actualDigest} but the inventory declares ${value.sha256}`,
              location: { ...entryLocation, path: value.path, expectedDigest: value.sha256, actualDigest },
            });
          }
        }
      }
    }

    // Aggregate accounting: the raw-scoped inventory must reproduce the
    // catalog archive totals exactly.
    let archiveFiles = 0;
    let archiveBytes = 0;
    let archiveAggregatesKnown = true;
    const archives = Array.isArray(catalog.archives) ? catalog.archives : [];
    for (const archive of archives) {
      if (!isPlainObject(archive) || !isNonNegativeInteger(archive.files) || !isNonNegativeInteger(archive.bytes)) {
        archiveAggregatesKnown = false;
        continue;
      }
      archiveFiles += archive.files;
      archiveBytes += archive.bytes;
    }

    if (rawScopedCount === 0 && archiveFiles > 0) {
      addDiagnostic(diagnostics, {
        code: 'ArchivesAggregateUnverifiable',
        severityType: SEVERITY_TYPE.WARNING,
        message: `no inventory entry is recorded under "${rawPrefix}"; the catalog archive totals cannot be reproduced`,
        location: { groupId, file: inventoryFile },
      });
    } else if (archiveAggregatesKnown && (rawScopedCount !== archiveFiles || rawScopedBytes !== archiveBytes)) {
      inventoryEntryFailureCount += 1;
      addDiagnostic(diagnostics, {
        code: 'ArchivesAggregateMismatch',
        message: `inventory records ${rawScopedCount} raw files / ${rawScopedBytes} bytes while the catalog archives declare ${archiveFiles} files / ${archiveBytes} bytes`,
        location: {
          groupId,
          file: inventoryFile,
          expectedFiles: archiveFiles,
          expectedBytes: archiveBytes,
          actualFiles: rawScopedCount,
          actualBytes: rawScopedBytes,
        },
      });
    }

    recordCheck(
      materialChecks,
      'InventoryManifest',
      inventoryVerified ? 'Passed' : 'Failed',
      inventoryEntryCount,
      inventoryManifestFailureCount,
    );
    recordCheck(
      materialChecks,
      'InventoryEntries',
      inventoryEntryFailureCount === 0 ? 'Passed' : 'Failed',
      inventoryEntryCount,
      inventoryEntryFailureCount,
    );
  }

  if (!materialChecks.some((check) => check.checkType === 'InventoryManifest')) {
    recordCheck(materialChecks, 'InventoryManifest', 'Skipped', 0, 0);
    recordCheck(materialChecks, 'InventoryEntries', 'Skipped', 0, 0);
  }

  // -------------------------------------------------------------------------
  // Original bytes: only possible when the raw tree exists.
  // -------------------------------------------------------------------------
  const referenceResultByPath = new Map();
  let referencesChecked = 0;
  let referencesMatched = 0;
  let referenceFailureCount = 0;
  let roundFramesVerified = false;

  if (rawReal === null) {
    recordCheck(materialChecks, 'ReferenceDigests', 'Skipped', referenceKeyCount, 0);
    recordCheck(materialChecks, 'RoundFrames', 'Skipped', 0, 0);
    if (verifyFullInventory) {
      recordCheck(materialChecks, 'RawFileSet', 'Skipped', 0, 0);
    }
  } else if (references === null) {
    recordCheck(materialChecks, 'ReferenceDigests', 'Skipped', 0, 0);
    recordCheck(materialChecks, 'RoundFrames', 'Skipped', 0, 0);
    if (verifyFullInventory) {
      recordCheck(materialChecks, 'RawFileSet', 'Skipped', 0, 0);
    }
  } else {
    for (const referencePath of Object.keys(references)) {
      const syntax = validateRelativePathSyntax(referencePath, { allowTrailingSlash: false });
      if (!syntax.ok) {
        referenceResultByPath.set(referencePath, 'Unsafe');
        continue;
      }
      referencesChecked += 1;
      const contained = resolveContainedPath(rawReal, referencePath);
      if (!contained.ok) {
        referenceFailureCount += 1;
        referenceResultByPath.set(referencePath, 'Unsafe');
        addDiagnostic(diagnostics, {
          code: 'OutOfBoundsReference',
          message: `catalog reference "${referencePath}" resolves outside the raw material root (${contained.reason})`,
          location: { groupId, file: baseline.catalogFile, path: referencePath, reason: contained.reason },
        });
        continue;
      }

      const stats = describePath(contained.absolutePath);
      if (!stats.exists || !stats.isFile) {
        referenceFailureCount += 1;
        referenceResultByPath.set(referencePath, 'Missing');
        missingItems.push({ itemType: ITEM_TYPE_RAW_REFERENCE, itemPath: referencePath });
        addDiagnostic(diagnostics, {
          code: 'MissingRawReference',
          message: `catalog reference "${referencePath}" is absent from the raw material root`,
          location: { groupId, file: baseline.catalogFile, path: referencePath },
        });
        continue;
      }

      const declaredDigest = references[referencePath];
      if (typeof declaredDigest !== 'string' || !SHA256_HEX_PATTERN.test(declaredDigest)) {
        referenceFailureCount += 1;
        referenceResultByPath.set(referencePath, 'InvalidDigest');
        continue;
      }

      const actualDigest = await sha256File(contained.absolutePath);
      if (actualDigest !== declaredDigest) {
        referenceFailureCount += 1;
        referenceResultByPath.set(referencePath, 'Mismatch');
        addDiagnostic(diagnostics, {
          code: 'ReferenceDigestMismatch',
          message: `streamed SHA-256 of "${referencePath}" is ${actualDigest} but the catalog declares ${declaredDigest}`,
          location: {
            groupId,
            file: baseline.catalogFile,
            path: referencePath,
            expectedDigest: declaredDigest,
            actualDigest,
          },
        });
        continue;
      }
      referencesMatched += 1;
      referenceResultByPath.set(referencePath, 'Matched');
    }

    recordCheck(
      materialChecks,
      'ReferenceDigests',
      referenceFailureCount === 0 ? 'Passed' : 'Failed',
      referencesChecked,
      referenceFailureCount,
    );

    // Round frames are a subset of the references; this check makes the
    // dependency explicit instead of hiding it inside the digest loop.
    let frameCount = 0;
    let frameFailureCount = 0;
    const rounds = Array.isArray(catalog.rounds) ? catalog.rounds : [];
    for (const round of rounds) {
      if (!isPlainObject(round) || !Array.isArray(round.frames)) {
        continue;
      }
      for (const frame of round.frames) {
        frameCount += 1;
        if (!isNonEmptyString(frame)) {
          frameFailureCount += 1;
          continue;
        }
        const frameReference = joinReference(round.directory, frame);
        const result = referenceResultByPath.get(frameReference);
        if (result !== 'Matched') {
          frameFailureCount += 1;
        }
      }
    }
    roundFramesVerified = frameCount > 0 && frameFailureCount === 0;
    recordCheck(materialChecks, 'RoundFrames', frameFailureCount === 0 ? 'Passed' : 'Failed', frameCount, frameFailureCount);

    if (verifyFullInventory) {
      const declaredPaths = new Set();
      for (const entry of inventoryEntries) {
        const value = entry.value;
        if (isPlainObject(value) && isNonEmptyString(value.path)) {
          declaredPaths.add(value.path);
        }
      }
      const rawPrefix = `${RAW_DIRECTORY_NAME}/`;
      const inventoryScopeUsable =
        declaredPaths.size === 0 || [...declaredPaths].some((entryPath) => entryPath.startsWith(rawPrefix));

      if (!inventoryPresent || !inventoryScopeUsable) {
        recordCheck(materialChecks, 'RawFileSet', 'Skipped', 0, 0);
        addDiagnostic(diagnostics, {
          code: 'RawFileSetUnverifiable',
          severityType: SEVERITY_TYPE.WARNING,
          message: 'the full raw file set cannot be compared because no usable inventory scope is available',
          location: { groupId, path: RAW_DIRECTORY_NAME },
        });
      } else {
        const walk = walkFiles(rawDirectory);
        let rawFileCount = 0;
        let unregisteredCount = 0;
        if (!walk.ok) {
          unregisteredCount += 1;
          addDiagnostic(diagnostics, {
            code: 'UnreadableRawDirectory',
            message: `the raw material tree cannot be enumerated (${walk.errorCode})`,
            location: { groupId, path: walk.failedPath ?? RAW_DIRECTORY_NAME },
          });
        }
        for (const file of walk.files) {
          rawFileCount += 1;
          const groupRelativePath = `${rawPrefix}${file.relativePath}`;
          if (!declaredPaths.has(groupRelativePath)) {
            unregisteredCount += 1;
            addDiagnostic(diagnostics, {
              code: 'UnregisteredRawFile',
              message: `raw file "${groupRelativePath}" is present but not declared in the local inventory`,
              location: { groupId, path: groupRelativePath },
            });
          }
        }
        recordCheck(materialChecks, 'RawFileSet', unregisteredCount === 0 ? 'Passed' : 'Failed', rawFileCount, unregisteredCount);
      }
    }
  }

  if (rawReal === null) {
    missingItems.push({ itemType: ITEM_TYPE_RAW_MATERIAL_TREE, itemPath: RAW_DIRECTORY_NAME });
  }

  const groupBlockingCount = diagnostics
    .slice(groupDiagnosticStart)
    .filter((entry) => entry.severityType === SEVERITY_TYPE.BLOCKING).length;

  let rawVerificationType;
  if (catalog === null) {
    rawVerificationType = RAW_VERIFICATION_TYPE.FAILED;
  } else if (rawReal === null) {
    rawVerificationType = RAW_VERIFICATION_TYPE.UNVERIFIED;
  } else if (groupBlockingCount > 0) {
    rawVerificationType = RAW_VERIFICATION_TYPE.FAILED;
  } else {
    rawVerificationType = RAW_VERIFICATION_TYPE.VERIFIED;
  }

  const unverifiedScope =
    rawVerificationType === RAW_VERIFICATION_TYPE.VERIFIED
      ? []
      : buildUnverifiedScope({ inventoryPresent, verifyFullInventory });

  const usableScope = {
    scopeType:
      rawVerificationType === RAW_VERIFICATION_TYPE.VERIFIED
        ? 'IndexAndRawMaterials'
        : rawVerificationType === RAW_VERIFICATION_TYPE.UNVERIFIED
          ? 'IndexOnly'
          : 'Blocked',
    referencesVerified: rawVerificationType === RAW_VERIFICATION_TYPE.VERIFIED,
    roundFramesVerified: rawVerificationType === RAW_VERIFICATION_TYPE.VERIFIED && roundFramesVerified,
    inventoryVerified,
    rawFileSetVerified:
      rawVerificationType === RAW_VERIFICATION_TYPE.VERIFIED &&
      verifyFullInventory &&
      materialChecks.some((check) => check.checkType === 'RawFileSet' && check.statusType === 'Passed'),
  };

  return {
    groupId,
    rawVerificationType,
    indexChecks,
    materialChecks,
    missingItems,
    unverifiedScope,
    usableScope,
    rawMaterialsPresent: rawReal !== null,
    inventoryPresent,
    referenceCount: referenceKeyCount,
    referencesChecked,
    referencesMatched,
    inventoryEntryCount,
    caseCount: catalog !== null && Array.isArray(catalog.cases) ? catalog.cases.length : 0,
    roundCount: catalog !== null && Array.isArray(catalog.rounds) ? catalog.rounds.length : 0,
    archiveCount: catalog !== null && Array.isArray(catalog.archives) ? catalog.archives.length : 0,
  };
}

/**
 * Verify the index and, when present, the original material bytes of every group.
 *
 * @param {{baselines: Array<object>, datasetRootReal: string,
 *   materialsRootReal: string|null, verifyFullInventory: boolean,
 *   diagnostics: Array<object>}} input
 * @returns {Promise<{ok: boolean, groups: Array<object>}>}
 */
export async function verifyMaterials(input) {
  const { baselines, diagnostics } = input;
  const diagnosticStart = diagnostics.length;
  const groups = [];

  for (const baseline of baselines) {
    groups.push(await verifyBaselineGroup(baseline, input));
  }

  const hasBlocking = diagnostics
    .slice(diagnosticStart)
    .some((entry) => entry.severityType === SEVERITY_TYPE.BLOCKING);

  return { ok: !hasBlocking, groups };
}
