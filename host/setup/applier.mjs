// Apply, verify and rollback phases.
//
// Everything that touches this machine's filesystem lives in this module, and it touches only one
// place: the managed prefix named by the approved plan. The order of operations is fixed:
//
//   1. re-seal the plan and re-verify the approval                (nothing written)
//   2. re-check the managed prefix policy                          (nothing written)
//   3. record a baseline: environment variables, the user's own tool bindings and the prefix
//   4. verify every package payload byte for byte                  (nothing written)
//   5. create the isolated state area and write a checkpoint per action
//   6. verify the result with a completely independent pass
//
// Steps 1 to 4 must all pass before step 5 creates anything, which is why a tampered payload can
// never leave a half installed prefix behind.
//
// Idempotence has two independent guards: the checkpoint says an action is done, and the bytes on
// disk are hashed again before the action is skipped. A resumed run therefore neither rewrites nor
// deletes what an earlier run produced.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";

import { canonicalJson, sha256FileSync, sha256Text } from "../../environment/discovery/digest.mjs";
import {
  APPLY_RESULT_SCHEMA_VERSION,
  BASELINE_SCHEMA_VERSION,
  ROLLBACK_RECEIPT_SCHEMA_VERSION,
  ROLLBACK_RESULT_SCHEMA_VERSION,
  STATE_SCHEMA_VERSION,
  SetupPhaseError,
  SetupValidationError,
  VERIFICATION_SCHEMA_VERSION,
  assertArray,
  assertByteCount,
  assertDigest,
  assertInteger,
  assertIsoTimestamp,
  assertOptionalDigest,
  assertOptionalString,
  assertPlainObject,
  assertString,
  assertStringArray,
  planStatePaths,
  setupDiagnostic,
  setupDiagnosticCodes,
  setupDigest,
  validateSetupState,
} from "../../environment/setup/schema.mjs";
import { assertPlanIntegrity, findManagedPrefixViolation } from "../../environment/setup/planner.mjs";
import { verifyApproval } from "./approval.mjs";

/** Environment variables that change how a tool is resolved, so their digest belongs in a baseline. */
export const BASELINE_ENVIRONMENT_VARIABLE_NAMES = Object.freeze([
  "CONDA_PREFIX",
  "HOME",
  "MAHO_PROBE_EXTRA_PATHS",
  "PATH",
  "PATHEXT",
  "PYTHONPATH",
  "SystemRoot",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "VIRTUAL_ENV",
]);

/** Bounds so a baseline over a huge prefix still returns promptly and says that it truncated. */
const SNAPSHOT_ENTRY_LIMIT = 5000;
const SNAPSHOT_BYTE_LIMIT = 256 * 1024 * 1024;

/** The check types a verification report can carry. */
export const verificationCheckTypeValues = Object.freeze([
  "PlanDigest",
  "ResultBinding",
  "ReusedToolDigest",
  "ManagedDirectoryPresent",
  "PackageFileDigest",
  "RuntimeConfigurationReadable",
  "PrivateBindingReadable",
  "UserManagedTools",
  "EnvironmentVariables",
  "NotReadyItem",
]);

const CHECK_TYPE_BY_ACTION = Object.freeze({
  ReuseExisting: "ReusedToolDigest",
  CreateManagedDirectory: "ManagedDirectoryPresent",
  InstallOfflinePackage: "PackageFileDigest",
  WriteRuntimeConfiguration: "RuntimeConfigurationReadable",
  WritePrivateBinding: "PrivateBindingReadable",
});

