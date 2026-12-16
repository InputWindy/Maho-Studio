// Independent verification of a saved assembly.
//
// The assembling process is a producer, and a producer's own word is never evidence.
// Two read only Blender processes are started *after* the file was closed:
//
//   readback  C11's `readbackBlenderProject`: what the saved bytes actually contain —
//             units, collections, objects, world matrices, bounding boxes, mesh counts,
//             materials and the project's own loss report;
//   identity  `read_identity.py`: which declared part and source object every datablock
//             claims to be, read from the ident properties the assembler wrote.
//
// The verification then answers four questions the manifest asked:
//
//   1. **Is every required component there?** For every part and every declared
//      `requiredObjects` entry, the pair `(partId, sourceObjectName)` must exist. A
//      process that exits zero while a part is incomplete is exactly what this check
//      exists for, so it is reported as `MissingRequiredComponent` and never as a pass.
//   2. **Are the source parts untouched?** Every `.blend` that went in is hashed again;
//      a byte of drift is `SourcePartModified`.
//   3. **Does the assembly mean what it says?** The `semanticAssemblyDigest` is computed
//      from the two independent documents, keyed by `(partId, sourceObjectName)` and
//      sorted, so it is invariant under the order the parts were handed over in — and
//      sensitive to any real change in a transform, a bounding box, a mesh count, a
//      material or a port.
//   4. **Do the declared interfaces hold?** The connection tolerances are re-evaluated
//      against the *observed* port anchors in the saved file, not against the manifest,
//      so a part that moved is a conflict rather than a coincidence.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

import { canonicalDigest } from '../../../sdk/index.mjs';

import { createNodeProcessRunner, readbackBlenderProject, sha256File } from '../session/index.mjs';

import {
  ASSEMBLY_COLLECTION_NAME,
  AssemblyValidationError,
  resolveAssemblyPaths,
  validateAssemblySpec,
} from './manifest_schema.mjs';
import {
  ASSEMBLY_SCRIPT_NAMES,
  DEFAULT_IDENTITY_TIMEOUT_MS,
  buildAssemblyCommand,
  detectAssemblyBlender,
  failureMarkerOf,
  invokeAssemblyProcess,
} from './blender_process.mjs';
import { inspectAuthorization, inspectDeclaredSealing, inspectDiskSealing } from './assembler.mjs';
import { hierarchyFindings } from './hierarchy.mjs';
import { buildAssemblyEvidence, semanticAssemblyDigestOf } from './semantic_digest.mjs';

export const VERIFICATION_VERSION = '1.0.0';

function finding(code, subjectType, subject, message, detailType = null) {
  return { code, severityType: 'Error', subjectType, subject, message, detailType };
}

