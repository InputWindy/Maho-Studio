// Vocabulary, closed enumerations, diagnostic codes and validation primitives for the setup
// pipeline.
//
// The setup pipeline is split into five phases that never share mutable state:
//
//   探测 discovery (C02)  ->  planning (environment/setup/planner.mjs)
//   批准 approval (host/setup/approval.mjs) -> 应用 apply (host/setup/applier.mjs)
//   复核 verify (host/setup/applier.mjs)      plus 回滚 rollback (host/setup/applier.mjs)
//
// This module is the single vocabulary those phases speak. Three rules are enforced here rather
// than at each call site:
//   * every classification field ends with `Type` and draws from a closed value set;
//   * every digest is `sha256:` over the RFC 8785 canonical form of its payload (C01);
//   * every diagnostic message is path free, because it is the only part of a setup report that
//     is designed to be quoted in a log, a ticket or a commit message.

import path from "node:path";

import { canonicalDigest } from "../../src/core/canonical.mjs";
import { DIGEST_PATTERN } from "../discovery/digest.mjs";
import { createDiagnostic } from "../discovery/schema.mjs";

// ---------------------------------------------------------------------------------------------
// Schema versions
// ---------------------------------------------------------------------------------------------

export const SETUP_SCHEMA_VERSION = "studio.setup/1.0";
export const PROFILE_SCHEMA_VERSION = "studio.setup.profile/1.0";
export const MANIFEST_SCHEMA_VERSION = "studio.setup.package-manifest/1.0";
export const PLAN_SCHEMA_VERSION = "studio.setup.plan/1.0";
export const APPROVAL_SCHEMA_VERSION = "studio.setup.approval/1.0";
export const BASELINE_SCHEMA_VERSION = "studio.setup.baseline/1.0";
export const APPLY_RESULT_SCHEMA_VERSION = "studio.setup.apply-result/1.0";
export const VERIFICATION_SCHEMA_VERSION = "studio.setup.verification/1.0";
export const ROLLBACK_RECEIPT_SCHEMA_VERSION = "studio.setup.rollback-receipt/1.0";
export const ROLLBACK_RESULT_SCHEMA_VERSION = "studio.setup.rollback-result/1.0";
export const STATE_SCHEMA_VERSION = "studio.setup.state/1.0";
export const BINDING_SCHEMA_VERSION = "studio.setup.binding/1.0";
export const RUNTIME_CONFIG_SCHEMA_VERSION = "studio.setup.runtime-config/1.0";

/**
 * The isolated state area inside the managed prefix.
 *
 * Everything the pipeline needs to resume, verify and roll back lives under one dot directory that
 * belongs to this pipeline alone, so a rollback can delete it last and leave the prefix as it was.
 */
export const SETUP_STATE_DIRECTORY_NAME = ".maho-setup";
export const SETUP_STATE_FILE_NAME = "setup-state.json";

/** Absolute state paths for one managed prefix. */
export function planStatePaths(managedPrefix) {
  const stateDirectory = path.join(managedPrefix, SETUP_STATE_DIRECTORY_NAME);
  return { stateDirectory, stateFile: path.join(stateDirectory, SETUP_STATE_FILE_NAME) };
}

// ---------------------------------------------------------------------------------------------
// Closed enumerations
// ---------------------------------------------------------------------------------------------

/** The three capability profiles a machine may be configured for. */
export const profileTypeValues = Object.freeze(["InferenceOnly", "IsolatedTraining", "Authoring3D"]);

/** What a profile component asks the setup to do. */
export const componentTypeValues = Object.freeze([
  "ManagedDirectory",
  "OfflinePackage",
  "RuntimeConfiguration",
  "ToolBinding",
]);

/**
 * Component types a request may never declare.
 *
 * A setup run configures an environment. It does not fetch model weights and it does not start a
 * training job; those are separate, explicitly authorised work orders with their own approval,
 * budget and evidence. Naming them here means a request that tries to smuggle one in is refused
 * with a specific diagnostic instead of an "unknown component type" shrug.
 */
export const forbiddenComponentTypeValues = Object.freeze([
  "ModelDownload",
  "ModelArtifact",
  "TrainingRun",
  "TrainingStart",
]);

/** How an offline package declares whether an existing tool may be reused instead. */
export const deploymentTypeValues = Object.freeze(["Auto", "Install", "Reuse"]);

/** The actions a plan may contain. There is no action that deletes or edits outside its target. */
export const actionTypeValues = Object.freeze([
  "ReuseExisting",
  "CreateManagedDirectory",
  "InstallOfflinePackage",
  "WriteRuntimeConfiguration",
  "WritePrivateBinding",
]);

