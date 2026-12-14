// Pre-flight gates and the assembling process.
//
// Four gates run in a fixed order, and each one is a *refusal*, not a repair:
//
//   1. Sealing        a part that is not `Sealed`/`Confirmed`, has no seal digest, or
//                     whose directory carries a live lock / half-finished write marker
//                     is refused with `UnsealedOrInProgressPart`;
//   2. Part digest    the bytes on disk must hash to the declared `expectedSha256`, or
//                     the part is a different part than the one declared
//                     (`PartDigestMismatch`);
//   3. Authorization  only parts named in `allowedPartIds` may enter, and a protected
//                     part whose content moved away from its protected baseline — in
//                     the declaration or on disk — is `UnauthorizedProtectedRewrite`;
//   4. Units and interfaces
//                     a part declared in another unit system or scale is refused
//                     (`UnitMismatch`) instead of being silently scaled, and every
//                     declared connection is evaluated against the declared transforms.
//                     An unsatisfiable interface is reported as `InterfaceConflict` and
//                     handed back: this layer must never nudge a part into place.
//
// Only when all four gates pass is a Blender process started. That ordering is visible
// in the result (`blockingGateType` is the gate of the first finding, `findings` carry
// every gate's reasons, `commands` stays empty), and in the fact that the output
// directory is not even created — a refused assembly leaves nothing behind to be
// mistaken for a candidate.
//
// Sealing is the one gate that short-circuits: it reads a document that may still be
// unsealed, so nothing later can be trusted to be shaped like a manifest yet. The other
// three run together and report everything they found, in gate order, because a producer
// fixing a manifest should see all of its problems in one answer.
//
// What the assembling process itself proves is deliberately small: it verified the bytes
// and the units again (they can change between the gate and the process), it imported
// what was there, and it saved a *new* project. Whether the result is complete and
// semantically the declared assembly is `verifier.mjs`'s question, answered by two
// independent read only processes.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';

import { canonicalDigest, canonicalize } from '../../../sdk/index.mjs';

import { createNodeProcessRunner, sha256File } from '../session/index.mjs';

import {
  ASSEMBLY_COLLECTION_NAME,
  AssemblyValidationError,
  SEALED_PRODUCER_STATUS_TYPES,
  evaluateInterfaceConnections,
  resolveAssemblyPaths,
  validateAssemblySpec,
} from './manifest_schema.mjs';
import {
  ASSEMBLY_SCRIPT_NAMES,
  DEFAULT_ASSEMBLE_TIMEOUT_MS,
  buildAssemblyCommand,
  detectAssemblyBlender,
  failureMarkerOf,
  invokeAssemblyProcess,
} from './blender_process.mjs';
import { detectWriteInProgressMarkers } from './write_markers.mjs';

