// Work order C08 - one stop environment setup and rollback.
//
// Every case runs inside its own directory under `os.tmpdir()`. Offline packages are synthetic and
// verifiable: the fixture writes real bytes and seals the manifest with their real SHA-256, so a
// one byte edit is a genuine digest mismatch rather than a mocked failure. Nothing in this file
// touches a real install location, a real SVN client or the registry.
//
// Two kinds of inventory are used:
//   * a real `discoverEnvironment` pass, to prove the planner consumes what the C02 probe actually
//     produces instead of a hand written shape;
//   * hand built inventories, to pin the decisions (reuse, install, refuse) to exact conditions.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { discoverEnvironment, sha256Bytes, sha256Text } from "../../../environment/discovery/index.mjs";
import {
  PROTECTED_TOOL_IDS,
  computePlanDigest,
  createOfflinePackageManifest,
  createSetupPlan,
  getProfile,
  planDigestPayload,
  profileCatalog,
  profileTypes,
  validateOfflinePackageManifest,
} from "../../../environment/setup/index.mjs";
import {
  applySetupPlan,
  captureEnvironmentSnapshot,
  createApprovalRecord,
  readSetupState,
  rollbackSetup,
  verifyApproval,
  verifySetup,
} from "../../../host/setup/index.mjs";
import { main as cliMain, parseArguments } from "../../../environment/setup/cli.mjs";

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ZERO_DIGEST = `sha256:${"0".repeat(64)}`;

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function createTempRoot(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho-c08-${label}-`));
}

function writeFileAt(directory, relativePath, content) {
  const target = path.join(directory, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

/**
 * Write a synthetic offline package payload and return the manifest `files` entries for it.
 *
 * The digest and the byte count are computed from the bytes that were actually written, so the
 * manifest describes the payload instead of describing an intention.
 */
function writeOfflinePackage(repositoryDirectory, { packageId, version, files }) {
  const payloadRoot = path.join(repositoryDirectory, packageId, version);
  return files.map((file) => {
    const bytes = Buffer.from(file.content, "utf8");
    writeFileAt(payloadRoot, file.relativePath, bytes);
    return {
      relativePath: file.relativePath,
      sha256: sha256Bytes(bytes),
      bytes: bytes.length,
    };
  });
}

function createManifest(entries) {
  return createOfflinePackageManifest({ manifestId: "offline-packages", packages: entries });
}

function createPackageEntry({ packageId, version = "1.0.0", licenseType = "Apache-2.0", requiresLicenseApproval = true, targetSubdir, files }) {
  return { packageId, version, licenseType, requiresLicenseApproval, targetSubdir, files };
}

/** Build a device report without probing anything, so a decision can be pinned exactly. */
function createDevice({ availableDiskBytes = 64 * 1024 ** 3, gpuSupportType = "NvidiaGpu" } = {}) {
  return {
    cpu: {
      platformType: "test-platform",
      architectureType: "test-arch",
      logicalCoreCount: 16,
      modelSummary: "Synthetic test CPU",
      operatingSystemRelease: "synthetic",
      runtimeVersion: "24.0.0",
    },
    memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3 },
    disk: {
      diskScopeType: "WorkingDirectory",
      totalBytes: 1000 * 1024 ** 3,
      availableBytes: availableDiskBytes,
      blockSizeBytes: 4096,
    },
    gpu: {
      gpuSupportType,
      devices: gpuSupportType === "NvidiaGpu"
        ? [{ modelSummary: "Synthetic GPU", driverVersion: "1.0.0", memoryTotalMib: 8192, memoryFreeMib: 4096 }]
        : [],
      diagnostics: [],
    },
    diagnostics: [],
    capabilityDigest: ZERO_DIGEST,
  };
}

function createInventory({ tools = [], availableDiskBytes, gpuSupportType } = {}) {
  return {
    schemaVersion: "studio.discovery/1.0",
    generatedAt: "2026-12-14T00:00:00.000Z",
    environmentDigest: ZERO_DIGEST,
    availabilityType: "Unknown",
    device: createDevice({ availableDiskBytes, gpuSupportType }),
    tools,
    local: { searchPaths: [], pathEnvironmentUsed: false, searchNames: [], targetDirectory: null },
  };
}

/**
 * Build one tool entry in the exact shape `discoverEnvironment` returns.
 *
 * `executablePath` makes the tool "present"; `ready` decides whether it may be reused.
 */
function createToolEntry({
  logicalId,
  toolType = "GenericTool",
  managementType = "UserManaged",
  version = "1.0.0",
  executablePath = null,
  ready = true,
  installed = true,
  problemType = null,
}) {
  const executableDigest = executablePath === null
    ? null
    : sha256Bytes(readFileSync(executablePath));
  const statusType = ready ? "Runnable" : installed ? "VersionCompatible" : "ManualConfigRequired";
  const readinessType = ready ? "Ready" : "ManualConfigRequired";
  const availabilityType = ready ? "Ready" : installed ? "Unknown" : "Unavailable";
  return {
    record: {
      logicalId,
      toolType,
      displayName: logicalId,
      version: installed ? version : null,
      versionRange: null,
      versionCompatible: ready ? true : null,
      versionProbeType: installed ? "Passed" : "NotRun",
      runtimeProbeType: ready ? "Passed" : "NotDefined",
      probePolicyType: ready ? "VersionAndSmokeTest" : "VersionOnly",
      probeScopeType: "ReadOnly",
      managementType,
      installAllowed: false,
      overwriteAllowed: false,
      executableDigest,
      revisionDigest: null,
      versionOutputDigest: null,
      environmentDigest: ZERO_DIGEST,
      statusType,
      readinessType,
      availabilityType,
      diagnostics: [],
    },
    local: {
      logicalId,
      executablePath,
      executableDigest,
      revisionDigest: null,
      version: installed ? version : null,
      lastVerifiedAt: "2026-12-14T00:00:00.000Z",
      managementType,
      statusType,
      readinessType,
      availabilityType,
      resolvedFromPathEnvironment: false,
      searchDirectoryIndex: null,
      searchName: null,
      problemType,
    },
  };
}

/** Create an executable shaped file plus the tool entry that binds it. */
function createBoundTool(root, { logicalId, content = `fake ${logicalId}`, managementType = "UserManaged", ready = true, version = "1.0.0" }) {
  const executablePath = writeFileAt(path.join(root, "tools", logicalId), `bin/${logicalId}.exe`, content);
  return {
    entry: createToolEntry({ logicalId, managementType, version, executablePath, ready }),
    executablePath,
  };
}

function createSvnBinding(root) {
  // The user's own SVN client: never installed, replaced or shadowed by a setup run.
  return createBoundTool(root, {
    logicalId: "svn",
    content: "fake svn client, user managed and read only",
    managementType: "UserManagedReadOnly",
    ready: false,
    version: "1.15.5",
  });
}

function offlineRepositoryFixture(root, packageId = "dcc-blender", targetSubdir = "tools/blender") {
  const repositoryDirectory = path.join(root, "offline-repository");
  const files = writeOfflinePackage(repositoryDirectory, {
    packageId,
    version: "4.5.13",
    files: [
      { relativePath: "blender.exe", content: "synthetic blender payload" },
      { relativePath: "resources/readme.txt", content: "synthetic blender resources" },
    ],
  });
  const manifest = createManifest([
    createPackageEntry({
      packageId,
      version: "4.5.13",
      licenseType: "GPL-3.0-or-later",
      requiresLicenseApproval: true,
      targetSubdir,
      files,
    }),
  ]);
  return { repositoryDirectory, manifest, files };
}

function createAuthoringRequest(root, overrides = {}) {
  const fixture = offlineRepositoryFixture(root);
  return {
    fixture,
    request: {
      profileType: "Authoring3D",
      managedPrefix: path.join(root, "managed"),
      repository: { directory: fixture.repositoryDirectory },
      manifest: fixture.manifest,
      approvedLicenses: ["GPL-3.0-or-later"],
      ...overrides,
    },
  };
}

const NOW = "2026-12-14T01:00:00.000Z";
const ONE_MINUTE_LATER = "2026-12-14T01:01:00.000Z";

function approve(plan, overrides = {}, now = ONE_MINUTE_LATER) {
  return createApprovalRecord(
    plan,
    { approverId: "c08-test-approver", approvedLicenses: plan.requiredLicenses, ...overrides },
    { now },
  );
}

function digestOfFile(filePath) {
  return sha256Bytes(readFileSync(filePath));
}

/** Digest every managed file, skipping the isolated checkpoint area (which is rewritten per run). */
function treeDigests(directory, prefix = "") {
  const digests = {};
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (prefix === "" && entry.name === ".maho-setup") continue;
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      Object.assign(digests, treeDigests(absolute, relative));
    } else if (entry.isFile()) {
      digests[relative] = digestOfFile(absolute);
    }
  }
  return digests;
}

function createIo() {
  const stdoutChunks = [];
  const stderrChunks = [];
  return {
    io: {
      env: { ...process.env },
      stdout: { write: (text) => stdoutChunks.push(text) },
      stderr: { write: (text) => stderrChunks.push(text) },
    },
    stdout: () => stdoutChunks.join(""),
    stderr: () => stderrChunks.join(""),
  };
}

// ---------------------------------------------------------------------------------------------
// Positive case 1 - the five phases, driven by a real discovery pass
// ---------------------------------------------------------------------------------------------

test("positive: plan, approve, apply, verify and roll back with a real discovery inventory", async () => {
  const root = createTempRoot("five-phases");
  try {
    const discovery = await discoverEnvironment({
      tools: ["node"],
      includeMeasurementSamples: true,
      timeoutMs: 20000,
      smokeTimeoutMs: 30000,
    });
    const nodeRecord = discovery.tools.find((entry) => entry.record.logicalId === "node").record;
    assert.equal(nodeRecord.readinessType, "Ready", "the test runner itself must be a runnable node");

    // Re-point the runtime component at the tool discovery actually found, so the plan has to
    // reuse a real executable instead of installing a synthetic one.
    const request = {
      profileType: "InferenceOnly",
      managedPrefix: path.join(root, "managed"),
      components: [
        {
          componentId: "inference-runtime",
          componentType: "OfflinePackage",
          packageId: "inference-runtime",
          providesToolId: "node",
          targetSubdir: "runtime/inference",
          deploymentType: "Auto",
        },
        {
          componentId: "inference-binding",
          componentType: "ToolBinding",
          bindingId: "inference-runtime-binding",
          requiresToolId: "node",
        },
      ],
    };

    const plan = createSetupPlan(discovery, request, { now: NOW });
    assert.equal(plan.statusType, "Ready");
    assert.deepEqual(plan.blockedItems, []);
    assert.deepEqual(plan.notReadyItems, []);
    assert.match(plan.planDigest, DIGEST_PATTERN);
    assert.equal(plan.planDigest, computePlanDigest(plan), "the plan digest must cover the plan content");
    assert.equal(plan.planId, `setup-plan:${plan.planDigest.slice(7, 19)}`);
    assert.equal(plan.networkTransferAllowed, false);

    const reuse = plan.plannedActions.find((action) => action.actionType === "ReuseExisting");
    assert.ok(reuse, "a runnable node must be reused, not deployed again");
    assert.equal(reuse.logicalId, "node");
    assert.equal(reuse.executableDigest, nodeRecord.executableDigest);
    const runtimeItem = plan.readyItems.find((item) => item.componentId === "inference-runtime");
    assert.equal(runtimeItem.requirementType, "ReuseExisting");
    assert.equal(
      plan.plannedActions.some((action) => action.actionType === "InstallOfflinePackage"),
      false,
      "nothing may be installed when the tool is already runnable",
    );

    const approval = approve(plan);
    assert.equal(verifyApproval(plan, approval, { now: ONE_MINUTE_LATER }).statusType, "Verified");

    const result = applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER });
    assert.equal(result.statusType, "Applied");
    assert.equal(result.resumed, false);
    assert.equal(result.items.length, plan.plannedActions.length);
    assert.match(result.rollbackReceipt.receiptDigest, DIGEST_PATTERN);

    const verification = verifySetup(plan, result, { now: ONE_MINUTE_LATER });
    assert.equal(verification.statusType, "Verified");
    assert.equal(verification.completenessType, "Complete");
    assert.equal(verification.environmentReady, true);
    assert.equal(verification.failedCount, 0);
    assert.deepEqual(verification.unverifiedItems, []);
    for (const check of verification.checks) assert.equal(check.statusType, "Passed");

    // Idempotent re-run: nothing is rewritten and nothing is deleted.
    const before = treeDigests(plan.managedPrefix);
    const second = applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER });
    assert.equal(second.statusType, "AlreadyApplied");
    assert.ok(second.items.every((item) => item.outcomeType === "AlreadyApplied"));
    assert.deepEqual(treeDigests(plan.managedPrefix), before);

    const rollback = rollbackSetup(second.rollbackReceipt, { now: ONE_MINUTE_LATER });
    assert.equal(rollback.statusType, "RolledBack");
    assert.equal(rollback.identicalToBaseline, true);
    assert.equal(rollback.userManagedToolsUnchanged, true);
    assert.equal(rollback.environmentDigestUnchanged, true);
    assert.equal(existsSync(plan.managedPrefix), false, "a rollback leaves no managed prefix behind");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Positive case 2 - Authoring3D deploys once and reuses when a DCC is already there
// ---------------------------------------------------------------------------------------------

test("positive: Authoring3D installs an offline DCC package and reuses a runnable DCC instead", () => {
  const root = createTempRoot("authoring");
  try {
    // (a) no DCC discovered: the plan installs the offline package and binds the managed copy.
    const absent = createAuthoringRequest(root);
    const absentPlan = createSetupPlan(createInventory({ tools: [] }), absent.request, { now: NOW });
    assert.equal(absentPlan.statusType, "Ready");
    const install = absentPlan.plannedActions.find((action) => action.actionType === "InstallOfflinePackage");
    assert.ok(install, "the missing DCC must be installed from the offline package");
    assert.equal(install.targetSubdir, "tools/blender");
    assert.equal(install.bytes, absent.fixture.files.reduce((total, file) => total + file.bytes, 0));
    assert.equal(absentPlan.requiredBytes, install.bytes);
    assert.equal(install.requiresLicenseApproval, true);
    assert.deepEqual(absentPlan.requiredLicenses, ["GPL-3.0-or-later"]);
    const binding = absentPlan.plannedActions.find((action) => action.actionType === "WritePrivateBinding");
    assert.equal(binding.content.locationType, "ManagedPrefix");
    assert.equal(binding.content.relativeSubdir, "tools/blender");

    const approval = approve(absentPlan);
    const result = applySetupPlan(absentPlan, approval, { now: ONE_MINUTE_LATER });
    assert.equal(result.statusType, "Applied");
    assert.equal(existsSync(path.join(absentPlan.managedPrefix, "tools", "blender", "blender.exe")), true);
    assert.equal(verifySetup(absentPlan, result, { now: ONE_MINUTE_LATER }).statusType, "Verified");
    assert.equal(rollbackSetup(result.rollbackReceipt, { now: ONE_MINUTE_LATER }).statusType, "RolledBack");

    // (b) a runnable DCC is discovered: it is reused and the package is never touched.
    const reuseRoot = path.join(root, "reuse");
    mkdirSync(reuseRoot, { recursive: true });
    const blender = createBoundTool(reuseRoot, { logicalId: "blender", toolType: "DccTool", version: "4.5.13" });
    const reuseRequest = createAuthoringRequest(reuseRoot).request;
    const reusePlan = createSetupPlan(createInventory({ tools: [blender.entry] }), reuseRequest, { now: NOW });
    assert.equal(reusePlan.statusType, "Ready");
    const reuseAction = reusePlan.plannedActions.find((action) => action.actionType === "ReuseExisting");
    assert.ok(reuseAction, "an existing runnable DCC must be reused");
    assert.equal(reuseAction.executablePath, blender.executablePath);
    assert.equal(reuseAction.executableDigest, digestOfFile(blender.executablePath));
    assert.equal(
      reusePlan.plannedActions.some((action) => action.actionType === "InstallOfflinePackage"),
      false,
      "reuse must beat deployment",
    );
    assert.equal(reusePlan.requiredBytes, 0);
    const reuseBinding = reusePlan.plannedActions.find((action) => action.actionType === "WritePrivateBinding");
    assert.equal(reuseBinding.content.locationType, "Existing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Positive case 3 - IsolatedTraining declares configuration, never a model or a training run
// ---------------------------------------------------------------------------------------------

test("positive: IsolatedTraining declares managed directories and runtime configuration only", () => {
  const root = createTempRoot("isolated-training");
  try {
    assert.deepEqual([...profileTypes], ["InferenceOnly", "IsolatedTraining", "Authoring3D"]);
    const profile = getProfile("IsolatedTraining");
    assert.equal(profile.declaration.installTargetType, "ManagedPrefixOnly");
    assert.equal(profile.declaration.downloadsModelWeights, false);
    assert.equal(profile.declaration.startsTraining, false);
    assert.equal(profile.declaration.modifiesUserManagedTools, false);
    for (const component of profile.components) {
      assert.ok(
        ["ManagedDirectory", "RuntimeConfiguration", "ToolBinding", "OfflinePackage"].includes(component.componentType),
      );
      for (const forbiddenField of ["trainingCommand", "modelWeightsUrl", "datasetUri", "launchCommand"]) {
        assert.equal(forbiddenField in component, false);
      }
    }
    for (const profileType of profileTypes) {
      const entry = profileCatalog[profileType];
      assert.equal(Object.isFrozen(entry), true, "the profile catalog must be immutable");
      assert.equal(entry.declaration.downloadsModelWeights, false);
      assert.equal(entry.declaration.startsTraining, false);
    }

    // A request that tries to smuggle a training run or a model download is refused by the plan.
    const repositoryDirectory = path.join(root, "offline-repository");
    const files = writeOfflinePackage(repositoryDirectory, {
      packageId: "training-runtime",
      version: "1.0.0",
      files: [{ relativePath: "python.exe", content: "synthetic runtime payload" }],
    });
    const manifest = createManifest([
      createPackageEntry({ packageId: "training-runtime", targetSubdir: "runtime/training", files }),
    ]);
    const baseRequest = {
      profileType: "IsolatedTraining",
      managedPrefix: path.join(root, "managed"),
      repository: { directory: repositoryDirectory },
      manifest,
      approvedLicenses: ["Apache-2.0"],
    };

    const trainingPlan = createSetupPlan(createInventory({ tools: [] }), {
      ...baseRequest,
      components: [{ componentId: "training-run", componentType: "TrainingRun" }],
    }, { now: NOW });
    assert.equal(trainingPlan.statusType, "Blocked");
    assert.equal(trainingPlan.blockedItems.length, 1);
    assert.equal(trainingPlan.blockedItems[0].diagnostics[0].code, "TrainingExecutionForbidden");
    assert.equal(trainingPlan.executable, false, "a refused declaration is never executable");
    assert.equal(trainingPlan.plannedActions.some((action) => action.componentId === "training-run"), false);

    const modelPlan = createSetupPlan(createInventory({ tools: [] }), {
      ...baseRequest,
      components: [{ componentId: "model-fetch", componentType: "ModelDownload" }],
    }, { now: NOW });
    assert.equal(modelPlan.statusType, "Blocked");
    assert.equal(modelPlan.blockedItems[0].diagnostics[0].code, "ModelDownloadForbidden");

    // The legitimate declaration plans only inside the managed prefix.
    const plan = createSetupPlan(createInventory({ tools: [] }), baseRequest, { now: NOW });
    assert.equal(plan.statusType, "Ready");
    assert.ok(plan.plannedActions.length > 0);
    for (const action of plan.plannedActions) {
      assert.ok(
        action.targetPath.startsWith(plan.managedPrefix),
        `every action must stay inside the managed prefix, saw ${action.componentId}`,
      );
      assert.ok(["ReuseExisting", "CreateManagedDirectory", "InstallOfflinePackage", "WriteRuntimeConfiguration", "WritePrivateBinding"].includes(action.actionType));
    }
    const configuration = plan.plannedActions.find((action) => action.actionType === "WriteRuntimeConfiguration");
    assert.equal(configuration.content.capabilityDeclaration.startsTraining, false);
    assert.equal(configuration.content.capabilityDeclaration.downloadsModelWeights, false);
    assert.equal(JSON.stringify(plan.diagnostics).includes(root), false, "diagnostics must not echo a machine path");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Positive case 4 - an interrupted apply resumes from its checkpoint
// ---------------------------------------------------------------------------------------------

test("positive: an interrupted apply resumes from the checkpoint without redoing finished work", () => {
  const root = createTempRoot("resume");
  try {
    const { request, fixture } = createAuthoringRequest(root);
    const inventory = createInventory({ tools: [createSvnBinding(root).entry] });
    const plan = createSetupPlan(inventory, request, { now: NOW });
    assert.equal(plan.statusType, "Ready");
    const approval = approve(plan);

    const installAction = plan.plannedActions.find((action) => action.actionType === "InstallOfflinePackage");
    assert.ok(installAction);

    assert.throws(
      () => applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER, interruptionAfterActionId: installAction.actionId }),
      (error) => error.code === "ApplyInterrupted",
    );

    const state = readSetupState(plan.stateFile);
    assert.equal(state.phaseType, "Interrupted");
    assert.equal(state.planDigest, plan.planDigest);
    const verified = state.actions.filter((entry) => entry.statusType === "Verified");
    assert.ok(verified.length >= 1, "the completed actions must be checkpointed");
    const installedFile = path.join(plan.managedPrefix, "tools", "blender", "blender.exe");
    assert.equal(existsSync(installedFile), true);
    const installedDigest = digestOfFile(installedFile);
    assert.equal(fixture.files.find((file) => file.relativePath === "blender.exe").sha256, installedDigest);

    // Planning again over an owned prefix reports what the checkpoint already holds.
    const resumedPlan = createSetupPlan(inventory, request, { now: NOW });
    assert.equal(resumedPlan.planDigest, plan.planDigest, "the same inputs must produce the same plan");
    assert.ok(resumedPlan.plannedActions.some((action) => action.priorStatusType === "Verified"));

    const resumed = applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER });
    assert.equal(resumed.statusType, "Applied");
    assert.equal(resumed.resumed, true);
    assert.equal(digestOfFile(installedFile), installedDigest, "a resumed run must not rewrite a finished file");
    const outcomes = resumed.items.map((item) => item.outcomeType);
    assert.ok(outcomes.includes("AlreadyApplied"));
    assert.ok(outcomes.includes("Resumed"));
    assert.equal(readSetupState(plan.stateFile).phaseType, "Applied");

    const verification = verifySetup(plan, resumed, { now: ONE_MINUTE_LATER });
    assert.equal(verification.statusType, "Verified");
    assert.equal(verification.environmentReady, true);

    const rollback = rollbackSetup(resumed.rollbackReceipt, { now: ONE_MINUTE_LATER });
    assert.equal(rollback.statusType, "RolledBack");
    assert.equal(existsSync(installedFile), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Positive case 5 - rollback proves the user's own tools are byte identical
// ---------------------------------------------------------------------------------------------

test("positive: rollback leaves the user managed SVN binding and the environment digest unchanged", () => {
  const root = createTempRoot("rollback");
  try {
    const svn = createSvnBinding(root);
    const python = createBoundTool(root, { logicalId: "python", version: "3.13.1" });
    const beforeSvn = digestOfFile(svn.executablePath);
    const beforePython = digestOfFile(python.executablePath);
    const beforeSnapshot = captureEnvironmentSnapshot({
      managedPrefix: path.join(root, "managed"),
      userManagedBindings: [
        { logicalId: "svn", managementType: "UserManagedReadOnly", version: "1.15.5", executablePath: svn.executablePath, executableDigest: beforeSvn },
        { logicalId: "python", managementType: "UserManaged", version: "3.13.1", executablePath: python.executablePath, executableDigest: beforePython },
      ],
    });

    const { request } = createAuthoringRequest(root);
    const inventory = createInventory({ tools: [svn.entry, python.entry] });
    const plan = createSetupPlan(inventory, request, { now: NOW });
    assert.equal(plan.statusType, "Ready");
    assert.deepEqual(plan.userManagedBindings.map((tool) => tool.logicalId), ["python", "svn"]);
    const approval = approve(plan);
    const result = applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER });
    assert.equal(result.statusType, "Applied");
    assert.equal(result.baseline.environmentDigest, beforeSnapshot.environmentDigest);
    assert.equal(result.baseline.userManagedToolsDigest, beforeSnapshot.userManagedToolsDigest);

    // The apply itself must not have touched either tool.
    assert.equal(digestOfFile(svn.executablePath), beforeSvn);
    assert.equal(digestOfFile(python.executablePath), beforePython);

    const verification = verifySetup(plan, result, { now: ONE_MINUTE_LATER });
    assert.equal(verification.statusType, "Verified");
    assert.equal(verification.environmentReady, true);

    // An idempotent re-run must leave both tools exactly as they were.
    const second = applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER });
    assert.equal(second.statusType, "AlreadyApplied");
    assert.equal(digestOfFile(svn.executablePath), beforeSvn);
    assert.equal(digestOfFile(python.executablePath), beforePython);

    const rollback = rollbackSetup(second.rollbackReceipt, { now: ONE_MINUTE_LATER });
    assert.equal(rollback.statusType, "RolledBack");
    assert.equal(rollback.identicalToBaseline, true);
    assert.equal(rollback.userManagedToolsUnchanged, true);
    assert.equal(rollback.environmentDigestUnchanged, true);
    assert.equal(rollback.baselineUserManagedToolsDigest, beforeSnapshot.userManagedToolsDigest);
    assert.equal(rollback.currentUserManagedToolsDigest, beforeSnapshot.userManagedToolsDigest);
    assert.equal(rollback.baselineEnvironmentDigest, beforeSnapshot.environmentDigest);
    assert.equal(rollback.currentEnvironmentDigest, beforeSnapshot.environmentDigest);
    assert.equal(rollback.preservedPaths.length, 0);
    assert.equal(digestOfFile(svn.executablePath), beforeSvn, "SVN must be byte identical after a rollback");
    assert.equal(digestOfFile(python.executablePath), beforePython);
    assert.equal(existsSync(plan.managedPrefix), false);
    assert.equal(rollback.privateBindingEntries.length, plan.plannedActions.filter((action) => action.actionType === "WritePrivateBinding").length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 1 - one flipped payload byte stops the apply before anything is written
// ---------------------------------------------------------------------------------------------

test("negative: a payload that was changed by one byte stops the apply with PackageDigestMismatch", () => {
  const root = createTempRoot("tampered");
  try {
    const { request, fixture } = createAuthoringRequest(root);
    const plan = createSetupPlan(createInventory({ tools: [] }), request, { now: NOW });
    assert.equal(plan.statusType, "Ready");
    const approval = approve(plan);

    const payloadFile = path.join(fixture.repositoryDirectory, "dcc-blender", "4.5.13", "blender.exe");
    const original = readFileSync(payloadFile);
    const tampered = Buffer.from(original);
    tampered[0] = tampered[0] ^ 0x01;
    writeFileSync(payloadFile, tampered);

    assert.throws(
      () => applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER }),
      (error) => {
        assert.equal(error.code, "PackageDigestMismatch");
        assert.ok(error.diagnostics.some((diagnostic) => diagnostic.code === "PackageDigestMismatch"));
        assert.equal(JSON.stringify(error.diagnostics).includes(root), false);
        return true;
      },
    );

    // Not one byte of the prefix may exist: the payload is verified before anything is created.
    assert.equal(existsSync(plan.managedPrefix), false);
    assert.equal(existsSync(path.join(plan.managedPrefix, "tools", "blender", "blender.exe")), false);

    // Restoring the original bytes makes the same plan apply cleanly.
    writeFileSync(payloadFile, original);
    const result = applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER });
    assert.equal(result.statusType, "Applied");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 2 - licence approval is required twice: to plan and to apply
// ---------------------------------------------------------------------------------------------

test("negative: an unapproved licence blocks planning and refuses applying", () => {
  const root = createTempRoot("licence");
  try {
    const { request, fixture } = createAuthoringRequest(root);
    const unapprovedPlan = createSetupPlan(createInventory({ tools: [] }), { ...request, approvedLicenses: [] }, { now: NOW });
    assert.equal(unapprovedPlan.statusType, "Blocked");
    const blocked = unapprovedPlan.blockedItems.find((item) => item.componentId === "dcc-tool");
    assert.ok(blocked);
    assert.equal(blocked.diagnostics[0].code, "LicenseNotApproved");
    assert.ok(blocked.diagnostics[0].message.includes("GPL-3.0-or-later"));
    assert.equal(unapprovedPlan.executable, false);
    assert.equal(unapprovedPlan.plannedActions.some((action) => action.actionType === "InstallOfflinePackage"), false);

    // Planned with the licence accepted, but the approver did not accept it.
    const plan = createSetupPlan(createInventory({ tools: [] }), request, { now: NOW });
    assert.equal(plan.statusType, "Ready");
    const approvalWithoutLicence = createApprovalRecord(
      plan,
      { approverId: "c08-test-approver", approvedLicenses: [] },
      { now: ONE_MINUTE_LATER },
    );
    const report = verifyApproval(plan, approvalWithoutLicence, { now: ONE_MINUTE_LATER });
    assert.equal(report.statusType, "Rejected");
    assert.deepEqual(report.missingLicenses, ["GPL-3.0-or-later"]);
    assert.throws(
      () => applySetupPlan(plan, approvalWithoutLicence, { now: ONE_MINUTE_LATER }),
      (error) => error.code === "LicenseNotApproved",
    );
    assert.equal(existsSync(plan.managedPrefix), false);

    const approval = approve(plan);
    assert.deepEqual(approval.approvedLicenses, ["GPL-3.0-or-later"]);
    assert.equal(applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER }).statusType, "Applied");
    assert.ok(fixture.files.length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 3 - no local package means no plan, and no network is ever used
// ---------------------------------------------------------------------------------------------

test("negative: a missing local package is PackageSourceUnavailable and network transfer is refused", () => {
  const root = createTempRoot("missing-package");
  try {
    const { request } = createAuthoringRequest(root);
    // Remove the payload but keep the manifest: this is the offline machine after a cleanup.
    rmSync(path.join(root, "offline-repository"), { recursive: true, force: true });

    const plan = createSetupPlan(createInventory({ tools: [] }), request, { now: NOW });
    assert.equal(plan.statusType, "Blocked");
    const blocked = plan.blockedItems.find((item) => item.componentId === "dcc-tool");
    assert.equal(blocked.diagnostics[0].code, "PackageSourceUnavailable");
    assert.equal(plan.executable, false);
    assert.equal(plan.plannedActions.some((action) => action.actionType === "InstallOfflinePackage"), false);

    // A manifest entry that no repository contains is refused the same way.
    const withoutEntry = createSetupPlan(createInventory({ tools: [] }), {
      ...request,
      manifest: createManifest([]),
    }, { now: NOW });
    assert.equal(withoutEntry.statusType, "Blocked");
    assert.equal(withoutEntry.blockedItems[0].diagnostics[0].code, "PackageSourceUnavailable");

    // The pipeline is offline by design: a request may not ask it to fetch anything.
    assert.throws(
      () => createSetupPlan(createInventory({ tools: [] }), { ...request, networkAvailable: true }, { now: NOW }),
      /offline/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 4 - free space is measured before a single byte is written
// ---------------------------------------------------------------------------------------------

test("negative: insufficient or unmeasured disk space blocks the plan", () => {
  const root = createTempRoot("disk");
  try {
    const { request } = createAuthoringRequest(root);
    const tight = createSetupPlan(createInventory({ tools: [], availableDiskBytes: 1024 }), request, { now: NOW });
    assert.equal(tight.statusType, "Blocked");
    const diskItem = tight.blockedItems.find((item) => item.componentId === "disk-space");
    assert.ok(diskItem);
    assert.equal(diskItem.diagnostics[0].code, "InsufficientDiskSpace");
    assert.ok(diskItem.diagnostics[0].message.includes(String(tight.requiredBytes)));
    assert.equal(tight.plannedActions.length > 0, true, "the actions stay visible so the reason is reviewable");

    const unknown = createSetupPlan(createInventory({ tools: [], availableDiskBytes: null }), request, { now: NOW });
    assert.equal(unknown.statusType, "Blocked");
    assert.equal(
      unknown.blockedItems.find((item) => item.componentId === "disk-space").diagnostics[0].code,
      "DiskSpaceUnknown",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 5 - the user's own tools and existing installs are untouchable
// ---------------------------------------------------------------------------------------------

test("negative: installing over SVN, a global interpreter or an existing install is refused", () => {
  const root = createTempRoot("protected");
  try {
    const svn = createSvnBinding(root);
    const python = createBoundTool(root, { logicalId: "python", version: "3.13.1" });
    const repositoryDirectory = path.join(root, "offline-repository");
    const files = writeOfflinePackage(repositoryDirectory, {
      packageId: "tool-payload",
      version: "1.0.0",
      files: [{ relativePath: "payload.bin", content: "synthetic payload" }],
    });
    const manifest = createManifest([
      createPackageEntry({ packageId: "tool-payload", targetSubdir: "tools/payload", files }),
    ]);
    const baseRequest = {
      profileType: "Authoring3D",
      managedPrefix: path.join(root, "managed"),
      repository: { directory: repositoryDirectory },
      manifest,
      approvedLicenses: ["Apache-2.0"],
    };

    // (a) SVN may never be installed, even into the managed prefix.
    const svnPlan = createSetupPlan(createInventory({ tools: [svn.entry] }), {
      ...baseRequest,
      components: [{
        componentId: "svn-client",
        componentType: "OfflinePackage",
        packageId: "tool-payload",
        providesToolId: "svn",
        targetSubdir: "tools/payload",
        deploymentType: "Install",
      }],
    }, { now: NOW });
    const svnBlocked = svnPlan.blockedItems.find((item) => item.componentId === "svn-client");
    assert.ok(svnBlocked);
    assert.equal(svnBlocked.diagnostics[0].code, "ProtectedUserManagedTool");
    assert.ok(PROTECTED_TOOL_IDS.includes("svn"));

    // (b) a global interpreter that is already bound may not be shadowed by a second copy.
    const interpreterPlan = createSetupPlan(createInventory({ tools: [python.entry] }), {
      ...baseRequest,
      components: [{
        componentId: "private-python",
        componentType: "OfflinePackage",
        packageId: "tool-payload",
        providesToolId: "python",
        targetSubdir: "tools/payload",
        deploymentType: "Install",
      }],
    }, { now: NOW });
    const interpreterBlocked = interpreterPlan.blockedItems.find((item) => item.componentId === "private-python");
    assert.equal(interpreterBlocked.diagnostics[0].code, "ProtectedUserManagedTool");

    // (c) an existing non-empty install target that no checkpoint owns is never overwritten.
    const occupiedPrefix = path.join(root, "occupied");
    writeFileAt(occupiedPrefix, "tools/payload/foreign.bin", "someone else's install");
    const occupiedPlan = createSetupPlan(createInventory({ tools: [] }), {
      ...baseRequest,
      managedPrefix: occupiedPrefix,
    }, { now: NOW });
    assert.equal(occupiedPlan.statusType, "Blocked");
    assert.equal(occupiedPlan.blockedItems[0].componentId, "managed-prefix");
    assert.equal(occupiedPlan.blockedItems[0].diagnostics[0].code, "OverwriteExistingForbidden");

    // A non-empty prefix that the request itself owns is fine; a foreign one of the same shape is
    // only refused because no checkpoint explains it, which (c) already proved.

    // (d) the managed prefix may not live inside a git working tree.
    const gitRoot = path.join(root, "checkout");
    mkdirSync(path.join(gitRoot, ".git"), { recursive: true });
    const gitPlan = createSetupPlan(createInventory({ tools: [] }), {
      ...baseRequest,
      managedPrefix: path.join(gitRoot, "managed"),
    }, { now: NOW });
    assert.equal(gitPlan.statusType, "Blocked");
    assert.equal(gitPlan.blockedItems[0].diagnostics[0].code, "ManagedPrefixViolation");

    // (e) neither may it be a filesystem root or another tool's installation directory.
    const rootPlan = createSetupPlan(createInventory({ tools: [] }), {
      ...baseRequest,
      managedPrefix: path.parse(os.tmpdir()).root,
    }, { now: NOW });
    assert.equal(rootPlan.blockedItems[0].diagnostics[0].code, "ManagedPrefixViolation");
    const insideToolPlan = createSetupPlan(createInventory({ tools: [svn.entry] }), {
      ...baseRequest,
      managedPrefix: path.dirname(svn.executablePath),
    }, { now: NOW });
    assert.equal(insideToolPlan.blockedItems[0].diagnostics[0].code, "ManagedPrefixViolation");

    // None of these plans may be applied, even with a valid approval for it.
    assert.throws(
      () => applySetupPlan(gitPlan, approve(gitPlan, { approverId: "tester", approvedLicenses: ["Apache-2.0"] }), { now: ONE_MINUTE_LATER }),
      (error) => ["PlanBlocked", "ManagedPrefixViolation"].includes(error.code),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Negative case 6 - a modified plan or a stale approval authorises nothing
// ---------------------------------------------------------------------------------------------

test("negative: no approval, an edited plan and an expired approval are all refused", () => {
  const root = createTempRoot("approval");
  try {
    const { request } = createAuthoringRequest(root);
    const plan = createSetupPlan(createInventory({ tools: [] }), request, { now: NOW });
    assert.equal(plan.statusType, "Ready");

    assert.throws(
      () => applySetupPlan(plan, null, { now: ONE_MINUTE_LATER }),
      (error) => error.code === "ApprovalMissing",
    );

    const approval = approve(plan);

    // (a) someone edits the plan after it was sealed.
    const edited = structuredClone(plan);
    const installAction = edited.plannedActions.find((action) => action.actionType === "InstallOfflinePackage");
    installAction.targetSubdir = "tools/elsewhere";
    assert.throws(
      () => applySetupPlan(edited, approval, { now: ONE_MINUTE_LATER }),
      (error) => error.code === "PlanDigestMismatch",
    );

    // (b) someone edits the plan and recomputes its digest: the old approval no longer matches.
    const resealed = structuredClone(edited);
    resealed.planDigest = computePlanDigest(resealed);
    assert.throws(
      () => applySetupPlan(resealed, approval, { now: ONE_MINUTE_LATER }),
      (error) => error.code === "ApprovalPlanDigestMismatch",
    );
    assert.equal(JSON.stringify(planDigestPayload(resealed)).includes("tools/elsewhere"), true);

    // (c) a tampered approval record is refused.
    const tamperedApproval = structuredClone(approval);
    tamperedApproval.approverId = "someone-else";
    assert.throws(
      () => applySetupPlan(plan, tamperedApproval, { now: ONE_MINUTE_LATER }),
      (error) => error.code === "ApprovalDigestMismatch",
    );

    // (d) an expired approval is refused.
    const shortLived = createApprovalRecord(
      plan,
      { approverId: "c08-test-approver", approvedLicenses: plan.requiredLicenses, validForMs: 60000 },
      { now: ONE_MINUTE_LATER },
    );
    assert.equal(verifyApproval(plan, shortLived, { now: "2026-12-14T01:03:00.000Z" }).statusType, "Rejected");
    assert.throws(
      () => applySetupPlan(plan, shortLived, { now: "2026-12-14T01:03:00.000Z" }),
      (error) => error.code === "ApprovalExpired",
    );

    // (e) a blocked plan stays blocked even with a well formed approval for it.
    const blockedPlan = createSetupPlan(createInventory({ tools: [], availableDiskBytes: 512 }), request, { now: NOW });
    assert.equal(blockedPlan.statusType, "Blocked");
    const blockedApproval = createApprovalRecord(
      blockedPlan,
      { approverId: "c08-test-approver", approvedLicenses: blockedPlan.requiredLicenses },
      { now: ONE_MINUTE_LATER },
    );
    assert.equal(verifyApproval(blockedPlan, blockedApproval, { now: ONE_MINUTE_LATER }).statusType, "Rejected");
    assert.throws(
      () => applySetupPlan(blockedPlan, blockedApproval, { now: ONE_MINUTE_LATER }),
      (error) => error.code === "PlanBlocked",
    );
    assert.equal(existsSync(plan.managedPrefix), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Guard - verification never turns an unready item into a pass, and notices a changed file
// ---------------------------------------------------------------------------------------------

test("guard: verification reports unready items as NotRun and detects a changed installed file", () => {
  const root = createTempRoot("verification");
  try {
    const { request } = createAuthoringRequest(root);
    const plan = createSetupPlan(createInventory({ tools: [], gpuSupportType: "CpuOnly" }), request, { now: NOW });
    assert.equal(plan.statusType, "Ready", "a missing GPU is a soft gap, not a policy refusal");
    const capability = plan.notReadyItems.find((item) => item.componentId === "capability");
    assert.ok(capability);
    assert.equal(capability.diagnostics[0].code, "CapabilityNotAvailable");

    const approval = approve(plan);
    const result = applySetupPlan(plan, approval, { now: ONE_MINUTE_LATER });
    const verification = verifySetup(plan, result, { now: ONE_MINUTE_LATER });
    assert.equal(verification.statusType, "Verified");
    assert.equal(verification.completenessType, "Partial");
    assert.equal(verification.environmentReady, false, "a partial plan is never a ready environment");
    assert.ok(verification.unverifiedItems.length >= 1);
    assert.ok(verification.unverifiedItems.some((item) => item.itemId === "item:capability"));
    const capabilityChecks = verification.checks.filter((check) => check.itemId === "item:capability");
    assert.ok(capabilityChecks.length >= 1);
    for (const check of capabilityChecks) {
      assert.equal(check.statusType, "NotRun");
      assert.notEqual(check.statusType, "Passed");
    }

    // A file that no longer matches the approved content must fail verification.
    const configurationPath = path.join(plan.managedPrefix, "config", "authoring.json");
    writeFileSync(configurationPath, `${readFileSync(configurationPath, "utf8")}\n`);
    const afterEdit = verifySetup(plan, result, { now: ONE_MINUTE_LATER });
    assert.equal(afterEdit.statusType, "Rejected");
    assert.ok(afterEdit.failedCount >= 1);
    const failed = afterEdit.checks.find((check) => check.statusType === "Failed");
    assert.equal(failed.checkType, "RuntimeConfigurationReadable");
    assert.equal(JSON.stringify(afterEdit.diagnostics).includes(root), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Guard - the CLI previews by default and refuses to apply without an approval
// ---------------------------------------------------------------------------------------------

test("guard: the CLI previews by default, requires an approval to apply and finishes a rollback", async () => {
  const root = createTempRoot("cli");
  try {
    assert.equal(parseArguments([]).action, "plan");
    assert.equal(parseArguments(["--plan"]).action, "plan");
    assert.equal(parseArguments(["--apply"]).action, "apply");
    assert.equal(parseArguments(["--rollback"]).action, "rollback");
    assert.throws(() => parseArguments(["--apply", "--rollback"]), /cannot be combined/);

    const { request } = createAuthoringRequest(root);
    const inventoryPath = path.join(root, "inventory.json");
    const manifestPath = path.join(root, "manifest.json");
    const planPath = path.join(root, "plan.json");
    const approvalPath = path.join(root, "approval.json");
    const receiptPath = path.join(root, "receipt.json");
    writeFileSync(inventoryPath, JSON.stringify(createInventory({ tools: [] })));
    writeFileSync(manifestPath, JSON.stringify(request.manifest));

    const planningArguments = [
      "--profile", "Authoring3D",
      "--managed-prefix", request.managedPrefix,
      "--repository", request.repository.directory,
      "--manifest", manifestPath,
      "--inventory", inventoryPath,
      "--approved-license", "GPL-3.0-or-later",
      "--plan-out", planPath,
    ];

    const planIo = createIo();
    assert.equal(await cliMain(planningArguments, planIo.io), 0);
    assert.ok(existsSync(planPath));
    assert.match(planIo.stdout(), /plan \(read-only preview\)/);
    const writtenPlan = JSON.parse(readFileSync(planPath, "utf8"));
    assert.equal(writtenPlan.planDigest, computePlanDigest(writtenPlan), "a plan must survive a JSON round trip");
    assert.equal(existsSync(request.managedPrefix), false, "planning writes nothing");

    // Applying without an approval is a usage error, not a silent apply.
    const noApprovalIo = createIo();
    assert.equal(await cliMain(["--apply", "--plan-file", planPath], noApprovalIo.io), 2);
    assert.match(noApprovalIo.stderr(), /requires --approval/);
    assert.equal(existsSync(request.managedPrefix), false);

    const approveIo = createIo();
    assert.equal(await cliMain([
      "--approve",
      "--plan-file", planPath,
      "--approver", "c08-cli-approver",
      "--approved-license", "GPL-3.0-or-later",
      "--approval-out", approvalPath,
    ], approveIo.io), 0);
    assert.ok(existsSync(approvalPath));

    const applyIo = createIo();
    assert.equal(await cliMain([
      "--apply",
      "--plan-file", planPath,
      "--approval", approvalPath,
      "--receipt-out", receiptPath,
    ], applyIo.io), 0);
    assert.match(applyIo.stdout(), /verification : Verified/);
    assert.ok(existsSync(receiptPath));

    const rollbackIo = createIo();
    assert.equal(await cliMain(["--rollback", "--receipt", receiptPath], rollbackIo.io), 0);
    assert.match(rollbackIo.stdout(), /status\s+: RolledBack/);
    assert.equal(existsSync(request.managedPrefix), false);

    // A rejected plan exits non-zero so a script cannot mistake "blocked" for "ready".
    const secondRoot = path.join(root, "blocked");
    mkdirSync(secondRoot, { recursive: true });
    const blockedIo = createIo();
    const blockedCode = await cliMain([
      "--profile", "Authoring3D",
      "--managed-prefix", path.join(secondRoot, "managed"),
      "--repository", path.join(secondRoot, "empty-repository"),
      "--manifest", manifestPath,
      "--inventory", inventoryPath,
      "--approved-license", "GPL-3.0-or-later",
    ], blockedIo.io);
    assert.equal(blockedCode, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Guard - a sealed plan and its manifest validation are closed
// ---------------------------------------------------------------------------------------------

test("guard: manifests and plan digests reject edited content", () => {
  const root = createTempRoot("seals");
  try {
    const { fixture } = createAuthoringRequest(root);
    const manifest = fixture.manifest;
    assert.match(manifest.manifestDigest, DIGEST_PATTERN);
    assert.equal(validateOfflinePackageManifest(manifest).manifestDigest, manifest.manifestDigest);

    // Recomputing the manifest from its content is stable; one changed file digest is not.
    const edited = structuredClone(manifest);
    edited.packages[0].files[0].sha256 = sha256Text("a different payload");
    assert.throws(() => validateOfflinePackageManifest(edited), /does not match/);

    const extraFile = structuredClone(manifest);
    extraFile.packages[0].files.push({
      relativePath: "extra.bin",
      sha256: sha256Text("extra"),
      bytes: 5,
    });
    assert.throws(() => validateOfflinePackageManifest(extraFile), /does not match/);

    assert.throws(
      () => createManifest([createPackageEntry({
        packageId: "dcc-blender",
        targetSubdir: "tools/blender",
        files: [{ relativePath: "../escape.bin", sha256: ZERO_DIGEST, bytes: 1 }],
      })]),
      /parent segments/,
    );
    assert.throws(
      () => createManifest([createPackageEntry({
        packageId: "dcc-blender",
        targetSubdir: path.join(os.tmpdir(), "elsewhere"),
        files: [{ relativePath: "a.bin", sha256: ZERO_DIGEST, bytes: 1 }],
      })]),
      /relative to the managed prefix/,
    );
    assert.equal(statSync(path.join(root, "offline-repository")).isDirectory(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