function readJsonFile(path) {
  const text = readFileSync(path, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

function uniqueCodes(findings) {
  const codes = [];
  for (const entry of findings) if (!codes.includes(entry.code)) codes.push(entry.code);
  return codes;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function scriptPathOf(roleType) {
  return join(import.meta.dirname, 'scripts', ASSEMBLY_SCRIPT_NAMES[roleType]);
}

function failedResult(statusType, code, findings, extras = {}) {
  const list = findings.length > 0 ? findings : [finding(code, 'Assembly', extras.subject ?? 'assembly', extras.message ?? code)];
  return {
    statusType,
    code,
    verificationVersion: VERIFICATION_VERSION,
    assemblyId: extras.assemblyId ?? null,
    specDigest: extras.specDigest ?? null,
    failedCodes: uniqueCodes(list),
    findings: list,
    diagnostics: list.map((entry) => ({ code: entry.code, severityType: entry.severityType ?? 'Error', message: `${entry.subject}: ${entry.message}` })),
    semanticAssemblyDigest: extras.semanticAssemblyDigest ?? null,
    correspondenceTable: extras.correspondenceTable ?? [],
    conflicts: extras.conflicts ?? [],
    resolvedConnections: extras.resolvedConnections ?? [],
    missingReport: extras.missingReport ?? null,
    sourceParts: extras.sourceParts ?? [],
    assembly: extras.assembly ?? null,
    readback: extras.readback ?? null,
    identity: extras.identity ?? null,
    readbackPath: extras.readbackPath ?? null,
    identityPath: extras.identityPath ?? null,
    commands: extras.commands ?? [],
    processResults: extras.processResults ?? [],
    durationMs: extras.durationMs ?? 0,
  };
}

/**
 * Verify a saved assembly against the manifest that produced it.
 *
 * `statusType` is `Verified` only when both independent processes agreed with the
 * manifest on completeness, identity, units, interfaces and byte identity.
 */
export async function verifyAssembly(options = {}) {
  const startedAt = Date.now();
  const specDirectory = options.specDirectory ?? process.cwd();
  const runner = options.runner ?? createNodeProcessRunner();
  const assemblyPath = options.assemblyPath;
  if (typeof assemblyPath !== 'string' || !isAbsolute(assemblyPath)) {
    throw new TypeError('verifyAssembly needs an absolute assemblyPath');
  }
  let spec;
  let specDigest;
  try {
    spec = validateAssemblySpec(options.spec);
    specDigest = canonicalDigest(spec);
  } catch (error) {
    const code = error instanceof AssemblyValidationError ? error.code : 'AssemblyInvalid';
    return failedResult('Failed', code, [], {
      message: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
    });
  }
  const resolved = resolveAssemblyPaths(spec, {
    baseDirectory: specDirectory,
    resolve: (target, baseDirectory) => (isAbsolute(target) ? target : resolvePath(baseDirectory, target)),
  });

  // verifyAssembly is also a standalone entry point. Authority comes only
  // from the caller's validated spec, never from the project under test.
  const gates = [...inspectAuthorization(resolved), ...inspectDeclaredSealing(resolved)];
  if (gates.length === 0) gates.push(...inspectDiskSealing(resolved.parts));
  if (gates.length > 0) {
    return failedResult('Failed', gates[0].code, gates, {
      assemblyId: spec.assemblyId, specDigest, durationMs: Date.now() - startedAt,
    });
  }

  // --- the source parts must still be the declared bytes -----------------------------
  const sourceFindings = [];
  const sourceParts = [];
  const beforeByPartId = options.sourceDigestBefore ?? null;
  for (const part of resolved.parts) {
    const entry = {
      partId: part.partId,
      blendPath: part.blendPath,
      absolutePath: part.absolutePath,
      declaredSha256: part.expectedSha256,
      digestBefore: isPlainObject(beforeByPartId) ? (beforeByPartId[part.partId] ?? null) : null,
      sha256: null,
      digestAfter: null,
      unchanged: false,
    };
    if (!existsSync(part.absolutePath)) {
      sourceFindings.push(
        finding('SourcePartModified', 'Part', part.partId, 'the source project no longer exists after the assembly', 'SourceMissing'),
      );
      sourceParts.push(entry);
      continue;
    }
    entry.sha256 = await sha256File(part.absolutePath);
    entry.digestAfter = entry.sha256;
    if (entry.digestBefore === null) entry.digestBefore = part.expectedSha256;
    entry.unchanged = entry.sha256 === entry.digestBefore && entry.sha256 === part.expectedSha256;
    if (!entry.unchanged) {
      sourceFindings.push(
        finding(
          'SourcePartModified',
          'Part',
          part.partId,
          `the source project was ${entry.digestBefore} before the assembly and is ${entry.sha256} after it; a source project is read only`,
          'SourceBytesChanged',
        ),
      );
    }
    sourceParts.push(entry);
  }

  if (sourceFindings.length > 0) {
    return failedResult('Failed', sourceFindings[0].code, sourceFindings, {
      assemblyId: spec.assemblyId, specDigest, sourceParts, durationMs: Date.now() - startedAt,
    });
  }

  const detection = detectAssemblyBlender({ blenderPath: options.blenderPath, environment: options.environment });
  if (detection.statusType !== 'Found') {
    return failedResult('Unavailable', 'ToolMissing', detection.diagnostics, {
      assemblyId: spec.assemblyId,
      specDigest,
      sourceParts,
      durationMs: Date.now() - startedAt,
    });
  }

  const readbackPath = options.readbackPath ?? `${assemblyPath}.readback.json`;
  const readbackRun = await readbackBlenderProject({
    blenderPath: detection.binaryPath,
    blendPath: assemblyPath,
    readbackPath,
    runner,
    environment: options.environment,
    timeoutMs: options.readbackTimeoutMs,
    signal: options.signal ?? null,
  });
  const commands = [];
  const processResults = [];
  if (readbackRun.command !== null) {
    commands.push({
      roleType: readbackRun.command.roleType,
      executablePath: readbackRun.command.executablePath,
      argv: [...readbackRun.command.argv],
      shell: readbackRun.command.shell,
    });
  }
  if (readbackRun.processResult !== null) processResults.push({ roleType: 'Readback', ...readbackRun.processResult });
  if (readbackRun.statusType === 'Unavailable') {
    return failedResult('Unavailable', 'ToolMissing', readbackRun.diagnostics, {
      assemblyId: spec.assemblyId,
      specDigest,
      sourceParts,
      readbackPath,
      commands,
      processResults,
      durationMs: Date.now() - startedAt,
    });
  }
  if (readbackRun.statusType !== 'Readable') {
    const first = readbackRun.diagnostics[0] ?? finding('ReadbackFailed', 'Project', assemblyPath, 'the independent readback failed');
    return failedResult('Failed', readbackRun.code ?? first.code, [first], {
      assemblyId: spec.assemblyId,
      specDigest,
      sourceParts,
      readback: readbackRun.readback,
      readbackPath,
      commands,
      processResults,
      durationMs: Date.now() - startedAt,
    });
  }
  const readback = readbackRun.readback;

  // --- the identity of what was saved ------------------------------------------------
  const identityPath = options.identityPath ?? `${assemblyPath}.identity.json`;
  // Never unlink a source project or another caller's file on a repeat check.
  const previous = lstatSync(identityPath, { throwIfNoEntry: false });
  if (previous) {
    let prior = null;
    if (previous.isFile() && previous.nlink === 1) {
      try {
        prior = readJsonFile(identityPath);
      } catch {
        // Foreign or partial output is retained.
      }
    }
    if (prior?.identityVersion !== '1.0.0' || prior.filePath !== assemblyPath) {
      return failedResult('Failed', 'IdentityPathInUse', [], {
        assemblyId: spec.assemblyId, specDigest, sourceParts, readback, readbackPath, commands, processResults,
        durationMs: Date.now() - startedAt,
      });
    }
    rmSync(identityPath);
  }
  const sources = JSON.stringify(resolved.parts.map((part) => ({
    partId: part.partId, absolutePath: part.absolutePath, expectedSha256: part.expectedSha256,
    expectedUnitSystem: part.expectedUnitSystem, expectedScaleLength: part.expectedScaleLength, transform: part.transform,
  })));
  const sourcesDigest = 'sha256:' + createHash('sha256').update(sources).digest('hex');
  const sourcesPath = join(dirname(readbackPath), 'sources-' + randomUUID() + '.json');
  const identityCommand = buildAssemblyCommand({
    roleType: 'Identity',
    blenderPath: detection.binaryPath,
    scriptPath: scriptPathOf('Identity'),
    arguments: [assemblyPath, identityPath, sourcesPath, sourcesDigest],
  });
  let identityInvocation;
  writeFileSync(sourcesPath, sources, { flag: 'wx', mode: 0o600 });
  try {
    identityInvocation = await invokeAssemblyProcess(runner, identityCommand, {
      environment: options.environment,
      timeoutMs: options.identityTimeoutMs ?? DEFAULT_IDENTITY_TIMEOUT_MS,
      signal: options.signal ?? null,
    });
  } finally {
    rmSync(sourcesPath, { force: true });
  }
  commands.push({
    roleType: identityCommand.roleType,
    executablePath: identityCommand.executablePath,
    argv: [...identityCommand.argv],
    shell: identityCommand.shell,
  });
  processResults.push({ roleType: 'Identity', ...identityInvocation.result });
  const identityResult = identityInvocation.result;
  let identity = null;
  if (existsSync(identityPath)) {
    try {
      identity = readJsonFile(identityPath);
    } catch {
      identity = null;
    }
  }
  const identityExtra = {
    assemblyId: spec.assemblyId,
    specDigest,
    sourceParts,
    readback,
    readbackPath,
    identityPath,
    commands,
    processResults,
    durationMs: Date.now() - startedAt,
  };
  if (identityResult.cancelled) {
    return failedResult('Cancelled', 'Cancelled', [], { ...identityExtra, identity: null });
  }
  if (identityResult.timedOut) {
    return failedResult('Failed', 'IdentityTimeout', [], {
      ...identityExtra,
      identity: null,
      message: 'the identity process exceeded its budget',
    });
  }
  if (identityResult.exitCode !== 0 || identity === null || identity.statusType !== 'Read') {
    const failureMarker = failureMarkerOf('Identity', identityResult.stdout);
    const errorType =
      (identity !== null && typeof identity.errorType === 'string' && identity.errorType) ||
      (failureMarker !== null && typeof failureMarker.errorType === 'string' && failureMarker.errorType) ||
      'IdentityReadbackFailed';
    return failedResult('Failed', errorType, [
      finding(
        errorType,
        'Assembly',
        assemblyPath,
        `the identity process could not read the saved project (exit ${String(identityResult.exitCode)}): ${String(identityResult.stderr ?? '').trim().slice(-800)}`,
      ),
    ], { ...identityExtra, identity });
  }

  // --- byte identity across all three views of the same file -------------------------
  const findings = [];
  const assemblySha256 = await sha256File(assemblyPath);
  const assemblyBytes = readback.fileBytes ?? 0;
  const byteViews = [
    { sourceType: 'Readback', digest: readback.fileSha256 },
    { sourceType: 'Identity', digest: identity.fileSha256 },
  ];
  if (typeof options.expectedAssemblySha256 === 'string') {
    byteViews.push({ sourceType: 'Assembler', digest: options.expectedAssemblySha256 });
  }
  for (const view of byteViews) {
    if (view.digest === assemblySha256) continue;
    findings.push(
      finding(
        'AssemblyContentMismatch',
        'Project',
        assemblyPath,
        `the ${view.sourceType} process hashed ${String(view.digest)} and the project on disk hashes to ${assemblySha256}`,
        `${view.sourceType}DigestDiffers`,
      ),
    );
  }
  if (identity.filePath !== undefined && readback.filePath !== undefined) {
    const samePath = String(identity.filePath).toLowerCase() === String(readback.filePath).toLowerCase();
    if (!samePath) {
      findings.push(
        finding(
          'AssemblyContentMismatch',
          'Project',
          assemblyPath,
          `the two processes opened different projects (${String(identity.filePath)} and ${String(readback.filePath)})`,
          'OpenedPathDiffers',
        ),
      );
    }
  }

  // --- the project's own record of which manifest produced it ------------------------
  if (readback.nativeManifestStatusType !== 'Present') {
    findings.push(
      finding(
        'MissingAssemblyManifest',
        'Project',
        assemblyPath,
        `the saved project records ${String(readback.nativeManifestStatusType)} assembly manifest, so its provenance cannot be checked`,
      ),
    );
  } else {
    const manifest = readback.nativeManifest ?? {};
    if (manifest.assemblyId !== spec.assemblyId) {
      findings.push(
        finding(
          'AssemblyProvenanceMismatch',
          'Project',
          assemblyPath,
          `the project records the assembly ${String(manifest.assemblyId)} and the manifest is ${spec.assemblyId}`,
          'AssemblyIdDiffers',
        ),
      );
    }
    if (manifest.specDigest !== specDigest) {
      findings.push(
        finding(
          'AssemblyProvenanceMismatch',
          'Project',
          assemblyPath,
          `the project records the manifest digest ${String(manifest.specDigest)} and the submitted manifest hashes to ${specDigest}`,
          'SpecDigestDiffers',
        ),
      );
    }
    const recordedParts = Array.isArray(manifest.partDigests) ? manifest.partDigests : [];
    for (const part of spec.parts) {
      const recorded = recordedParts.find((entry) => entry.partId === part.partId);
      if (recorded !== undefined && recorded.sha256 === part.expectedSha256) continue;
      findings.push(
        finding(
          'AssemblyProvenanceMismatch',
          'Part',
          part.partId,
          `the project records ${String(recorded?.sha256)} for the part and the manifest declares ${part.expectedSha256}`,
          'PartDigestDiffers',
        ),
      );
    }
  }

  // --- error level losses the readback itself reported -------------------------------
  for (const entry of readback.lossReport?.entries ?? []) {
    if ((entry.severityType ?? 'Error') !== 'Error') continue;
    findings.push(finding(entry.code, entry.subjectType ?? 'Project', entry.subject ?? assemblyPath, entry.message ?? entry.code));
  }

  // --- the two documents joined against the manifest ---------------------------------
  const evidence = buildAssemblyEvidence({ spec, readback, identity });
  for (const entry of evidence.findings) findings.push(entry);
  if (identity.lossReport !== undefined) {
    for (const entry of identity.lossReport?.entries ?? []) {
      if ((entry.severityType ?? 'Error') !== 'Error') continue;
      findings.push(finding(entry.code, entry.subjectType ?? 'Object', entry.subject ?? assemblyPath, entry.message ?? entry.code));
    }
  }
  findings.push(...hierarchyFindings(spec, identity, readback, sourcesDigest));
  const semanticAssemblyDigest = semanticAssemblyDigestOf(evidence.semanticDocument);

  // --- the producer's correspondence table may not outrun the evidence ---------------
  const claimedTable = Array.isArray(options.assemblySummary?.correspondenceTable)
    ? options.assemblySummary.correspondenceTable
    : null;
  if (claimedTable !== null) {
    if (claimedTable.length !== evidence.correspondenceTable.length) {
      findings.push(
        finding(
          'CorrespondenceMismatch',
          'Assembly',
          'correspondenceTable',
          `the assembling process claimed ${claimedTable.length} imported objects and the independent read proves ${evidence.correspondenceTable.length}`,
        ),
      );
    } else {
      const byStableId = new Map(evidence.correspondenceTable.map((entry) => [entry.stableId, entry]));
      for (const claim of claimedTable) {
        const proven = byStableId.get(claim.stableId);
        if (proven === undefined) {
          findings.push(
            finding('CorrespondenceMismatch', 'Object', String(claim.stableId), 'the assembling process claimed an object the independent read cannot find'),
          );
          continue;
        }
        if (proven.displayName !== claim.displayName) {
          findings.push(
            finding(
              'CorrespondenceMismatch',
              'Object',
              String(claim.stableId),
              `the assembling process claimed the display name ${String(claim.displayName)} and the project holds ${proven.displayName}`,
            ),
          );
        }
      }
    }
  }

  const assembly = {
    path: assemblyPath,
    bytes: assemblyBytes,
    sha256: assemblySha256,
    readbackSha256: readback.fileSha256 ?? null,
    identitySha256: identity.fileSha256 ?? null,
    sha256Verified: byteViews.every((view) => view.digest === assemblySha256),
    collectionName: ASSEMBLY_COLLECTION_NAME,
    blenderVersion: readback.blenderVersion ?? null,
    fileFormatType: readback.fileFormat ?? null,
  };

  const extras = {
    assemblyId: spec.assemblyId,
    specDigest,
    semanticAssemblyDigest,
    correspondenceTable: evidence.correspondenceTable,
    conflicts: evidence.conflicts,
    resolvedConnections: evidence.resolvedConnections,
    missingReport: evidence.missingReport,
    sourceParts,
    assembly,
    readback,
    identity,
    readbackPath,
    identityPath,
    commands,
    processResults,
    durationMs: Date.now() - startedAt,
  };
  if (findings.length > 0) {
    return failedResult('Failed', findings[0].code, findings, extras);
  }
  return {
    statusType: 'Verified',
    code: 'Verified',
    verificationVersion: VERIFICATION_VERSION,
    assemblyId: spec.assemblyId,
    specDigest,
    semanticAssemblyDigest,
    failedCodes: [],
    findings: [],
    diagnostics: [],
    correspondenceTable: evidence.correspondenceTable,
    conflicts: evidence.conflicts,
    resolvedConnections: evidence.resolvedConnections,
    missingReport: evidence.missingReport,
    sourceParts,
    assembly,
    readback,
    identity,
    readbackPath,
    identityPath,
    commands,
    processResults,
    durationMs: Date.now() - startedAt,
  };
}