export const ASSEMBLE_REQUEST_VERSION = '1.0.0';
export const ASSEMBLY_GATE_TYPES = Object.freeze(['Sealing', 'PartDigest', 'Authorization', 'UnitAndInterface']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function finding(code, subjectType, subject, message, detailType = null, gateType = null) {
  return { code, severityType: 'Error', subjectType, subject, message, detailType, gateType };
}

function ensureDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function readJsonFile(path) {
  const text = readFileSync(path, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

function bytesOf(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function diagnosticOf(entry) {
  return { code: entry.code, severityType: entry.severityType ?? 'Error', message: `${entry.subject}: ${entry.message}` };
}

function uniqueCodes(findings) {
  const codes = [];
  for (const entry of findings) if (!codes.includes(entry.code)) codes.push(entry.code);
  return codes;
}

function scriptPathOf(roleType) {
  return join(import.meta.dirname, 'scripts', ASSEMBLY_SCRIPT_NAMES[roleType]);
}

// ---------------------------------------------------------------------------------------------
// Gate 1 - sealing
// ---------------------------------------------------------------------------------------------

/**
 * Read the declared sealing state without trusting the document's shape.
 *
 * This runs before schema validation on purpose: an unsealed part is a *producer* fact,
 * and the producer has to receive "your part is still in progress" with its part id, not
 * a generic schema complaint about the field next to it. Every offender is reported, not
 * just the first one.
 */
export function inspectDeclaredSealing(spec) {
  const findings = [];
  const parts = isPlainObject(spec) && Array.isArray(spec.parts) ? spec.parts : [];
  for (const [index, part] of parts.entries()) {
    const partId = isPlainObject(part) && typeof part.partId === 'string' ? part.partId : `parts[${index}]`;
    if (!isPlainObject(part)) {
      findings.push(finding('AssemblySchema', 'Part', partId, 'a part declaration must be an object', null, 'Sealing'));
      continue;
    }
    if (!SEALED_PRODUCER_STATUS_TYPES.includes(part.producerStatusType)) {
      findings.push(
        finding(
          'UnsealedOrInProgressPart',
          'Part',
          partId,
          `the producer status is ${JSON.stringify(part.producerStatusType)}; only ${SEALED_PRODUCER_STATUS_TYPES.join(' or ')} parts may be assembled`,
          'ProducerStatusNotSealed',
          'Sealing',
        ),
      );
      continue;
    }
    if (part.sealDigest === undefined || part.sealDigest === null) {
      findings.push(
        finding(
          'UnsealedOrInProgressPart',
          'Part',
          partId,
          'the part carries no seal digest, so the bytes the producer sealed cannot be identified',
          'SealDigestMissing',
          'Sealing',
        ),
      );
      continue;
    }
    if (typeof part.expectedSha256 === 'string' && part.sealDigest !== part.expectedSha256) {
      findings.push(
        finding(
          'UnsealedOrInProgressPart',
          'Part',
          partId,
          `the seal digest ${part.sealDigest} is not the digest the assembly declares (${part.expectedSha256})`,
          'SealDigestMismatch',
          'Sealing',
        ),
      );
    }
  }
  return findings;
}

/** Resolve the declared part locations defensively, for the disk level gates. */
function declaredPartPaths(spec, baseDirectory) {
  const parts = isPlainObject(spec) && Array.isArray(spec.parts) ? spec.parts : [];
  const resolved = [];
  for (const part of parts) {
    if (!isPlainObject(part) || typeof part.blendPath !== 'string' || part.blendPath.length === 0) continue;
    const absolutePath = isAbsolute(part.blendPath) ? part.blendPath : resolvePath(baseDirectory, part.blendPath);
    resolved.push({ partId: typeof part.partId === 'string' ? part.partId : absolutePath, absolutePath });
  }
  return resolved;
}

/** Refuse a part whose directory still carries a lock or a half-finished write marker. */
export function inspectDiskSealing(parts) {
  const findings = [];
  for (const part of parts) {
    const markerReport = detectWriteInProgressMarkers(part.absolutePath);
    if (markerReport.statusType === 'Clear') continue;
    if (markerReport.statusType === 'Unreadable') {
      findings.push(
        finding('PartUnreadable', 'Part', part.partId, markerReport.diagnostics[0].message, 'DirectoryUnreadable', 'Sealing'),
      );
      continue;
    }
    const names = markerReport.markers.map((entry) => `${entry.markerName} (${entry.sourceType})`);
    findings.push(
      finding(
        'UnsealedOrInProgressPart',
        'Part',
        part.partId,
        `the part is still being written: ${names.join(', ')} next to the project`,
        'WriteInProgressMarker',
        'Sealing',
      ),
    );
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Gate 2 - part digests
// ---------------------------------------------------------------------------------------------

/**
 * Hash every declared part and compare it with the declaration.
 *
 * The manifest says which bytes belong to which part; a part whose bytes changed is not
 * the part the manifest authorized, even when the file still opens.
 */
export async function inspectPartDigests(spec) {
  const findings = [];
  const sourceParts = [];
  // Two part ids over one project would append the same objects twice and present the
  // duplicate as a legitimate second part. The schema refuses an identical declared path;
  // an absolute/relative or case alias is only visible once the paths are resolved.
  const byResolvedPath = new Map();
  for (const part of spec.parts) {
    const key = resolvePath(part.absolutePath).toLowerCase();
    const owner = byResolvedPath.get(key);
    if (owner === undefined) byResolvedPath.set(key, part.partId);
    else {
      findings.push(
        finding(
          'AssemblyPartPath',
          'Part',
          part.partId,
          `the parts ${owner} and ${part.partId} resolve to the same source project; a project is one part`,
          'DuplicateSourceProject',
          'PartDigest',
        ),
      );
    }
  }
  for (const part of spec.parts) {
    if (!existsSync(part.absolutePath)) {
      findings.push(
        finding('PartMissing', 'Part', part.partId, `the declared part project ${part.blendPath} does not exist`, 'FileMissing', 'PartDigest'),
      );
      sourceParts.push({
        partId: part.partId,
        blendPath: part.blendPath,
        absolutePath: part.absolutePath,
        expectedSha256: part.expectedSha256,
        sha256: null,
        bytes: 0,
        protectedPart: spec.authorization.protectedPartIds.includes(part.partId),
      });
      continue;
    }
    const sha256 = await sha256File(part.absolutePath);
    const bytes = bytesOf(part.absolutePath);
    sourceParts.push({
      partId: part.partId,
      blendPath: part.blendPath,
      absolutePath: part.absolutePath,
      expectedSha256: part.expectedSha256,
      sha256,
      bytes,
      protectedPart: spec.authorization.protectedPartIds.includes(part.partId),
    });
    if (sha256 !== part.expectedSha256) {
      findings.push(
        finding(
          'PartDigestMismatch',
          'Part',
          part.partId,
          `the part project hashes to ${sha256} and the manifest declares ${part.expectedSha256}`,
          'DeclaredDigestDiffers',
          'PartDigest',
        ),
      );
    }
  }
  return { findings, sourceParts };
}

// ---------------------------------------------------------------------------------------------
// Gate 3 - authorization and protected parts
// ---------------------------------------------------------------------------------------------

/**
 * Refuse an unauthorized part, and refuse any change to a protected retention item.
 *
 * `allowOverwriteProtected` is pinned to `false` by the schema, so there is no authorized
 * path that moves a protected part away from its baseline. A protected part is therefore
 * compared in three directions — the declared digest, the seal digest and the bytes on
 * disk — and each deviation names the same fact from a different place: the manifest, the
 * producer's seal, or the file itself.
 */
export function inspectAuthorization(spec, sourceParts = []) {
  const findings = [];
  const allowed = new Set(spec.authorization.allowedPartIds);
  for (const part of spec.parts) {
    if (allowed.has(part.partId)) continue;
    findings.push(
      finding(
        'PartNotAuthorized',
        'Part',
        part.partId,
        `the grant ${spec.authorization.grantId} does not authorize the part ${part.partId}`,
        'PartOutsideAllowedSet',
        'Authorization',
      ),
    );
  }
  const diskShaById = new Map(sourceParts.map((entry) => [entry.partId, entry.sha256]));
  for (const protectedPart of spec.protectedParts) {
    const part = spec.parts.find((entry) => entry.partId === protectedPart.partId);
    if (part === undefined) continue;
    if (part.expectedSha256 !== protectedPart.baselineSha256) {
      findings.push(
        finding(
          'UnauthorizedProtectedRewrite',
          'Part',
          part.partId,
          `the protected part would be replaced: the manifest declares ${part.expectedSha256} and the protected baseline is ${protectedPart.baselineSha256}`,
          'ProtectedDigestDeviation',
          'Authorization',
        ),
      );
    }
    if (typeof part.sealDigest === 'string' && part.sealDigest !== protectedPart.baselineSha256) {
      findings.push(
        finding(
          'UnauthorizedProtectedRewrite',
          'Part',
          part.partId,
          `the protected part is sealed over a different revision (${part.sealDigest}) than its protected baseline`,
          'ProtectedSealDeviation',
          'Authorization',
        ),
      );
    }
    const diskSha256 = diskShaById.get(part.partId) ?? null;
    if (diskSha256 !== null && diskSha256 !== protectedPart.baselineSha256) {
      findings.push(
        finding(
          'UnauthorizedProtectedRewrite',
          'Part',
          part.partId,
          `the protected part bytes on disk are ${diskSha256} and its protected baseline revision is ${protectedPart.baselineSha256}`,
          'ProtectedBytesChanged',
          'Authorization',
        ),
      );
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Gate 4 - units and interfaces
// ---------------------------------------------------------------------------------------------

/**
 * Refuse a part produced in another unit system or scale, and evaluate every interface.
 *
 * A unit mismatch is never repaired by scaling the part: the part was authored with a
 * meaning, and rescaling it silently changes the size of everything inside it. The
 * assembly reports the mismatch and hands it back.
 */
export function inspectUnitsAndInterfaces(spec) {
  const findings = [];
  for (const part of spec.parts) {
    if (part.expectedUnitSystem !== spec.unitSystem) {
      findings.push(
        finding(
          'UnitMismatch',
          'Part',
          part.partId,
          `the part declares the unit system ${part.expectedUnitSystem} and the assembly is ${spec.unitSystem}`,
          'UnitSystemDiffers',
          'UnitAndInterface',
        ),
      );
    }
    const tolerance = 1e-12 * Math.max(1, Math.abs(spec.scaleLength));
    if (Math.abs(part.expectedScaleLength - spec.scaleLength) > tolerance) {
      findings.push(
        finding(
          'UnitMismatch',
          'Part',
          part.partId,
          `the part declares the scale ${part.expectedScaleLength} and the assembly is ${spec.scaleLength}`,
          'ScaleLengthDiffers',
          'UnitAndInterface',
        ),
      );
    }
  }
  const interfaces = evaluateInterfaceConnections(spec);
  const conflicts = interfaces.conflicts.map((conflict) => ({ ...conflict, gateType: 'UnitAndInterface' }));
  for (const conflict of conflicts) findings.push(conflict);
  return { findings, conflicts, resolvedConnections: interfaces.resolved };
}

// ---------------------------------------------------------------------------------------------
// Request document
// ---------------------------------------------------------------------------------------------

function assembleRequestDocument(spec, options) {
  return {
    requestVersion: ASSEMBLE_REQUEST_VERSION,
    assemblyId: spec.assemblyId,
    specDigest: options.specDigest,
    outputPath: options.outputPath,
    assemblyCollectionName: ASSEMBLY_COLLECTION_NAME,
    unitSystem: spec.unitSystem,
    scaleLength: spec.scaleLength,
    parts: spec.parts.map((part) => ({
      partId: part.partId,
      blendPath: part.absolutePath,
      expectedSha256: part.expectedSha256,
      expectedUnitSystem: part.expectedUnitSystem,
      expectedScaleLength: part.expectedScaleLength,
      transform: part.transform,
      requiredObjects: part.requiredObjects,
      interfacePorts: part.interfacePorts,
      allowDuplicateNames: part.allowDuplicateNames,
      protectedPart: spec.authorization.protectedPartIds.includes(part.partId),
    })),
    protectedPartIds: spec.authorization.protectedPartIds,
    connections: spec.connections,
  };
}

function failureResult(statusType, code, findings, extras = {}) {
  const list = findings.length > 0 ? findings : [finding(code, 'Assembly', extras.subject ?? 'assembly', extras.message ?? code, null, extras.blockingGateType ?? null)];
  const blockingGateType = extras.blockingGateType ?? list[0].gateType ?? null;
  return {
    statusType,
    code,
    blockingGateType,
    assemblyId: extras.assemblyId ?? null,
    specDigest: extras.specDigest ?? null,
    failedCodes: uniqueCodes(list),
    findings: list,
    diagnostics: list.map(diagnosticOf),
    conflicts: extras.conflicts ?? [],
    resolvedConnections: extras.resolvedConnections ?? [],
    sourceParts: extras.sourceParts ?? [],
    correspondenceTable: [],
    assembly: null,
    targetPath: null,
    targetBytes: 0,
    targetSha256: null,
    summary: extras.summary ?? null,
    blenderDetection: extras.blenderDetection ?? null,
    commands: extras.commands ?? [],
    processResults: extras.processResults ?? [],
    durationMs: extras.durationMs ?? 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------------------------

/**
 * Assemble the declared parts into one isolated project.
 *
 * `statusType` is `Assembled` only when every gate passed, the assembling process exited
 * zero, and the saved bytes hash to what that process reported. It says nothing about
 * completeness — `verifyAssembly` answers that from an independent process.
 */
export async function assembleScene(options = {}) {
  const startedAt = Date.now();
  const startedAtUtc = new Date().toISOString();
  const specDirectory = options.specDirectory ?? process.cwd();
  const runner = options.runner ?? createNodeProcessRunner();

  // --- gate 1: is this part sealed at all? -------------------------------------------
  const sealingFindings = [...inspectDeclaredSealing(options.spec)];
  sealingFindings.push(...inspectDiskSealing(declaredPartPaths(options.spec, specDirectory)));
  if (sealingFindings.length > 0) {
    return failureResult('Failed', sealingFindings[0].code, sealingFindings, {
      blockingGateType: 'Sealing',
      durationMs: Date.now() - startedAt,
    });
  }

  let spec;
  let specDigest;
  try {
    spec = validateAssemblySpec(options.spec);
    specDigest = canonicalDigest(spec);
  } catch (error) {
    const code = error instanceof AssemblyValidationError ? error.code : 'AssemblyInvalid';
    return failureResult('Failed', code, [], {
      message: error instanceof Error ? error.message : String(error),
      blockingGateType: 'Sealing',
      durationMs: Date.now() - startedAt,
    });
  }
  const resolved = resolveAssemblyPaths(spec, {
    baseDirectory: specDirectory,
    resolve: (target, baseDirectory) => (isAbsolute(target) ? target : resolvePath(baseDirectory, target)),
  });

  // --- gates 2 to 4: bytes, authority, units and interfaces --------------------------
  const digestGate = await inspectPartDigests(resolved);
  const authorizationFindings = inspectAuthorization(resolved, digestGate.sourceParts);
  const unitGate = inspectUnitsAndInterfaces(resolved);
  const findings = [...digestGate.findings, ...authorizationFindings, ...unitGate.findings];
  if (findings.length > 0) {
    return failureResult('Failed', findings[0].code, findings, {
      assemblyId: spec.assemblyId,
      specDigest,
      sourceParts: digestGate.sourceParts,
      conflicts: unitGate.conflicts,
      resolvedConnections: unitGate.resolvedConnections,
      durationMs: Date.now() - startedAt,
    });
  }

  // --- the tool has to exist before anything is written ------------------------------
  const detection = detectAssemblyBlender({ blenderPath: options.blenderPath, environment: options.environment });
  if (detection.statusType !== 'Found') {
    return failureResult('Unavailable', 'ToolMissing', detection.diagnostics, {
      assemblyId: spec.assemblyId,
      specDigest,
      sourceParts: digestGate.sourceParts,
      blenderDetection: detection,
      durationMs: Date.now() - startedAt,
    });
  }

  const outputDirectory = options.outputDirectory;
  if (typeof outputDirectory !== 'string' || !isAbsolute(outputDirectory)) {
    throw new TypeError('assembleScene needs an absolute outputDirectory');
  }
  const outputPath = join(outputDirectory, options.outputFileName ?? 'assembly.blend');
  for (const part of resolved.parts) {
    if (resolvePath(part.absolutePath).toLowerCase() !== resolvePath(outputPath).toLowerCase()) continue;
    return failureResult(
      'Failed',
      'PartOverwriteRefused',
      [
        finding(
          'PartOverwriteRefused',
          'Part',
          part.partId,
          'the assembly target is one of its own source parts; a source project is read only',
          'TargetIsSource',
        ),
      ],
      { assemblyId: spec.assemblyId, specDigest, sourceParts: digestGate.sourceParts, durationMs: Date.now() - startedAt },
    );
  }

  ensureDirectory(outputDirectory);
  const requestPath = join(outputDirectory, 'assemble-request.json');
  const summaryPath = join(outputDirectory, 'assemble-summary.json');
  const requestDocument = assembleRequestDocument(resolved, { specDigest, outputPath });
  writeFileSync(requestPath, `${canonicalize(requestDocument)}\n`, { encoding: 'utf8' });
  rmSync(summaryPath, { force: true });

  const command = buildAssemblyCommand({
    roleType: 'Assemble',
    blenderPath: detection.binaryPath,
    scriptPath: scriptPathOf('Assemble'),
    arguments: [requestPath, summaryPath],
    workingDirectory: outputDirectory,
  });
  const invocation = await invokeAssemblyProcess(runner, command, {
    workingDirectory: outputDirectory,
    environment: options.environment,
    timeoutMs: options.timeoutMs ?? DEFAULT_ASSEMBLE_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  const result = invocation.result;
  const commands = [{ roleType: command.roleType, executablePath: command.executablePath, argv: [...command.argv], shell: command.shell }];
  const processResults = [{ roleType: 'Assemble', ...result }];
  const extra = {
    assemblyId: spec.assemblyId,
    specDigest,
    sourceParts: digestGate.sourceParts,
    blenderDetection: detection,
    commands,
    processResults,
    durationMs: Date.now() - startedAt,
  };

  let summary = null;
  if (existsSync(summaryPath)) {
    try {
      summary = readJsonFile(summaryPath);
    } catch {
      summary = null;
    }
  }
  const reported = summary !== null && isPlainObject(summary) ? summary : null;
  if (result.cancelled) return failureResult('Cancelled', 'Cancelled', [], { ...extra, summary: reported });
  if (result.timedOut) {
    return failureResult('Failed', 'AssembleTimeout', [], {
      ...extra,
      summary: reported,
      message: `the assembling process exceeded its ${String(options.timeoutMs ?? DEFAULT_ASSEMBLE_TIMEOUT_MS)} ms budget`,
    });
  }
  if (result.exitCode !== 0 || reported === null || reported.statusType !== 'Assembled') {
    const failureMarker = failureMarkerOf('Assemble', result.stdout);
    const errorType =
      (reported !== null && typeof reported.errorType === 'string' && reported.errorType) ||
      (failureMarker !== null && typeof failureMarker.errorType === 'string' && failureMarker.errorType) ||
      'AssembleFailed';
    const message =
      (reported !== null && Array.isArray(reported.diagnostics) && reported.diagnostics[0]?.message) ||
      `the assembling process exited ${String(result.exitCode)}: ${String(result.stderr ?? '').trim().slice(-1200)}`;
    return failureResult('Failed', errorType, [], {
      ...extra,
      summary: reported,
      subject: reported?.stage ?? 'assemble',
      message,
    });
  }

  if (reported.specDigest !== specDigest) {
    return failureResult('Failed', 'AssembleSummaryMismatch', [], {
      ...extra,
      summary: reported,
      message: 'the assembling process reports a different manifest digest than the one submitted',
    });
  }
  if (!existsSync(outputPath)) {
    return failureResult('Failed', 'AssembleSummaryMismatch', [], {
      ...extra,
      summary: reported,
      message: 'the assembling process reported success but saved no project',
    });
  }
  const targetSha256 = await sha256File(outputPath);
  const targetBytes = bytesOf(outputPath);
  if (reported.outputSha256 !== targetSha256 || reported.outputBytes !== targetBytes) {
    return failureResult('Failed', 'AssembleSummaryMismatch', [], {
      ...extra,
      summary: reported,
      message: 'the saved project does not hash to what the assembling process reported',
    });
  }

  // A source project is an input. If its bytes moved while the assembly ran, the assembly
  // was built from something other than the verified inputs.
  const changed = [];
  for (const sourcePart of digestGate.sourceParts) {
    if (sourcePart.sha256 === null) continue;
    const after = await sha256File(sourcePart.absolutePath);
    if (after === sourcePart.sha256) continue;
    changed.push({ ...sourcePart, sha256After: after });
  }
  if (changed.length > 0) {
    const findingsAfter = changed.map((entry) =>
      finding(
        'SourcePartModified',
        'Part',
        entry.partId,
        `the source project changed from ${entry.sha256} to ${entry.sha256After} while the assembly ran`,
        'SourceBytesChanged',
      ),
    );
    return failureResult('Failed', findingsAfter[0].code, findingsAfter, {
      ...extra,
      summary: reported,
      sourceParts: changed,
    });
  }

  return {
    statusType: 'Assembled',
    code: 'Assembled',
    blockingGateType: null,
    assemblyId: spec.assemblyId,
    specDigest,
    unitSystem: spec.unitSystem,
    scaleLength: spec.scaleLength,
    failedCodes: [],
    findings: [],
    diagnostics: [],
    conflicts: [],
    resolvedConnections: unitGate.resolvedConnections,
    sourceParts: digestGate.sourceParts,
    parts: Array.isArray(reported.parts) ? reported.parts : [],
    correspondenceTable: Array.isArray(reported.correspondenceTable) ? reported.correspondenceTable : [],
    duplicateNameGroups: Array.isArray(reported.duplicateNameGroups) ? reported.duplicateNameGroups : [],
    warnings: Array.isArray(reported.warnings) ? reported.warnings : [],
    assembly: {
      path: outputPath,
      bytes: targetBytes,
      sha256: targetSha256,
      sha256Verified: true,
      collectionName: ASSEMBLY_COLLECTION_NAME,
      blenderVersion: reported.blenderVersion ?? null,
    },
    targetPath: outputPath,
    targetBytes,
    targetSha256,
    summary: reported,
    blenderDetection: detection,
    commands,
    processResults,
    startedAtUtc,
    completedAtUtc: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
  };
}