export const itemStatusTypes = Object.freeze(["Ready", "Blocked", "NotReady"]);
export const planStatusTypes = Object.freeze(["Ready", "Blocked"]);
export const actionOutcomeTypes = Object.freeze(["Applied", "AlreadyApplied", "Resumed", "Reused"]);
export const applyStatusTypes = Object.freeze(["Applied", "AlreadyApplied", "Aborted"]);
export const verificationStatusTypes = Object.freeze(["Verified", "Rejected"]);
export const completenessTypes = Object.freeze(["Complete", "Partial"]);
export const checkStatusTypes = Object.freeze(["Passed", "Failed", "NotRun"]);
export const rollbackStatusTypes = Object.freeze(["RolledBack", "PartiallyRolledBack", "Rejected"]);
export const phaseTypes = Object.freeze(["Planned", "Approved", "Applying", "Applied", "Interrupted", "Aborted", "RolledBack"]);
export const stateActionStatusTypes = Object.freeze(["Pending", "Verified", "Failed"]);
export const bindingSourceTypes = Object.freeze(["DiscoveredTool", "UserBinding"]);
export const requirementTypeValues = Object.freeze([
  "ManagedDirectory",
  "RuntimeConfiguration",
  "ToolBinding",
  "ReuseExisting",
  "OfflinePackage",
]);

// ---------------------------------------------------------------------------------------------
// Diagnostic codes
// ---------------------------------------------------------------------------------------------

/**
 * Every refusal the setup pipeline can report.
 *
 * The first group is a policy refusal decided while planning: none of them can be overridden by an
 * approval, because they protect the user's own tooling. The second group is a soft gap: the item
 * is legal but the machine is not ready for it yet. The third group is plan/approval integrity.
 * The fourth group is discovered during application, when real bytes and the real filesystem are
 * finally touched.
 */
export const setupDiagnosticCodes = Object.freeze({
  protectedUserManagedTool: "ProtectedUserManagedTool",
  overwriteExistingForbidden: "OverwriteExistingForbidden",
  managedPrefixViolation: "ManagedPrefixViolation",
  licenseNotApproved: "LicenseNotApproved",
  packageSourceUnavailable: "PackageSourceUnavailable",
  insufficientDiskSpace: "InsufficientDiskSpace",
  diskSpaceUnknown: "DiskSpaceUnknown",
  trainingExecutionForbidden: "TrainingExecutionForbidden",
  modelDownloadForbidden: "ModelDownloadForbidden",
  requestInvalid: "RequestInvalid",
  existingToolNotReady: "ExistingToolNotReady",
  capabilityNotAvailable: "CapabilityNotAvailable",
  bindingTargetMissing: "BindingTargetMissing",
  reuseNotAvailable: "ReuseNotAvailable",
  planDigestMismatch: "PlanDigestMismatch",
  planBlocked: "PlanBlocked",
  approvalMissing: "ApprovalMissing",
  approvalDigestMismatch: "ApprovalDigestMismatch",
  approvalPlanDigestMismatch: "ApprovalPlanDigestMismatch",
  approvalExpired: "ApprovalExpired",
  approvalNotYetValid: "ApprovalNotYetValid",
  packageDigestMismatch: "PackageDigestMismatch",
  applyInterrupted: "ApplyInterrupted",
  stateUnreadable: "StateUnreadable",
  stateConflictsWithPlan: "StateConflictsWithPlan",
  actionContentConflict: "ActionContentConflict",
  writeFailed: "WriteFailed",
  verificationFailed: "VerificationFailed",
  rollbackReceiptInvalid: "RollbackReceiptInvalid",
  rollbackTargetOutsidePrefix: "RollbackTargetOutsidePrefix",
});

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** A record failed validation before it was used. Carries a JSON pointer, never a path. */
export class SetupValidationError extends Error {
  constructor(pointer, message) {
    super(`${pointer}: ${message}`);
    this.name = "SetupValidationError";
    this.code = "SetupValidation";
    this.pointer = pointer;
  }
}

/**
 * A phase refused to continue.
 *
 * `code` is one of `setupDiagnosticCodes`; `diagnostics` is the same path free list that the CLI
 * prints, so a caller can log the refusal without inventing wording.
 */
export class SetupPhaseError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "SetupPhaseError";
    this.code = code;
    this.diagnostics = Array.isArray(details.diagnostics) ? details.diagnostics : [];
    this.report = details.report ?? null;
    this.details = details.details ?? null;
  }
}

// ---------------------------------------------------------------------------------------------
// Primitive validators
// ---------------------------------------------------------------------------------------------

