// Public surface of the Blender multi-part assembly layer.
//
// The layer has three entry points:
//
//   assembleScene(spec)     gate the manifest and produce one isolated assembly;
//   verifyAssembly(spec)    prove the saved assembly from two independent processes;
//   assembleAndVerify(spec) both, in that order, returning the verification.
//
// `assembleScene` answers "did the declared parts get merged"; `verifyAssembly` answers
// "is the merged project what the manifest says it is". They are separate because the
// separation is the mechanism: a single call that reported its own success would be the
// failure mode this layer exists to refuse.
//
// Everything below the SDK boundary: this plugin imports `sdk/`, its own `../session/`
// sibling inside the same `blender` plugin, and Node built-ins. The process port is
// injected, so a project host can supply C09's managed runner without this layer
// learning anything about the host control plane.

export {
  ASSEMBLY_COLLECTION_NAME,
  ASSEMBLY_SCHEMA_VERSION,
  ASSEMBLY_UNIT_SYSTEMS,
  AssemblyValidationError,
  CONNECTION_CONFLICT_TYPES,
  MAX_DIRECTION_TOLERANCE_RADIANS,
  PART_ID_PATTERN,
  PRODUCER_STATUS_TYPES,
  RESERVED_PART_IDS,
  SEALED_PRODUCER_STATUS_TYPES,
  assemblySpecDigestOf,
  compareAssemblyText,
  connectionKeyOf,
  evaluateInterfaceConnections,
  partById,
  partLinearMatrix,
  portById,
  portWorldPose,
  resolveAssemblyPaths,
  rotationMatrix,
  stableIdOf,
  validateAssemblySpec,
} from './manifest_schema.mjs';

export {
  WRITE_MARKER_SOURCE_TYPES,
  detectWriteInProgressMarkers,
  writeMarkerCandidates,
} from './write_markers.mjs';

export {
  ASSEMBLY_PROJECT_ROLES,
  ASSEMBLY_SCRIPT_NAMES,
  ASSEMBLE_FAILURE_MARKER,
  AssemblyProcessError,
  DEFAULT_ASSEMBLE_TIMEOUT_MS,
  DEFAULT_IDENTITY_TIMEOUT_MS,
  IDENTITY_FAILURE_MARKER,
  buildAssemblyCommand,
  detectAssemblyBlender,
  failureMarkerOf,
  invokeAssemblyProcess,
} from './blender_process.mjs';

export {
  SEMANTIC_ASSEMBLY_VERSION,
  buildAssemblyEvidence,
  semanticAssemblyDigestOf,
} from './semantic_digest.mjs';

export {
  ASSEMBLE_REQUEST_VERSION,
  ASSEMBLY_GATE_TYPES,
  assembleScene,
  inspectAuthorization,
  inspectDeclaredSealing,
  inspectDiskSealing,
  inspectPartDigests,
  inspectUnitsAndInterfaces,
} from './assembler.mjs';

export { VERIFICATION_VERSION, verifyAssembly } from './verifier.mjs';

// `export { x } from './y.mjs'` re-exports without binding `x` here, so the composition
// helper below imports the two entry points it actually calls.
import { assembleScene } from './assembler.mjs';
import { verifyAssembly } from './verifier.mjs';

/**
 * Assemble and then verify, without ever letting the first step speak for the second.
 *
 * A gate refusal or an unavailable tool returns the assembly result with no
 * verification at all; a produced assembly is always verified, and the returned
 * `statusType` is the verification's.
 */
export async function assembleAndVerify(options = {}) {
  const assembly = await assembleScene(options);
  if (assembly.statusType !== 'Assembled') {
    return {
      statusType: assembly.statusType,
      code: assembly.code,
      assembly,
      verification: null,
      semanticAssemblyDigest: null,
      correspondenceTable: [],
      conflicts: assembly.conflicts ?? [],
      missingReport: null,
    };
  }
  const sourceDigestBefore = {};
  for (const part of assembly.sourceParts) sourceDigestBefore[part.partId] = part.sha256;
  const verification = await verifyAssembly({
    spec: options.spec,
    specDirectory: options.specDirectory,
    assemblyPath: assembly.targetPath,
    expectedAssemblySha256: assembly.targetSha256,
    assemblySummary: assembly.summary,
    sourceDigestBefore,
    runner: options.runner,
    blenderPath: options.blenderPath,
    environment: options.environment,
    timeoutMs: options.readbackTimeoutMs,
    readbackTimeoutMs: options.readbackTimeoutMs,
    identityTimeoutMs: options.identityTimeoutMs,
    readbackPath: options.readbackPath,
    identityPath: options.identityPath,
    signal: options.signal,
  });
  return {
    statusType: verification.statusType,
    code: verification.code,
    assembly,
    verification,
    semanticAssemblyDigest: verification.semanticAssemblyDigest,
    correspondenceTable: verification.correspondenceTable,
    conflicts: verification.conflicts,
    missingReport: verification.missingReport,
  };
}