function byText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isDirectorySync(candidate) {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isRegularFileSync(candidate) {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isInsideDirectory(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function refusal(code, message, details = {}) {
  return new SetupPhaseError(code, message, {
    diagnostics: [setupDiagnostic(code, "Error", message)],
    ...details,
  });
}

// ---------------------------------------------------------------------------------------------
// Baseline snapshot
// ---------------------------------------------------------------------------------------------

function summarizeDirectory(directory) {
  if (!existsSync(directory) || !isDirectorySync(directory)) {
    return { exists: false, entryCount: 0, bytes: 0, subtreeDigest: null, truncated: false };
  }
  const entries = [];
  let bytes = 0;
  let truncated = false;
  const walk = (current, relative) => {
    if (entries.length >= SNAPSHOT_ENTRY_LIMIT || bytes >= SNAPSHOT_BYTE_LIMIT) {
      truncated = true;
      return;
    }
    let children;
    try {
      children = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    children.sort((left, right) => byText(left.name, right.name));
    for (const child of children) {
      const childRelative = relative === "" ? child.name : `${relative}/${child.name}`;
      const absolute = path.join(current, child.name);
      if (child.isDirectory()) {
        entries.push({ path: childRelative, entryType: "Directory", bytes: 0, sha256: null });
        walk(absolute, childRelative);
      } else if (child.isFile()) {
        let size = 0;
        try {
          size = statSync(absolute).size;
        } catch {
          size = 0;
        }
        let digest = null;
        try {
          digest = sha256FileSync(absolute);
        } catch {
          digest = null;
        }
        bytes += size;
        entries.push({ path: childRelative, entryType: "File", bytes: size, sha256: digest });
      } else {
        entries.push({ path: childRelative, entryType: "Other", bytes: 0, sha256: null });
      }
      if (entries.length >= SNAPSHOT_ENTRY_LIMIT || bytes >= SNAPSHOT_BYTE_LIMIT) {
        truncated = true;
        break;
      }
    }
  };
  walk(directory, "");
  entries.sort((left, right) => byText(left.path, right.path));
  return {
    exists: true,
    entryCount: entries.length,
    bytes,
    subtreeDigest: setupDigest(entries),
    truncated,
  };
}

/**
 * Capture what must not change: the environment a tool resolution depends on, the user's own tool
 * bindings and the current content of the managed prefix.
 *
 * The captured document is the reference a rollback is compared against. Only the environment
 * digest and the user managed tool digest are expected to survive an apply/rollback cycle; the
 * prefix digest is expected to change while the install exists.
 */
export function captureEnvironmentSnapshot(options = {}) {
  const environment = options.environment ?? process.env;
  const capturedAt = options.now ?? new Date().toISOString();
  const variables = {};
  for (const name of BASELINE_ENVIRONMENT_VARIABLE_NAMES) {
    variables[name] = typeof environment[name] === "string" ? environment[name] : null;
  }
  const environmentDigest = setupDigest({
    variableNames: [...BASELINE_ENVIRONMENT_VARIABLE_NAMES],
    variables,
  });

  const managedPrefix = options.managedPrefix === undefined || options.managedPrefix === null
    ? null
    : String(options.managedPrefix);
  const prefixSummary = managedPrefix === null
    ? { exists: false, entryCount: 0, bytes: 0, subtreeDigest: null, truncated: false }
    : summarizeDirectory(managedPrefix);

  const bindings = Array.isArray(options.userManagedBindings) ? options.userManagedBindings : [];
  const userManagedTools = bindings
    .map((tool) => {
      const executablePath = typeof tool.executablePath === "string" ? tool.executablePath : null;
      const recordedDigest = typeof tool.executableDigest === "string" ? tool.executableDigest : null;
      let currentDigest = null;
      if (executablePath !== null && isRegularFileSync(executablePath)) {
        try {
          currentDigest = sha256FileSync(executablePath);
        } catch {
          currentDigest = null;
        }
      }
      return {
        logicalId: String(tool.logicalId),
        managementType: typeof tool.managementType === "string" ? tool.managementType : "UserManaged",
        version: typeof tool.version === "string" ? tool.version : null,
        executablePath,
        recordedDigest,
        currentDigest,
        unchanged: currentDigest !== null && currentDigest === recordedDigest,
      };
    })
    .sort((left, right) => byText(left.logicalId, right.logicalId));
  const userManagedToolsDigest = setupDigest(userManagedTools);

  return {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    capturedAt,
    environmentDigest,
    environmentVariableNames: [...BASELINE_ENVIRONMENT_VARIABLE_NAMES],
    managedPrefixSummary: prefixSummary,
    userManagedTools,
    userManagedToolsDigest,
    snapshotDigest: setupDigest({ environmentDigest, prefixSummary, userManagedToolsDigest }),
  };
}

// ---------------------------------------------------------------------------------------------
// State checkpoint
// ---------------------------------------------------------------------------------------------

function stateWithoutDigest(state) {
  const { stateDigest, ...rest } = state;
  return rest;
}

function newSetupState(plan, now) {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    planId: plan.planId,
    planDigest: plan.planDigest,
    requestDigest: plan.requestDigest,
    profileType: plan.profileType,
    managedPrefix: plan.managedPrefix,
    createdAt: now,
    updatedAt: now,
    phaseType: "Applying",
    createdDirectories: [],
    actions: plan.plannedActions.map((action) => ({
      actionId: action.actionId,
      actionType: action.actionType,
      statusType: "Pending",
      verifiedAt: null,
      createdPaths: [],
      fileDigests: [],
    })),
    lastErrorCode: null,
    rollbackReceipt: null,
    stateDigest: null,
  };
}

/** Read and validate the checkpoint. An unreadable checkpoint is refused, never half trusted. */
export function readSetupState(stateFile) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    throw refusal(
      setupDiagnosticCodes.stateUnreadable,
      "the setup checkpoint is not readable JSON, so the previous run cannot be resumed or rolled back safely",
    );
  }
  try {
    return validateSetupState(parsed);
  } catch {
    throw refusal(
      setupDiagnosticCodes.stateUnreadable,
      "the setup checkpoint does not match its recorded digest, so the previous run cannot be trusted",
    );
  }
}

function writeSetupState(stateFile, state) {
  state.updatedAt = state.updatedAt ?? new Date().toISOString();
  state.stateDigest = setupDigest(stateWithoutDigest(state));
  const text = `${canonicalJson(state, { space: 2 })}\n`;
  const tempFile = `${stateFile}.tmp`;
  writeFileSync(tempFile, text, { encoding: "utf8" });
  renameSync(tempFile, stateFile);
}

function mergeCreatedDirectories(state, directories) {
  for (const directory of directories) {
    if (state.createdDirectories.some((entry) => entry.path === directory)) continue;
    state.createdDirectories.push({ path: directory, order: state.createdDirectories.length });
  }
}

// ---------------------------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------------------------

function ensureDirectory(directory, recorder) {
  if (existsSync(directory)) {
    if (!isDirectorySync(directory)) {
      throw refusal(
        setupDiagnosticCodes.writeFailed,
        "a directory could not be created because a file already occupies that path",
      );
    }
    return;
  }
  const missing = [];
  let current = path.resolve(directory);
  for (;;) {
    if (existsSync(current)) break;
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const entry of missing.reverse()) {
    mkdirSync(entry);
    recorder.createdDirectories.push(entry);
  }
}

function writeFileAtomically(targetPath, text) {
  const tempFile = `${targetPath}.maho-partial`;
  writeFileSync(tempFile, text, { encoding: "utf8" });
  renameSync(tempFile, targetPath);
}

function copyFileVerified(sourcePath, targetPath, expectedDigest) {
  const tempFile = `${targetPath}.maho-partial`;
  copyFileSync(sourcePath, tempFile);
  const writtenDigest = sha256FileSync(tempFile);
  if (writtenDigest !== expectedDigest) {
    rmSync(tempFile, { force: true });
    throw refusal(
      setupDiagnosticCodes.packageDigestMismatch,
      `the bytes written for a package file do not match the digest the plan recorded`,
    );
  }
  renameSync(tempFile, targetPath);
}

// ---------------------------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------------------------

/**
 * Hash every payload file the plan is about to copy.
 *
 * This runs before the managed prefix or its state directory exist. A payload that was modified by
 * one byte therefore stops the run with nothing written at all, which is the difference between
 * "refused" and "half installed".
 */
export function preflightPackagePayloads(plan) {
  for (const action of plan.plannedActions) {
    if (action.actionType !== "InstallOfflinePackage") continue;
    const sealedFiles = [];
    for (const file of action.files) {
      if (!isRegularFileSync(file.sourcePath)) {
        throw refusal(
          setupDiagnosticCodes.packageSourceUnavailable,
          `the local payload of ${action.packageId} version ${action.version} is no longer present, so the install is refused`,
        );
      }
      const digest = sha256FileSync(file.sourcePath);
      if (digest !== file.sha256) {
        throw refusal(
          setupDiagnosticCodes.packageDigestMismatch,
          `the local payload of ${action.packageId} version ${action.version} does not match the digest recorded in the plan, so the install is refused before anything is written`,
        );
      }
      sealedFiles.push({ relativePath: file.relativePath, sha256: digest, bytes: file.bytes });
    }
    sealedFiles.sort((left, right) => byText(left.relativePath, right.relativePath));
    const packageDigest = setupDigest({
      packageId: action.packageId,
      version: action.version,
      files: sealedFiles,
    });
    if (packageDigest !== action.packageDigest) {
      throw refusal(
        setupDiagnosticCodes.packageDigestMismatch,
        `the local payload of ${action.packageId} version ${action.version} no longer forms the sealed package the plan approved`,
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Action execution
// ---------------------------------------------------------------------------------------------

function executeAction(action, recorder) {
  switch (action.actionType) {
    case "ReuseExisting": {
      if (action.executablePath === null || !isRegularFileSync(action.executablePath)) {
        throw refusal(
          setupDiagnosticCodes.actionContentConflict,
          `the tool ${action.logicalId} that the plan reuses is no longer readable, so the plan is stale`,
        );
      }
      const digest = sha256FileSync(action.executablePath);
      if (digest !== action.executableDigest) {
        throw refusal(
          setupDiagnosticCodes.actionContentConflict,
          `the tool ${action.logicalId} that the plan reuses no longer matches the digest the plan recorded, so the plan is stale`,
        );
      }
      return { wroteAnything: false };
    }
    case "CreateManagedDirectory": {
      ensureDirectory(action.targetPath, recorder);
      return { wroteAnything: recorder.createdDirectories.length > 0 };
    }
    case "InstallOfflinePackage": {
      let wroteAnything = false;
      for (const file of action.files) {
        ensureDirectory(path.dirname(file.targetPath), recorder);
        const alreadyPresent = isRegularFileSync(file.targetPath)
          && sha256FileSync(file.targetPath) === file.sha256
          && statSync(file.targetPath).size === file.bytes;
        if (!alreadyPresent) {
          copyFileVerified(file.sourcePath, file.targetPath, file.sha256);
          recorder.createdPaths.push(file.targetPath);
          wroteAnything = true;
        }
        recorder.fileDigests.push({
          path: file.targetPath,
          sha256: file.sha256,
          bytes: file.bytes,
          alreadyPresent,
        });
      }
      return { wroteAnything };
    }
    case "WriteRuntimeConfiguration":
    case "WritePrivateBinding": {
      const contentDigest = setupDigest(action.content);
      if (contentDigest !== action.contentDigest) {
        throw refusal(
          setupDiagnosticCodes.actionContentConflict,
          "a configuration document does not match the digest the plan recorded, so it is not what was approved",
        );
      }
      ensureDirectory(path.dirname(action.targetPath), recorder);
      const text = `${canonicalJson(action.content, { space: 2 })}\n`;
      const byteDigest = sha256Text(text);
      const alreadyPresent = isRegularFileSync(action.targetPath)
        && readFileSync(action.targetPath, "utf8") === text;
      if (!alreadyPresent) {
        writeFileAtomically(action.targetPath, text);
        recorder.createdPaths.push(action.targetPath);
      }
      recorder.fileDigests.push({
        path: action.targetPath,
        sha256: byteDigest,
        bytes: Buffer.byteLength(text, "utf8"),
        alreadyPresent,
      });
      return { wroteAnything: !alreadyPresent };
    }
    default:
      throw refusal(
        setupDiagnosticCodes.actionContentConflict,
        `the plan carries the unknown action type ${action.actionType}, so it is refused`,
      );
  }
}

// ---------------------------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------------------------

function describeOutcome(action, outcomeType, entry) {
  return {
    actionId: action.actionId,
    actionType: action.actionType,
    itemId: action.itemId,
    componentId: action.componentId,
    outcomeType,
    targetPath: action.targetPath,
    createdPaths: [...entry.createdPaths],
    fileDigests: entry.fileDigests.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes,
    })),
  };
}

/**
 * Apply an approved plan inside its managed prefix.
 *
 * Refuses - by throwing a `SetupPhaseError` carrying a path free diagnostic - when the plan was
 * edited, the approval does not cover it, the prefix is not allowed, a package payload does not
 * match, or a checkpoint belongs to a different plan.
 */
export function applySetupPlan(plan, approval, options = {}) {
  const timestamp = () => options.now ?? new Date().toISOString();
  const startedAt = timestamp();
  const checkedPlan = assertPlanIntegrity(plan);

  const approvalReport = verifyApproval(checkedPlan, approval, { now: startedAt });
  if (approvalReport.statusType !== "Verified") {
    const primary = approvalReport.diagnostics.find((diagnostic) => diagnostic.severityType === "Error")
      ?? approvalReport.diagnostics[0];
    throw new SetupPhaseError(primary.code, primary.message, {
      diagnostics: approvalReport.diagnostics,
      report: approvalReport,
    });
  }

  const violation = findManagedPrefixViolation(checkedPlan.managedPrefix);
  if (violation !== null) throw refusal(violation.code, violation.message);

  const baseline = captureEnvironmentSnapshot({
    managedPrefix: checkedPlan.managedPrefix,
    userManagedBindings: checkedPlan.userManagedBindings,
    environment: options.environment ?? process.env,
    now: startedAt,
  });

  // Nothing has been created up to this point, and nothing will be if this throws.
  preflightPackagePayloads(checkedPlan);

  const statePaths = planStatePaths(checkedPlan.managedPrefix);
  let state = null;
  if (existsSync(statePaths.stateFile)) {
    state = readSetupState(statePaths.stateFile);
    if (state.planDigest !== checkedPlan.planDigest) {
      throw refusal(
        setupDiagnosticCodes.stateConflictsWithPlan,
        "the managed prefix already holds a checkpoint for a different plan; roll that one back before applying this plan",
      );
    }
  }
  const hadPriorVerified = state !== null && state.actions.some((entry) => entry.statusType === "Verified");
  const resumedRun = hadPriorVerified || (state !== null && state.phaseType === "Interrupted");

  const bootstrapDirectories = [];
  ensureDirectory(checkedPlan.managedPrefix, { createdDirectories: bootstrapDirectories });
  ensureDirectory(statePaths.stateDirectory, { createdDirectories: bootstrapDirectories });
  if (state === null) state = newSetupState(checkedPlan, startedAt);
  mergeCreatedDirectories(state, bootstrapDirectories);
  writeSetupState(statePaths.stateFile, state);

  const results = [];
  for (const action of checkedPlan.plannedActions) {
    let entry = state.actions.find((candidate) => candidate.actionId === action.actionId);
    if (entry === undefined) {
      entry = {
        actionId: action.actionId,
        actionType: action.actionType,
        statusType: "Pending",
        verifiedAt: null,
        createdPaths: [],
        fileDigests: [],
      };
      state.actions.push(entry);
    }

    if (entry.statusType === "Verified") {
      const check = checkActionContent(action);
      if (check.statusType !== "Passed") {
        throw refusal(
          setupDiagnosticCodes.actionContentConflict,
          `the checkpoint says ${action.actionId} was applied, but its content on disk no longer matches: ${check.message}`,
        );
      }
      results.push(describeOutcome(action, "AlreadyApplied", entry));
      continue;
    }

    const recorder = { createdDirectories: [], createdPaths: [], fileDigests: [] };
    let execution;
    try {
      execution = executeAction(action, recorder);
    } catch (error) {
      mergeCreatedDirectories(state, recorder.createdDirectories);
      entry.statusType = "Failed";
      entry.verifiedAt = null;
      entry.createdPaths = [...recorder.createdPaths];
      entry.fileDigests = recorder.fileDigests.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        bytes: file.bytes,
      }));
      state.phaseType = "Aborted";
      state.lastErrorCode = error instanceof SetupPhaseError ? error.code : setupDiagnosticCodes.writeFailed;
      state.updatedAt = timestamp();
      writeSetupState(statePaths.stateFile, state);
      if (error instanceof SetupPhaseError) throw error;
      throw refusal(
        setupDiagnosticCodes.writeFailed,
        `applying ${action.actionId} failed; the checkpoint records the completed items, so the setup can be rolled back`,
        { report: { stateFile: statePaths.stateFile } },
      );
    }

    mergeCreatedDirectories(state, recorder.createdDirectories);
    entry.statusType = "Verified";
    entry.verifiedAt = timestamp();
    entry.createdPaths = [...recorder.createdPaths];
    entry.fileDigests = recorder.fileDigests.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes,
    }));
    state.phaseType = "Applying";
    state.lastErrorCode = null;
    state.updatedAt = timestamp();
    writeSetupState(statePaths.stateFile, state);

    const outcomeType = action.actionType === "ReuseExisting"
      ? "Reused"
      : execution.wroteAnything
        ? (resumedRun ? "Resumed" : "Applied")
        : "AlreadyApplied";
    results.push(describeOutcome(action, outcomeType, entry));

    if (options.interruptionAfterActionId === action.actionId) {
      state.phaseType = "Interrupted";
      state.lastErrorCode = setupDiagnosticCodes.applyInterrupted;
      state.updatedAt = timestamp();
      writeSetupState(statePaths.stateFile, state);
      throw refusal(
        setupDiagnosticCodes.applyInterrupted,
        `the setup was interrupted after ${action.actionId}; re-run the same plan to resume from this checkpoint`,
        {
          report: {
            stateFile: statePaths.stateFile,
            completedActionIds: results.map((result) => result.actionId),
          },
        },
      );
    }
  }

  state.phaseType = "Applied";
  state.lastErrorCode = null;
  const appliedAt = timestamp();
  const rollbackReceipt = buildRollbackReceipt(checkedPlan, state, baseline, appliedAt);
  state.rollbackReceipt = rollbackReceipt;
  state.updatedAt = appliedAt;
  writeSetupState(statePaths.stateFile, state);

  const wroteAnything = results.some((result) =>
    result.outcomeType === "Applied" || result.outcomeType === "Resumed");
  return {
    schemaVersion: APPLY_RESULT_SCHEMA_VERSION,
    statusType: wroteAnything ? "Applied" : "AlreadyApplied",
    planId: checkedPlan.planId,
    planDigest: checkedPlan.planDigest,
    requestDigest: checkedPlan.requestDigest,
    profileType: checkedPlan.profileType,
    managedPrefix: checkedPlan.managedPrefix,
    approvalId: approvalReport.approvalId,
    approverId: approvalReport.approverId,
    approvalDigest: approval.approvalDigest ?? null,
    appliedAt,
    resumed: resumedRun,
    baseline,
    items: results,
    stateFile: statePaths.stateFile,
    rollbackReceipt,
    diagnostics: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Rollback receipt
// ---------------------------------------------------------------------------------------------

function receiptDigestPayload(receipt) {
  const { receiptDigest, receiptId, ...rest } = receipt;
  return rest;
}

function buildRollbackReceipt(plan, state, baseline, now) {
  const createdFiles = [];
  const seen = new Set();
  const privateBindingEntries = [];
  for (const action of plan.plannedActions) {
    const entry = state.actions.find((candidate) => candidate.actionId === action.actionId);
    if (entry === undefined || entry.statusType !== "Verified") continue;
    for (const file of entry.fileDigests) {
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      createdFiles.push({ path: file.path, sha256: file.sha256, bytes: file.bytes, actionId: action.actionId });
    }
    if (action.actionType === "WritePrivateBinding") {
      privateBindingEntries.push({
        bindingId: action.bindingId,
        toolId: action.logicalId,
        locationType: action.content?.locationType ?? null,
        executablePath: action.content?.executablePath ?? null,
        executableDigest: action.content?.executableDigest ?? null,
        relativeSubdir: action.content?.relativeSubdir ?? null,
      });
    }
  }
  const statePaths = planStatePaths(plan.managedPrefix);
  const receipt = {
    schemaVersion: ROLLBACK_RECEIPT_SCHEMA_VERSION,
    receiptId: null,
    planId: plan.planId,
    planDigest: plan.planDigest,
    requestDigest: plan.requestDigest,
    profileType: plan.profileType,
    managedPrefix: plan.managedPrefix,
    stateDirectory: plan.stateDirectory ?? statePaths.stateDirectory,
    stateFiles: [plan.stateFile ?? statePaths.stateFile],
    createdAt: now,
    createdDirectories: state.createdDirectories
      .map((entry) => ({ path: entry.path, order: entry.order }))
      .sort((left, right) => left.order - right.order),
    createdFiles: createdFiles.sort((left, right) => byText(left.path, right.path)),
    privateBindingEntries: privateBindingEntries.sort((left, right) => byText(left.bindingId ?? "", right.bindingId ?? "")),
    userManagedBindings: plan.userManagedBindings.map((tool) => ({
      logicalId: tool.logicalId,
      managementType: tool.managementType,
      version: tool.version,
      executablePath: tool.executablePath,
      executableDigest: tool.executableDigest,
    })),
    environmentBaseline: {
      environmentDigest: baseline.environmentDigest,
      userManagedToolsDigest: baseline.userManagedToolsDigest,
    },
    baselineSnapshotDigest: baseline.snapshotDigest,
    receiptDigest: null,
  };
  receipt.receiptDigest = setupDigest(receiptDigestPayload(receipt));
  receipt.receiptId = `setup-rollback:${receipt.receiptDigest.slice(7, 19)}`;
  return receipt;
}

/** Re-validate a rollback receipt that came from a file or an earlier result. */
export function validateRollbackReceipt(input, pointer = "rollbackReceipt") {
  const value = assertPlainObject(input, pointer, "must be a rollback receipt");
  if (value.schemaVersion !== ROLLBACK_RECEIPT_SCHEMA_VERSION) {
    throw new SetupValidationError(`${pointer}.schemaVersion`, `must be "${ROLLBACK_RECEIPT_SCHEMA_VERSION}"`);
  }
  assertString(value.receiptId, `${pointer}.receiptId`, { maxLength: 120 });
  assertString(value.planId, `${pointer}.planId`, { maxLength: 120 });
  assertDigest(value.planDigest, `${pointer}.planDigest`);
  assertDigest(value.requestDigest, `${pointer}.requestDigest`);
  assertString(value.profileType, `${pointer}.profileType`, { maxLength: 64 });
  assertString(value.managedPrefix, `${pointer}.managedPrefix`, { maxLength: 4096 });
  assertString(value.stateDirectory, `${pointer}.stateDirectory`, { maxLength: 4096 });
  assertStringArray(value.stateFiles, `${pointer}.stateFiles`, { maxLength: 4096, minItems: 1 });
  assertIsoTimestamp(value.createdAt, `${pointer}.createdAt`);
  assertArray(value.createdDirectories, `${pointer}.createdDirectories`).forEach((entry, index) => {
    assertPlainObject(entry, `${pointer}.createdDirectories[${index}]`);
    assertString(entry.path, `${pointer}.createdDirectories[${index}].path`, { maxLength: 4096 });
    assertInteger(entry.order, `${pointer}.createdDirectories[${index}].order`, { minimum: 0 });
  });
  assertArray(value.createdFiles, `${pointer}.createdFiles`).forEach((entry, index) => {
    const at = `${pointer}.createdFiles[${index}]`;
    assertPlainObject(entry, at);
    assertString(entry.path, `${at}.path`, { maxLength: 4096 });
    assertDigest(entry.sha256, `${at}.sha256`);
    assertByteCount(entry.bytes, `${at}.bytes`);
    assertString(entry.actionId, `${at}.actionId`, { maxLength: 160 });
  });
  assertArray(value.privateBindingEntries, `${pointer}.privateBindingEntries`).forEach((entry, index) => {
    const at = `${pointer}.privateBindingEntries[${index}]`;
    assertPlainObject(entry, at);
    assertString(entry.bindingId, `${at}.bindingId`, { maxLength: 120 });
    assertString(entry.toolId, `${at}.toolId`, { maxLength: 64 });
    assertOptionalString(entry.locationType, `${at}.locationType`, { maxLength: 40 });
    assertOptionalString(entry.executablePath, `${at}.executablePath`, { maxLength: 4096 });
    assertOptionalDigest(entry.executableDigest, `${at}.executableDigest`);
    assertOptionalString(entry.relativeSubdir, `${at}.relativeSubdir`, { maxLength: 1024 });
  });
  assertArray(value.userManagedBindings, `${pointer}.userManagedBindings`).forEach((entry, index) => {
    const at = `${pointer}.userManagedBindings[${index}]`;
    assertPlainObject(entry, at);
    assertString(entry.logicalId, `${at}.logicalId`, { maxLength: 64 });
    assertString(entry.managementType, `${at}.managementType`, { maxLength: 40 });
    assertOptionalString(entry.version, `${at}.version`, { maxLength: 64 });
    assertOptionalString(entry.executablePath, `${at}.executablePath`, { maxLength: 4096 });
    assertOptionalDigest(entry.executableDigest, `${at}.executableDigest`);
  });
  const baseline = assertPlainObject(value.environmentBaseline, `${pointer}.environmentBaseline`);
  assertDigest(baseline.environmentDigest, `${pointer}.environmentBaseline.environmentDigest`);
  assertDigest(baseline.userManagedToolsDigest, `${pointer}.environmentBaseline.userManagedToolsDigest`);
  assertDigest(value.baselineSnapshotDigest, `${pointer}.baselineSnapshotDigest`);
  assertDigest(value.receiptDigest, `${pointer}.receiptDigest`);
  if (value.receiptDigest !== setupDigest(receiptDigestPayload(value))) {
    throw new SetupValidationError(`${pointer}.receiptDigest`, "does not match the receipt content");
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------------------------

/**
 * Undo exactly what one apply run added.
 *
 * Only paths inside the recorded managed prefix are touched, a file is removed only while its bytes
 * still match what the run wrote, and the user's own tools plus the environment variables are
 * re-hashed afterwards so the caller can see whether the machine is byte identical to the baseline.
 */
export function rollbackSetup(rollbackReceipt, options = {}) {
  const rolledBackAt = options.now ?? new Date().toISOString();
  let checked;
  try {
    checked = validateRollbackReceipt(rollbackReceipt);
  } catch (error) {
    throw refusal(
      setupDiagnosticCodes.rollbackReceiptInvalid,
      `the rollback receipt is not usable: ${error.message}`,
    );
  }

  const violation = findManagedPrefixViolation(checked.managedPrefix);
  if (violation !== null) throw refusal(violation.code, violation.message);

  const candidates = [
    ...checked.createdFiles.map((entry) => entry.path),
    ...checked.createdDirectories.map((entry) => entry.path),
    ...checked.stateFiles,
    checked.stateDirectory,
  ];
  const outside = candidates.filter((candidate) => !isInsideDirectory(checked.managedPrefix, candidate));
  if (outside.length > 0) {
    throw refusal(
      setupDiagnosticCodes.rollbackTargetOutsidePrefix,
      "the rollback receipt names a path outside its managed prefix, so the whole rollback is refused",
    );
  }

  const removedFiles = [];
  const preservedPaths = [];
  const alreadyAbsent = [];
  for (const file of checked.createdFiles) {
    if (!existsSync(file.path)) {
      alreadyAbsent.push({ path: file.path, reasonType: "AlreadyAbsent" });
      continue;
    }
    if (!isRegularFileSync(file.path) || sha256FileSync(file.path) !== file.sha256) {
      preservedPaths.push({ path: file.path, reasonType: "ModifiedSinceApply" });
      continue;
    }
    rmSync(file.path, { force: true });
    removedFiles.push(file.path);
  }

  // The checkpoint files belong to this pipeline by construction, so they always go. The partial
  // file a checkpoint write uses is removed with them in case an earlier run was killed mid-write.
  const removedStateFiles = [];
  const stateFilesToRemove = [...checked.stateFiles, `${checked.stateFiles[0]}.tmp`];
  for (const stateFile of stateFilesToRemove) {
    if (!existsSync(stateFile)) continue;
    rmSync(stateFile, { force: true });
    removedStateFiles.push(stateFile);
  }

  const removedDirectories = [];
  const directories = [...checked.createdDirectories].sort((left, right) => right.order - left.order);
  for (const entry of directories) {
    if (!existsSync(entry.path) || !isDirectorySync(entry.path)) continue;
    if (readdirSync(entry.path).length > 0) {
      preservedPaths.push({ path: entry.path, reasonType: "NotEmpty" });
      continue;
    }
    rmdirSync(entry.path);
    removedDirectories.push(entry.path);
  }

  const after = captureEnvironmentSnapshot({
    managedPrefix: checked.managedPrefix,
    userManagedBindings: checked.userManagedBindings,
    environment: options.environment ?? process.env,
    now: rolledBackAt,
  });
  const userManagedToolsUnchanged = after.userManagedToolsDigest === checked.environmentBaseline.userManagedToolsDigest;
  const environmentDigestUnchanged = after.environmentDigest === checked.environmentBaseline.environmentDigest;
  const identicalToBaseline = userManagedToolsUnchanged && environmentDigestUnchanged;
  const statusType = preservedPaths.length === 0 && identicalToBaseline ? "RolledBack" : "PartiallyRolledBack";

  const diagnostics = [];
  if (preservedPaths.length > 0) {
    diagnostics.push(setupDiagnostic(
      setupDiagnosticCodes.verificationFailed,
      "Warning",
      `${preservedPaths.length} path(s) inside the managed prefix were kept because they no longer match what the setup wrote, or because they still hold other content`,
    ));
  }
  if (!userManagedToolsUnchanged) {
    diagnostics.push(setupDiagnostic(
      setupDiagnosticCodes.verificationFailed,
      "Error",
      "a user managed tool changed while the setup was installed; the rollback did not touch it and it must be re-probed",
    ));
  }
  if (!environmentDigestUnchanged) {
    diagnostics.push(setupDiagnostic(
      setupDiagnosticCodes.verificationFailed,
      "Error",
      "the environment variables that drive tool resolution changed during the setup, so the baseline no longer holds",
    ));
  }

  return {
    schemaVersion: ROLLBACK_RESULT_SCHEMA_VERSION,
    statusType,
    receiptId: checked.receiptId,
    planId: checked.planId,
    planDigest: checked.planDigest,
    profileType: checked.profileType,
    managedPrefix: checked.managedPrefix,
    rolledBackAt,
    removedFiles,
    removedStateFiles,
    removedDirectories,
    preservedPaths,
    alreadyAbsent,
    privateBindingEntries: checked.privateBindingEntries,
    userManagedToolsUnchanged,
    environmentDigestUnchanged,
    identicalToBaseline,
    baselineEnvironmentDigest: checked.environmentBaseline.environmentDigest,
    currentEnvironmentDigest: after.environmentDigest,
    baselineUserManagedToolsDigest: checked.environmentBaseline.userManagedToolsDigest,
    currentUserManagedToolsDigest: after.userManagedToolsDigest,
    diagnostics,
  };
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

function passedCheck(checkType, actionId, message, expectedDigest, actualDigest) {
  return {
    checkId: `check:${actionId ?? checkType}`,
    checkType,
    actionId: actionId ?? null,
    itemId: actionId === null || actionId === undefined ? null : `item:${String(actionId).replace(/^action:/, "")}`,
    statusType: "Passed",
    message,
    expectedDigest: expectedDigest ?? null,
    actualDigest: actualDigest ?? null,
  };
}

function failedCheck(checkType, actionId, message, expectedDigest, actualDigest) {
  return { ...passedCheck(checkType, actionId, message, expectedDigest, actualDigest), statusType: "Failed" };
}

/**
 * Re-check one action against the real filesystem.
 *
 * This function never trusts the checkpoint: it reads the files, hashes them and parses the
 * documents again, which is the only way "applied" can be told apart from "claimed applied".
 */
export function checkActionContent(action) {
  const checkType = CHECK_TYPE_BY_ACTION[action.actionType] ?? "PackageFileDigest";
  switch (action.actionType) {
    case "ReuseExisting": {
      if (action.executablePath === null || !isRegularFileSync(action.executablePath)) {
        return failedCheck(checkType, action.actionId, `the reused tool ${action.logicalId} is not readable`, action.executableDigest, null);
      }
      const digest = sha256FileSync(action.executablePath);
      if (digest !== action.executableDigest) {
        return failedCheck(checkType, action.actionId, `the reused tool ${action.logicalId} no longer matches the digest the plan recorded`, action.executableDigest, digest);
      }
      return passedCheck(checkType, action.actionId, `the reused tool ${action.logicalId} still matches the plan`, action.executableDigest, digest);
    }
    case "CreateManagedDirectory": {
      if (!existsSync(action.targetPath) || !isDirectorySync(action.targetPath)) {
        return failedCheck(checkType, action.actionId, `the managed directory ${action.relativePath} is missing`, null, null);
      }
      return passedCheck(checkType, action.actionId, `the managed directory ${action.relativePath} exists`, null, null);
    }
    case "InstallOfflinePackage": {
      const sealedFiles = [];
      for (const file of action.files) {
        if (!isRegularFileSync(file.targetPath)) {
          return failedCheck(checkType, action.actionId, `the installed file ${file.relativePath} is missing`, file.sha256, null);
        }
        const actual = sha256FileSync(file.targetPath);
        if (actual !== file.sha256) {
          return failedCheck(checkType, action.actionId, `the installed file ${file.relativePath} does not match the package digest`, file.sha256, actual);
        }
        if (statSync(file.targetPath).size !== file.bytes) {
          return failedCheck(checkType, action.actionId, `the installed file ${file.relativePath} has an unexpected size`, file.sha256, actual);
        }
        sealedFiles.push({ relativePath: file.relativePath, sha256: actual, bytes: file.bytes });
      }
      sealedFiles.sort((left, right) => byText(left.relativePath, right.relativePath));
      const packageDigest = setupDigest({
        packageId: action.packageId,
        version: action.version,
        files: sealedFiles,
      });
      if (packageDigest !== action.packageDigest) {
        return failedCheck(checkType, action.actionId, `the installed files of ${action.packageId} do not form the sealed package`, action.packageDigest, packageDigest);
      }
      return passedCheck(checkType, action.actionId, `all ${sealedFiles.length} file(s) of ${action.packageId} verify against the sealed package`, action.packageDigest, packageDigest);
    }
    case "WriteRuntimeConfiguration":
    case "WritePrivateBinding": {
      if (!isRegularFileSync(action.targetPath)) {
        return failedCheck(checkType, action.actionId, `the document ${action.relativePath ?? action.componentId} is missing`, action.contentDigest, null);
      }
      const text = readFileSync(action.targetPath, "utf8");
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return failedCheck(checkType, action.actionId, `the document ${action.relativePath ?? action.componentId} is not readable JSON`, action.contentDigest, null);
      }
      const actual = setupDigest(parsed);
      if (actual !== action.contentDigest) {
        return failedCheck(checkType, action.actionId, `the document ${action.relativePath ?? action.componentId} no longer matches the approved content`, action.contentDigest, actual);
      }
      if (text !== `${canonicalJson(action.content, { space: 2 })}\n`) {
        return failedCheck(checkType, action.actionId, `the document ${action.relativePath ?? action.componentId} is not byte identical to the approved document`, action.contentDigest, actual);
      }
      if (action.actionType === "WriteRuntimeConfiguration" && parsed.configurationId !== action.configurationId) {
        return failedCheck(checkType, action.actionId, `the configuration document does not declare ${action.configurationId}`, action.contentDigest, actual);
      }
      if (action.actionType === "WritePrivateBinding" && parsed.bindingId !== action.bindingId) {
        return failedCheck(checkType, action.actionId, `the private binding does not declare ${action.bindingId}`, action.contentDigest, actual);
      }
      return passedCheck(checkType, action.actionId, `the document ${action.relativePath ?? action.componentId} verifies and parses`, action.contentDigest, actual);
    }
    default:
      return failedCheck(checkType, action.actionId, `the plan carries the unknown action type ${action.actionType}`, null, null);
  }
}

/**
 * Verify an applied plan independently of the checkpoint.
 *
 * Every ready action is re-checked against real bytes, the user's own tools and the environment
 * variables are compared with the baseline, and every blocked or not ready plan item is reported as
 * `NotRun` with `notReady: true` - never as passed.
 */
export function verifySetup(plan, appliedResult, options = {}) {
  const verifiedAt = options.now ?? new Date().toISOString();
  const checks = [];
  let checkedPlan = null;
  try {
    checkedPlan = assertPlanIntegrity(plan);
    checks.push(passedCheck("PlanDigest", null, "the plan content matches its plan digest", checkedPlan.planDigest, checkedPlan.planDigest));
  } catch (error) {
    checks.push(failedCheck("PlanDigest", null, error.message, null, null));
  }

  if (checkedPlan === null) {
    return finishVerificationReport({ verifiedAt, planDigest: null, planId: null, checks, plan: null });
  }

  const appliedActionIds = new Set(
    Array.isArray(appliedResult?.items) ? appliedResult.items.map((item) => item.actionId) : [],
  );
  if (appliedResult === null || appliedResult === undefined || appliedResult.planDigest !== checkedPlan.planDigest) {
    checks.push(failedCheck("ResultBinding", null, "the apply result does not belong to this plan", checkedPlan.planDigest, appliedResult?.planDigest ?? null));
  } else {
    checks.push(passedCheck("ResultBinding", null, "the apply result belongs to this plan", checkedPlan.planDigest, appliedResult.planDigest));
  }

  for (const action of checkedPlan.plannedActions) {
    if (!appliedActionIds.has(action.actionId)) {
      checks.push({
        checkId: `check:${action.actionId}`,
        checkType: CHECK_TYPE_BY_ACTION[action.actionType] ?? "PackageFileDigest",
        actionId: action.actionId,
        itemId: action.itemId,
        statusType: "NotRun",
        message: `the apply result does not cover ${action.actionId}, so it is not verified`,
        expectedDigest: null,
        actualDigest: null,
      });
      continue;
    }
    checks.push(checkActionContent(action));
  }

  const baseline = appliedResult?.baseline ?? null;
  if (baseline === null) {
    checks.push({
      checkId: "check:baseline",
      checkType: "UserManagedTools",
      actionId: null,
      itemId: null,
      statusType: "NotRun",
      message: "the apply result carries no baseline, so the user's own tools cannot be compared",
      expectedDigest: null,
      actualDigest: null,
    });
  } else {
    const current = captureEnvironmentSnapshot({
      managedPrefix: checkedPlan.managedPrefix,
      userManagedBindings: checkedPlan.userManagedBindings,
      environment: options.environment ?? process.env,
      now: verifiedAt,
    });
    checks.push(
      baseline.userManagedToolsDigest === current.userManagedToolsDigest
        ? passedCheck("UserManagedTools", null, "every user managed tool still matches the baseline digest", baseline.userManagedToolsDigest, current.userManagedToolsDigest)
        : failedCheck("UserManagedTools", null, "a user managed tool changed while the setup was applied", baseline.userManagedToolsDigest, current.userManagedToolsDigest),
    );
    checks.push(
      baseline.environmentDigest === current.environmentDigest
        ? passedCheck("EnvironmentVariables", null, "the environment variables that drive tool resolution are unchanged", baseline.environmentDigest, current.environmentDigest)
        : failedCheck("EnvironmentVariables", null, "the environment variables that drive tool resolution changed while the setup was applied", baseline.environmentDigest, current.environmentDigest),
    );
  }

  for (const item of [...checkedPlan.blockedItems, ...checkedPlan.notReadyItems]) {
    checks.push({
      checkId: `check:${item.itemId}`,
      checkType: "NotReadyItem",
      actionId: item.actionId,
      itemId: item.itemId,
      statusType: "NotRun",
      notReady: true,
      message: `${item.componentId} is ${item.statusType.toLowerCase()} in the plan and is therefore not verified`,
      expectedDigest: null,
      actualDigest: null,
    });
  }

  return finishVerificationReport({
    verifiedAt,
    planDigest: checkedPlan.planDigest,
    planId: checkedPlan.planId,
    checks,
    plan: checkedPlan,
  });
}

function finishVerificationReport({ verifiedAt, planDigest, planId, checks, plan }) {
  const failures = checks.filter((check) => check.statusType === "Failed");
  const notReadyChecks = checks.filter((check) => check.notReady === true);
  const pending = checks.filter((check) => check.statusType === "NotRun" && check.notReady !== true);
  const completenessType = plan !== null && (plan.blockedItems.length > 0 || plan.notReadyItems.length > 0)
    ? "Partial"
    : "Complete";
  const statusType = failures.length === 0 && pending.length === 0 && plan !== null ? "Verified" : "Rejected";
  const diagnostics = [];
  for (const check of failures) {
    diagnostics.push(setupDiagnostic(
      setupDiagnosticCodes.verificationFailed,
      "Error",
      `${check.checkType} failed for ${check.actionId ?? check.itemId ?? "the plan"}: ${check.message}`,
    ));
  }
  for (const check of pending) {
    diagnostics.push(setupDiagnostic(
      setupDiagnosticCodes.verificationFailed,
      "Warning",
      `${check.checkType} was not run: ${check.message}`,
    ));
  }
  return {
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    statusType,
    completenessType,
    environmentReady: statusType === "Verified" && completenessType === "Complete",
    planId,
    planDigest,
    verifiedAt,
    passedCount: checks.filter((check) => check.statusType === "Passed").length,
    failedCount: failures.length,
    notRunCount: checks.filter((check) => check.statusType === "NotRun").length,
    checks,
    unverifiedItems: notReadyChecks.map((check) => ({
      itemId: check.itemId,
      checkId: check.checkId,
      message: check.message,
    })),
    diagnostics,
  };
}