export function assertPlainObject(value, pointer, message = "must be an object") {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new SetupValidationError(pointer, message);
  }
  return value;
}

export function assertString(value, pointer, options = {}) {
  if (typeof value !== "string") throw new SetupValidationError(pointer, "must be a string");
  if (options.allowEmpty !== true && value.length === 0) {
    throw new SetupValidationError(pointer, "must not be empty");
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw new SetupValidationError(pointer, `must be at most ${options.maxLength} characters`);
  }
  if (options.pattern !== undefined && !options.pattern.test(value)) {
    throw new SetupValidationError(pointer, `must match ${String(options.pattern)}`);
  }
  return value;
}

export function assertOptionalString(value, pointer, options = {}) {
  if (value === null || value === undefined) return null;
  return assertString(value, pointer, options);
}

export function assertBoolean(value, pointer) {
  if (typeof value !== "boolean") throw new SetupValidationError(pointer, "must be a boolean");
  return value;
}

export function assertInteger(value, pointer, options = {}) {
  if (!Number.isInteger(value)) throw new SetupValidationError(pointer, "must be an integer");
  if (options.minimum !== undefined && value < options.minimum) {
    throw new SetupValidationError(pointer, `must be >= ${options.minimum}`);
  }
  if (options.maximum !== undefined && value > options.maximum) {
    throw new SetupValidationError(pointer, `must be <= ${options.maximum}`);
  }
  return value;
}

export function assertByteCount(value, pointer) {
  return assertInteger(value, pointer, { minimum: 0 });
}

export function assertOptionalByteCount(value, pointer) {
  if (value === null || value === undefined) return null;
  return assertByteCount(value, pointer);
}

export function assertEnum(value, pointer, values) {
  if (!values.includes(value)) {
    throw new SetupValidationError(pointer, `must be one of ${values.join(", ")}`);
  }
  return value;
}

export function assertDigest(value, pointer) {
  if (typeof value !== "string" || !DIGEST_PATTERN.test(value)) {
    throw new SetupValidationError(pointer, "must be a sha256: digest");
  }
  return value;
}

export function assertOptionalDigest(value, pointer) {
  if (value === null || value === undefined) return null;
  return assertDigest(value, pointer);
}

export function assertIsoTimestamp(value, pointer) {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new SetupValidationError(pointer, "must be an ISO-8601 timestamp");
  }
  return value;
}

export function assertStringArray(value, pointer, options = {}) {
  if (!Array.isArray(value)) throw new SetupValidationError(pointer, "must be an array");
  if (options.minItems !== undefined && value.length < options.minItems) {
    throw new SetupValidationError(pointer, `must contain at least ${options.minItems} item(s)`);
  }
  return value.map((item, index) => assertString(item, `${pointer}[${index}]`, options));
}

export function assertArray(value, pointer) {
  if (!Array.isArray(value)) throw new SetupValidationError(pointer, "must be an array");
  return value;
}

/**
 * Validate a path component that is always interpreted relative to the managed prefix.
 *
 * Absolute forms are rejected through `path.win32` / `path.posix` so that no drive letter, UNC
 * share or POSIX root has to appear as a literal in this file. The value is normalised to forward
 * slashes so that a plan digest is identical no matter which platform produced it.
 */
export function assertRelativeSubpath(value, pointer) {
  assertString(value, pointer, { maxLength: 1024 });
  if (path.win32.isAbsolute(value) || path.posix.isAbsolute(value)) {
    throw new SetupValidationError(pointer, "must be relative to the managed prefix");
  }
  if (value.includes(":")) {
    throw new SetupValidationError(pointer, "must not contain a volume or stream separator");
  }
  const segments = value.split(/[\\/]/);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new SetupValidationError(pointer, "must not contain empty, current or parent segments");
    }
  }
  return segments.join("/");
}

// ---------------------------------------------------------------------------------------------
// Digest and path helpers
// ---------------------------------------------------------------------------------------------

/** SHA-256 over the RFC 8785 canonical form of a setup record (C01 `canonicalDigest`). */
export function setupDigest(value) {
  return canonicalDigest(value);
}

export function isSetupDigest(value) {
  return typeof value === "string" && DIGEST_PATTERN.test(value);
}

/** First twelve hex characters of a digest, for human readable CLI output. */
export function shortSetupDigest(value) {
  return isSetupDigest(value) ? value.slice(7, 19) : "unrecorded";
}

/** True when `candidate` is `parent` itself or lives below it. */
export function isInsideDirectory(parent, candidate) {
  const parentResolved = path.resolve(parent);
  const candidateResolved = path.resolve(candidate);
  const relative = path.relative(parentResolved, candidateResolved);
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

/** Join a forward-slash subpath onto an absolute directory without ever escaping it. */
export function resolveSubpath(directory, subpath) {
  return path.join(directory, ...String(subpath).split("/"));
}

/** Compare two directory-or-file paths the way this platform compares them. */
export function samePath(left, right) {
  const leftResolved = path.resolve(left);
  const rightResolved = path.resolve(right);
  return path.relative(leftResolved, rightResolved) === "";
}

// ---------------------------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------------------------

/**
 * Build one path free diagnostic.
 *
 * The message is scanned by the discovery layer before it is returned: a setup diagnostic that
 * accidentally interpolated a directory would throw here instead of leaking into a log.
 */
export function setupDiagnostic(code, severityType, message) {
  return createDiagnostic(code, severityType, message);
}

export function hasErrorDiagnostic(diagnostics) {
  return diagnostics.some((diagnostic) => diagnostic.severityType === "Error");
}

// ---------------------------------------------------------------------------------------------
// Checkpoint state
// ---------------------------------------------------------------------------------------------

/**
 * Validate the checkpoint document that lives inside the managed prefix.
 *
 * The planner reads it to know whether a prefix already belongs to this request, and the applier
 * writes it after every action so an interrupted run can be resumed instead of restarted. Both
 * sides validate through this one function, so a hand edited or half written state file is refused
 * as a whole rather than half trusted.
 */
export function validateSetupState(input, pointer = "state") {
  const value = assertPlainObject(input, pointer, "must be a setup state document");
  if (value.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new SetupValidationError(`${pointer}.schemaVersion`, `must be "${STATE_SCHEMA_VERSION}"`);
  }
  assertString(value.planId, `${pointer}.planId`, { maxLength: 120 });
  assertDigest(value.planDigest, `${pointer}.planDigest`);
  assertDigest(value.requestDigest, `${pointer}.requestDigest`);
  assertEnum(value.profileType, `${pointer}.profileType`, profileTypeValues);
  assertString(value.managedPrefix, `${pointer}.managedPrefix`, { maxLength: 4096 });
  assertIsoTimestamp(value.createdAt, `${pointer}.createdAt`);
  assertIsoTimestamp(value.updatedAt, `${pointer}.updatedAt`);
  assertEnum(value.phaseType, `${pointer}.phaseType`, phaseTypes);
  assertArray(value.createdDirectories ?? [], `${pointer}.createdDirectories`).forEach((entry, index) => {
    const at = `${pointer}.createdDirectories[${index}]`;
    assertPlainObject(entry, at);
    assertString(entry.path, `${at}.path`, { maxLength: 4096 });
    assertInteger(entry.order, `${at}.order`, { minimum: 0 });
  });
  assertArray(value.actions, `${pointer}.actions`).forEach((action, index) => {
    const at = `${pointer}.actions[${index}]`;
    assertPlainObject(action, at);
    assertString(action.actionId, `${at}.actionId`, { maxLength: 160 });
    assertString(action.actionType, `${at}.actionType`, { maxLength: 64 });
    assertEnum(action.statusType, `${at}.statusType`, stateActionStatusTypes);
    if (action.verifiedAt !== null && action.verifiedAt !== undefined) assertIsoTimestamp(action.verifiedAt, `${at}.verifiedAt`);
    assertArray(action.createdPaths ?? [], `${at}.createdPaths`).forEach((entry, pathIndex) =>
      assertString(entry, `${at}.createdPaths[${pathIndex}]`, { maxLength: 4096 }),
    );
    assertArray(action.fileDigests ?? [], `${at}.fileDigests`).forEach((entry, fileIndex) => {
      const fileAt = `${at}.fileDigests[${fileIndex}]`;
      assertPlainObject(entry, fileAt);
      assertString(entry.path, `${fileAt}.path`, { maxLength: 4096 });
      assertDigest(entry.sha256, `${fileAt}.sha256`);
      assertByteCount(entry.bytes, `${fileAt}.bytes`);
    });
  });
  if (value.lastErrorCode !== null && value.lastErrorCode !== undefined) {
    assertString(value.lastErrorCode, `${pointer}.lastErrorCode`, { maxLength: 64 });
  }
  assertDigest(value.stateDigest, `${pointer}.stateDigest`);
  const { stateDigest, ...rest } = value;
  if (stateDigest !== setupDigest(rest)) {
    throw new SetupValidationError(`${pointer}.stateDigest`, "does not match the state content");
  }
  return value;
}
